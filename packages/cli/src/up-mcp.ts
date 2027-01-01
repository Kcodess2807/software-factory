import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type AgentStageDeps,
  bindMcpSandbox,
  gatewayMcpServers,
  stageAccess,
} from "@agentrail/agent-stage";
import {
  type AllowedServer,
  type Broker,
  createFileReplayCache,
  createFileRunStore,
  createLeaseBroker,
  createRunRegistry,
  createSigningKeyRing,
  exportPrivateKeyPem,
  type GrantVault,
  generateSigningKey,
  keyResolver,
  mintRunToken,
  publicJwks,
  type RegisteredLease,
  readOnlyGrants,
  readScope,
  readTool,
  requiredConnections,
  type SigningKey,
  serve,
  type UpstreamResource,
} from "@agentrail/broker";
import { type ConnectionHost, connectionHandler } from "@agentrail/broker/connections";
import type { McpGrant, Principal } from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import {
  type GatewayDeployment,
  type GatewayHostPin,
  type GatewayPiiPolicy,
  listGatewayTools,
  RetryableGatewayStartError,
  superviseGateway,
} from "@agentrail/mcp-gateway";
import { allowedOutboundUrl } from "@agentrail/net/outbound";
import { type OutboundTransport, outboundTransport } from "@agentrail/net/outbound-transport";
import { SandboxError, type SandboxSpec } from "@agentrail/sandbox";
import type { ResolveSandboxSecret } from "@agentrail/sandbox/gateway";
import type { McpProbeInput, McpProbeResult } from "@agentrail/server";
import type { LeaseMcpAccess } from "@agentrail/sync";
import {
  type AccessRecord,
  type AgentStageRequest,
  type LeaseAccess,
  type LeaseGrant,
  type PreflightOptions,
  sameFence,
  sameStageInstance,
} from "@agentrail/workflow";
import type { EnterCredentialLane } from "./credential-lane.ts";
import {
  type GatewayLookup,
  type McpGatewayRuntime,
  openMcpDockerRuntime,
  pinGatewayHosts,
} from "./up-mcp-docker.ts";
import { openMcpTlsFront, waitForMcpGateway } from "./up-mcp-http.ts";

const RUN_ISSUER = "https://coordinator.factory.internal";
const BROKER_ISSUER = "https://broker.factory.internal";
const AUDIENCE = "https://gateway.factory.internal";
const CLIENT_ID = "factory-mcp-gateway";
const RUN_JWKS = "/run-jwks.json";
/** How long a connection test's run token and broker lease live. */
const PROBE_TTL_SECONDS = 60;

type Binding = NonNullable<SandboxSpec["secretBindings"]>[number];

export type McpUpstream = UpstreamResource & {
  server: string;
  scopes: readonly string[];
  grant?: "team" | "requester";
  endpoint?: string;
  additionalOrigins?: readonly string[];
};

export type McpWireOptions = {
  pii?: GatewayPiiPolicy;
  stateDir: string;
  team: string;
  /** The team coordinator's stable node ID. For solo mode use the state directory identity. */
  coordinatorId?: string;
  /** The durable authorization-server identity used during onboarding and refresh. */
  clientKey: SigningKey;
  /** The coordinator's durable grant vault and issuance journal. */
  vault: GrantVault;
  /** Deploy the union of the configured profiles' MCP grants. */
  grants: readonly McpGrant[];
  upstreams: readonly McpUpstream[];
  actor?: NonNullable<PreflightOptions["actor"]>;
  /** Resolve the run's requester only if they are a known directory user. Omit in solo mode. */
  requester?(runId: string): Promise<Principal | undefined>;
  connectionsChanged?(): Promise<unknown>;
  onError?(error: Error): void;
  connections?: {
    clientUrl?: string;
    authorize: ConnectionHost["authorize"];
  };
  /** The factory's Client ID Metadata Document, for `connectionHost` (default `connections`'). */
  clientUrl?: string;
  gateway?: McpGatewayRuntime;
  /** DNS lookup for the Docker host pins. Fake gateways can opt in with a synthetic resolver. */
  gatewayLookup?: GatewayLookup;
  /** Names the Docker gateway and its network, without `gateway`. Default `agentrail-mcp`. */
  gatewayPrefix?: string;
  gatewayKey?: SigningKey;
  transport?: OutboundTransport;
  /** Epoch milliseconds, as in the dispatcher. */
  now?: () => number;
};

