import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Notification } from "@agentrail/notify";
import { coreSource } from "@agentrail/server";
import { type EventStore, type StoreTransaction, StoreUnavailable } from "@agentrail/store";
import { expect, it } from "vitest";
import { coordinator } from "../src/coordinator.ts";
import { simulatedExecutor } from "../src/executor.ts";
import { defaultLimits, executionSlots } from "../src/limits.ts";
import type { Workspace } from "../src/model.ts";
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

/** A coordinator over a store that fails where the test says. */
async function start(slots = executionSlots(defaultLimits.executing)) {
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
  const worker = coordinator(
    store,
    source,
    storage.blobs(workspace),
    async () => {
      if (done && faults.catalog-- > 0) throw outage();
      return workspace;
    },
    {
      ...simulated,
      async prepare(task) {
        // As a sandbox pool does, even once the first reservation is released.
        const attempt = `${task.runId}-${task.revision}`;
        attempts.push(attempt);
        if (attempts.indexOf(attempt) < attempts.length - 1)
          throw Error("Attempt already reserved");
        const change = await simulated.prepare(task);
        done = true;
        return change;
      },
    },
    "simulated",
    0,
    { slots, unfinishedRuns: 10 },
    {
      channel: "mobile_push",
      guarantee: "at_least_once",
      async deliver(notification) {
        pushed.push(notification);
        return { ok: true };
      },
    },
  );
  const run = async (runId: string) => (await source.getRun(runId, user))!;
  return {
    faults,
    attempts,
    pushed,
    run,
    stop: () => worker.close(),
    act: worker.api.act!,
    async submit() {
      const created = await worker.api.submitWorkItem!({
        title: "Parser docs",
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
      await worker.close();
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
    expect(f.attempts).toEqual([`${runId}-1`]);
    expect(f.faults.catalog).toBeLessThan(0);
  } finally {
    await f.close();
  }
});

it("keeps an agent at work when its handoff does not commit", async () => {
  const f = await start();
  try {
    let failed = 0;
    f.faults.commit = (started) => started === 1 && failed++ < 2;
    const runId = await f.submit();
    await f.reaches(runId, "awaiting_approval");
    expect(f.attempts).toEqual([`${runId}-1`]);
    expect(failed).toBeGreaterThan(2);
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
  const f = await start(slots);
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
