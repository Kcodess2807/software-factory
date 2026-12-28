import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createCloudKmsProvider,
  createHostedBlobStore,
  createHttpKmsProvider,
  createLocalKmsProvider,
} from "@agentrail/blobs";
import { verifyJournal } from "@agentrail/core";
import {
  hostedCatalogScope,
  openSqlite,
  provisionHostedTeam,
  type TeamScope,
  TenantScopedStore,
} from "@agentrail/store";
import type { BlobStore } from "@agentrail/workflow";
import pg from "pg";
import { reportError } from "./report.ts";
export const digest = (v: string | Uint8Array) =>
  `sha256:${createHash("sha256").update(v).digest("hex")}`;
const awsCredentials = async () => ({
  accessKeyId: required("AWS_ACCESS_KEY_ID"),
  secretAccessKey: required("AWS_SECRET_ACCESS_KEY"),
  ...(process.env.AWS_SESSION_TOKEN && { sessionToken: process.env.AWS_SESSION_TOKEN }),
});
function required(name: string) {
  const value = process.env[name];
  if (!value) throw Error(`Missing ${name}`);
  return value;
}
export function kmsProvider(dir: string) {
  const e = process.env;
  if (e.HOSTED_AWS_KMS_KEY || e.AWS_KMS_KEY_ID) {
    const version = e.HOSTED_AWS_KMS_KEY ?? required("AWS_KMS_KEY_ID"),
      region = required("AWS_REGION");
    return createHttpKmsProvider({
      region,
      endpoint: `https://kms.${region}.amazonaws.com`,
      credentials: awsCredentials,
      policy: () => [version],
    });
  }
  if (e.HOSTED_GCP_KMS_KEY) {
    const version = e.HOSTED_GCP_KMS_KEY;
    return createCloudKmsProvider({
      accessToken: async () => required("GOOGLE_ACCESS_TOKEN"),
      policy: () => [version],
    });
  }
  let key: Buffer;
  if (e.HOSTED_KMS_MASTER_KEY) {
    const value = e.HOSTED_KMS_MASTER_KEY,
      decoded = Buffer.from(value, /^[a-f0-9]{64}$/i.test(value) ? "hex" : "base64");
    key = decoded.length === 32 ? decoded : createHash("sha256").update(value).digest();
  } else {
    if (e.NODE_ENV === "production") throw Error("Configure a hosted KMS key");
    const path = join(dir, "dev-kms.key");
    try {
      writeFileSync(path, randomBytes(32), { flag: "wx", mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    key = readFileSync(path);
  }
  if (key.length !== 32) throw Error("Invalid master key");
  return createLocalKmsProvider(new Map([["local-v1", key]]));
}
export function workspaceBlobs(dir: string, scope: TeamScope): BlobStore {
  const e = process.env;
  if (e.HOSTED_BLOB_BUCKET || e.BLOB_BUCKET || e.S3_BUCKET) {
    const bucket = e.HOSTED_BLOB_BUCKET ?? e.BLOB_BUCKET ?? required("S3_BUCKET"),
      accountId = e.R2_ACCOUNT_ID,
      region = accountId ? "auto" : required("AWS_REGION");
    const credentials = async () =>
      e.BLOB_ACCESS_KEY_ID
        ? { accessKeyId: e.BLOB_ACCESS_KEY_ID, secretAccessKey: required("BLOB_SECRET_ACCESS_KEY") }
        : awsCredentials();
    return createHostedBlobStore({
      ...scope,
      target: {
        authRef: "platform",
        bucket,
        region,
        endpoint:
          e.BLOB_ENDPOINT ??
          (accountId
            ? `https://${accountId}.r2.cloudflarestorage.com`
            : `https://s3.${region}.amazonaws.com`),
        prefix: "hosted",
        encryption: { mode: "bucket-default" },
      },
      binding: accountId
        ? { provider: "r2", accountId, credentials }
        : { provider: "s3", credentials },
    });
  }
  return {
    async put(content, mediaType) {
      const hash = digest(content);
      await mkdir(dir, { recursive: true });
      const dest = join(dir, hash.slice(7)),
        tmp = `${dest}.${randomUUID()}`;
      await writeFile(
        tmp,
        JSON.stringify({ mediaType, content: Buffer.from(content).toString("base64") }),
        { mode: 0o600 },
      );
      await rename(tmp, dest);
      return hash;
    },
    async get(hash) {
      if (!/^sha256:[a-f0-9]{64}$/.test(hash)) return null;
      try {
        const row = JSON.parse(await readFile(join(dir, hash.slice(7)), "utf8"));
        const content = Buffer.from(row.content, "base64");
        if (digest(content) !== hash) throw Error("Blob integrity error");
        return { content, mediaType: row.mediaType };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
    },
  };
}
export const catalogScope = hostedCatalogScope;
export async function openStorage(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const root = catalogScope;
  const path = (s: TeamScope) => join(dir, "workspaces", s.tenantId, s.teamId);
  const mode = process.env.HOSTED_STORAGE;
  if (mode && mode !== "sqlite" && mode !== "postgres") throw Error("Invalid HOSTED_STORAGE");
  const url =
    mode === "sqlite"
      ? undefined
      : mode === "postgres"
        ? required("HOSTED_DATABASE_URL")
        : (process.env.HOSTED_DATABASE_URL ?? process.env.DATABASE_URL);
  if (url) {
    // Workspace transactions read the account catalog, and every request signs in through it. Its
    // own connection keeps both possible when workspace transactions hold the whole pool. The
    // catalog is one scope, so it never uses more than one, and it never waits for a workspace.
    const pools = [
      { connectionString: url, max: 10 },
      { connectionString: url, max: 1 },
      { connectionString: required("HOSTED_PROVISION_DATABASE_URL") },
    ].map((config) => {
      // A stalled database must fail requests, not hold them and the team's turn forever.
      const pool = new pg.Pool({
        ...config,
        connectionTimeoutMillis: 10_000,
        query_timeout: 10_000,
      });
      // Without a listener, the database closing an idle connection ends the process.
      pool.on("error", (error) => reportError("Hosted database connection lost", error));
      return pool;
    });
    const [pool, catalogPool, admin] = pools as [pg.Pool, pg.Pool, pg.Pool];
    const end = () => Promise.all(pools.map((p) => p.end()));
    try {
      const db = await TenantScopedStore.open(pool);
      const catalog = await TenantScopedStore.open(catalogPool);
      try {
        await provisionHostedTeam(admin, root);
      } catch (err) {
        if ((err as { code?: string }).code !== "23505") throw err;
      }
      return {
        mode: "postgres" as const,
        path,
        blobs: (s: TeamScope) => workspaceBlobs(join(path(s), "blobs"), s),
        catalog: catalog.bind(root, verifyJournal),
        open: async (s: TeamScope) => db.bind(s, verifyJournal),
        provision: (s: TeamScope) => provisionHostedTeam(admin, s),
        close: async () => {
          await end();
        },
      };
    } catch (err) {
      await end();
      throw err;
    }
  }
  const { open } = process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node");
  const workspace = async (s: TeamScope) => {
    mkdirSync(path(s), { recursive: true, mode: 0o700 });
    return openSqlite(open, join(path(s), "factory.sqlite"));
  };
  return {
    mode: "sqlite" as const,
    path,
    blobs: (s: TeamScope) => workspaceBlobs(join(path(s), "blobs"), s),
    catalog: await openSqlite(open, join(dir, "catalog.sqlite"), { hostedCatalog: true }),
    open: workspace,
    provision: async (s: TeamScope) => {
      await (await workspace(s)).close();
    },
    close: async () => {},
  };
}
