import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Notification } from "@agentrail/notify";
import { coreSource } from "@agentrail/server";
import { type EventStore, type StoreTransaction, StoreUnavailable } from "@agentrail/store";
import { expect, it } from "vitest";
import { coordinator } from "../src/coordinator.ts";
import { simulatedExecutor, type Task } from "../src/executor.ts";
import { defaultLimits, executionSlots } from "../src/limits.ts";
import type { Workspace } from "../src/model.ts";
import { Unstarted } from "../src/run-claims.ts";
import { openStorage } from "../src/storage.ts";

const user = { kind: "user" as const, id: "u_owner" };
const now = new Date().toISOString();
const workspace: Workspace = {
  id: "w_outage",
  tenantId: randomUUID(),
  teamId: "default",
  name: "Acme",
  slug: "acme",
  createdAt: now,
  members: [{ userId: user.id, role: "owner", joinedAt: now }],
  keys: [
    {
      id: "k_test",
      provider: "anthropic",
      authKind: "api_key",
      label: "Work",
      maskedKey: "test",
      billingOrigin: "byo",
      status: "active",
      updatedAt: now,
    },
  ],
  repos: [
    {
      id: "repo_test",
      forge: "github",
      fullName: "acme/service",
      defaultBranch: "main",
      authMode: "pat",
      webhookUrl: "https://factory.example.test/hook",
      status: "connected",
      connectedAt: now,
    },
  ],
};

