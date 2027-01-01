/**
 * MCP on a worker host (P2-F48, P2-R3a H1): the front named `gateway.factory.internal` that holds
 * each attempt's run token outside its sandbox, and forwards to the relay's `/mcp` (a relayed
 * worker) or to the coordinator's gateway front on loopback (a worker on its host). Each hold is
 * the exact lease's (P2-R3d H2), lives until the runner's deadline on both clocks, and each lane
 * ends with its attempt's signal (P2-R3d M5). worker-leases.test.ts runs both through a real
 * `factory worker`.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Fence } from "@agentrail/core";
import type { SandboxProvider } from "@agentrail/sandbox";
import { gatewayRoutes } from "@agentrail/sandbox/gateway";
import type { LeaseMcpAccess } from "@agentrail/sync";
import { type Instant, leaseDeadline } from "@agentrail/workflow";
import { afterEach, expect, it } from "vitest";
import { openMcpTlsFront } from "../src/up-mcp-http.ts";
import { openWorkerMcp, type WorkerMcp, type WorkerMcpLease } from "../src/worker-mcp.ts";
import { mcpCall } from "./serve-workers/mcp-fakes.ts";

const fence = (holder: string, generation = 1, stream = "run:run-1"): Fence => ({
  stream,
  holder,
  epoch: 1,
  generation,
});
/** A lease of run-1's `implement`, attempt 1: a fanout's branches all share that stage key. */
const lease = (holder: string, generation = 1, stream = "run:run-1"): WorkerMcpLease => ({
  leaseId: `run-1:implement:1:g${generation}e1`,
  fence: fence(holder, generation, stream),
});
/** A deadline that never passes, and a signal that never aborts: for tests about other things. */
const forever = { passed: () => false };
const running = new AbortController().signal;
const access = (
  token: string,
  authority = "gateway.factory.internal:1",
  caPem = "",
): LeaseMcpAccess => ({
  token,
  expiresAt: Date.now() + 60_000,
  authority,
  caPem,
});

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close().catch(() => undefined);
});

