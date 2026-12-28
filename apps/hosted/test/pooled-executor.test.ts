import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noCapabilities, type Sandbox, type SandboxRef } from "@agentrail/sandbox";
import type { CloudClient } from "@agentrail/sandbox/hosted-pool";
import { expect, it } from "vitest";
import { type PoolDriver, pooledExecutor, simulatedExecutor, type Task } from "../src/executor.ts";
import { openStorage } from "../src/storage.ts";

it("runs an agent again after servers died with theirs at work, and stops those", async () => {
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
  const simulated = simulatedExecutor();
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
  const server = (prepare: PoolDriver["prepare"]) =>
    pooledExecutor("e2b", storage.catalog, task, { ...simulated, prepare }, async () => client);
  try {
    // One more than the pool's quota of sandboxes at once.
    for (let attempt = 1; attempt <= 5; attempt++) {
      const working = Promise.withResolvers<void>();
      const died = server(() => {
        working.resolve();
        return new Promise(() => {});
      });
      await Promise.race([died.prepare({ ...task, attempt }), working.promise]);
      expect(boxes.size).toBe(1);
    }
    const change = await server((t) => simulated.prepare(t)).prepare({ ...task, attempt: 6 });
    expect(change).toEqual(await simulated.prepare(task));
    expect(boxes.size).toBe(0);
  } finally {
    await storage.catalog.close();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