type Limits = Partial<Parameters<typeof coordinator>[7]>;
/** A coordinator over a store that fails where the test says. */
async function start(limits: Limits = {}) {
  const dir = await mkdtemp(join(tmpdir(), "sf-outage-"));
  const storage = await openStorage(dir);
  await storage.provision(workspace);
  const base = await storage.open(workspace);
  const source = await coreSource(base, { pollMs: 0 });
  const faults = {
    /** Catalog reads that fail, once the agent is done. */
    catalog: 0,
    /** Fails the commit of a transaction, given how often an agent has started. */
    commit: (_started: number) => false,
    /** Fails the transaction that requests a review once it has committed, as an unanswered
     * COMMIT does. */
    answer: () => false,
    read: (_key: string) => false,
  };
  const attempts: string[] = [];
  const tasks: Task[] = [];
  let work = async (_task: Task, _signal?: AbortSignal) => {};
  let done = false;
  const outage = () => new StoreUnavailable("the database did not answer");
  const store: EventStore = {
    close: () => base.close(),
    async transaction(work) {
      let requested = false;
      const result = await base.transaction(async (tx) => {
        const get: StoreTransaction["get"] = async (bucket, key) => {
          if (faults.read(key)) throw outage();
          return tx.get(bucket, key);
        };
        const append: StoreTransaction["append"] = (event) => {
          requested ||= event.type === "approval.requested";
          return tx.append(event);
        };
        const result = await work({ ...tx, get, append });
        if (faults.commit(attempts.length)) throw Error("Query read timeout");
        return result;
      });
      if (requested && faults.answer()) throw Error("Query read timeout");
      return result;
    },
  };
  const pushed: Notification[] = [];
  const simulated = simulatedExecutor();
  const server = () =>
    coordinator(
      store,
      source,
      storage.blobs(workspace),
      async () => {
        if (done && faults.catalog-- > 0) throw outage();
        return workspace;
      },
      {
        ...simulated,
        async prepare(task, signal) {
          // As a sandbox pool does, even once the first reservation is released.
          const attempt = `${task.runId}-${task.revision}-${task.attempt}`;
          attempts.push(attempt);
          tasks.push(task);
          if (attempts.indexOf(attempt) < attempts.length - 1)
            throw Error("Attempt already reserved");
          await work(task, signal);
          const change = await simulated.prepare(task);
          done = true;
          return change;
        },
      },
      "simulated",
      0,
      { slots: executionSlots(defaultLimits.executing), unfinishedRuns: 10, ...limits },
      {
        channel: "mobile_push",
        guarantee: "at_least_once",
        async deliver(notification) {
          pushed.push(notification);
          return { ok: true };
        },
      },
    );
  const worker = server();
  const servers = [worker];
  const run = async (runId: string) => (await source.getRun(runId, user))!;
  return {
    faults,
    attempts,
    tasks,
    pushed,
    run,
    stop: () => worker.close(),
    /** What an agent does before it is done. */
    agent(next: typeof work) {
      work = next;
    },
    /** Another server on the same database, which resumes the runs it finds. */
    async another() {
      const next = server();
      servers.push(next);
      await source.sync();
      await next.resume();
      return next;
    },
    /** What another server's claim on a run leaves in the store. */
    claim: (runId: string, by: string, ms: number, attempt = 1) =>
      base.transaction((tx) =>
        tx.put(
          "checkpoint",
          `preparing/${runId}`,
          JSON.stringify({ by, until: Date.now() + ms, attempt }),
        ),
      ),
    act: worker.api.act!,
    async submit(title = "Parser docs") {
      const created = await worker.api.submitWorkItem!({
        title,
        body: "",
        labels: [],
        params: {},
        dedupeKey: randomUUID(),
        source: { type: "factory.web", deliveryId: randomUUID() },
        requester: user,
      });
      if (!created.ok) throw Error(created.error.code);
      return created.value.runId;
    },
    async reaches(runId: string, status: string) {
      const end = Date.now() + 10_000;
      for (;;) {
        await source.sync();
        const { run: r, events } = await run(runId);
        if (r.status === status) return;
        if (r.status === "failed" || Date.now() > end)
          throw Error(`expected ${status}, got ${r.status} after ${events.length} events`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    async close() {
      await Promise.all(servers.map((s) => s.close()));
      await source.close();
      await base.close();
      await storage.catalog.close();
      await storage.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

it("records an agent's change once the store is back, without running the agent again", async () => {
  const f = await start();
  try {
    f.faults.catalog = 2;
    const runId = await f.submit();
    await f.reaches(runId, "awaiting_approval");
    expect(f.attempts).toEqual([`${runId}-1-1`]);
    expect(f.faults.catalog).toBeLessThan(0);
  } finally {
    await f.close();
  }
});

it("runs an agent once, whichever transaction around it does not commit", async () => {
  const f = await start();
  try {
    const runId = await f.submit();
    // The handoff, the claim, and then the result.
    const failed = [0, 0];
    f.faults.commit = (started) => ++failed[started]! <= 2;
    await f.reaches(runId, "awaiting_approval");
    expect(f.attempts).toEqual([`${runId}-1-1`]);
    expect(Math.min(...failed)).toBeGreaterThan(2);
  } finally {
    await f.close();
  }
});

it("applies an approved change once the store is back", async () => {
  const f = await start();
  try {
    const runId = await f.submit();
    await f.reaches(runId, "awaiting_approval");
    let failed = 0;
    f.faults.read = (key) => key.startsWith("approver/") && failed++ < 2;
    const { approvalId, bindsTo } = (await f.run(runId)).approvals!.at(-1)!;
    const action = { kind: "decide" as const, decision: "approve" as const, approvalId, bindsTo };
    expect(await f.act(runId, action, user, "approve")).toMatchObject({ ok: true });
    await f.reaches(runId, "succeeded");
    expect(failed).toBeGreaterThan(2);
  } finally {
    await f.close();
  }
});

it("tells reviewers about a change whose commit was not answered", async () => {
  const f = await start();
  try {
    let failed = 0;
    f.faults.answer = () => ++failed === 1;
    const runId = await f.submit();
    await f.reaches(runId, "awaiting_approval");
    for (let i = 0; i < 500 && !f.pushed.length; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    const approvals = (await f.run(runId)).approvals!;
    expect(approvals).toHaveLength(1);
    expect(f.pushed).toMatchObject([{ kind: "approval", approvalId: approvals[0]!.approvalId }]);
    expect(failed).toBe(1);
  } finally {
    await f.close();
  }
});

it("closes without waiting for a slot, and leaves the run to the next start", async () => {
  const slots = executionSlots({ workspace: 1, global: 1 });
  const gate = Promise.withResolvers<void>();
  const other = slots("another workspace", new AbortController().signal, () => gate.promise);
  const f = await start({ slots });
  try {
    const runId = await f.submit();
    // Long enough to be waiting for the slot.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const late = new Promise((_, reject) => setTimeout(reject, 3_000, Error("still closing")));
    await Promise.race([f.stop(), late]);
    gate.resolve();
    await other;
    expect(f.attempts).toEqual([]);
    expect((await f.run(runId)).run.status).toBe("running");
  } finally {
    gate.resolve();
    await f.close();
  }
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it("records a finished change when the store fails during a shutdown", async () => {
  const f = await start();
  try {
    const gate = Promise.withResolvers<void>();
    f.agent(() => gate.promise);
    f.faults.catalog = 2;
    const runId = await f.submit();
    while (!f.attempts.length) await sleep(5);
    const stopped = f.stop();
    gate.resolve();
    await stopped;
    expect((await f.run(runId)).run.status).toBe("awaiting_approval");
    expect(f.faults.catalog).toBeLessThan(0);
  } finally {
    await f.close();
  }
});

it("leaves a run to the server whose agent is at work on it", async () => {
  // The agent outlasts a claim, which its server has to renew.
  const f = await start({ claimMs: 300 });
  try {
    const gate = Promise.withResolvers<void>();
    f.agent(() => gate.promise);
    const runId = await f.submit();
    while (!f.attempts.length) await sleep(5);
    const other = await f.another();
    await sleep(900);
    const guided = await other.api.act!(runId, { kind: "guide", message: "Late" }, user, "guide");
    expect(guided).toMatchObject({ ok: false, error: { code: "not_applicable" } });
    gate.resolve();
    await f.reaches(runId, "awaiting_approval");
    await sleep(400);
    expect(f.attempts).toEqual([`${runId}-1-1`]);
    expect((await f.run(runId)).approvals).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it("takes over a run once the claim of a server that died has ended", async () => {
  const f = await start();
  try {
    const runId = await f.submit();
    // Before the server reaches the run.
    await f.claim(runId, "a server that died", 400);
    await sleep(200);
    expect(f.attempts).toEqual([]);
    expect((await f.run(runId)).run.status).toBe("running");
    await f.reaches(runId, "awaiting_approval");
    // Not the first attempt, which a pool would refuse.
    expect(f.attempts).toEqual([`${runId}-1-2`]);
  } finally {
    await f.close();
  }
});

it("does not fail a run that another server has taken over", async () => {
  const f = await start();
  try {
    f.agent(async () => {
      const [attempt] = f.attempts;
      await f.claim(attempt!.replace(/-1-1$/, ""), "another server", 60_000);
      throw Error("agent failed");
    });
    const runId = await f.submit();
    while (!f.attempts.length) await sleep(5);
    await sleep(200);
    expect((await f.run(runId)).run.status).toBe("running");
  } finally {
    await f.close();
  }
});

/** An agent that works until it is stopped. */
const endless = (_task: Task, signal?: AbortSignal) =>
  new Promise<void>((_, reject) =>
    signal!.addEventListener("abort", () => reject(Error("stopped")), { once: true }),
  );

it("leaves the result to the server that took over, even if the first one's agent finishes", async () => {
  const f = await start();
  try {
    f.agent(async ({ runId, attempt }) => {
      if (attempt === 1) await f.claim(runId, "another server", 500, 2);
    });
    const runId = await f.submit();
    while (!f.attempts.length) await sleep(5);
    await sleep(200);
    expect((await f.run(runId)).run.status).toBe("running");
    // The other server never records a result, so the run comes back.
    await f.reaches(runId, "awaiting_approval");
    expect(f.attempts).toEqual([`${runId}-1-1`, `${runId}-1-3`]);
    expect((await f.run(runId)).approvals).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it("stops its agent once another server has the run", async () => {
  const f = await start({ claimMs: 300 });
  try {
    f.agent(async (task, signal) => {
      if (task.attempt !== 1) return;
      await f.claim(task.runId, "another server", 600, 2);
      await endless(task, signal);
    });
    const runId = await f.submit();
    await f.reaches(runId, "awaiting_approval");
    expect(f.attempts).toEqual([`${runId}-1-1`, `${runId}-1-3`]);
  } finally {
    await f.close();
  }
});

it("gives an agent the guidance another server accepted while it waited for a slot", async () => {
  const slots = executionSlots({ workspace: 1, global: 1 });
  const gate = Promise.withResolvers<void>();
  const busy = slots("another workspace", new AbortController().signal, () => gate.promise);
  const f = await start({ slots });
  try {
    const other = await f.another();
    const runId = await f.submit();
    // Long enough to be waiting for the slot.
    await sleep(100);
    const guide = { kind: "guide" as const, message: "Keep the old flag" };
    expect(await other.api.act!(runId, guide, user, "guide")).toMatchObject({ ok: true });
    gate.resolve();
    await busy;
    await f.reaches(runId, "awaiting_approval");
    expect(f.tasks).toHaveLength(1);
    expect(f.tasks[0]!.feedback).toContain("Keep the old flag");
  } finally {
    gate.resolve();
    await f.close();
  }
});

it("frees the slot of a run that is canceled on another server", async () => {
  const f = await start({ slots: executionSlots({ workspace: 1, global: 1 }) });
  try {
    const other = await f.another();
    f.agent(async (task, signal) => {
      if (f.attempts.length === 1) await endless(task, signal);
    });
    const canceled = await f.submit();
    while (!f.attempts.length) await sleep(5);
    const next = await f.submit("Another title");
    expect(await other.api.act!(canceled, { kind: "cancel" }, user, "cancel")).toMatchObject({
      ok: true,
    });
    await f.reaches(next, "awaiting_approval");
    expect((await f.run(canceled)).run.status).toBe("canceled");
  } finally {
    await f.close();
  }
});

it("ignores a failure from before another server took the run, even once its claim has ended", async () => {
  const f = await start();
  try {
    f.agent(async ({ runId, attempt }) => {
      if (attempt !== 1) return;
      await f.claim(runId, "another server", -1, 2);
      throw Error("its sandbox is gone");
    });
    const runId = await f.submit();
    await f.reaches(runId, "awaiting_approval");
    expect(f.attempts).toEqual([`${runId}-1-1`, `${runId}-1-3`]);
  } finally {
    await f.close();
  }
});

it("tries a run again when there was no room for its sandbox", async () => {
  const f = await start();
  try {
    let free = 0;
    f.agent(async ({ attempt }) => {
      if (attempt !== 1) return expect(Date.now()).toBeGreaterThanOrEqual(free);
      free = Date.now() + 200;
      throw new Unstarted(free);
    });
    const runId = await f.submit();
    await f.reaches(runId, "awaiting_approval");
    expect(f.attempts).toEqual([`${runId}-1-1`, `${runId}-1-2`]);
  } finally {
    await f.close();
  }
});