/** A stand-in for factory-net's relay: what reached `/mcp`, answered by `answer`. */
async function fakeRelay(answer?: (res: ServerResponse) => void) {
  const seen: {
    method: string | undefined;
    url: string | undefined;
    authorization: string | undefined;
    apiKey: string | undefined;
  }[] = [];
  const server: Server = createServer((req, res) => {
    seen.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
      apiKey: req.headers["x-api-key"] as string | undefined,
    });
    req.resume();
    if (answer) return answer(res);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { through: "relay" } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

/** The worker's two clocks, moved by the test. */
function fakeClocks() {
  const c: Instant = { wall: 1_700_000_000_000, mono: 1_000 };
  return {
    c,
    clocks: { wall: () => c.wall, monotonic: () => c.mono },
    advance(ms: number, which: "both" | "wall" = "both") {
      c.wall += ms;
      if (which === "both") c.mono += ms;
    },
  };
}

async function front(
  route: Parameters<typeof openWorkerMcp>[0]["route"],
  clocks?: ReturnType<typeof fakeClocks>,
) {
  const dir = await mkdtemp(join(tmpdir(), "sf-p2-f48-front-"));
  const mcp = await openWorkerMcp({
    stateDir: dir,
    route,
    ...(clocks ? { clocks: clocks.clocks } : {}),
    sweepMs: 50,
  });
  closers.push(async () => {
    await mcp.close();
    await rm(dir, { recursive: true, force: true });
  });
  return mcp;
}

/** The token the Docker egress gateway would add for this lane: from its binding, outside the box. */
async function boxToken(mcp: WorkerMcp, lane: ReturnType<WorkerMcp["lane"]>) {
  const authority = new URL(lane.mcpServers.gateway ?? "").host;
  const spec = lane.bindSandbox({
    ttlMs: 10_000,
    network: { mode: "allowlist", allow: [authority] },
  });
  const { routes } = await gatewayRoutes(spec, mcp.resolveSecret, mcp.gateway);
  return { spec, token: routes.find((r) => r.host === authority)?.token };
}

it("refuses to open an MCP front with a non-loopback relay", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-p2-f79-front-"));
  try {
    await expect(
      openWorkerMcp({
        stateDir: dir,
        route: { relay: "http://10.0.0.5:7400" },
      }).then(async (mcp) => mcp.close()),
    ).rejects.toThrow(/loopback/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("adds the lease's token outside the box and forwards only it, through the relay's /mcp", async () => {
  const relay = await fakeRelay();
  const mcp = await front({ relay: relay.url });
  mcp.hold(lease("worker-a"), access("test-token-mcp-run-1"), forever);
  const lane = mcp.lane(lease("worker-a"), running);
  // The harness names only this host's front, by its name.
  expect(lane.mcpServers).toEqual({
    gateway: `http://gateway.factory.internal:${mcp.gateway.port}/mcp`,
  });
  const { spec, token } = await boxToken(mcp, lane);
  expect(token).toBe("test-token-mcp-run-1");
  expect(JSON.stringify(spec).includes("test-token-mcp-run-1")).toBe(false);

  const answer = await mcpCall(mcp.gateway, token, { method: "tools/list" });
  expect(answer).toEqual({
    status: 200,
    body: { jsonrpc: "2.0", id: 1, result: { through: "relay" } },
  });
  expect(relay.seen).toEqual([
    {
      method: "POST",
      url: "/mcp",
      authorization: "Bearer test-token-mcp-run-1",
      apiKey: undefined,
    },
  ]);

  // Nothing else is forwarded: no bearer, another, a second credential, another path, another
  // name, another trust anchor.
  expect((await mcpCall(mcp.gateway, undefined, { method: "tools/list" })).status).toBe(403);
  expect(
    (await mcpCall(mcp.gateway, "test-token-mcp-other", { method: "tools/list" })).status,
  ).toBe(403);
  const raw = (path: string, headers: Record<string, string>) =>
    new Promise<number>((resolve) => {
      const r = httpsRequest(
        {
          hostname: "127.0.0.1",
          port: mcp.gateway.port,
          path,
          method: "POST",
          servername: mcp.gateway.serverName,
          ca: mcp.gateway.caPem,
          agent: false,
          headers,
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      r.on("error", () => resolve(0));
      r.end("{}");
    });
  const bearer = { authorization: "Bearer test-token-mcp-run-1" };
  expect(await raw("/mcp", { ...bearer, "x-api-key": "test-token-mcp-run-1" })).toBe(403);
  expect(await raw("/mcp/tools", bearer)).toBe(404);
  expect(await raw("/mcp?x=1", bearer)).toBe(404);
  expect(
    (await mcpCall({ ...mcp.gateway, serverName: "example.com" }, token, { method: "tools/list" }))
      .status,
  ).toBe(0);
  expect(relay.seen).toHaveLength(1);

  // The binding resolves only on the front's own authority, and only while the lane is open.
  const binding = spec.secretBindings?.[0];
  if (!binding) throw new Error("no binding");
  expect(await mcp.resolveSecret({ ...binding, host: "127.0.0.1:1" })).toBeUndefined();
  lane.close();
  expect(await mcp.resolveSecret(binding)).toBeUndefined();
  expect((await mcpCall(mcp.gateway, token, { method: "tools/list" })).status).toBe(403);
  expect(relay.seen).toHaveLength(1);
});

it("never outlives the runner's deadline for the lease: its send, a renewal, and the lease's end", async () => {
  const relay = await fakeRelay();
  const time = fakeClocks();
  const mcp = await front({ relay: relay.url }, time);
  const one = lease("worker-a");
  // The runner's deadline: the claim's send plus 10 s, less its 2 s margin (`leaseMargin`).
  const sent = { ...time.c };
  const deadline = leaseDeadline({ ttlMs: 10_000, remainingMs: 10_000 }, sent, sent);
  // The reply came 2 s after the send: that doesn't move the deadline.
  time.advance(2_000);
  mcp.hold(one, access("test-token-mcp-deadline"), deadline);
  const lane = mcp.lane(one, running);
  const { token } = await boxToken(mcp, lane);
  expect((await mcpCall(mcp.gateway, token, { method: "tools/list" })).status).toBe(200);
  // A renewal sent 4 s after the claim, answered 1 s later: 8 s from its send, not its reply.
  time.advance(2_000);
  const n = deadline.sent({ ...time.c });
  time.advance(1_000);
  expect(deadline.renewed(n, { ...time.c })).toBe(true);
  time.c.mono = sent.mono + 4_000 + 8_000 - 1;
  time.c.wall = sent.wall + 4_000 + 8_000 - 1;
  expect((await mcpCall(mcp.gateway, token, { method: "tools/list" })).status).toBe(200);
  time.advance(1);
  // Before anything awaits: the sweep (every 50 ms here) would forget it soon after.
  expect(() => mcp.lane(one, running)).toThrow(/lapsed/);
  expect((await mcpCall(mcp.gateway, token, { method: "tools/list" })).status).toBe(403);
  // The sweep forgets it.
  await new Promise((r) => setTimeout(r, 200));
  expect(mcp.held()).toBe(0);
  expect(() => mcp.lane(one, running)).toThrow(/no MCP access/);

  // The lease ends (a report, a release, a refused renewal): forgotten at once.
  const next = lease("worker-a", 3);
  mcp.hold(next, access("test-token-mcp-next"), forever);
  const second = await boxToken(mcp, mcp.lane(next, running));
  expect((await mcpCall(mcp.gateway, second.token, { method: "tools/list" })).status).toBe(200);
  mcp.forget(next.fence);
  expect((await mcpCall(mcp.gateway, second.token, { method: "tools/list" })).status).toBe(403);
  expect(mcp.held()).toBe(0);
});

it("a wall clock that moved on alone ends the lease at once, and the sweep cuts its open streams", async () => {
  let opened: ServerResponse | undefined;
  const relay = await fakeRelay((res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("event: message\ndata: first\n\n");
    opened = res;
  });
  const time = fakeClocks();
  const mcp = await front({ relay: relay.url }, time);
  const sent = { ...time.c };
  mcp.hold(
    lease("worker-a"),
    access("test-token-mcp-asleep"),
    leaseDeadline({ ttlMs: 60_000, remainingMs: 60_000 }, sent, sent),
  );
  const lane = mcp.lane(lease("worker-a"), running);
  const { token } = await boxToken(mcp, lane);
  const s = sse(mcp, token);
  await s.first;
  // A laptop that slept: its monotonic clock stood still, the wall clock moved on.
  time.advance(54_000, "wall");
  expect(await s.ended).toContain("data: first");
  expect(opened?.destroyed).toBe(true);
  expect((await mcpCall(mcp.gateway, token, { method: "tools/list" })).status).toBe(403);
});

it("holds a fanout's sibling branches apart: one's end, renewal or re-hold leaves the other", async () => {
  const relay = await fakeRelay();
  const time = fakeClocks();
  const mcp = await front({ relay: relay.url }, time);
  // Two branches of one stage and attempt, on this worker: their own leases and fences.
  const b1 = lease("worker-a", 1, "run:run-1/b1");
  const b2 = { ...lease("worker-a", 2, "run:run-1/b2"), leaseId: "run-1:implement.b2:1:g2e1" };
  const sent = { ...time.c };
  const d1 = leaseDeadline({ ttlMs: 10_000, remainingMs: 10_000 }, sent, sent);
  const d2 = leaseDeadline({ ttlMs: 10_000, remainingMs: 10_000 }, sent, sent);
  mcp.hold(b1, access("test-token-mcp-b1"), d1);
  mcp.hold(b2, access("test-token-mcp-b2"), d2);
  expect(mcp.held()).toBe(2);
  const one = await boxToken(mcp, mcp.lane(b1, running));
  const two = await boxToken(mcp, mcp.lane(b2, running));
  expect([one.token, two.token]).toEqual(["test-token-mcp-b1", "test-token-mcp-b2"]);
  // A lease is its id and its fence together.
  expect(() => mcp.lane({ ...b1, fence: b2.fence }, running)).toThrow(/no MCP access/);
  // b1 renews: b2's deadline (the claim's send plus 8 s) stays where it was.
  time.advance(4_000);
  d1.renewed(d1.sent({ ...time.c }), { ...time.c });
  time.advance(4_500);
  expect((await mcpCall(mcp.gateway, one.token, { method: "tools/list" })).status).toBe(200);
  expect((await mcpCall(mcp.gateway, two.token, { method: "tools/list" })).status).toBe(403);
  // b1 claimed again (a replayed claim): its lane stays open under the new deadline.
  mcp.hold(b1, access("test-token-mcp-b1"), forever);
  expect((await mcpCall(mcp.gateway, one.token, { method: "tools/list" })).status).toBe(200);
  // b1 ends: a live sibling's hold is untouched by it.
  const b3 = { ...lease("worker-a", 3, "run:run-1/b3"), leaseId: "run-1:implement.b3:1:g3e1" };
  mcp.hold(b3, access("test-token-mcp-b3"), forever);
  const three = await boxToken(mcp, mcp.lane(b3, running));
  mcp.forget(b1.fence);
  expect((await mcpCall(mcp.gateway, one.token, { method: "tools/list" })).status).toBe(403);
  expect((await mcpCall(mcp.gateway, three.token, { method: "tools/list" })).status).toBe(200);
  expect(relay.seen.map((r) => r.authorization)).toEqual([
    "Bearer test-token-mcp-b1",
    "Bearer test-token-mcp-b1",
    "Bearer test-token-mcp-b3",
  ]);
});

it("ends a lane with its attempt's signal, cutting what is open through it", async () => {
  let opened: ServerResponse | undefined;
  const relay = await fakeRelay((res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("event: message\ndata: first\n\n");
    opened = res;
  });
  const mcp = await front({ relay: relay.url });
  mcp.hold(lease("worker-a"), access("test-token-mcp-signal"), forever);
  const attempt = new AbortController();
  const lane = mcp.lane(lease("worker-a"), attempt.signal);
  const { token } = await boxToken(mcp, lane);
  const s = sse(mcp, token);
  await s.first;
  // The runner stops the attempt: its deadline, a refused renewal, a cancel or shutdown.
  attempt.abort();
  expect(await s.ended).toContain("data: first");
  expect(opened?.destroyed).toBe(true);
  expect((await mcpCall(mcp.gateway, token, { method: "tools/list" })).status).toBe(403);
  // The lease is still held (its report comes next), but a stopped attempt gets no lane.
  expect(mcp.held()).toBe(1);
  expect(() => mcp.lane(lease("worker-a"), attempt.signal)).toThrow(/stopped/);
  // Closing it again, as the executor does when it returns, is harmless.
  lane.close();
});

/** A server-sent stream through the front: `first` once its first event arrived, `ended` at its end. */
function sse(mcp: WorkerMcp, token: string | undefined) {
  let first: () => void = () => {};
  const firstEvent = new Promise<void>((resolve) => {
    first = resolve;
  });
  const ended = new Promise<string>((resolve) => {
    const r = httpsRequest(
      {
        hostname: "127.0.0.1",
        port: mcp.gateway.port,
        path: "/mcp",
        method: "GET",
        servername: mcp.gateway.serverName,
        ca: mcp.gateway.caPem,
        agent: false,
        headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (c: string) => {
          text += c;
          if (text.includes("first")) first();
        });
        res.on("close", () => resolve(text));
        res.on("error", () => resolve(text));
      },
    );
    r.on("error", () => {
      first();
      resolve("request error");
    });
    r.end();
  });
  return { first: firstEvent, ended };
}

it("cuts a stream still open through a lane when its lease ends", async () => {
  let opened: ServerResponse | undefined;
  const relay = await fakeRelay((res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("event: message\ndata: first\n\n");
    opened = res;
  });
  const mcp = await front({ relay: relay.url });
  mcp.hold(lease("worker-a"), access("test-token-mcp-stream"), forever);
  const lane = mcp.lane(lease("worker-a"), running);
  const { token } = await boxToken(mcp, lane);
  const ended = new Promise<string>((resolve) => {
    const r = httpsRequest(
      {
        hostname: "127.0.0.1",
        port: mcp.gateway.port,
        path: "/mcp",
        method: "GET",
        servername: mcp.gateway.serverName,
        ca: mcp.gateway.caPem,
        agent: false,
        headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (c: string) => {
          text += c;
          if (text.includes("first")) mcp.forget(fence("worker-a"));
        });
        res.on("close", () => resolve(text));
        res.on("error", () => resolve(text));
      },
    );
    r.on("error", () => resolve("request error"));
    r.end();
  });
  expect(await ended).toContain("data: first");
  expect(opened?.writableEnded).toBe(false);
});

it("on the coordinator's host, forwards to the gateway's own front, pinned to its certificate", async () => {
  const seen: (string | undefined)[] = [];
  const gateway: Server = createServer((req, res) => {
    seen.push(req.headers.authorization);
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { through: "loopback" } }));
  });
  await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        gateway.closeAllConnections();
        gateway.close(() => resolve());
      }),
  );
  // The coordinator's own TLS front (up-mcp-http.ts) before its gateway.
  const dir = await mkdtemp(join(tmpdir(), "sf-p2-f48-coordinator-"));
  closers.push(() => rm(dir, { recursive: true, force: true }));
  const coordinator = await openMcpTlsFront(dir, (gateway.address() as AddressInfo).port);
  closers.push(() => coordinator.close());
  const mcp = await front({ loopback: true });
  const authority = `${coordinator.serverName}:${coordinator.port}`;
  mcp.hold(
    lease("worker-a"),
    access("test-token-mcp-loopback", authority, coordinator.caPem),
    forever,
  );
  const { token } = await boxToken(mcp, mcp.lane(lease("worker-a"), running));
  expect(await mcpCall(mcp.gateway, token, { method: "tools/list" })).toEqual({
    status: 200,
    body: { jsonrpc: "2.0", id: 1, result: { through: "loopback" } },
  });
  expect(seen).toEqual(["Bearer test-token-mcp-loopback"]);
  // A lease whose access names another trust anchor never reaches the gateway.
  mcp.hold(
    lease("worker-b"),
    access("test-token-mcp-pinned", authority, mcp.gateway.caPem),
    forever,
  );
  const pinned = await boxToken(mcp, mcp.lane(lease("worker-b"), running));
  expect((await mcpCall(mcp.gateway, pinned.token, { method: "tools/list" })).status).toBe(502);
  // Nor one whose authority isn't the gateway's name.
  mcp.hold(
    lease("worker-c"),
    access("test-token-mcp-named", `example.com:${coordinator.port}`, coordinator.caPem),
    forever,
  );
  const named = await boxToken(mcp, mcp.lane(lease("worker-c"), running));
  expect((await mcpCall(mcp.gateway, named.token, { method: "tools/list" })).status).toBe(502);
  expect(seen).toHaveLength(1);
});

