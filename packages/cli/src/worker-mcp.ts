/**
 * MCP on a worker host (P2-F48; ADR-0006, ADR-0011, ADR-0014). The coordinator mints each lease's
 * run token for its MCP gateway and sends it with the assignment (`LeaseMcpAccess`); this module
 * gets it to the gateway without the sandbox ever holding it, as a local attempt's egress gateway
 * does on the coordinator:
 *
 * | Hop | What carries the token |
 * |---|---|
 * | the sandbox | nothing: its harness names only `http://gateway.factory.internal:<port>/mcp` |
 * | the Docker egress gateway, outside the box | `Authorization: Bearer`, from the lane's binding (`resolveSecret`), over TLS pinned to this front |
 * | this front, on the worker's loopback | checks the bearer is an open lane's, of a lease still live on this host's clock |
 * | a relayed worker: factory-net's relay, then the coordinator's data plane | the bearer, which the lease's data-plane grant names (`DATA_PLANE.mcp`) |
 * | a worker on the coordinator's host | the bearer, over TLS to the gateway's front on loopback, pinned to its certificate |
 *
 * The token is held in memory only, never written or logged.
 *
 * - **Each lease is its own** (Wave 3c, P2-R3d H2): a hold, and every lane opened under it, is
 *   keyed by the exact lease id and fence the runner assigned (`AgentStageHooks.lease`). A
 *   fanout's sibling branches share a stage id and may share an attempt number, so nothing here is
 *   keyed by the stage: one branch's hold, renewal or end never touches another's.
 * - **Its deadline is the runner's** (P2-R3d M5): the `LeaseDeadline` the worker keeps for the
 *   lease (worker-deadline.ts in `@agentrail/workflow`), from the claim's or the renewal's send
 *   time, less the margin, on both clocks. Every request checks it, so a wall clock that moved on
 *   alone (a laptop that slept) refuses at once; a sweep drops a lapsed hold and cuts its streams.
 * - **It ends with its attempt**: a lane is bound to its attempt's signal, which the runner aborts
 *   when its own deadline passes, a renewal is refused, the run is canceled or the worker stops.
 *   The lane closes then, cutting the requests open through it, whether the attempt cooperates or
 *   not. The token is forgotten when its lease ends here (a report, a release, a refused renewal,
 *   or the deadline).
 */

import { execFile } from "node:child_process";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import {
  type ClientRequest,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
} from "node:http";
import { createServer, request as httpsRequest } from "node:https";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AgentStageDeps } from "@agentrail/agent-stage";
import { bindMcpSandbox, gatewayMcpServers } from "@agentrail/agent-stage";
import type { Fence } from "@agentrail/core";
import { loopbackHttpOrigin } from "@agentrail/net";
import { SandboxError, type SandboxSpec } from "@agentrail/sandbox";
import type { McpGateway, ResolveSandboxSecret } from "@agentrail/sandbox/gateway";
import { DATA_PLANE, type LeaseMcpAccess } from "@agentrail/sync";
import { type Instant, instant, type LeaseDeadline, type WorkerClocks } from "@agentrail/workflow";

const HOST = "127.0.0.1";
/** The name the sandbox's harness and the egress gateway know the MCP gateway by. */
export const MCP_SERVER_NAME = "gateway.factory.internal";
const METHODS = new Set(["GET", "POST", "DELETE"]);

/** Where this host's MCP requests go. */
export type WorkerMcpRoute =
  /** A relayed worker: the relay's `/mcp` (its `--relay` origin), to the coordinator's data plane. */
  | { relay: string }
  /** A worker on the coordinator's host: the gateway's front on loopback, from each lease's access. */
  | { loopback: true };

