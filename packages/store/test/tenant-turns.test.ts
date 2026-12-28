import { randomUUID } from "node:crypto";
import pg from "pg";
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
      await expect(lost).rejects.toBeInstanceOf(StoreUnavailable);
      expect(await store.transaction(a, (tx) => tx.get("checkpoint", "lost"))).toBeUndefined();
    });
  },
  30_000,
);

it.skipIf(!pgUrl)(
  "never commits a transaction that carried on after an unanswered statement",
  async () => {
    await withHosted(async ({ admin, provision, concurrent }) => {
      const a = scope();
      await provisionHostedTeam(provision, a);
      const pool = new pg.Pool({ ...concurrent.options, max: 1, query_timeout: 500 });
      const blocker = await admin.connect();
      try {
        const store = await TenantScopedStore.open(pool);
        await blocker.query("BEGIN; LOCK TABLE hosted.sf_event IN ACCESS EXCLUSIVE MODE");
        const refused: unknown[] = [];
        const swallowed = store.transaction(a, async (tx) => {
          await tx.put("checkpoint", "partial", "1");
          await tx.history().catch((error) => refused.push(error));
          await tx.put("checkpoint", "late", "1").catch((error) => refused.push(error));
          return "done";
        });
        await expect(swallowed).rejects.toBeInstanceOf(StoreUnavailable);
        expect(refused).toEqual([expect.any(StoreUnavailable), expect.any(StoreUnavailable)]);
        await blocker.query("ROLLBACK");
        const kept = store.transaction(a, async (tx) => [
          await tx.get("checkpoint", "partial"),
          await tx.get("checkpoint", "late"),
        ]);
        expect(await kept).toEqual([undefined, undefined]);
      } finally {
        blocker.release(true);
        await pool.end();
      }
    });
  },
  30_000,
);

/** A pool of one session that answers each statement as told. */
function scripted(answer: (sql: string) => void) {
  const sent: string[] = [];
  const released: unknown[] = [];
  const client = {
    async query(sql: string) {
      sent.push(sql.split(" ")[0]!);
      answer(sql);
      return { command: sql, rows: [] };
    },
    on() {},
    off() {},
    release: (destroy: unknown) => released.push(destroy),
  };
  return { pool: { connect: async () => client } as unknown as pg.Pool, sent, released };
}
const serverError = (code: string) => Object.assign(Error("refused"), { severity: "ERROR", code });

it("tells an unanswered statement from a refused one and from an unanswered commit", async () => {
  const timeout = Error("Query read timeout");
  const failing = (statement: string, error: Error) =>
    scripted((sql) => {
      if (sql.startsWith(statement)) throw error;
    });

  // Safe to retry. The session may still be running the statement, so it is not used again.
  for (const [statement, error] of [
    ["BEGIN", timeout],
    ["INSERT", timeout],
    ["INSERT", serverError("57P01")],
  ] as const) {
    const { pool, sent, released } = failing(statement, error);
    await expect(provisionHostedTeam(pool, scope())).rejects.toBeInstanceOf(StoreUnavailable);
    expect(sent.at(-1)).toBe(statement);
    expect(released).toEqual([true]);
  }

  // The server's verdict on the statement is the caller's to handle.
  const duplicate = serverError("23505");
  const refused = failing("INSERT", duplicate);
  await expect(provisionHostedTeam(refused.pool, scope())).rejects.toBe(duplicate);
  expect(refused.sent.at(-1)).toBe("ROLLBACK");
  expect(refused.released).toEqual([false]);

  // Even when the ROLLBACK after it is not answered. That session is not used again.
  const stuck = scripted((sql) => {
    if (sql.startsWith("INSERT")) throw duplicate;
    if (sql === "ROLLBACK") throw timeout;
  });
  await expect(provisionHostedTeam(stuck.pool, scope())).rejects.toBe(duplicate);
  expect(stuck.released).toEqual([true]);

  // This may have been stored. A blind retry could do it twice.
  const unknown = failing("COMMIT", timeout);
  await expect(provisionHostedTeam(unknown.pool, scope())).rejects.toBe(timeout);
  expect(unknown.released).toEqual([true]);
});
