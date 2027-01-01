import { errors, type JWTPayload, jwtVerify, SignJWT } from "jose";
import { type KeyResolver, SIGNING_ALG, type SigningKey } from "./keys.ts";
import { type BrokerLease, leaseCap, type StageBinding, validLeaseId } from "./lease.ts";
import { err, ok, type Result } from "./result.ts";

/**
 * The run token (architecture plan §5.6): a factory-signed JWT that names one
 * run and carries everything the gateway and the broker need to decide what
 * that run may do. It is the only credential an agent's traffic ever carries,
 * and it is useless anywhere but the gateway it was minted for.
 */
export interface RunTokenClaims extends Partial<Omit<StageBinding, "runId">> {
  readonly stageAccess: StageBinding["stageAccess"];
  readonly iss: string;
  /** `run:<run id>` */
  readonly sub: string;
  /** Exactly one audience: the MCP gateway. Never an upstream server. */
  readonly aud: string;
  readonly exp: number;
  readonly iat: number;
  readonly nbf: number;
  readonly jti: string;
  readonly run_id: string;
  readonly lease_id?: BrokerLease["id"];
  readonly team: string;
  /** The TaskProfile that picked the tool list (§5.7). */
  readonly profile: string;
  /** RFC 8693 §4.1 actor: the bot the run acts as. */
  readonly act: { readonly sub: string };
  /** The person the run works for, when a person asked for the work. */
  readonly obo?: string;
  /** Gateway target name -> what the run may do there. Anything absent is denied. */
  readonly allowed: Readonly<Record<string, AllowedServer>>;
}

export interface AllowedServer {
  /** The upstream MCP server's canonical URI (RFC 8707 resource indicator). */
  readonly resource: string;
  /** Tool names the agent may see and call. */
  readonly tools: readonly string[];
  /** The most scope the broker may request upstream for this run. */
  readonly scopes: readonly string[];
  /** The grant to use for this resource. Absent means the run's actor. */
  readonly subject?: string;
}

export const RUN_TOKEN_TYP = "run+jwt";

/**
 * Target names become CEL map keys and gateway target names. agentgateway joins
 * target and tool with `_` when it multiplexes, so `_` is not allowed here.
 */
const SERVER_NAME = /^[a-z][a-z0-9-]{0,62}$/;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export interface MintRunTokenInput extends Partial<StageBinding> {
  readonly issuer: string;
  readonly audience: string;
  readonly runId: string;
  readonly lease?: BrokerLease;
  readonly team: string;
  readonly profile: string;
  /** Defaults to `bot:<team>`. */
  readonly actor?: string;
  readonly onBehalfOf?: string;
  readonly allowed: Readonly<Record<string, AllowedServer>>;
  /** Lifetime in seconds: the run's budget. */
  readonly ttlSeconds: number;
  /** Epoch seconds. Defaults to the wall clock. */
  readonly now?: number;
  readonly jti?: string;
}

export interface MintedRunToken {
  readonly token: string;
  readonly claims: RunTokenClaims;
}

/** Mints a run token. Throws on input the coordinator should never produce. */
export async function mintRunToken(
  key: SigningKey,
  input: MintRunTokenInput,
): Promise<MintedRunToken> {
  const now = input.now ?? Math.floor(Date.now() / 1000);
  if (input.lease && (input.lease.startedAt > now || input.lease.expiresAt <= now))
    throw new TypeError("lease is not active");
  const exp = Math.min(now + input.ttlSeconds, input.lease ? leaseCap(input.lease) : Infinity);
  const { lease } = input;
  for (const field of ["runId", "stageId", "attempt", "repo", "stageAccess"] as const) {
    if (lease?.[field] !== undefined && input[field] !== undefined && lease[field] !== input[field])
      throw new TypeError("stage binding differs from lease");
  }
  const stageId = input.stageId ?? lease?.stageId;
  const repo = input.repo ?? lease?.repo;
  const attempt = input.attempt ?? lease?.attempt;
  const stageAccess = input.stageAccess ?? lease?.stageAccess ?? "read_only";
  const claims: RunTokenClaims = {
    iss: input.issuer,
    sub: `run:${input.runId}`,
    aud: input.audience,
    iat: now,
    nbf: now,
    exp,
    ...(input.lease && { lease_id: input.lease.id }),
    jti: input.jti ?? crypto.randomUUID(),
    run_id: input.runId,
    // A run without stage metadata (e.g. a connection probe) never acquires write access.
    stageAccess,
    ...(stageId !== undefined && { stageId }),
    ...(attempt !== undefined && { attempt }),
    ...(repo !== undefined && { repo }),
    team: input.team,
    profile: input.profile,
    act: { sub: input.actor ?? `bot:${input.team}` },
    ...(input.onBehalfOf === undefined ? {} : { obo: input.onBehalfOf }),
    allowed: stageAccess === "read_only" ? readOnlyGrants(input.allowed) : input.allowed,
  };
  const problem = claimsProblem(claims);
  if (problem !== undefined) throw new TypeError(`refusing to mint a run token: ${problem}`);
  const token = await new SignJWT(claims as unknown as JWTPayload)
    .setProtectedHeader({ alg: SIGNING_ALG, kid: key.kid, typ: RUN_TOKEN_TYP })
    .sign(key.privateKey);
  return { token, claims };
}

