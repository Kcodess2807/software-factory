/**
 * Team policy floors and budget admission wired into `factory up` (P2-48 for P2-40a, ADR-0019
 * §3 and §6):
 * - a team policy set while the coordinator still holds the workflows it compiled at start: the
 *   next run is compiled again and starts under the new policy (its `run.created` pins it);
 * - `TEAM_API_ROUTES.budgets` shows a started run's reservation in the team's window;
 * - solo mode: a run over factory.yaml's daily budget is blocked `budget_exceeded`, and the
 *   owner's retry with `overBudget` starts it. The server's run-action parser doesn't take
 *   `overBudget` yet (P2-40b), so the retry goes through the in-process coordinator `factory up`
 *   hands the server.
 */
import { join } from "node:path";
import type { BudgetsResponse, FactoryEvent } from "@agentrail/contracts";
import { TEAM_API_ROUTES } from "@agentrail/contracts";
import { send } from "@agentrail/net";
import { afterEach, describe, expect, it } from "vitest";
import { OWNER_SOCKET_HEADERS, postOwner } from "../src/team-client.ts";
import type { UpStarted } from "../src/up.ts";
import { allEvents, type Checkout, checkout, factoryYaml, OWNER, SLUG } from "./wave4/support.ts";

const made: Checkout[] = [];
afterEach(async () => {
  for (const c of made.splice(0)) await c.dispose();
});

/** factory.yaml with a run limit, so each run reserves it, and optional budgets. */
const yaml = (budgets = "") =>
  factoryYaml(
    `${budgets}  defaults: { runner: default, harness: claude-code, limits: { max_cost_usd: 5 } }\n`,
  ).replace("  defaults: { runner: default, harness: claude-code }\n", "");

const POLICY = {
  apiVersion: "factory/v1beta1",
  kind: "TeamPolicy",
  spec: { budgets: { daily: { max_cost_usd: 100 } } },
};

async function owner(socketPath: string, method: "GET" | "PUT", path: string, body?: unknown) {
  const r = await send({
    socketPath,
    method,
    path,
    headers: { ...OWNER_SOCKET_HEADERS, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    timeoutMs: 30_000,
  });
  if (!r.ok) throw new Error(r.error.message);
  return { status: r.value.status, json: JSON.parse(new TextDecoder().decode(r.value.body)) };
}

const workItem = (id: string, requester: string) =>
  ({
    title: `Work ${id}`,
    source: { type: "factory.web", deliveryId: id },
    dedupeKey: `manual:${id}`,
    requester: { kind: "user", id: requester },
    repo: SLUG,
    workflow: "acme.triage",
  }) as never;

async function submit(started: UpStarted, id: string, requester: string) {
  const r = await started.agents?.coordinator.submitWorkItem(workItem(id, requester));
  if (!r?.ok) throw new Error(JSON.stringify(r));
  return r.value.runId;
}

async function until<T>(read: () => Promise<T>, ready: (v: T) => boolean, what: string) {
  const deadline = Date.now() + 30_000;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`never ${what}: ${JSON.stringify(last)?.slice(-1500)}`);
}

const ofRun = (events: FactoryEvent[], runId: string, type: string) =>
  events.filter((e) => e.type === type && (e.payload as { runId?: string }).runId === runId);

