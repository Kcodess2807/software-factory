import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noCapabilities, type Sandbox, type SandboxRef } from "@agentrail/sandbox";
import type { CloudClient } from "@agentrail/sandbox/hosted-pool";
import { expect, it, vi } from "vitest";
import { type PoolDriver, pooledExecutor, simulatedExecutor, type Task } from "../src/executor.ts";
import { Unstarted } from "../src/run-claims.ts";
import { openStorage } from "../src/storage.ts";

const simulated = simulatedExecutor();
const prepare: PoolDriver["prepare"] = (task) => simulated.prepare(task);
const task: Task = {
  tenantId: "t_test",
  teamId: "default",
  runId: "run_test",
  title: "Parser docs",
  repo: "acme/service",
  repoId: "repo_test",
  modelKeyId: "k_test",
  executorMode: "e2b",
  revision: 1,
};
const never = () => new Promise<never>(() => {});

/** Servers that share a store and a cloud account. */
async function start() {
  const dir = await mkdtemp(join(tmpdir(), "sf-pooled-"));
  const storage = await openStorage(dir);
  const boxes = new Map<string, SandboxRef>();
  const client: CloudClient = {
    id: "e2b",
    capabilities: () => noCapabilities,
    list: async () => [...boxes.values()],
    destroyById: async (id) => void boxes.delete(id),
    async create({ labels = {} }) {
      const id = crypto.randomUUID();
      boxes.set(id, { id, state: "running", labels, isolation: "microvm" });
      return { id, destroy: () => client.destroyById(id) } as Sandbox;
    },
  };
  const server = (
    prepare: PoolDriver["prepare"],
    cloud: Partial<CloudClient> = {},
    { tenantId, teamId }: Task = task,
  ) =>
    pooledExecutor(
      "e2b",
      storage.catalog,
      { tenantId, teamId },
      { ...simulated, prepare },
      async () => ({
        ...client,
        ...cloud,
      }),
    );
  return {
    boxes,
    server,
    /** A server that dies while it creates a sandbox, or while the agent works in it. */
    async dies(during: "create" | "work", work: Task) {
      const reached = Promise.withResolvers<void>();
      const hang = () => {
        reached.resolve();
        return never();
      };
      const died =
        during === "work" ? server(hang, {}, work) : server(never, { create: hang }, work);
      await Promise.race([died.prepare(work), reached.promise]);
    },
    async close() {
      await storage.catalog.close();
      await storage.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

it("runs an agent again after servers died with theirs at work, and stops those", async () => {
  const f = await start();
  try {
    // One more than the pool's quota of sandboxes at once.
    for (let attempt = 1; attempt <= 5; attempt++) {
      await f.dies("work", { ...task, attempt });
      expect(f.boxes.size).toBe(1);
    }
    const change = await f.server(prepare).prepare({ ...task, attempt: 6 });
    expect(change).toEqual(await simulated.prepare(task));
    expect(f.boxes.size).toBe(0);
  } finally {
    await f.close();
  }
});

it("waits for sandboxes that servers died creating, when they fill the quota", async () => {
  const f = await start();
  const clock = vi.spyOn(Date, "now");
  try {
    const died = Date.now();
    // Another tenant's, which expires sooner but makes no room here.
    clock.mockImplementation(() => died - 100_000);
    await f.dies("create", { ...task, tenantId: "t_other" });
    // Another team's, which has expired but still counts until that team clears it.
    clock.mockImplementation(() => died - 400_000);
    await f.dies("create", { ...task, teamId: "other" });
    clock.mockImplementation(() => died);
    for (let i = 0; i < 3; i++) await f.dies("create", { ...task, runId: `run_${i}` });
    const again = { ...task, runId: "run_0", attempt: 2 };
    const refused = await f
      .server(prepare)
      .prepare(again)
      .catch((error) => error);
    expect(refused).toBeInstanceOf(Unstarted);
    const until: number = refused.until;
    expect(until).toBe(died + 300_000);

    clock.mockImplementation(() => until + 1_000);
    const change = await f.server(prepare).prepare({ ...again, attempt: 3 });
    expect(change).toEqual(await simulated.prepare(again));
  } finally {
    clock.mockRestore();
    await f.close();
  }
});
