import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type pg from "pg";
import { verifyRlsCatalog } from "./tenant-catalog.ts";
import { hostedOperations, type TenantQuery, type TenantTransaction } from "./tenant-postgres.ts";
import type { EventStore, StoreTransaction } from "./types.ts";

export type TeamScope = Readonly<{ tenantId: string; teamId: string }>;
export function validatedScope(scope: TeamScope): TeamScope {
  const { tenantId, teamId } = scope;
  if (
    typeof tenantId !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(tenantId) ||
    typeof teamId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(teamId)
  )
    throw new Error("invalid tenant or team");
  return Object.freeze({ tenantId, teamId });
}
export function deriveTeamLockKey(tenantId: string, teamId: string) {
  validatedScope({ tenantId, teamId });
  return createHash("sha256")
    .update(tenantId)
    .update("\0")
    .update(teamId)
    .digest()
    .readBigInt64BE();
}
const setScope = "SELECT set_config('app.tenant_id',$1,true), set_config('app.team_id',$2,true)";

/** The database gave no connection, no turn at the scope's lock, or no answer in time. The
 * transaction was never committed: retry. An unanswered COMMIT is not one of these, since it may
 * have succeeded. */
export class StoreUnavailable extends Error {}

/** A client timeout or a lost connection, where any other error is the server's verdict on the
 * statement. Only the server sets a severity; its classes 08 and 57P end the session. */
function unanswered(error: unknown) {
  const { severity, code } = error as { severity?: string; code?: string };
  return !severity || /^(08|57P)/.test(code ?? "");
}

/** Runs one transaction per scope at a time. The scope's advisory lock allows no more anyway, but
 * a transaction waiting there holds a pooled connection: a burst on one team would take the whole
 * pool, and starve every other team, while it queued for its own lock. Here it holds nothing. */
function scopeTurns(maxWaitMs: number) {
  const busy = new Map<string, (() => void)[]>();
  function take(key: string) {
    const waiting = busy.get(key);
    if (!waiting) {
      busy.set(key, []);
      return;
    }
    return new Promise<void>((resolve, reject) => {
      const start = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(start), 1);
        reject(new StoreUnavailable("timed out waiting for the team's store"));
      }, maxWaitMs);
      waiting.push(start);
    });
  }
  return async <T>(scope: TeamScope, work: () => Promise<T>) => {
    const key = deriveTeamLockKey(scope.tenantId, scope.teamId).toString();
    await take(key);
    try {
      return await work();
    } finally {
      const next = busy.get(key)?.shift();
      if (next) next();
      else busy.delete(key);
    }
  };
}

/** The caller owns a dedicated pool (sf_app for transactions or sf_provision for provisioning).
 * A broken COMMIT or ROLLBACK must never return a session of uncertain state to that pool. */
async function inScope<T>(
  pool: pg.Pool,
  scope: TeamScope,
  work: (query: TenantQuery) => Promise<T>,
) {
  const { tenantId, teamId } = validatedScope(scope);
  const key = deriveTeamLockKey(tenantId, teamId).toString();
  const client = await pool.connect().catch((cause) => {
    throw new StoreUnavailable("no database connection", { cause });
  });
  // A lost connection fails the query in progress or the next one. Its event has no other
  // listener while the client is checked out, and unheard it would end the process.
  const lost = () => {};
  client.on("error", lost);
  let reusable = false;
  let active = true;
  // The client gives up on an unanswered statement, but the server may still run it. Whatever
  // `work` makes of the error, nothing more may run, and the transaction must not commit.
  let unavailable: StoreUnavailable | undefined;
  const query: TenantQuery = async (sql, args) => {
    if (unavailable) throw unavailable;
    try {
      return await client.query(sql, args);
    } catch (error) {
      if (!unanswered(error)) throw error;
      unavailable = new StoreUnavailable("the database did not answer", { cause: error });
      throw unavailable;
    }
  };
  try {
    let result: T;
    try {
      await query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await query(setScope, [tenantId, teamId]);
      await query("SELECT pg_advisory_xact_lock($1::bigint)", [key]);
      result = await work(async (sql, args) => {
        if (!active) throw new Error("transaction has ended");
        return query(sql, args);
      });
      if (unavailable) throw unavailable;
    } catch (error) {
      active = false;
      // Closing the session rolls it back too, without waiting behind the unanswered statement.
      if (unavailable) throw unavailable;
      // COMMIT was never sent, so a failed ROLLBACK changes nothing: report what `work` did.
      reusable = await client.query("ROLLBACK").then(
        () => true,
        () => false,
      );
      throw error;
    }
    active = false;
    if ((await client.query("COMMIT")).command !== "COMMIT")
      throw new Error("transaction was aborted");
    reusable = true;
    return result;
  } finally {
    active = false;
    client.off("error", lost);
    client.release(!reusable);
  }
}

/** Birth an empty history with the canonical zero baseline. The engine journals its start
 * on initialization. The foreign keys forbid pre-existing history, and a second birth fails. */
export const provisionHostedTeam = (pool: pg.Pool, scope: TeamScope) =>
  inScope(pool, scope, async (query) => {
    await query("INSERT INTO hosted.team_versions(version) VALUES (4)");
  });

export class TenantScopedStore {
  readonly #pool: pg.Pool;
  readonly #inTurn: ReturnType<typeof scopeTurns>;
  private constructor(pool: pg.Pool, maxWaitMs: number) {
    this.#pool = pool;
    this.#inTurn = scopeTurns(maxWaitMs);
  }
  static async open(pool: pg.Pool, { maxWaitMs = 15_000 } = {}) {
    await verifyRlsCatalog(pool);
    return new TenantScopedStore(pool, maxWaitMs);
  }
  /** Never start one inside another transaction of the same scope. Nesting a different scope is
   * safe only through a store on another pool: this one may have no connection left to give. */
  async transaction<T>(scope: TeamScope, work: (tx: TenantTransaction) => Promise<T>) {
    return this.#inTurn(validatedScope(scope), () =>
      inScope(this.#pool, scope, async (query) => {
        const tx = hostedOperations(query);
        await tx.schema?.();
        return work(tx);
      }),
    );
  }
  /** Engine-facing view. The hosted service retains ownership of the shared pool. */
  bind(
    scope: TeamScope,
    verifyJournal: (tx: StoreTransaction) => Promise<{ baseline: unknown }>,
  ): EventStore {
    const bound = validatedScope(scope);
    return {
      transaction: (work) =>
        this.transaction(bound, async (tx) => {
          let published: { baseline: unknown } | undefined;
          // Core owns commit decoding and lineage verification. Check its first coordinator
          // publication inside the writing transaction, so an invalid baseline rolls back.
          const result = await work({
            ...tx,
            async put(bucket, key, value) {
              if (bucket === "authority" && key === "role") {
                const role = JSON.parse(value);
                if (role.role === "coordinator" && !(await tx.get(bucket, key))) published = role;
              }
              await tx.put(bucket, key, value);
            },
          });
          if (
            published &&
            !isDeepStrictEqual((await verifyJournal(tx)).baseline, published.baseline)
          )
            throw new Error("hosted journal baseline mismatch");
          return result;
        }),
      async close() {},
    };
  }
}
