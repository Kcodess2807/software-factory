import { authenticateClient, type ClientRecord, type ReplayCache } from "./client-auth.ts";
import type { KeyResolver } from "./keys.ts";
import { leaseScope } from "./lease.ts";
import {
  ACCESS_TOKEN_TYPE,
  JWT_TOKEN_TYPE,
  type OAuthError,
  oauthError,
  parseScope,
  single,
  TOKEN_EXCHANGE_GRANT,
} from "./oauth.ts";
import { err, ok, type Result } from "./result.ts";
import {
  type RunTokenClaims,
  readScope,
  type VerifyRunTokenOptions,
  verifyRunToken,
} from "./run-token.ts";
import type { RunRegistry } from "./runs.ts";
import type { UpstreamResource, UpstreamTokenSource } from "./upstream.ts";

/** A gateway allowed to ask for token exchanges. */
export interface GatewayClient extends ClientRecord {
  /**
   * The audience a run token must carry when this gateway presents it. A run
   * token minted for another gateway is refused even if this one is fooled.
   */
  readonly runTokenAudience: string;
  /** Pin a dedicated gateway to a stage or resolve a shared gateway's registered authority. */
  readonly expected?: VerifyRunTokenOptions["expected"];
}

export interface ExchangeContext {
  /** Epoch seconds. */
  readonly now: () => number;
  /** This broker's issuer identifier, and the `aud` of client assertions. */
  readonly issuer: string;
  readonly tokenEndpoint: string;
  /** The coordinator that signs run tokens. */
  readonly runIssuer: string;
  readonly runKeys: KeyResolver;
  readonly requireLease?: boolean;
  readonly gateways: ReadonlyMap<string, GatewayClient>;
  readonly replay: ReplayCache;
  readonly runs: RunRegistry;
  /** Upstream MCP servers by canonical URI. */
  readonly resources: ReadonlyMap<string, UpstreamResource>;
  readonly tokens: UpstreamTokenSource;
  /** Upper bound on the `expires_in` the broker reports, in seconds. */
  readonly maxTokenTtlSeconds: number;
  readonly audit: (event: AuditEvent) => void;
}

/** One line of the broker's audit trail. Never carries token material. */
export interface AuditEvent {
  readonly at: number;
  readonly event:
    | "exchange.issued"
    | "exchange.denied"
    | "run.started"
    | "run.start_refused"
    | "run.ended"
    | "admin.denied"
    | "connection.stored"
    | "connection.removed";
  readonly client_id?: string;
  readonly run_id?: string;
  readonly actor?: string;
  readonly resource?: string;
  readonly scopes?: readonly string[];
  readonly expires_in?: number;
  readonly error?: string;
  readonly reason?: string;
  readonly detail?: Readonly<Record<string, unknown>>;
}

/** RFC 8693 §2.2.1 successful response. There is deliberately no `refresh_token` field. */
export interface TokenExchangeResponse {
  readonly access_token: string;
  readonly issued_token_type: typeof ACCESS_TOKEN_TYPE;
  readonly token_type: "Bearer";
  readonly expires_in: number;
  readonly scope: string;
}

/**
 * RFC 8693 token exchange: a run token in, a short-lived upstream access token
 * out. Every check here is the broker's own; nothing is taken on trust from the
 * gateway beyond its authenticated identity.
 *
 * Order matters: the caller is authenticated before anything about the request
 * is evaluated, so an unauthenticated caller learns nothing from the errors.
 */