describe("team policy and budgets in a team's factory up", () => {
  it("starts a run under a policy set after the workflows were compiled, and shows its reservation", async () => {
    const c = await checkout({ short: true, files: { "factory.yaml": yaml() } });
    made.push(c);
    const started = await c.start({ team: true });
    const socket = join(c.stateDir, "owner.sock");
    expect(
      await postOwner(socket, TEAM_API_ROUTES.users, {
        kind: "initialize",
        id: "tester.owner",
        github: { kind: "github", login: OWNER, id: 4242 },
      }),
    ).toMatchObject({ ok: true, value: { status: 202 } });
    // The coordinator compiled its workflows at start, under no policy (version 0).
    const set = await owner(socket, "PUT", TEAM_API_ROUTES.teamPolicy, {
      expect: 0,
      policy: POLICY,
    });
    expect(set).toMatchObject({ status: 200, json: { version: 1 } });

    const runId = await submit(started, "p2-48-team-1", "tester.owner");
    const events = await until(
      () => allEvents(started),
      (all) => ofRun(all, runId, "budget.reserved").length > 0,
      "a reservation",
    );
    expect(ofRun(events, runId, "run.created")[0]?.payload).toMatchObject({
      teamPolicy: { version: 1, digest: set.json.digest },
    });

    const budgets = await owner(socket, "GET", TEAM_API_ROUTES.budgets);
    expect(budgets.status).toBe(200);
    const windows = (budgets.json as BudgetsResponse).windows;
    const reserved = ofRun(events, runId, "budget.reserved")[0]?.payload as
      | { usd?: number; basis?: string }
      | undefined;
    // The run reserved its estimate from the built-in price table, not the whole $5 cap.
    const estimate = await started.agents?.coordinator.estimate(
      workItem("p2-48-team-1", "tester.owner"),
    );
    if (!estimate?.ok) throw new Error(JSON.stringify(estimate));
    const expected = estimate.value.usd.expected;
    expect(expected).toBeGreaterThan(0);
    expect(expected).toBeLessThan(5);
    expect(reserved).toMatchObject({ basis: "estimate" });
    expect(reserved?.usd).toBeCloseTo(expected, 9);
    // The window shows exactly what the run reserved.
    const daily = windows.find((w) => w.scope.kind === "team" && w.window === "daily");
    expect(daily).toMatchObject({ limitUsd: 100, holders: 1 });
    expect(daily?.reservedUsd).toBeCloseTo(reserved?.usd ?? -1, 9);
  }, 90_000);
});

describe("budget admission in solo factory up", () => {
  it("logs a built-in the team policy refuses as left out, rather than failing the compile (P2-F82)", async () => {
    const c = await checkout({ short: true, files: { "factory.yaml": yaml() } });
    made.push(c);
    const started = await c.start({ team: true });
    const socket = join(c.stateDir, "owner.sock");
    await postOwner(socket, TEAM_API_ROUTES.users, {
      kind: "initialize",
      id: "tester.owner",
      github: { kind: "github", login: OWNER, id: 4242 },
    });
    // Only Anthropic: the built-in dev.issue-to-pr's ai_review judge names an OpenAI model.
    const set = await owner(socket, "PUT", TEAM_API_ROUTES.teamPolicy, {
      expect: 0,
      policy: {
        apiVersion: "factory/v1beta1",
        kind: "TeamPolicy",
        spec: { allow: { providers: ["anthropic"] } },
      },
    });
    expect(set).toMatchObject({ status: 200, json: { version: 1 } });
    // The next submit compiles under the new policy.
    await submit(started, "p2-f82-team-1", "tester.owner").catch(() => undefined);
    const warned = await until(
      async () => c.warnings,
      (all) => all.some((w) => w.includes("is left out under")),
      "the left-out warning",
    );
    expect(warned.find((w) => w.includes("is left out under"))).toMatch(
      /^factory up: the built-in workflow dev\.issue-to-pr\S* is left out under team policy v1/,
    );
  }, 90_000);

  it("blocks a run over the daily budget, and the owner's over-budget retry starts it", async () => {
    const c = await checkout({
      // Tighter than one priced run's reservation from the built-in table, so the first run is
      // over the daily budget.
      files: { "factory.yaml": yaml("  budgets: { daily: { max_cost_usd: 0.1 } }\n") },
    });
    made.push(c);
    const started = await c.start();
    const runId = await submit(started, "p2-48-solo-1", OWNER);
    await until(
      () => allEvents(started),
      (all) =>
        ofRun(all, runId, "run.status_changed").some(
          (e) => (e.payload as { reason?: string }).reason === "budget_exceeded",
        ),
      "budget_exceeded",
    );
    expect(ofRun(await allEvents(started), runId, "budget.reserved")).toEqual([]);

    const retried = await started.agents?.coordinator.act(
      runId,
      { kind: "retry", overBudget: { reason: "the release needs this fix today" } },
      { kind: "user", id: OWNER },
      "p2-48-over-budget-1",
    );
    expect(retried).toEqual({ ok: true, value: undefined });
    const events = await until(
      () => allEvents(started),
      (all) => ofRun(all, runId, "budget.reserved").length > 0,
      "the run admitted over budget",
    );
    expect(ofRun(events, runId, "budget.reserved")[0]?.payload).toMatchObject({
      override: expect.anything(),
    });
  }, 90_000);
});
