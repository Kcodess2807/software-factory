import {
  type AllowedServer,
  type AuditEvent,
  type Broker,
  CLIENT_ASSERTION_TYPE,
  createBroker,
  createMemoryVault,
  type GrantVault,
  generateSigningKey,
  keyResolver,
  type MintedRunToken,
  type MintRunTokenInput,
  mintRunToken,
  publicJwks,
  requiredConnections,
  type SigningKey,
  secret,
  signAdminCommand,
  signClientAssertion,
  TOKEN_EXCHANGE_GRANT,
} from "../src/index.ts";
import {
  createSimulatedAuthorizationServer,
  type SimulatedAuthorizationServer,
} from "../src/testing/index.ts";

export const COORDINATOR = "https://coordinator.test";
export const BROKER = "https://broker.test";
export const GATEWAY_AUDIENCE = "https://gateway.test/mcp";
export const UPSTREAM_AS = "https://as.upstream.test";
export const TRACKER = "https://tracker.upstream.test/mcp";
export const WIKI = "https://wiki.upstream.test/mcp";
export const GATEWAY_CLIENT = "gateway";
export const BROKER_CLIENT = "factory-broker";
export const BOT = "bot:acme";

export const ACCESS_TOKEN_URN = "urn:ietf:params:oauth:token-type:access_token";

export const WRITE_STAGE = {
  stageAccess: "workspace_write",
  stageId: "implement",
  repo: "team/repo",
  attempt: 1,
} as const;

/** The profile used by most tests: read-only on the tracker, nothing on the wiki. */
export const READ_ONLY: Record<string, AllowedServer> = {
  tracker: { resource: TRACKER, tools: ["read_issue"], scopes: ["issues:read"] },
};

export interface World {
  readonly broker: Broker;
  readonly as: SimulatedAuthorizationServer;
  readonly vault: GrantVault;
  readonly audit: AuditEvent[];
  readonly keys: { coordinator: SigningKey; gateway: SigningKey; broker: SigningKey };
  /** Every request the broker sent upstream, as `METHOD url`. */
  readonly upstreamCalls: string[];
  /** Simulated clock, epoch seconds. */
  now(): number;
  advance(seconds: number): void;
  /** Makes the upstream authorization server unreachable (or reachable again). */
  setUpstreamDown(down: boolean): void;
  /** Replaces the upstream token response, to simulate a misbehaving server. */
  setUpstreamTokenResponse(body: Record<string, unknown> | undefined, status?: number): void;
  mint(overrides?: Partial<MintRunTokenInput>): Promise<MintedRunToken>;
  /** Mints a token and registers its run with the broker. */
  startRun(overrides?: Partial<MintRunTokenInput>): Promise<MintedRunToken>;
  /** Builds a token-exchange form as the gateway would, with a fresh client assertion. */
  form(
    subjectToken: string,
    resource: string | undefined,
    extra?: Record<string, string>,
  ): Promise<URLSearchParams>;
  post(form: URLSearchParams, headers?: Record<string, string>): Promise<Response>;
  exchange(
    subjectToken: string,
    resource?: string,
    extra?: Record<string, string>,
  ): Promise<{ status: number; body: Record<string, unknown> }>;
  admin(token: string): Promise<{ status: number; body: Record<string, unknown> }>;
}

export interface WorldOptions {
  readonly accessTokenTtlSeconds?: number;
  readonly refreshDelayMs?: number;
  /** See SimulatedAuthorizationServerOptions.refreshGate. */
  readonly refreshGate?: () => Promise<void>;
  readonly maxTokenTtlSeconds?: number;
  /** The longest upstream token lifetime the broker accepts. Defaults to the broker's 300 s. */
  readonly maxAccessTokenTtlSeconds?: number;
  /** Connections to make up front. Defaults to the bot on both upstream servers. */
  readonly connections?: readonly { subject: string; resource: string; scopes: string[] }[];
}

