import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { provisionHostedTeam, StoreUnavailable, TenantScopedStore } from "../src/tenant-store.ts";
import { pgUrl, withHosted } from "./tenant-fixture.ts";

const scope = () => ({ tenantId: randomUUID(), teamId: "default" });

it.skipIf(!pgUrl)(
  "queues a busy team without holding the connections other teams need",
  async () => {
    await withHosted(async ({ provision, concurrent }) => {
      const [a, b] = [scope(), scope()];
      for (const s of [a, b]) await provisionHostedTeam(provision, s);
      const store = await TenantScopedStore.open(concurrent, { maxWaitMs: 10_000 });
      const gate = Promise.withResolvers<void>();
      const order: number[] = [];
      // Twice the pool's four connections.
      const burst = Array.from({ length: 8 }, (_, i) =>
        store.transaction(a, async (tx) => {
          if (i === 0) await gate.promise;
          order.push(i);
          await tx.put(
            "checkpoint",
            "count",
            String(Number((await tx.get("checkpoint", "count")) ?? 0) + 1),
          );
        }),
      );
      try {
        await store.transaction(b, (tx) => tx.put("checkpoint", "count", "b"));
        expect(order).toEqual([]);
        expect(concurrent.waitingCount).toBe(0);
      } finally {
        gate.resolve();
      }
      await Promise.all(burst);
      expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
      expect(await store.transaction(a, (tx) => tx.get("checkpoint", "count"))).toBe("8");
    });
  },
  30_000,
);

it.skipIf(!pgUrl)(
  "refuses a transaction that waits too long, and keeps serving the team",
  async () => {
    await withHosted(async ({ provision, concurrent }) => {
      const a = scope();
      await provisionHostedTeam(provision, a);
      const store = await TenantScopedStore.open(concurrent, { maxWaitMs: 50 });
      const gate = Promise.withResolvers<void>();
      const holder = store.transaction(a, () => gate.promise);
      let ran = false;
      const late = store.transaction(a, async () => {
        ran = true;
      });
      await expect(late).rejects.toBeInstanceOf(StoreUnavailable);
      gate.resolve();
      await holder;
      expect(ran).toBe(false);
      expect(await store.transaction(a, async () => "served")).toBe("served");
    });
  },
  30_000,
);

it.skipIf(!pgUrl)(
  "fails only the transaction whose connection the database closed",
  async () => {
    await withHosted(async ({ admin, provision, concurrent }) => {
      const a = scope();
      await provisionHostedTeam(provision, a);
      const store = await TenantScopedStore.open(concurrent);
      const lost = store.transaction(a, async (tx) => {
        await tx.put("checkpoint", "lost", "1");
        await admin.query(
          "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename='sf_app' AND state='idle in transaction' AND datname=current_database()",
        );
        await tx.get("checkpoint", "lost");
      });
      await expect(lost).rejects.toThrow();
      expect(await store.transaction(a, (tx) => tx.get("checkpoint", "lost"))).toBeUndefined();
    });
  },
  30_000,
);