/** An attempt's MCP lane: what its sandbox and harness are given, until `close`. */
export type WorkerMcpLane = {
  /** The harness's MCP servers: the one gateway, by this host's front. */
  mcpServers: Readonly<Record<string, string>>;
  /** This host's front, as the egress gateway pins it. */
  gateway: McpGateway;
  /** The sandbox with the lane's binding on the front's authority (`bindMcpSandbox`). */
  bindSandbox(spec: SandboxSpec): SandboxSpec;
  /** The egress gateway's resolver for the binding (`WorkerMcp.resolveSecret`). */
  resolveSecret: ResolveSandboxSecret;
  /** The executor's sandboxes with every Docker box bound, as `wireMcp`'s `sandboxDeps`. */
  sandboxDeps(
    sandboxes: AgentStageDeps["sandboxes"],
  ): Pick<AgentStageDeps, "mcpServers" | "sandboxes">;
  close(): void;
};

/** The lease a hold and its lanes belong to: exactly the one the runner assigned. */
export type WorkerMcpLease = { leaseId: string; fence: Fence };

/**
 * The lease's deadline on this host: the runner's own (`LeaseDeadline`), which the worker keeps
 * current as renewals are sent and answered. Read at every request.
 */
export type WorkerMcpDeadline = Pick<LeaseDeadline, "passed">;

export type WorkerMcp = {
  gateway: McpGateway;
  /** The Docker provider's resolver for a lane's binding: its token while the lane is open. */
  resolveSecret: ResolveSandboxSecret;
  /**
   * A lease's access from its assignment, live until `deadline` passes on either clock. Holding
   * the same lease again (a replayed claim) replaces its access and deadline, and keeps its lanes.
   */
  hold(lease: WorkerMcpLease, access: LeaseMcpAccess, deadline: WorkerMcpDeadline): void;
  /** The lease ended here: its token is forgotten, and its lanes' requests are cut. */
  forget(fence: Fence): void;
  /**
   * The attempt's lane, under exactly `lease`, closed when `signal` aborts (the runner stopped the
   * attempt). Throws when the lease holds no MCP access, or no longer, or the attempt has stopped.
   */
  lane(lease: WorkerMcpLease, signal: AbortSignal): WorkerMcpLane;
  /** Leases held now (tests). */
  held(): number;
  close(): Promise<void>;
};

export type WorkerMcpOptions = {
  /** A private directory, where the front's key is made and removed at once. */
  stateDir: string;
  route: WorkerMcpRoute;
  /** The worker's clocks, the ones its runner times leases on. Default `Date.now`, `performance.now`. */
  clocks?: WorkerClocks;
  /** How often lapsed leases are forgotten and their streams cut. Default 1 s. */
  sweepMs?: number;
};

type Held = {
  key: string;
  lease: WorkerMcpLease;
  access: LeaseMcpAccess;
  deadline: WorkerMcpDeadline;
  lanes: Set<string>;
};

/** What a lane has open: the front's answers and their upstream requests, cut when it ends. */
type Lane = { name: string; held: Held; open: Set<{ destroy(): unknown }> };

const sameFence = (a: Fence, b: Fence) =>
  a.stream === b.stream &&
  a.holder === b.holder &&
  a.epoch === b.epoch &&
  a.generation === b.generation;

/** A lease's key: its id and every part of its fence. */
export const leaseKey = (lease: WorkerMcpLease) =>
  JSON.stringify([
    lease.leaseId,
    lease.fence.stream,
    lease.fence.holder,
    lease.fence.epoch,
    lease.fence.generation,
  ]);

/** A TLS identity for `gateway.factory.internal`, made here and kept in memory only. */
async function tlsIdentity(stateDir: string): Promise<{ key: Buffer; cert: string }> {
  const dir = await mkdtemp(join(stateDir, "mcp-front-"));
  const keyFile = join(dir, "key.pem");
  const certFile = join(dir, "cert.pem");
  try {
    await promisify(execFile)(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-days",
        "365",
        "-subj",
        `/CN=${MCP_SERVER_NAME}`,
        "-addext",
        `subjectAltName=DNS:${MCP_SERVER_NAME}`,
        "-keyout",
        keyFile,
        "-out",
        certFile,
      ],
      { timeout: 15_000 },
    );
    const [key, cert] = await Promise.all([readFile(keyFile), readFile(certFile, "utf8")]);
    return { key, cert };
  } catch {
    throw new Error("could not make the MCP front's TLS identity (is openssl installed?)");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function forwardHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const forwarded = { ...headers };
  for (const name of [
    "host",
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "x-api-key",
    ...(headers.connection
      ?.toLowerCase()
      .split(",")
      .map((value) => value.trim()) ?? []),
  ])
    delete forwarded[name];
  return forwarded;
}