export type RunTokenErrorCode =
  | "malformed"
  | "bad_signature"
  | "wrong_issuer"
  | "wrong_audience"
  | "expired"
  | "not_yet_valid"
  | "stage_mismatch"
  | "bad_claims";

export interface RunTokenError {
  readonly code: RunTokenErrorCode;
  readonly detail: string;
}

/** Coordinator snapshot for a token on a shared gateway. Probes lack a repository. */
export type RegisteredLease = BrokerLease & Pick<StageBinding, "runId" | "stageAccess">;

export interface VerifyRunTokenOptions {
  /** Trusted consumer context, including the access required for this lease (write for push). */
  readonly expected?: StageBinding | ((jti: string) => RegisteredLease | undefined);
  readonly issuer: string;
  readonly audience: string;
  readonly keys: KeyResolver;
  /** Epoch seconds. */
  readonly now: number;
  /** Clock skew allowance in seconds. Defaults to 0: the broker is strict. */
  readonly clockToleranceSeconds?: number;
}

/**
 * Verifies a run token. This is the broker's own check and does not rely on
 * the gateway having validated the token first.
 */
export async function verifyRunToken(
  token: string,
  options: VerifyRunTokenOptions,
): Promise<Result<RunTokenClaims, RunTokenError>> {
  let payload: JWTPayload;
  try {
    const verified = await jwtVerify(token, options.keys, {
      algorithms: [SIGNING_ALG],
      typ: RUN_TOKEN_TYP,
      issuer: options.issuer,
      audience: options.audience,
      currentDate: new Date(options.now * 1000),
      clockTolerance: options.clockToleranceSeconds ?? 0,
      requiredClaims: ["iss", "sub", "aud", "exp", "iat", "nbf", "jti"],
    });
    payload = verified.payload;
  } catch (cause) {
    return err(classify(cause));
  }
  // jose accepts an `aud` array that merely contains ours. A run token valid at
  // two audiences is exactly what audience binding exists to prevent.
  if (typeof payload.aud !== "string") {
    return err({ code: "wrong_audience", detail: "aud must be a single string" });
  }
  const problem = claimsProblem(payload);
  if (problem !== undefined) return err({ code: "bad_claims", detail: problem });
  // Resolve shared-gateway authority only after verifying the signed token identifier.
  const expected =
    typeof options.expected === "function"
      ? options.expected(payload.jti as string)
      : options.expected;
  if (
    options.expected &&
    (!expected ||
      ("id" in expected && expected.id !== payload.lease_id) ||
      expected.runId !== payload.run_id ||
      expected.stageId !== payload.stageId ||
      expected.repo !== payload.repo ||
      expected.attempt !== payload.attempt ||
      expected.stageAccess !== payload.stageAccess)
  )
    return err({ code: "stage_mismatch", detail: "run token does not match the stage lease" });
  return ok(payload as unknown as RunTokenClaims);
}

function classify(cause: unknown): RunTokenError {
  if (cause instanceof errors.JWTExpired) return { code: "expired", detail: "exp is in the past" };
  if (cause instanceof errors.JWTClaimValidationFailed) {
    if (cause.claim === "iss") return { code: "wrong_issuer", detail: "unexpected iss" };
    if (cause.claim === "aud") return { code: "wrong_audience", detail: "unexpected aud" };
    if (cause.claim === "nbf") return { code: "not_yet_valid", detail: "nbf is in the future" };
    return { code: "bad_claims", detail: `claim ${cause.claim} failed validation` };
  }
  if (
    cause instanceof errors.JWSSignatureVerificationFailed ||
    cause instanceof errors.JWKSNoMatchingKey ||
    cause instanceof errors.JWKSMultipleMatchingKeys ||
    cause instanceof errors.JOSEAlgNotAllowed
  ) {
    return { code: "bad_signature", detail: cause.code };
  }
  if (cause instanceof errors.JOSEError) return { code: "malformed", detail: cause.code };
  return { code: "malformed", detail: "not a JWT" };
}

/** Unknown OAuth scopes and opaque tools need a write-capable stage. */
export function readScope(scope: string): boolean {
  return !mutatingName(scope) && /^(?:read|[a-z0-9_-]+[.:]read|read:[a-z0-9_-]+)$/.test(scope);
}

function mutatingName(name: string): boolean {
  return /(?:^|[.:_-])(?:write|push|admin|delete|edit|update|create|mutate|post|merge|commit|publish)(?:$|[.:_-])/i.test(
    name,
  );
}