export async function exchangeToken(
  form: URLSearchParams,
  ctx: ExchangeContext,
): Promise<Result<TokenExchangeResponse, OAuthError>> {
  const now = ctx.now();

  // 1. Who is asking? Only a registered gateway, proving possession of its key.
  const client = await authenticateClient(form, {
    clients: ctx.gateways,
    audiences: [ctx.issuer, ctx.tokenEndpoint],
    replay: ctx.replay,
    now,
  });
  if (!client.ok) return deny(ctx, client.error, {});
  const gateway = ctx.gateways.get(client.value.clientId);
  if (gateway === undefined) return deny(ctx, oauthError("invalid_client", "unknown client"), {});
  const who = { client_id: gateway.clientId };

  // 2. Is this a well-formed token-exchange request?
  const params = readParams(form);
  if (!params.ok) return deny(ctx, params.error, who);
  const { subjectToken, resource, requestedScopes } = params.value;

  // 3. Is the subject token a genuine, unexpired run token minted for this gateway?
  const verified = await verifyRunToken(subjectToken, {
    issuer: ctx.runIssuer,
    audience: gateway.runTokenAudience,
    keys: ctx.runKeys,
    ...(gateway.expected && { expected: gateway.expected }),
    now,
  });
  if (!verified.ok) {
    if (verified.error.code === "stage_mismatch")
      return deny(ctx, { ...oauthError("invalid_grant", "stage mismatch"), status: 403 }, who);
    return deny(ctx, oauthError("invalid_grant", `run token ${verified.error.code}`), who);
  }
  const claims = verified.value;
  const run = { ...who, run_id: claims.run_id, actor: claims.act.sub, resource };

  // A supplied target may only narrow the signed identity. Never use form data as authority.
  for (const [name, value] of Object.entries({
    run_id: claims.run_id,
    stage_id: claims.stageId,
    attempt: claims.attempt,
    repo: claims.repo,
    lease_id: claims.lease_id,
    stage_access: claims.stageAccess,
  })) {
    const target = single(form, name);
    if (
      !target.ok ||
      (target.value !== undefined && (value === undefined || target.value !== String(value)))
    )
      return deny(ctx, { ...oauthError("invalid_grant", "stage mismatch"), status: 403 }, run);
  }

  // 4. Is the run still alive, and is this one of its tokens?
  if (ctx.requireLease && !claims.lease_id)
    return deny(ctx, oauthError("invalid_grant", "lease required"), run);
  const status = ctx.runs.status(claims.run_id, claims.jti, claims.lease_id, claims.exp);
  if (status !== "active") return deny(ctx, oauthError("invalid_grant", `run ${status}`), run);

  const leaseId = claims.lease_id;
  const deadline = () =>
    leaseId === undefined ? Infinity : ctx.runs.leaseDeadline(claims.run_id, leaseId);
  if (deadline() <= ctx.now()) return deny(ctx, oauthError("invalid_grant", "lease expired"), run);

  // 5. May this run reach this upstream server at all?
  const allowed = Object.values(claims.allowed).find((server) => server.resource === resource);
  const upstream = ctx.resources.get(resource);
  if (allowed === undefined) {
    return deny(ctx, oauthError("invalid_target", "resource not in the run's allowed set"), run);
  }
  if (upstream === undefined) {
    return deny(ctx, oauthError("invalid_target", "resource not configured in the broker"), run);
  }

  // 6. Scope can only be narrowed below the run's maximum, never widened.
  const scopes = requestedScopes ?? [...allowed.scopes];
  if (claims.stageAccess === "read_only" && (!scopes.length || !scopes.every(readScope)))
    return deny(ctx, { ...oauthError("invalid_scope", "read-only stage"), status: 403 }, run);
  const excess = scopes.filter((scope) => !allowed.scopes.includes(scope));
  if (excess.length > 0) {
    return deny(ctx, oauthError("invalid_scope", `scope beyond the run's maximum`), run);
  }

  // 7. Get the upstream token. The refresh token never leaves the token source.
  const token = await ctx.tokens.get({
    runId: leaseId === undefined ? claims.run_id : leaseScope(claims.run_id, leaseId),
    resource: upstream,
    subject: allowed.subject ?? claims.act.sub,
    scopes,
  });
  if (!token.ok) {
    // `detail` is the token source's own wording, never text from the provider.
    const { code, detail } = token.error;
    const mapped =
      code === "needs_connection" || code === "grant_rejected"
        ? oauthError("invalid_target", `upstream ${code}`)
        : code === "scope_rejected"
          ? oauthError("invalid_scope", `upstream ${code}`)
          : code === "run_ended"
            ? oauthError("invalid_grant", "run ended during exchange")
            : oauthError("temporarily_unavailable", `upstream ${code}: ${detail}`);
    return deny(ctx, mapped, run);
  }

  if (
    token.value.scopes.some((scope) => !scopes.includes(scope)) ||
    (claims.stageAccess === "read_only" && !token.value.scopes.length)
  )
    return deny(
      ctx,
      { ...oauthError("invalid_scope", "unexpected upstream scope"), status: 403 },
      run,
    );

  // 8. The run may have ended while the upstream call was in flight.
  if (ctx.runs.status(claims.run_id, claims.jti, claims.lease_id, claims.exp) !== "active") {
    return deny(ctx, oauthError("invalid_grant", "run ended during exchange"), run);
  }

  // 9. Never report a lifetime beyond the run's own, the upstream's, or the cap.
  const expiresIn = Math.min(
    token.value.expiresAt - ctx.now(),
    claims.exp - ctx.now(),
    deadline() - ctx.now(),
    ctx.maxTokenTtlSeconds,
  );
  if (expiresIn <= 0) return deny(ctx, oauthError("invalid_grant", "no lifetime left"), run);

  ctx.audit({
    at: ctx.now(),
    event: "exchange.issued",
    ...run,
    scopes: token.value.scopes,
    expires_in: expiresIn,
  });
  return ok({
    access_token: token.value.accessToken.expose(),
    issued_token_type: ACCESS_TOKEN_TYPE,
    token_type: "Bearer",
    expires_in: expiresIn,
    scope: token.value.scopes.join(" "),
  });
}

