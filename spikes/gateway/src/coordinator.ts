/**
 * The coordinator stand-in. In the real system the coordinator owns runs: it
 * mints a run token when a run starts and tells the broker when the run ends.
 * Here that is a small library, used by the tests and by
 * `scripts/mint-run-token.ts`. It signs with a key generated at runtime by
 * `setup.ts` and published by `jwks-server.ts`.
 */
import { readFile } from "node:fs/promises";
import {
  type AdminCommand,
  type AllowedServer,
  importSigningKey,
  type MintedRunToken,
  type MintRunTokenInput,
  mintRunToken,
  requiredConnections,
  type SigningKey,
  signAdminCommand,
} from "@agentrail/broker";
import type { JWK } from "jose";
import {
  BROKER_ISSUER,
  GATEWAY_AUDIENCE,
  HOST,
  KEY_FILES,
  RUN_ISSUER,
  TEAM,
  TRACKER_RESOURCE,
  WIKI_RESOURCE,
} from "./config.ts";

/**
 * Task profiles (plan §5.7), reduced to what the gateway and broker need: for
 * each MCP server, the tools the agent gets and the most scope it may use.
 */
export const PROFILES = {
  /** Read issues. Nothing else, and nothing on the wiki. */
  "triage-readonly": {
    tracker: { resource: TRACKER_RESOURCE, tools: ["read_issue"], scopes: ["issues:read"] },
  },
  /** Read and comment on issues, and search the wiki. */
  "bugfix-small": {
    tracker: {
      resource: TRACKER_RESOURCE,
      tools: ["read_issue", "comment_issue"],
      scopes: ["issues:read", "issues:write"],
    },
    wiki: { resource: WIKI_RESOURCE, tools: ["search_pages"], scopes: ["pages:read"] },
  },
  /** A destructive profile. In the real system this sits behind a human approval. */
  "repo-admin": {
    tracker: {
      resource: TRACKER_RESOURCE,
      tools: ["read_issue", "delete_repo"],
      scopes: ["issues:read", "repo:admin"],
    },
  },
} as const satisfies Record<string, Record<string, AllowedServer>>;

export type ProfileName = keyof typeof PROFILES;

export async function loadCoordinatorKey(): Promise<SigningKey> {
  const jwk = JSON.parse(await readFile(KEY_FILES.coordinatorPrivateJwk, "utf8")) as JWK;
  return importSigningKey(jwk);
}

export interface RunOptions extends Partial<MintRunTokenInput> {
  readonly profile?: ProfileName | string;
}

let counter = 0;

/** Mints a run token. Does not start the run: the broker will not honour it yet. */
export function mintRun(key: SigningKey, options: RunOptions = {}): Promise<MintedRunToken> {
  const profile = options.profile ?? "triage-readonly";
  const stageAccess =
    options.stageAccess ??
    (profile === "bugfix-small" || profile === "repo-admin" ? "workspace_write" : "read_only");
  counter += 1;
  return mintRunToken(key, {
    issuer: RUN_ISSUER,
    audience: GATEWAY_AUDIENCE,
    runId: `r_${Date.now().toString(36)}_${counter}_${crypto.randomUUID().slice(0, 8)}`,
    team: TEAM,
    allowed: PROFILES[profile as ProfileName] ?? {},
    ttlSeconds: 300,
    // The spike models a single attempt on the mock repository for each profile.
    stageId: options.lease?.stageId ?? profile,
    attempt: options.lease?.attempt ?? 1,
    repo: options.lease?.repo ?? `${TEAM}/web`,
    ...options,
    profile,
    stageAccess,
  });
}

async function send(
  key: SigningKey,
  command: AdminCommand,
  broker: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const token = await signAdminCommand(key, {
    issuer: RUN_ISSUER,
    brokerIssuer: BROKER_ISSUER,
    command,
  });
  const response = await fetch(`${broker}/admin/commands`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** Tells the broker a run has started. Until then its token is refused. */
export function registerRun(key: SigningKey, run: MintedRunToken, broker: string = HOST.broker) {
  const { claims } = run;
  return send(
    key,
    {
      cmd: "run.start",
      run: {
        id: claims.run_id,
        jti: claims.jti,
        exp: claims.exp,
        actor: claims.act.sub,
        // Register only the signed grants, including any read-only narrowing.
        resources: requiredConnections(claims.allowed),
      },
    },
    broker,
  );
}

/** Mints a token and starts the run. */
export async function startRun(key: SigningKey, options: RunOptions = {}): Promise<MintedRunToken> {
  const run = await mintRun(key, options);
  const result = await registerRun(key, run);
  if (result.status !== 200) {
    throw new Error(`broker refused to start the run: ${JSON.stringify(result.body)}`);
  }
  return run;
}

/** Tells the broker a run is over. Its token is dead from the next request on. */
export function endRun(key: SigningKey, runId: string, broker: string = HOST.broker) {
  return send(key, { cmd: "run.end", run: { id: runId } }, broker);
}