// Mirrored in agent-stage permissions. The cross-package suite checks both decisions.
export function readTool(tool: string): boolean {
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(tool)) return false;
  const words = tool
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[._-]/);
  if (
    words.some(
      (word) =>
        !word ||
        /^(write|push|admin|delete|edit|update|create|mutate|post|merge|publish|remove|set|add|comment)$/.test(
          word,
        ),
    )
  )
    return false;
  return (
    /^(read|get|list|search|query|find|show|describe|fetch|lookup)$/.test(words[0] ?? "") ||
    words.at(-1) === "read" ||
    /^[a-z0-9]+-search$/i.test(tool)
  );
}

/** Narrow profiles at issuance only. Verification rejects any over-broad signed claim. */
export function readOnlyGrants(allowed: RunTokenClaims["allowed"]): Record<string, AllowedServer> {
  const result: Record<string, AllowedServer> = Object.create(null);
  for (const [name, server] of Object.entries(allowed)) {
    const tools = server.tools.filter(readTool);
    const scopes = server.scopes.filter(readScope);
    // An explicitly empty tool list permits discovery but no tool calls.
    if ((tools.length || !server.tools.length) && scopes.length)
      result[name] = { ...server, tools, scopes };
  }
  if (Object.keys(allowed).length && !Object.keys(result).length)
    throw new TypeError("read-only stage requires read tools and explicit read scopes");
  return result;
}

/** Returns what is wrong with the claims' shape, or undefined when they are well formed. */
export function claimsProblem(claims: unknown): string | undefined {
  if (!isRecord(claims)) return "claims must be an object";
  for (const name of ["iss", "sub", "aud", "jti", "run_id", "team", "profile"] as const) {
    if (!isNonEmptyString(claims[name])) return `${name} must be a non-empty string`;
  }
  for (const name of ["exp", "iat", "nbf"] as const) {
    if (!Number.isSafeInteger(claims[name])) return `${name} must be an integer`;
  }
  if ((claims.exp as number) <= (claims.nbf as number)) return "exp must be after nbf";
  if (claims.stageAccess !== "read_only" && claims.stageAccess !== "workspace_write")
    return "invalid stage access";
  if (
    claims.stageId !== undefined &&
    (!isNonEmptyString(claims.stageId) || !RUN_ID.test(claims.stageId))
  )
    return "invalid stage id";
  if (
    claims.stageAccess === "workspace_write" ||
    claims.repo !== undefined ||
    claims.attempt !== undefined
  ) {
    if (
      !claims.stageId ||
      !Number.isSafeInteger(claims.attempt) ||
      (claims.attempt as number) < 1 ||
      !isNonEmptyString(claims.repo) ||
      !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/.test(claims.repo) ||
      claims.repo.split("/").some((part) => part === "." || part === "..")
    )
      return "incomplete stage binding";
  }
  const runId = claims.run_id as string;
  if (claims.lease_id !== undefined && !validLeaseId(claims.lease_id)) return "invalid lease id";
  if (!RUN_ID.test(runId)) return "run_id has unsupported characters";
  if (claims.sub !== `run:${runId}`) return "sub must be run:<run_id>";
  if (!isRecord(claims.act) || !isNonEmptyString(claims.act.sub)) {
    return "act.sub must be a non-empty string";
  }
  if (claims.obo !== undefined && !isNonEmptyString(claims.obo)) {
    return "obo must be a non-empty string";
  }
  if (!isRecord(claims.allowed)) return "allowed must be an object";
  const resources = new Set<string>();
  for (const [name, server] of Object.entries(claims.allowed)) {
    if (!SERVER_NAME.test(name)) return `allowed: bad server name ${JSON.stringify(name)}`;
    if (!isRecord(server)) return `allowed.${name} must be an object`;
    if (!isAbsoluteUri(server.resource)) return `allowed.${name}.resource must be an absolute URI`;
    if (resources.has(server.resource)) return `allowed.${name}.resource is listed twice`;
    resources.add(server.resource);
    if (!isStringArray(server.tools, TOOL_NAME)) return `allowed.${name}.tools is malformed`;
    if (!isStringArray(server.scopes, SCOPE_TOKEN)) return `allowed.${name}.scopes is malformed`;
    if (
      claims.stageAccess === "read_only" &&
      (!server.tools.every(readTool) || !server.scopes.length || !server.scopes.every(readScope))
    )
      return "read-only stage requires read tools and explicit read scopes";
    if (server.subject !== undefined && !isNonEmptyString(server.subject))
      return `allowed.${name}.subject is malformed`;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isStringArray(value: unknown, pattern: RegExp): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string" && pattern.test(item))
  );
}

/** RFC 6749 §3.3: one scope token. */
export function isScopeToken(value: unknown): value is string {
  return typeof value === "string" && SCOPE_TOKEN.test(value);
}

/** RFC 8707 §2: an absolute URI with no fragment. */
export function isAbsoluteUri(value: unknown): value is string {
  if (typeof value !== "string" || value.includes("#")) return false;
  try {
    return new URL(value).href.length > 0;
  } catch {
    return false;
  }
}