function deny(
  ctx: ExchangeContext,
  error: OAuthError,
  context: Partial<AuditEvent>,
): Result<never, OAuthError> {
  ctx.audit({
    at: ctx.now(),
    event: "exchange.denied",
    ...context,
    error: error.error,
    reason: error.reason,
  });
  return err(error);
}

interface ExchangeParams {
  readonly subjectToken: string;
  readonly resource: string;
  readonly requestedScopes: string[] | undefined;
}

function readParams(form: URLSearchParams): Result<ExchangeParams, OAuthError> {
  const names = [
    "grant_type",
    "subject_token",
    "subject_token_type",
    "requested_token_type",
    "scope",
    "actor_token",
    "actor_token_type",
  ] as const;
  const values: Partial<Record<(typeof names)[number], string>> = {};
  for (const name of names) {
    const value = single(form, name);
    if (!value.ok) return err(oauthError("invalid_request", `repeated parameter ${name}`));
    if (value.value !== undefined) values[name] = value.value;
  }
  if (values.grant_type !== TOKEN_EXCHANGE_GRANT) {
    return err(oauthError("unsupported_grant_type", "grant_type is not token-exchange"));
  }
  if (values.subject_token === undefined || values.subject_token === "") {
    return err(oauthError("invalid_request", "missing subject_token"));
  }
  if (
    values.subject_token_type !== ACCESS_TOKEN_TYPE &&
    values.subject_token_type !== JWT_TOKEN_TYPE
  ) {
    return err(oauthError("invalid_request", "unsupported subject_token_type"));
  }
  if (
    values.requested_token_type !== undefined &&
    values.requested_token_type !== ACCESS_TOKEN_TYPE
  ) {
    return err(oauthError("invalid_request", "unsupported requested_token_type"));
  }
  // Delegation chains are not supported: the actor is fixed by the run token's `act`.
  if (values.actor_token !== undefined || values.actor_token_type !== undefined) {
    return err(oauthError("invalid_request", "actor_token is not supported"));
  }
  // Exactly one target, named by `resource` (RFC 8707). One token, one audience.
  const resources = form.getAll("resource");
  if (form.has("audience")) {
    return err(oauthError("invalid_target", "audience is not supported; use resource"));
  }
  const [resource] = resources;
  if (resources.length !== 1 || resource === undefined || resource === "") {
    return err(oauthError("invalid_target", "exactly one resource is required"));
  }
  let requestedScopes: string[] | undefined;
  if (values.scope !== undefined) {
    requestedScopes = parseScope(values.scope);
    if (requestedScopes === undefined) {
      return err(oauthError("invalid_scope", "malformed scope"));
    }
  }
  return ok({ subjectToken: values.subject_token, resource, requestedScopes });
}

export type { RunTokenClaims };
