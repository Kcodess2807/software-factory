import { randomUUID } from "node:crypto";
import { createHostedRole, hostedRoles, hostedSchemaDdl } from "@agentrail/store";
import pg from "pg";

export const pgUrl = process.env.SF_TEST_POSTGRES_URL;
if (!pgUrl)
  console.warn("[hosted tests] Postgres tests SKIPPED: set SF_TEST_POSTGRES_URL to run them");

const settings = ["HOSTED_STORAGE", "HOSTED_DATABASE_URL", "HOSTED_PROVISION_DATABASE_URL"];

/** Runs `work` with the hosted app configured for a fresh database, as production runs it: the
 * restricted roles and forced row-level security, never the owner connection. */
export async function withHostedPostgres<T>(work: () => Promise<T>) {
  if (!pgUrl) throw new Error("test Postgres URL required");
  const root = new pg.Client({ connectionString: pgUrl });
  await root.connect();
  const db = `sf_hosted_${randomUUID().replaceAll("-", "")}`;
  const password = `test-token-${randomUUID()}`;
  const created: string[] = [];
  const saved = settings.map((name) => [name, process.env[name]] as const);
  const target = (role?: (typeof hostedRoles)[number]) => {
    const url = new URL(pgUrl);
    url.pathname = `/${db}`;
    if (role) url.username = role;
    if (role && created.includes(role)) url.password = password;
    return url.toString();
  };
  let installed = false;
  try {
    // Cluster roles are shared with the store's fixtures, which take the same lock.
    await root.query("SELECT pg_advisory_lock(170206,30)");
    for (const role of hostedRoles) {
      if ((await root.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [role])).rowCount) continue;
      await root.query(`${createHostedRole(role)} PASSWORD '${password}'`);
      created.push(role);
    }
    await root.query(`CREATE DATABASE ${db}`);
    installed = true;
    const owner = new pg.Client({ connectionString: target() });
    await owner.connect();
    try {
      await owner.query(hostedSchemaDdl);
    } finally {
      await owner.end();
    }
    process.env.HOSTED_STORAGE = "postgres";
    process.env.HOSTED_DATABASE_URL = target("sf_app");
    process.env.HOSTED_PROVISION_DATABASE_URL = target("sf_provision");
    return await work();
  } finally {
    for (const [name, value] of saved)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    try {
      // FORCE: a test that failed on a wedged server still leaves its sessions open.
      if (installed) await root.query(`DROP DATABASE ${db} WITH (FORCE)`);
      for (const role of created) await root.query(`DROP ROLE ${role}`);
    } finally {
      await root.end();
    }
  }
}