it("binds only a Docker box behind the egress gateway", async () => {
  const relay = await fakeRelay();
  const mcp = await front({ relay: relay.url });
  mcp.hold(lease("worker-a"), access("test-token-mcp-docker"), forever);
  const lane = mcp.lane(lease("worker-a"), running);
  const created: unknown[] = [];
  const signals: unknown[] = [];
  const provider = (secretInjection: boolean): SandboxProvider => ({
    id: "docker",
    capabilities: () => ({ secretInjection, egressControl: true }) as never,
    list: async () => [],
    create: async (spec, signal) => {
      created.push(spec);
      signals.push(signal);
      return undefined as never;
    },
  });
  const entry = (p: SandboxProvider) => ({ provider: p, env: {}, reach: "loopback" as const });
  expect(() => lane.sandboxDeps({ ssh: entry(provider(true)) })).toThrow(/Docker egress gateway/);
  expect(() => lane.sandboxDeps({ docker: entry(provider(false)) })).toThrow(
    /Docker egress gateway/,
  );
  const deps = lane.sandboxDeps({ docker: entry(provider(true)) });
  const authority = `gateway.factory.internal:${mcp.gateway.port}`;
  const { signal } = new AbortController();
  await deps.sandboxes.docker?.provider.create(
    { ttlMs: 1000, network: { mode: "allowlist", allow: [authority] } },
    signal,
  );
  expect(signals).toEqual([signal]);
  expect(created).toEqual([
    {
      ttlMs: 1000,
      network: { mode: "allowlist", allow: [authority] },
      secretBindings: [{ host: authority, name: expect.stringMatching(/^mcp:/) }],
    },
  ]);
  expect(JSON.stringify(created).includes("test-token-mcp-docker")).toBe(false);
});
