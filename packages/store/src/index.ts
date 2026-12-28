export {
  type CredentialKind,
  credentialDigest,
  PreScopeLookup,
  type ScopeHit,
} from "./pre-scope.ts";
export { verifyRlsCatalog } from "./tenant-catalog.ts";
export type { TenantTransaction } from "./tenant-postgres.ts";
export {
  createHostedRole,
  hostedCatalogScope,
  hostedRoleDdl,
  hostedRoles,
  hostedSchemaDdl,
  hostedSessionIndexDdl,
  sideStateTables,
} from "./tenant-schema.ts";
export {
  deriveTeamLockKey,
  provisionHostedTeam,
  StoreUnavailable,
  type TeamScope,
  TenantScopedStore,
} from "./tenant-store.ts";

import type { EventEnvelope } from "@agentrail/contracts";
import { Kysely, PostgresDialect, type SqliteDatabase, SqliteDialect, sql } from "kysely";
import pg from "pg";
import { activate, lock, migrate, schemaVersion, type Tables } from "./migrate.ts";
import type { EventStore, Queue, StoreTransaction } from "./types.ts";

export { type JournalEntry, journal } from "./journal.ts";
export { PHASE1_SCHEMA } from "./migrate.ts";
export type * from "./types.ts";

function envelope(row: { body: string }): EventEnvelope {
  return JSON.parse(row.body);
}

const nextOrdinal = sql<number>`(select coalesce(max(ordinal), 0) + 1 from sf_queue)`;

/** How many due rows `next` reads at a time while it passes excluded keys over. */
const EXCEPT_PAGE = 1024;

function operations(db: Kysely<Tables>, hostedCatalog: boolean): StoreTransaction {
  async function due(kind: Queue, through: number, limit: number, offset: number) {
    const rows = await db
      .selectFrom("sf_queue")
      .select(["kind", "key", "due", "body"])
      .where("kind", "=", kind)
      .where("done", "=", 0)
      .where("due", "<=", through)
      .$if(kind === "timer", (query) => query.orderBy("due"))
      .orderBy("ordinal")
      .orderBy("key")
      .limit(limit)
      .offset(offset)
      .execute();
    // Postgres returns `due` (double precision) as a number; so does SQLite.
    return rows.map((row) => ({ ...row, due: Number(row.due) }));
  }
  return {
    async get(bucket, key) {
      const row = await db
        .selectFrom("sf_state")
        .select("value")
        .where("bucket", "=", bucket)
        .where("key", "=", key)
        .executeTakeFirst();
      return row?.value;
    },
    async put(bucket, key, value) {
      await db
        .insertInto("sf_state")
        .values({ bucket, key, value })
        .onConflict((c) => c.columns(["bucket", "key"]).doUpdateSet({ value }))
        .execute();
    },
    async event(id) {
      const row = await db
        .selectFrom("sf_event")
        .select("body")
        .where("id", "=", id)
        .executeTakeFirst();
      return row && envelope(row);
    },
    async latest(node) {
      const row = await db
        .selectFrom("sf_event")
        .select("body")
        .where("node", "=", node)
        .orderBy("seq", "desc")
        .limit(1)
        .executeTakeFirst();
      return row && envelope(row);
    },
    async append(event) {
      await db
        .insertInto("sf_event")
        .values({ node: event.node, seq: event.seq, id: event.id, body: JSON.stringify(event) })
        .execute();
    },
    async historyPage(after, limit) {
      const rows = await db
        .selectFrom("sf_event")
        .select(["position", "body"])
        .where("position", ">", after)
        .orderBy("position")
        .limit(limit)
        .execute();
      return rows.map((row) => ({ position: row.position, event: envelope(row) }));
    },
    projectionRows: () =>
      db
        .selectFrom("sf_state")
        .select(["key", "value"])
        .where("bucket", "=", "projection")
        .execute(),
    async removeProjection(key) {
      await db
        .deleteFrom("sf_state")
        .where("bucket", "=", "projection")
        .where("key", "=", key)
        .execute();
    },
    async history() {
      return (await db.selectFrom("sf_event").select("body").orderBy("position").execute()).map(
        envelope,
      );
    },
    async enqueue(row) {
      await db
        .insertInto("sf_queue")
        .values({
          ...row,
          done: 0,
          ordinal: nextOrdinal,
        })
        .execute();
    },
    async next(kind, through, except = []) {
      // Excluded keys are passed over here, a page at a time. Binding them to the query (`key
      // not in (…)`) fails once there are more of them than the database takes parameters.
      const skip = new Set(except);
      for (let offset = 0, size = skip.size === 0 ? 1 : EXCEPT_PAGE; ; offset += size) {
        const rows = await due(kind, through, size, offset);
        const row = rows.find((candidate) => !skip.has(candidate.key));
        if (row || rows.length < size) return row;
      }
    },
    due,
    async deferEffect(key, due) {
      await db
        .updateTable("sf_queue")
        .set({ due, ordinal: nextOrdinal })
        .where("kind", "=", "effect")
        .where("key", "=", key)
        .execute();
    },
    async failTimer(key) {
      await db
        .updateTable("sf_queue")
        .set({ done: 2 })
        .where("kind", "=", "timer")
        .where("key", "=", key)
        .execute();
    },
    async finish(kind, key) {
      const row = await db
        .updateTable("sf_queue")
        .set({ done: 1 })
        .where("kind", "=", kind)
        .where("key", "=", key)
        .where("done", "=", 0)
        .executeTakeFirstOrThrow();
      return row.numUpdatedRows === 1n;
    },
    async pending() {
      const rows = await db
        .selectFrom("sf_queue")
        .select(["kind", "key", "due", "body"])
        .where("done", "=", 0)
        .orderBy("ordinal")
        .orderBy("kind")
        .orderBy("key")
        .execute();
      // Postgres returns `due` (double precision) as a number; so does SQLite.
      return rows.map((row) => ({ ...row, due: Number(row.due) }));
    },
    ...(hostedCatalog && {
      webSessions: async (userId: string, now: number) =>
        (
          await sql<{ key: string; value: string }>`SELECT key,value FROM sf_state
          WHERE bucket='checkpoint' AND key GLOB 'session/*'
          AND json_extract(value,'$.userId')=${userId} AND json_extract(value,'$.until')>${now}`.execute(
            db,
          )
        ).rows,
    }),
    entries: (bucket) =>
      db
        .selectFrom("sf_state")
        .select(["key", "value"])
        .where("bucket", "=", bucket)
        .orderBy("key")
        .execute(),
    schema: () => schemaVersion(db),
    async resetReplica() {
      const role = await db
        .selectFrom("sf_state")
        .select("value")
        .where("bucket", "=", "authority")
        .where("key", "=", "role")
        .executeTakeFirst();
      if (!role || JSON.parse(role.value).role !== "replica")
        throw new Error("only a replica may replay");
      await db.deleteFrom("sf_event").execute();
      await db.deleteFrom("sf_queue").execute();
      await db.deleteFrom("sf_state").where("bucket", "!=", "orphan").execute();
    },
    async activatePromotion() {
      await db.updateTable("sf_version").set({ version: 4 }).where("version", "=", 3).execute();
      if ((await schemaVersion(db)) !== 4) throw new Error("journal schema required");
    },
    activateJournal: () => activate(db),
  };
}

