import type { RunDetailResponse, RunsResponse } from "@agentrail/contracts";
import { expect, it } from "vitest";
import { simulatedExecutor, type Task } from "../src/executor.ts";
import { type Fixture, fixture, model, repo, unthrottled } from "./fixture.ts";
import { pgUrl, withHostedPostgres } from "./postgres-fixture.ts";

const workItems = "/api/v0/work-items";
type Client = ReturnType<Fixture["client"]>;

async function tenant(f: Fixture, email = "owner@example.test") {
  const c = f.client();
  await c.register(email);
  const { id } = await c.workspace(email);
  const root = `/api/hosted/workspaces/${id}`;
  await c.json("PUT", `${root}/model-keys`, model);
  await c.json("POST", `${root}/repos`, repo, 201);
  return { c, id, root };
}
const create = (c: Client, i: number) =>
  c.request("POST", workItems, { title: `Burst ${i}` }, { "idempotency-key": `burst-${i}` });
const burst = (c: Client, n: number) =>
  Promise.all(Array.from({ length: n }, (_, i) => create(c, i)));
const statuses = async (c: Client) =>
  (await c.json<RunsResponse>("GET", "/api/v0/runs")).map((r) => r.status);

async function until(what: string, done: () => Promise<boolean>, ms = 40_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await done()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error(`${what} timed out`);
}
const answers = (what: string, response: Promise<Response>) =>
  Promise.race([
    response,
    new Promise<never>((_, reject) => setTimeout(reject, 5_000, Error(`${what} got no answer`))),
  ]);

it("throttles a burst of new work items before it starts runs", async () => {
  const f = await fixture({ executorMode: "simulated" });
  try {
    const { c, id, root } = await tenant(f);
    const responses = await burst(c, 10);
    expect(responses.map((r) => r.status).sort()).toEqual([
      ...Array(5).fill(202),
      ...Array(5).fill(429),
    ]);
    const refused = responses.find((r) => r.status === 429)!;
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await refused.json()).toMatchObject({ ok: false, code: "rate_limited" });
    expect(await statuses(c)).toHaveLength(5);

    // The workspace has five left for its other members, and other workspaces are unaffected.
    const member = f.client();
    await member.register("maintainer@example.test");
    await c.addMember(id, member, { email: "maintainer@example.test", role: "maintainer" });
    await member.json("POST", `${root}/select`, {});
    expect((await create(member, 0)).status).toBe(202);
    expect((await create((await tenant(f, "other@example.test")).c, 0)).status).toBe(202);
  } finally {
    await f.close();
  }
});

it("executes a few runs at a time while the workspace stays usable", async () => {
  const simulated = simulatedExecutor();
  const gates: (() => void)[] = [];
  const entered: string[] = [];
  let peak = 0,
    active = 0;
  const f = await fixture({
    executorMode: "simulated",
    limits: { ...unthrottled, unfinishedRuns: 6, executing: { workspace: 2, global: 8 } },
    executor: {
      ...simulated,
      async prepare(task, signal) {
        peak = Math.max(peak, ++active);
        entered.push(task.runId);
        try {
          await new Promise<void>((resolve, reject) => {
            gates.push(resolve);
            signal?.addEventListener("abort", () => reject(signal.reason));
          });
          return await simulated.prepare(task);
        } finally {
          active--;
        }
      },
    },
  });
  try {
    const { c } = await tenant(f);
    const created = await burst(c, 6);
    expect(created.map((r) => r.status)).toEqual(Array(6).fill(202));
    await until("first runs", async () => gates.length === 2);

    // Neither reads nor writes wait for the agents, and the queue of runs is bounded.
    expect(await statuses(c)).toEqual(Array(6).fill("running"));
    const extra = await answers("a seventh run", create(c, 6));
    expect(extra.status).toBe(400);
    expect(await extra.text()).toContain("too many unfinished runs");
    // The retry of an accepted request still finds its run.
    expect(await (await create(c, 0)).json()).toMatchObject({ duplicate: true });

    // Canceling a run at work hands its slot to the next one, before any other finishes.
    const runId = entered[0]!;
    await c.json("POST", `/api/v0/runs/${runId}/actions`, { kind: "cancel" }, 202);
    const run = await c.json<RunDetailResponse>("GET", `/api/v0/runs/${runId}`);
    expect(run.run.status).toBe("canceled");
    await until("the next run", async () => entered.length === 3);

    await until("every run", async () => {
      for (const go of gates.splice(0)) go();
      return !(await statuses(c)).includes("running");
    });
    expect((await statuses(c)).sort()).toEqual([...Array(5).fill("awaiting_approval"), "canceled"]);
    expect(peak).toBe(2);
  } finally {
    for (const go of gates) go();
    await f.close();
  }
});