type McpAttemptRequest = Pick<AgentStageRequest, "runId" | "profile"> &
  Partial<Pick<AgentStageRequest, "stage" | "permissions" | "outputs" | "repo">>;

export type McpAttemptLease = {
  id: string;
  grantedAt: number;
  expiresAt: number;
  cap: number;
};

function unavailable(message: string): Error {
  return new SandboxError("unavailable", message);
}

function deployUpstreams(input: readonly McpUpstream[]) {
  const byName = new Map<string, McpUpstream>();
  const resources = new Set<string>();
  for (const upstream of input) {
    const { server, resource, endpoint, issuer, tokenEndpoint, revocationEndpoint } = upstream;
    if (
      byName.has(server) ||
      resources.has(resource) ||
      ![
        resource,
        endpoint ?? resource,
        issuer,
        tokenEndpoint,
        ...(revocationEndpoint ? [revocationEndpoint] : []),
      ].every((value) => allowedOutboundUrl(new URL(value)))
    )
      throw new TypeError("Invalid or duplicate MCP upstream");
    resources.add(resource);
    byName.set(server, {
      ...upstream,
      scopes: [...upstream.scopes],
      // Until a provider's revocation behavior is known, protect the shared refresh grant.
      revocationCascadesToRefreshToken: upstream.revocationCascadesToRefreshToken ?? true,
    });
  }
  return byName;
}

function deployedGrants(grants: readonly McpGrant[]) {
  const byServer = new Map<string, Set<string>>();
  for (const { server, tools } of grants) {
    const selected = byServer.get(server) ?? new Set<string>();
    for (const tool of tools) selected.add(tool);
    byServer.set(server, selected);
  }
  return byServer;
}

function gatewayTargets(
  selected: ReadonlyMap<string, ReadonlySet<string>>,
  upstreams: ReadonlyMap<string, McpUpstream>,
): Pick<GatewayDeployment, "grants" | "upstreams"> {
  const grants = [...selected].map(([server, tools]) => ({ server, tools: [...tools] }));
  const targets: GatewayDeployment["upstreams"][number][] = [...upstreams.values()];
  if (selected.size === 1) {
    // The pinned gateway requires at least two targets to evaluate conditions.
    // This target has no broker resource and is never allowed in a run token.
    let server = "factory-denied";
    while (upstreams.has(server)) server = `factory-denied-${randomUUID()}`;
    grants.push({ server, tools: ["unavailable"] });
    targets.push({
      server,
      resource: "https://factory-denied.invalid/mcp",
      endpoint: "http://127.0.0.1:1/mcp",
    });
  }
  return { grants, upstreams: targets };
}