async function initialize(
  db: Kysely<Tables>,
  postgres: boolean,
  readOnly = false,
  hostedCatalog = false,
): Promise<EventStore> {
  try {
    if (!postgres) {
      await sql`pragma locking_mode=exclusive`.execute(db);
      await sql`pragma synchronous=full`.execute(db);
      // On a migrated file no DDL may run. Acquire the file lock now;
      // locking_mode=exclusive retains it after COMMIT until close.
      await sql`begin exclusive`.execute(db);
      await sql`commit`.execute(db);
    }
    await migrate(db, postgres);
    // A read-only store runs no DDL: the index is the writer's to create.
    if (hostedCatalog && !readOnly)
      await sql`CREATE INDEX IF NOT EXISTS sf_web_sessions ON sf_state
        (json_extract(value,'$.userId'),json_extract(value,'$.until'))
        WHERE bucket='checkpoint' AND key GLOB 'session/*'`.execute(db);
    return {
      readOnly,
      ...(!postgres
        ? {
            snapshotSqlite: async (path: string) => {
              await sql`vacuum into ${path}`.execute(db);
            },
          }
        : {}),
      transaction: (work) =>
        db.transaction().execute(async (tx) => {
          await lock(tx, postgres);
          return work(operations(tx, hostedCatalog));
        }),
      close: () => db.destroy(),
    };
  } catch (error) {
    await db.destroy();
    throw error;
  }
}

/** How to open a SQLite file. */
export interface SqliteOpenOptions {
  /**
   * Open the file read-only, without creating it: every write fails with SQLITE_READONLY. The
   * drivers set SQLite's read-only flag; a `file:` URI with `mode=ro` isn't portable (Bun's own
   * SQLite build doesn't parse URI filenames).
   */
  readOnly?: boolean;
}

/** Opens one SQLite file (or ":memory:") and returns the driver's handle. */
export type SqliteOpen = (path: string, options?: SqliteOpenOptions) => SqliteDatabase;

/**
 * Opens a SQLite store with the driver the entry point picked (ADR-0007): `open` from
 * `@agentrail/store/sqlite-bun` under Bun, or from `@agentrail/store/sqlite-node` under Node 24.
 * This package never checks the runtime.
 */
export async function openSqlite(
  open: SqliteOpen,
  path: string,
  options: SqliteOpenOptions & { hostedCatalog?: boolean } = {},
): Promise<EventStore> {
  return initialize(
    new Kysely<Tables>({ dialect: new SqliteDialect({ database: open(path, options) }) }),
    false,
    options.readOnly,
    options.hostedCatalog,
  );
}

export function openPostgres(config: pg.PoolConfig) {
  return initialize(
    new Kysely<Tables>({ dialect: new PostgresDialect({ pool: new pg.Pool(config) }) }),
    true,
  );
}

export type PostgresTarget = pg.PoolConfig;

/** A private restore schema becomes discoverable only when the CLI publishes its directory pointer. */
export async function restoreSchema(config: PostgresTarget, name: string, create = false) {
  if (!/^sf_restore_[a-f0-9]{32}$/.test(name)) throw new Error("invalid private restore schema");
  if (create) {
    const admin = new pg.Client(config);
    await admin.connect();
    try {
      await admin.query(`CREATE SCHEMA "${name}"`);
    } finally {
      await admin.end();
    }
  }
  return openPostgres({ ...config, options: `${config.options ?? ""} -c search_path=${name}` });
}

export async function discardUnpublishedSchema(config: PostgresTarget, name: string) {
  if (!/^sf_restore_[a-f0-9]{32}$/.test(name)) throw new Error("invalid private restore schema");
  const admin = new pg.Client(config);
  await admin.connect();
  try {
    await admin.query(`DROP SCHEMA "${name}" CASCADE`);
  } finally {
    await admin.end();
  }
}