// The default pool has ten connections. A run's transition reads the account catalog while it
// holds the workspace's lock, so ten at once used to take every connection, wait for an eleventh,
// and leave no tenant able to sign in, permanently and again after a restart.
it.skipIf(!pgUrl)(
  "keeps every tenant's API available through a burst, and a restart into one (needs SF_TEST_POSTGRES_URL)",
  async () => {
    await withHostedPostgres(async () => {
      const options = { executorMode: "simulated" as const, limits: unthrottled };
      // Long enough that this server never reaches its runs, like one stopped in the middle.
      const stopped = await fixture({ ...options, delayMs: 8_000 });
      const { c: a, root } = await tenant(stopped, "a@example.test");
      expect((await burst(a, 12)).map((r) => r.status)).toEqual(Array(12).fill(202));

      const f = await fixture({ ...options, delayMs: 400 });
      try {
        const [c, { c: other }] = [f.client(), await tenant(f, "b@example.test")];
        const login = { email: "a@example.test", password: "test-password" };
        await c.json("POST", "/api/hosted/auth/login", login);
        await c.json("POST", `${root}/select`, {});
        expect(await statuses(c)).toHaveLength(12);
        const more = Array.from({ length: 12 }, (_, i) => create(c, 100 + i));
        await until("every run", async () => {
          const response = await answers("the other tenant", other.request("GET", workItems));
          expect(response.status).toBe(200);
          const mine = await answers("the busy tenant", c.request("GET", "/api/v0/runs"));
          const runs = (await mine.json()) as RunsResponse;
          return runs.length === 24 && runs.every((r) => r.status === "awaiting_approval");
        });
        for (const r of await Promise.all(more)) expect(r.status).toBe(202);
        expect((await create(other, 0)).status).toBe(202);
      } finally {
        await f.close();
        await stopped.close();
      }
    });
  },
  90_000,
);

it.skipIf(!pgUrl)(
  "keeps signing people in while more workspaces than connections are busy (needs SF_TEST_POSTGRES_URL)",
  async () => {
    await withHostedPostgres(async () => {
      const f = await fixture({ executorMode: "simulated", limits: unthrottled, delayMs: 400 });
      try {
        // Every workspace shares one owner, whose session selects each in turn.
        const { c, root } = await tenant(f);
        const clients = [c];
        for (let i = 0; i < 14; i++) {
          const next = f.client();
          for (const [k, v] of c.jar) next.jar.set(k, v);
          const { id } = await next.workspace(`Workspace ${i}`);
          await next.json("PUT", `/api/hosted/workspaces/${id}/model-keys`, model);
          await next.json("POST", `/api/hosted/workspaces/${id}/repos`, repo, 201);
          clients.push(next);
        }
        const created = await Promise.all(clients.flatMap((w) => [create(w, 0), create(w, 1)]));
        expect(created.map((r) => r.status)).toEqual(Array(30).fill(202));
        await until("every run", async () => {
          const response = await answers("sign-in", c.request("GET", `${root}/members`));
          expect(response.status).toBe(200);
          const all = await Promise.all(clients.map(statuses));
          return all.flat().every((status) => status === "awaiting_approval");
        });
      } finally {
        await f.close();
      }
    });
  },
  90_000,
);

it.skipIf(!pgUrl)(
  "runs each agent once while two servers share the database, and stops it from either (needs SF_TEST_POSTGRES_URL)",
  async () => {
    await withHostedPostgres(async () => {
      const simulated = simulatedExecutor();
      const attempts: string[] = [];
      const stopped: string[] = [];
      const options = {
        executorMode: "simulated" as const,
        limits: unthrottled,
        executor: {
          ...simulated,
          async prepare(task: Task, signal?: AbortSignal) {
            attempts.push(task.runId);
            await new Promise<void>((resolve, reject) => {
              setTimeout(resolve, 6_000);
              signal?.addEventListener("abort", () => {
                stopped.push(task.runId);
                reject(signal.reason);
              });
            });
            return simulated.prepare(task);
          },
        },
      };
      const [one, two] = [await fixture(options), await fixture(options)];
      try {
        const { c, root } = await tenant(one);
        expect((await burst(c, 4)).map((r) => r.status)).toEqual(Array(4).fill(202));
        await until("the agents", async () => attempts.length === 4);
        const d = two.client();
        const login = { email: "owner@example.test", password: "test-password" };
        await d.json("POST", "/api/hosted/auth/login", login);
        await d.json("POST", `${root}/select`, {});
        // Opening the workspace makes the second server resume its unfinished runs.
        expect(await statuses(d)).toEqual(Array(4).fill("running"));
        const canceled = attempts[0]!;
        await d.json("POST", `/api/v0/runs/${canceled}/actions`, { kind: "cancel" }, 202);
        await until("the first server to stop the agent", async () => stopped.length > 0, 5_000);
        await until("every run", async () => !(await statuses(d)).includes("running"));
        expect((await statuses(d)).sort()).toEqual([
          ...Array(3).fill("awaiting_approval"),
          "canceled",
        ]);
        expect(stopped).toEqual([canceled]);
        expect(new Set(attempts).size).toBe(4);
        expect(attempts).toHaveLength(4);
      } finally {
        await two.close();
        await one.close();
      }
    });
  },
  90_000,
);