export async function createWorld(options: WorldOptions = {}): Promise<World> {
  let clock = 1_800_000_000;
  const now = () => clock;
  const keys = {
    coordinator: await generateSigningKey(),
    gateway: await generateSigningKey(),
    broker: await generateSigningKey(),
  };
  const as = await createSimulatedAuthorizationServer({
    issuer: UPSTREAM_AS,
    clients: [{ clientId: BROKER_CLIENT, keys: keyResolver({ jwks: publicJwks(keys.broker) }) }],
    now,
    ...(options.accessTokenTtlSeconds === undefined
      ? {}
      : { accessTokenTtlSeconds: options.accessTokenTtlSeconds }),
    ...(options.refreshDelayMs === undefined ? {} : { refreshDelayMs: options.refreshDelayMs }),
    ...(options.refreshGate === undefined ? {} : { refreshGate: options.refreshGate }),
  });

  let upstreamDown = false;
  let cannedTokenResponse: Record<string, unknown> | undefined;
  let cannedTokenStatus = 200;
  const upstreamCalls: string[] = [];
  const upstreamFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request =
      input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    upstreamCalls.push(`${request.method} ${request.url}`);
    if (!request.url.startsWith(`${UPSTREAM_AS}/`)) {
      throw new TypeError(`unexpected outbound request to ${request.url}`);
    }
    if (upstreamDown) throw new TypeError("fetch failed");
    if (cannedTokenResponse !== undefined && request.url === `${UPSTREAM_AS}/token`) {
      return new Response(JSON.stringify(cannedTokenResponse), {
        status: cannedTokenStatus,
        headers: { "content-type": "application/json" },
      });
    }
    return as.fetch(request);
  }) as typeof fetch;

  const audit: AuditEvent[] = [];
  const vault = createMemoryVault();
  const broker = createBroker({
    issuer: BROKER,
    runIssuer: COORDINATOR,
    runKeys: keyResolver({ jwks: publicJwks(keys.coordinator) }),
    gateways: [
      {
        clientId: GATEWAY_CLIENT,
        keys: keyResolver({ jwks: publicJwks(keys.gateway) }),
        runTokenAudience: GATEWAY_AUDIENCE,
      },
    ],
    resources: [TRACKER, WIKI].map((resource) => ({
      resource,
      issuer: UPSTREAM_AS,
      tokenEndpoint: `${UPSTREAM_AS}/token`,
      revocationEndpoint: `${UPSTREAM_AS}/revoke`,
      clientId: BROKER_CLIENT,
      ...(options.maxAccessTokenTtlSeconds === undefined
        ? {}
        : { maxAccessTokenTtlSeconds: options.maxAccessTokenTtlSeconds }),
    })),
    clientKey: keys.broker,
    vault,
    fetch: upstreamFetch,
    now,
    audit: (event) => audit.push(event),
    ...(options.maxTokenTtlSeconds === undefined
      ? {}
      : { maxTokenTtlSeconds: options.maxTokenTtlSeconds }),
  });

  const connections = options.connections ?? [
    { subject: BOT, resource: TRACKER, scopes: ["issues:read", "issues:write", "repo:admin"] },
    { subject: BOT, resource: WIKI, scopes: ["pages:read"] },
  ];
  for (const connection of connections) {
    const refreshToken = as.issueGrant({ clientId: BROKER_CLIENT, ...connection });
    await broker.connect(
      { issuer: UPSTREAM_AS, subject: connection.subject, resource: connection.resource },
      { refreshToken: secret(refreshToken), scopes: connection.scopes },
    );
  }

  let runCounter = 0;
  const world: World = {
    broker,
    as,
    vault,
    audit,
    keys,
    upstreamCalls,
    now,
    advance(seconds) {
      clock += seconds;
    },
    setUpstreamDown(down) {
      upstreamDown = down;
    },
    setUpstreamTokenResponse(body, status = 200) {
      cannedTokenResponse = body;
      cannedTokenStatus = status;
    },
    mint(overrides = {}) {
      runCounter += 1;
      return mintRunToken(keys.coordinator, {
        issuer: COORDINATOR,
        audience: GATEWAY_AUDIENCE,
        runId: `r_${runCounter}`,
        team: "acme",
        profile: "triage-readonly",
        allowed: READ_ONLY,
        ttlSeconds: 900,
        now: clock,
        ...overrides,
      });
    },
    async startRun(overrides = {}) {
      const minted = await world.mint(overrides);
      const { claims } = minted;
      const result = await broker.startRun({
        id: claims.run_id,
        jti: claims.jti,
        exp: claims.exp,
        actor: claims.act.sub,
        resources: requiredConnections(claims.allowed),
      });
      if (result.status !== "registered") {
        throw new Error(`run did not start: ${JSON.stringify(result)}`);
      }
      return minted;
    },
    async form(subjectToken, resource, extra = {}) {
      const form = new URLSearchParams({
        grant_type: TOKEN_EXCHANGE_GRANT,
        subject_token: subjectToken,
        subject_token_type: ACCESS_TOKEN_URN,
        requested_token_type: ACCESS_TOKEN_URN,
        client_id: GATEWAY_CLIENT,
        client_assertion_type: CLIENT_ASSERTION_TYPE,
        client_assertion: await signClientAssertion(keys.gateway, {
          clientId: GATEWAY_CLIENT,
          audience: BROKER,
          now: clock,
        }),
      });
      if (resource !== undefined) form.set("resource", resource);
      for (const [name, value] of Object.entries(extra)) form.set(name, value);
      return form;
    },
    post(form, headers = {}) {
      return broker.fetch(
        new Request(`${BROKER}/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
          body: form.toString(),
        }),
      );
    },
    async exchange(subjectToken, resource = TRACKER, extra = {}) {
      const response = await world.post(await world.form(subjectToken, resource, extra));
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    },
    async admin(token) {
      const response = await broker.fetch(
        new Request(`${BROKER}/admin/commands`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        }),
      );
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    },
  };
  return world;
}

/** Signs an admin command as the coordinator. */
export function command(
  world: World,
  cmd: Parameters<typeof signAdminCommand>[1]["command"],
  key: SigningKey = world.keys.coordinator,
): Promise<string> {
  return signAdminCommand(key, {
    issuer: COORDINATOR,
    brokerIssuer: BROKER,
    command: cmd,
    now: world.now(),
  });
}

/** Decodes a JWT payload without verifying it. For assertions only. */
export function payloadOf(jwt: string): Record<string, unknown> {
  const part = jwt.split(".")[1] ?? "";
  return JSON.parse(atob(part.replaceAll("-", "+").replaceAll("_", "/"))) as Record<
    string,
    unknown
  >;
}

/** Re-encodes a JWT with a changed header or payload and the original signature. */
export function tamper(
  jwt: string,
  change: { header?: Record<string, unknown>; payload?: Record<string, unknown> },
): string {
  const [header = "", payload = "", signature = ""] = jwt.split(".");
  const decode = (part: string) =>
    JSON.parse(atob(part.replaceAll("-", "+").replaceAll("_", "/"))) as Record<string, unknown>;
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return [
    encode({ ...decode(header), ...change.header }),
    encode({ ...decode(payload), ...change.payload }),
    signature,
  ].join(".");
}

/**
 * Holds the first refresh open: `entered` resolves once it reaches the
 * authorization server, and it returns only after `release()`. Later
 * refreshes pass straight through.
 */
export function holdFirstRefresh(): {
  gate: () => Promise<void>;
  entered: Promise<void>;
  release: () => void;
} {
  let signalEntered = () => {};
  let release = () => {};
  const entered = new Promise<void>((resolve) => {
    signalEntered = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  return {
    gate: () => {
      if (held) return Promise.resolve();
      held = true;
      signalEntered();
      return released;
    },
    entered,
    release,
  };
}