/** The bearer of one `Authorization` header, or undefined. */
function bearerOf(headers: IncomingHttpHeaders): string | undefined {
  const value = headers.authorization;
  if (typeof value !== "string" || headers["x-api-key"] !== undefined) return undefined;
  const [scheme, token, extra] = value.split(" ");
  return scheme?.toLowerCase() === "bearer" && token && extra === undefined ? token : undefined;
}

const sameToken = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** The gateway's front on the coordinator's host, from a lease's access. */
function loopbackTarget(access: LeaseMcpAccess) {
  const authority = new URL(`https://${access.authority}`);
  const port = Number(authority.port);
  if (authority.hostname !== MCP_SERVER_NAME || !Number.isInteger(port) || port < 1)
    throw new Error("the lease's MCP authority isn't the coordinator's gateway");
  return { port, servername: authority.hostname, ca: access.caPem };
}

/** Opens this host's MCP front. Throws when it can't (no openssl, no loopback port). */
export async function openWorkerMcp(options: WorkerMcpOptions): Promise<WorkerMcp> {
  const clocks = options.clocks ?? { wall: Date.now, monotonic: () => performance.now() };
  const at = (): Instant => instant(clocks);
  let relay: URL | undefined;
  if ("relay" in options.route) {
    const origin = loopbackHttpOrigin(options.route.relay);
    if (!origin) throw new Error("the relay must be a loopback HTTP origin with a port");
    relay = new URL(DATA_PLANE.mcp, origin);
  }
  const leases = new Map<string, Held>();
  const lanes = new Map<string, Lane>();
  const live = (held: Held) => leases.get(held.key) === held && !held.deadline.passed(at());

  const cut = (lane: Lane) => {
    for (const r of lane.open) r.destroy();
    lane.open.clear();
  };
  const drop = (held: Held) => {
    if (leases.get(held.key) === held) leases.delete(held.key);
    for (const name of held.lanes) {
      const lane = lanes.get(name);
      if (lane) cut(lane);
      lanes.delete(name);
    }
    held.lanes.clear();
  };
  const sweep = setInterval(() => {
    for (const held of [...leases.values()]) if (!live(held)) drop(held);
  }, options.sweepMs ?? 1_000);
  sweep.unref?.();

  const identity = await tlsIdentity(options.stateDir);
  const server = createServer(
    { key: identity.key, cert: identity.cert, minVersion: "TLSv1.2" },
    (incoming, outgoing) => {
      if (
        incoming.url !== DATA_PLANE.mcp ||
        !METHODS.has(incoming.method ?? "") ||
        incoming.headers.upgrade !== undefined
      ) {
        outgoing.writeHead(404).end();
        return;
      }
      const bearer = bearerOf(incoming.headers);
      const lane =
        bearer === undefined
          ? undefined
          : [...lanes.values()].find((l) => live(l.held) && sameToken(l.held.access.token, bearer));
      if (!lane) {
        incoming.resume();
        outgoing.writeHead(403).end();
        return;
      }
      lane.open.add(outgoing);
      outgoing.once("close", () => lane.open.delete(outgoing));
      const headers = forwardHeaders(incoming.headers);
      const answer = (response: IncomingMessage) => {
        lane.open.add(response);
        response.once("close", () => lane.open.delete(response));
        outgoing.writeHead(response.statusCode ?? 502, forwardHeaders(response.headers));
        response.on("error", () => outgoing.destroy());
        response.pipe(outgoing);
      };
      let upstream: ClientRequest;
      try {
        upstream = relay
          ? httpRequest(relay, { method: incoming.method, agent: false, headers }, answer)
          : httpsRequest(
              {
                hostname: HOST,
                path: DATA_PLANE.mcp,
                method: incoming.method,
                agent: false,
                headers,
                minVersion: "TLSv1.2",
                ...loopbackTarget(lane.held.access),
              },
              answer,
            );
      } catch {
        incoming.resume();
        outgoing.writeHead(502).end();
        return;
      }
      lane.open.add(upstream);
      upstream.once("close", () => lane.open.delete(upstream));
      // The upstream's errors carry its address and the lease's request: never passed on.
      upstream.on("error", () => {
        if (outgoing.headersSent) outgoing.destroy();
        else outgoing.writeHead(502).end();
      });
      outgoing.on("close", () => upstream.destroy());
      incoming.on("error", () => upstream.destroy());
      incoming.pipe(upstream);
    },
  );
  // A failed handshake or request says nothing on this host's console.
  server.on("tlsClientError", () => undefined);
  server.on("clientError", (_error, socket) => socket.destroy());
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, HOST, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    clearInterval(sweep);
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === "string") {
    clearInterval(sweep);
    server.close();
    throw new Error("the MCP front has no port");
  }
  const gateway: McpGateway = {
    port: address.port,
    serverName: MCP_SERVER_NAME,
    caPem: identity.cert,
  };
  const authority = `${MCP_SERVER_NAME}:${gateway.port}`;
  const mcpServers = gatewayMcpServers(authority);
  const heldBy = (fence: Fence) =>
    [...leases.values()].filter((h) => sameFence(h.lease.fence, fence));

  const resolveSecret: ResolveSandboxSecret = async ({ name, host }) => {
    const lane = lanes.get(name);
    return host === authority && lane && live(lane.held) ? lane.held.access.token : undefined;
  };

  return {
    gateway,
    resolveSecret,
    hold(lease, access, deadline) {
      const key = leaseKey(lease);
      const held = leases.get(key);
      if (held) {
        held.access = access;
        held.deadline = deadline;
      } else
        leases.set(key, {
          key,
          lease: { leaseId: lease.leaseId, fence: { ...lease.fence } },
          access,
          deadline,
          lanes: new Set(),
        });
    },
    forget(fence) {
      for (const held of heldBy(fence)) drop(held);
    },
    lane(lease, signal) {
      const held = leases.get(leaseKey(lease));
      if (!held) throw new Error("the coordinator granted this lease no MCP access");
      if (!live(held)) throw new Error("the lease's MCP access has lapsed on this host");
      if (signal.aborted) throw new Error("the attempt has stopped");
      const name = `mcp:${randomUUID()}`;
      const lane: Lane = { name, held, open: new Set() };
      lanes.set(name, lane);
      held.lanes.add(name);
      const close = () => {
        signal.removeEventListener("abort", close);
        cut(lane);
        lanes.delete(name);
        held.lanes.delete(name);
      };
      // The runner stopped the attempt (its deadline, a refused renewal, a cancel, shutdown).
      signal.addEventListener("abort", close, { once: true });
      const binding = { host: authority, name };
      const bindSandbox = (spec: SandboxSpec) => bindMcpSandbox(spec, binding);
      return {
        mcpServers,
        gateway,
        bindSandbox,
        resolveSecret,
        sandboxDeps(sandboxes) {
          const docker = sandboxes.docker;
          const provider = docker?.provider;
          if (
            !docker ||
            !provider?.capabilities().secretInjection ||
            !provider.capabilities().egressControl
          )
            throw new SandboxError("unsupported", "MCP requires the Docker egress gateway");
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
        close,
      };
    },
    held: () => leases.size,
    async close() {
      clearInterval(sweep);
      for (const held of [...leases.values()]) drop(held);
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