/** Coordinator composition. Call before starting the engine and dispatcher. */
export async function wireMcp(options: McpWireOptions) {
  const upstreams = deployUpstreams(options.upstreams);
  const selected = deployedGrants(options.grants);
  if (!selected.size || [...selected.keys()].some((server) => !upstreams.has(server)))
    throw new TypeError("MCP gateway needs configured upstreams for its profile grants");

  const clock = options.now ?? Date.now;
  const now = () => Math.floor(clock() / 1_000);
  const actor = options.actor ?? `bot:${options.team}`;
  const byResource = new Map(
    [...upstreams.values()].map((upstream) => [upstream.resource, upstream]),
  );
  async function requesterSubject(runId: string, resources: readonly string[]) {
    if (!resources.some((resource) => byResource.get(resource)?.grant === "requester"))
      return undefined;
    const requester = await options.requester?.(runId);
    return requester?.kind === "user" ? `user:${requester.id}` : undefined;
  }
  function grantSubject(resource: string, personal: string | undefined) {
    return byResource.get(resource)?.grant === "requester" ? personal : undefined;
  }
  const transport = options.transport ?? outboundTransport;
  const state = join(options.stateDir, "mcp");
  await mkdir(state, { recursive: true, mode: 0o700 });
  const stateId = createHash("sha256")
    .update(await realpath(state))
    .digest("hex");
  const targets = gatewayTargets(selected, upstreams);
  await Promise.all(
    (await readdir(state, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("launch-"))
      .map(({ name }) => rm(join(state, name), { recursive: true, force: true })),
  );
  const temporary = await mkdtemp(join(state, "launch-"));
  const stop = new AbortController();
  let gatewayDown = false;
  let ready = false;
  function checkGateway(signal?: AbortSignal) {
    signal?.throwIfAborted();
    stop.signal.throwIfAborted();
    if (gatewayDown) throw unavailable("MCP gateway stopped");
  }
  let enterLane: EnterCredentialLane | undefined;
  const bindings = new Map<
    string,
    { binding: Binding; token: string; runId: string; leaseId: string }
  >();
  // A remote worker releases its local secret binding immediately. Keep its trusted
  // identity through lease revocation, without retaining the credential itself.
  const expected = new Map<string, RegisteredLease>();
  let runtime: McpGatewayRuntime | undefined;
  let internal: Awaited<ReturnType<typeof serve>> | undefined;
  let tlsFront: Awaited<ReturnType<typeof openMcpTlsFront>> | undefined;
  let gatewayExit: ReturnType<typeof superviseGateway> | undefined;
  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    closing ??= (async () => {
      bindings.clear();
      expected.clear();
      stop.abort();
      const results = await Promise.allSettled([tlsFront?.close(), gatewayExit, internal?.close()]);
      const cleanup = await Promise.allSettled([
        runtime?.close?.(),
        rm(temporary, { recursive: true, force: true }),
      ]);
      if ([...results, ...cleanup].some((result) => result.status === "rejected"))
        throw new Error("Could not stop the MCP deployment");
      const result = await gatewayExit;
      if (result && !result.ok && result.error.code === "remove_failed")
        throw new Error("Could not remove the MCP gateway");
    })();
    return closing;
  }

  try {
    runtime =
      options.gateway ??
      (await openMcpDockerRuntime(temporary, options.gatewayPrefix, {
        coordinatorId: options.coordinatorId ?? stateId,
        stateId,
      }));
    const brokerHost = runtime.brokerHost;
    const docker = runtime.docker;
    const endpoints = targets.upstreams
      .filter(({ server }) => selected.has(server))
      .map(({ resource, endpoint }) => endpoint ?? resource);
    let pinFailure: unknown;
    /** The last pins every check passed: reused when a relaunch's lookup keeps failing. */
    let lastPins: GatewayHostPin[] | undefined;
    /** Relaunches in a row whose lookup failed outright. */
    let lookupFailures = 0;
    const [runKey, adminKey, gatewayKey] = await Promise.all([
      generateSigningKey(),
      generateSigningKey(),
      options.gatewayKey ?? generateSigningKey(),
    ]);
    const runKeys = createSigningKeyRing(runKey, now);
    const adminKeys = createSigningKeyRing(adminKey, now);
    const runs = createRunRegistry(createFileRunStore(join(state, "runs.json"), now));
    const broker = createLeaseBroker({
      issuer: BROKER_ISSUER,
      runIssuer: RUN_ISSUER,
      runKeys: runKeys.resolve,
      adminKeys: adminKeys.resolve,
      resources: [...upstreams.values()],
      clientKey: options.clientKey,
      vault: options.vault,
      runs,
      replay: createFileReplayCache(join(state, "replay.json")),
      now,
      fetch: (url, init) => transport(new URL(url), init),
      gateways: [
        {
          clientId: CLIENT_ID,
          keys: keyResolver({ jwks: publicJwks(gatewayKey) }),
          runTokenAudience: AUDIENCE,
          expected: (jti) => expected.get(jti),
        },
      ],
    });
    const signingKeyFile = join(temporary, "gateway-key.pem");
    await writeFile(signingKeyFile, await exportPrivateKeyPem(gatewayKey), {
      mode: 0o600,
      flag: "wx",
    });
    internal = await serve(
      (request) => {
        const url = new URL(request.url);
        if (!url.search && request.method === "GET" && url.pathname === RUN_JWKS)
          return Response.json(runKeys.jwks());
        if (!url.search && request.method === "POST" && url.pathname === "/token")
          return broker.fetch(request);
        return new Response(null, { status: 404 });
      },
      { port: 0, host: runtime.brokerBindHost ?? "127.0.0.1" },
    );
    const internalUrl = new URL(`http://${brokerHost}:${internal.port}`);
    const portReservation = await serve(() => new Response(null, { status: 404 }), { port: 0 });
    const hostPort = portReservation.port;
    await portReservation.close();

    const supervised = superviseGateway(
      {
        deployment: {
          port: 8080,
          ...targets,
          ...(options.pii && { pii: options.pii }),
          coordinator: {
            issuer: RUN_ISSUER,
            audience: AUDIENCE,
            jwksUrl: new URL(RUN_JWKS, internalUrl).href,
          },
          broker: {
            tokenEndpoint: new URL("/token", internalUrl).href,
            clientId: CLIENT_ID,
            assertionAudience: BROKER_ISSUER,
          },
        },
        name: runtime.name,
        network: runtime.network,
        signingKeyFile,
        hostPort,
      },
      {
        async start(launch) {
          if (options.gateway && !options.gatewayLookup) return docker.start(launch);
          // Docker's hosts file is built at container creation. Check the current DNS answers
          // before each launch, including restarts, so we never reuse a stale peer.
          const hostPins = await pinGatewayHosts(endpoints, options.gatewayLookup)
            .then((pins) => {
              if (pins.some(({ hostname }) => hostname.replace(/\.$/, "") === brokerHost))
                throw new Error("MCP upstream hostname conflicts with the broker");
              lastPins = pins;
              lookupFailures = 0;
              return pins;
            })
            .catch((error: unknown) => {
              // A relaunch whose lookup fails outright (DNS down) twice in a row reuses the last
              // pins every check passed, so a DNS outage longer than the restart budget doesn't
              // stop MCP (P2-R3i L1); TLS still checks each upstream's name. A refused answer
              // (private, or mixed) is never retried this way, and a first launch needs a good
              // lookup.
              if (
                error instanceof RetryableGatewayStartError &&
                lastPins &&
                ++lookupFailures >= 2
              ) {
                options.onError?.(
                  new Error("MCP: an upstream's DNS lookup failed; relaunching with its last pins"),
                );
                return lastPins;
              }
              pinFailure = error;
              throw error;
            });
          pinFailure = undefined;
          stop.signal.throwIfAborted();
          return docker.start({ ...launch, hostPins });
        },
        wait: docker.wait.bind(docker),
        remove: docker.remove.bind(docker),
      },
      stop.signal,
    ).then((result) => {
      gatewayDown = true;
      if (ready && !stop.signal.aborted && !result.ok)
        options.onError?.(new Error(`MCP gateway stopped (${result.error.code})`));
      return result;
    });
    gatewayExit = supervised;
    await Promise.race([
      waitForMcpGateway(hostPort, stop.signal),
      supervised.then((result) => {
        if (pinFailure) throw pinFailure;
        throw new Error(
          `MCP gateway stopped during startup${result.ok ? "" : ` (${result.error.code})`}`,
        );
      }),
    ]);
    tlsFront = await openMcpTlsFront(
      temporary,
      hostPort,
      async (token, drain) => {
        if (!enterLane) return () => {};
        const binding = [...bindings.values()].find((b) => b.token === token);
        return binding ? enterLane(binding.leaseId, "mcp_gateway", drain) : undefined;
      },
      options.pii,
    );
    checkGateway();
    ready = true;
    const gateway = { port: tlsFront.port, serverName: tlsFront.serverName, caPem: tlsFront.caPem };
    const authority = `${gateway.serverName}:${gateway.port}`;
    const mcpServers = gatewayMcpServers(authority);

    const connect: Broker["connect"] = async (key, grant) => {
      const result = await broker.connect(key, grant);
      try {
        await options.connectionsChanged?.();
      } catch {
        options.onError?.(new Error("Could not wake preflight after storing an MCP connection"));
      }
      return result;
    };

    const preflight: PreflightOptions = {
      actor,
      server(name) {
        const upstream = upstreams.get(name);
        return upstream && { resource: upstream.resource, scopes: upstream.scopes };
      },
      check: {
        async check({ actor, needs, runId }, signal) {
          try {
            checkGateway(signal);
            const personal = await requesterSubject(
              runId,
              needs.map(({ resource }) => resource),
            );
            const missing = await broker.preflight(
              actor,
              needs.map(({ resource, scopes }) => ({
                resource,
                scopes,
                subject: grantSubject(resource, personal) ?? actor,
              })),
            );
            checkGateway(signal);
            return {
              ok: true,
              value: missing.map(({ missingScopes, ...item }) => ({
                ...item,
                scope: item.subject === personal ? "own" : "team",
                ...(missingScopes && { missingScopes: [...missingScopes] }),
              })),
            };
          } catch {
            return {
              ok: false,
              error: {
                code: "mcp_preflight_unavailable",
                message: "MCP connection check unavailable",
              },
            };
          }
        },
      },
    };

    const leaseAccess = {
      renewLease: broker.renewLease,
      async revokeLease(runId, leaseId) {
        for (const [name, binding] of bindings) {
          if (binding.runId === runId && binding.leaseId === leaseId) bindings.delete(name);
        }
        for (const [jti, lease] of expected) {
          if (lease.runId === runId && lease.id === leaseId) expected.delete(jti);
        }
        return broker.revokeLease(runId, leaseId);
      },
    } satisfies NonNullable<LeaseAccess["broker"]>;
    const resolveSecret: ResolveSandboxSecret = async ({ name, host }) => {
      if (gatewayDown) return undefined;
      const entry = bindings.get(name);
      if (entry?.binding.host !== host) return undefined;
      return runs.leaseDeadline(entry.runId, entry.leaseId) > now() ? entry.token : undefined;
    };

    // What the server's `connections` option mounts (P2-38's routes supply `authorize`), so the
    // connection routes are served once, behind the server's authentication (P2-39).
    const clientUrl = options.connections?.clientUrl ?? options.clientUrl;
    const connectionHost = withoutAuthorize({
      ...(clientUrl === undefined ? {} : { clientUrl }),
      upstreams,
      clientKey: options.clientKey,
      transport,
      state,
      connect,
      clock,
    });
    const connections =
      options.connections &&
      connectionHandler({ ...connectionHost, authorize: options.connections.authorize });

    async function openAttempt(
      request: McpAttemptRequest,
      fence: McpAttemptLease,
      signal?: AbortSignal,
      currentExpiry?: () => Promise<number>,
    ) {
      const grants = request.profile?.spec.mcp;
      if (!grants?.length) return undefined;
      checkGateway(signal);
      const access = stageAccess(request);
      const subject = typeof actor === "function" ? actor(request) : actor;
      const requested: Record<string, AllowedServer> = Object.create(null);
      for (const { server, tools } of grants) {
        const upstream = upstreams.get(server);
        const deployed = selected.get(server);
        if (
          !upstream ||
          !deployed ||
          requested[server] ||
          tools.some((tool) => !deployed.has(tool))
        )
          throw new Error("MCP profile exceeds the gateway deployment");
        requested[server] = {
          resource: upstream.resource,
          scopes: upstream.scopes,
          tools,
        };
      }
      const allowed = access === "read_only" ? readOnlyGrants(requested) : requested;
      const personal = await requesterSubject(
        request.runId,
        Object.values(allowed).map(({ resource }) => resource),
      );
      for (const [server, grant] of Object.entries(allowed)) {
        const subject = grantSubject(grant.resource, personal);
        if (subject) allowed[server] = { ...grant, subject };
      }
      // Round down so whole-second JWT and broker deadlines never exceed the dispatcher cap.
      const cap = Math.floor(fence.cap / 1_000);
      const startedAt = Math.min(Math.floor(fence.grantedAt / 1_000), cap - 601);
      const lease = {
        id: fence.id,
        runId: request.runId,
        stageAccess: access,
        ...(request.stage &&
          request.repo && {
            stageId: request.stage.id,
            attempt: request.stage.attempt,
            repo: request.repo.slug,
          }),
        startedAt,
        expiresAt: Math.min(cap, Math.floor(fence.expiresAt / 1_000)),
        timeLimitSeconds: cap - startedAt - 600,
      };
      const at = now();
      const { token, claims } = await mintRunToken(runKeys.current(), {
        issuer: RUN_ISSUER,
        audience: AUDIENCE,
        runId: request.runId,
        lease,
        team: options.team,
        profile: request.profile?.name ?? "",
        actor: subject,
        allowed,
        now: at,
        ttlSeconds: cap - at,
      });
      if (token.length > 8192) throw new Error("MCP run token exceeds the sandbox gateway limit");
      checkGateway(signal);
      const confirmExpiry =
        currentExpiry &&
        (async () => {
          const expiresAt = Math.min(cap, Math.floor((await currentExpiry()) / 1_000));
          checkGateway(signal);
          if (expiresAt <= now()) throw unavailable("the attempt's lease expired");
          return expiresAt;
        });
      const registered = await broker.startRun(
        {
          id: request.runId,
          actor: subject,
          jti: claims.jti,
          exp: claims.exp,
          lease,
          resources: requiredConnections(claims.allowed),
        },
        confirmExpiry,
      );
      if (registered.status !== "registered")
        throw new Error(`MCP lease registration failed (${registered.status})`);
      try {
        if (confirmExpiry) {
          // A renewal may have arrived before registration, while the broker had no token.
          const expiry = await confirmExpiry();
          if (broker.renewLease(request.runId, lease.id, expiry).status !== "renewed")
            throw unavailable("the attempt's MCP lease ended");
        }
        checkGateway(signal);
      } catch (error) {
        await broker.revokeLease(request.runId, lease.id);
        throw error;
      }
      expected.set(claims.jti, lease);
      const binding = { host: authority, name: `mcp:${randomUUID()}` };
      bindings.set(binding.name, { binding, token, runId: request.runId, leaseId: lease.id });
      const bindSandbox = (spec: SandboxSpec) => {
        if (lease.stageId !== undefined || spec.labels?.["io.agentrail.run"] !== undefined) {
          if (
            !lease.stageId ||
            spec.labels?.["io.agentrail.run"] !== lease.runId ||
            spec.labels["io.agentrail.stage"] !== lease.stageId ||
            spec.labels["io.agentrail.attempt"] !== String(lease.attempt) ||
            spec.labels["io.agentrail.repo"] !== lease.repo ||
            spec.labels["io.agentrail.access"] !== lease.stageAccess
          )
            throw new SandboxError("invalid", "MCP lease does not belong to this stage");
        }
        return bindMcpSandbox(spec, binding);
      };
      return {
        mcpServers,
        bindSandbox,
        /** Feed these into runAgentAttempt after opening the normal model/git lane. */
        sandboxDeps(
          sandboxes: AgentStageDeps["sandboxes"],
        ): Pick<AgentStageDeps, "mcpServers" | "sandboxes"> {
          const docker = sandboxes.docker;
          const provider = docker?.provider;
          if (
            !docker ||
            !provider?.capabilities().secretInjection ||
            !provider.capabilities().egressControl
          )
            throw new SandboxError(
              "unsupported",
              "MCP requires a coordinator Docker egress gateway",
            );
          return {
            mcpServers,
            sandboxes: {
              docker: {
                ...docker,
                provider: {
                  id: provider.id,
                  capabilities: () => provider.capabilities(),
                  list: (labels) => provider.list(labels),
                  create: (spec, signal) => provider.create(bindSandbox(spec), signal),
                },
              },
            },
          };
        },
        close() {
          bindings.delete(binding.name);
        },
      };
    }

    /**
     * The Connections screen's live test: a run-like identity scoped to read tools on
     * `input.server` lists what it can see through the running gateway. The token is minted for
     * this call only (60 seconds), registered with the broker as its own run so the gateway's
     * token exchange works as it does for an attempt, sent only to the gateway on loopback, and
     * the run is ended (its upstream tokens revoked) before this returns. Nothing returned
     * carries the token.
     */
    async function probe(input: McpProbeInput, signal: AbortSignal): Promise<McpProbeResult> {
      const upstream = upstreams.get(input.server);
      const deployed = selected.get(input.server);
      if (!upstream || !deployed)
        return { ok: false, code: "not_deployed", message: "not in the gateway deployment" };
      const outside = input.tools.filter((tool) => !deployed.has(tool));
      if (outside.length)
        return {
          ok: false,
          code: "not_deployed",
          message: `tools the running deployment doesn't include: ${outside.join(", ")}`,
        };
      if (!input.tools.length || !input.profile)
        return { ok: false, code: "not_deployed", message: "no tools to test" };
      try {
        checkGateway(signal);
      } catch {
        return { ok: false, code: "unavailable", message: "the MCP gateway isn't running" };
      }
      const subject = typeof actor === "string" ? actor : `bot:${options.team}`;
      const runId = `connection-test-${randomUUID()}`;
      const at = now();
      const lease = {
        id: `connection-test-${randomUUID()}`,
        runId,
        stageAccess: "read_only" as const,
        startedAt: at,
        expiresAt: at + PROBE_TTL_SECONDS,
        timeLimitSeconds: PROBE_TTL_SECONDS,
      };
      // As openAttempt: a `requester` server uses the person's own grant when there is one.
      const personal =
        upstream.grant === "requester" && input.requester?.startsWith("user:")
          ? input.requester
          : undefined;
      const allowed: Record<string, AllowedServer> = Object.create(null);
      allowed[input.server] = {
        resource: upstream.resource,
        // A profile with only write tools can still check connectivity. Give the
        // probe an empty call allowlist and only the configured read scopes.
        scopes: upstream.scopes.filter(readScope),
        tools: input.tools.filter(readTool),
        ...(personal ? { subject: personal } : {}),
      };
      // Whose grant the test used, as the screen shows it.
      const shown = personal ?? subject;
      let registered: string | undefined;
      try {
        const { token, claims } = await mintRunToken(runKeys.current(), {
          issuer: RUN_ISSUER,
          audience: AUDIENCE,
          runId,
          lease,
          team: options.team,
          profile: input.profile,
          actor: subject,
          allowed,
          now: at,
          ttlSeconds: PROBE_TTL_SECONDS,
        });
        const started = await broker.startRun({
          id: runId,
          actor: subject,
          jti: claims.jti,
          exp: claims.exp,
          lease,
          resources: requiredConnections(claims.allowed),
        });
        if (started.status === "needs_connection")
          return { ok: false, code: "needs_connection", message: "", subject: shown };
        if (started.status !== "registered")
          return {
            ok: false,
            code: "unavailable",
            message: "the broker refused the test",
            subject: shown,
          };
        registered = claims.jti;
        expected.set(registered, lease);
        checkGateway(signal);
        const listed = await listGatewayTools({
          url: `http://127.0.0.1:${hostPort}/mcp`,
          token,
          fetch: (url, init) => fetch(url, init),
          signal,
          prefix: input.server,
        });
        if (!listed.ok)
          return {
            ok: false,
            code: listed.error.code === "aborted" ? "timeout" : listed.error.code,
            message: listed.error.status === undefined ? "" : `HTTP ${listed.error.status}`,
            subject: shown,
          };
        return { ok: true, tools: listed.tools, subject: shown, ttlSeconds: PROBE_TTL_SECONDS };
      } catch {
        return {
          ok: false,
          code: "unavailable",
          message: "the test couldn't start",
          subject: shown,
        };
      } finally {
        if (registered) {
          expected.delete(registered);
          await broker.endRun(runId).catch(() => undefined);
        }
      }
    }

    return {
      /** The connection test (`McpSetupOptions.probe`). */
      probe,
      /** The servers the running gateway serves (`McpSetupOptions.deployed`). */
      deployedServers: () => [...selected.keys()],
      useCredentialLane(enter: EnterCredentialLane) {
        enterLane = enter;
      },
      brokerIssuer: BROKER_ISSUER,
      connect,
      connections,
      /** The server's `connections` option: `{ host, broker, teamSubject }`. */
      connectionHost,
      broker: { preflight: broker.preflight, connectedAt: broker.connectedAt },
      teamSubject: `bot:${options.team}` as const,
      preflight,
      gateway,
      gatewayExit: supervised,
      leaseAccess,
      resolveSecret,
      openAttempt,
      close,
    };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}

/**
 * The local lane hook. Pass the worker's assignment alongside the request and confirm against
 * core's live fence, so projection delays and sibling branches cannot affect the binding.
 */
export function localMcpHook(
  deployment: Pick<Awaited<ReturnType<typeof wireMcp>>, "openAttempt"> | undefined,
  leases: {
    record(id: LeaseGrant["leaseId"]): Promise<AccessRecord | undefined>;
    expiresAt(fence: Fence, leaseId: LeaseGrant["leaseId"]): Promise<number | undefined>;
  },
) {
  return async (
    request: AgentStageRequest,
    sandboxes: AgentStageDeps["sandboxes"],
    signal: AbortSignal,
    assignment?: Pick<LeaseGrant, "leaseId" | "fence">,
  ) => {
    if (!request.profile?.spec.mcp?.length) return undefined;
    if (!deployment) throw unavailable("MCP deployment unavailable");
    if (!assignment) throw unavailable("the attempt's assigned lease is missing");
    const { leaseId, fence } = assignment;
    async function current() {
      signal.throwIfAborted();
      const record = await leases.record(leaseId);
      if (
        !record ||
        record.closed ||
        record.handingBack ||
        record.leaseId !== leaseId ||
        record.runId !== request.runId ||
        !sameStageInstance(record.stage, request.stage) ||
        record.stage.iteration !== request.stage.iteration ||
        !sameFence(record.fence, fence)
      )
        throw unavailable("the attempt's lease is no longer current");
      const expiresAt = await leases.expiresAt(fence, leaseId);
      signal.throwIfAborted();
      if (expiresAt === undefined) throw unavailable("the attempt's lease is no longer current");
      return { id: leaseId, grantedAt: record.grantedAt, expiresAt, cap: record.cap };
    }
    const opened = await deployment.openAttempt(request, await current(), signal, async () => {
      return (await current()).expiresAt;
    });
    if (!opened) return undefined;
    try {
      return { deps: opened.sandboxDeps(sandboxes), close: opened.close };
    } catch (error) {
      opened.close();
      throw error;
    }
  };
}

function withoutAuthorize(input: {
  clientUrl?: string;
  upstreams: ReadonlyMap<string, McpUpstream>;
  clientKey: SigningKey;
  transport: OutboundTransport;
  state: string;
  connect: Broker["connect"];
  clock: () => number;
}): Omit<ConnectionHost, "authorize"> {
  return {
    ...(input.clientUrl === undefined ? {} : { clientUrl: input.clientUrl }),
    transport: input.transport,
    key: input.clientKey,
    registrationDirectory: input.state,
    servers: input.upstreams,
    now: input.clock,
    async brokerFor(discovered) {
      const known = [...input.upstreams.values()].find(
        ({ resource }) => resource === discovered.resource,
      );
      if (
        !known ||
        known.issuer !== discovered.issuer ||
        known.clientId !== discovered.clientId ||
        known.tokenEndpoint !== discovered.tokenEndpoint ||
        known.revocationEndpoint !== discovered.revocationEndpoint
      )
        throw new Error("OAuth metadata differs from the broker deployment");
      return { connect: input.connect };
    },
  };
}

// ─── MCP for remote workers (P2-F48) ─────────────────────────────────────────────────────────────

/** A worker's lease as the dispatcher recorded it, when the lease's access is opened. */
export type RemoteMcpLease = {
  request: McpAttemptRequest;
  leaseId: string;
  /** Epoch ms: when the dispatcher granted it, its deadline now, and its hard cap. */
  grantedAt: number;
  expiresAt: number;
  cap: number;
};

/**
 * A worker's lease's MCP access (P2-F48): the run token its attempt presents at this
 * coordinator's gateway. It is minted by `openAttempt`, as a local attempt's is: the profile
 * checked against the deployment, the same subject, the same allowed tools, and the broker's lease
 * registered with the lease's deadline and cap, so the dispatcher's `leaseAccess` renews and
 * revokes it with the lease. The binding `openAttempt` makes on this host is closed at once: this
 * coordinator's own sandboxes never present a worker's token. Undefined: the profile names no MCP
 * server. Throws what `openAttempt` throws (a profile wider than the deployment, a connection
 * gone, the broker refusing the lease).
 */
export function remoteMcpAccess(
  mcp: Pick<Awaited<ReturnType<typeof wireMcp>>, "openAttempt" | "resolveSecret" | "gateway">,
) {
  return async (
    lease: RemoteMcpLease,
    signal?: AbortSignal,
  ): Promise<LeaseMcpAccess | undefined> => {
    const { leaseId: id, grantedAt, expiresAt, cap } = lease;
    const opened = await mcp.openAttempt(lease.request, { id, grantedAt, expiresAt, cap }, signal);
    if (!opened) return undefined;
    try {
      const authority = new URL(opened.mcpServers.gateway ?? "http://invalid").host;
      const { request } = lease;
      const bound = opened.bindSandbox({
        ttlMs: 1_000,
        network: { mode: "allowlist", allow: [authority] },
        ...(request.stage &&
          request.repo && {
            labels: {
              "io.agentrail.run": request.runId,
              "io.agentrail.stage": request.stage.id,
              "io.agentrail.attempt": String(request.stage.attempt),
              "io.agentrail.repo": request.repo.slug,
              "io.agentrail.access": stageAccess(request),
            },
          }),
      });
      const binding = bound.secretBindings?.find(({ host }) => host === authority);
      const token = binding && (await mcp.resolveSecret(binding));
      if (!token) throw new Error("the lease's MCP run token isn't held");
      return { token, expiresAt, authority, caPem: mcp.gateway.caPem };
    } finally {
      opened.close();
    }
  };
}
