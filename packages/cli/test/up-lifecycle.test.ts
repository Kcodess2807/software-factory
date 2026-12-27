/**
 * `factory up --agents`'s startup and shutdown order (P2-R3a M7), in solo mode, in process,
 * against fakes (no agent, no model, no forge but a local bare repository):
 *
 * - a restart's startup sweep comes before any input: while it is held, the webhook listener
 *   isn't open and the web app isn't served;
 * - shutdown admits no more input once it begins, even from a client authenticated before it;
 * - an authenticated request already in flight finishes before anything it may use is closed.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeGitProxy, startFakeGitProxy } from "../../agent-stage/test/fake-git-proxy.ts";
import { startUp, type UpRuntime, type UpStarted } from "../src/up.ts";
import { type AgentsRuntime, gated, inputGate } from "../src/up-agents.ts";
import type { UpArgs } from "../src/up-args.ts";
import type { AgentSandboxes } from "../src/up-sandboxes.ts";
import { memorySecretStore } from "../src/up-secrets.ts";
import { type AgentForge, agentForge } from "./agent-forge.ts";
import { fakeMcpGateway, MCP_INTEGRATION, sentryDelivery } from "./wave3/support.ts";

const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

const SLUG = "acme/widget";
const BOT = "acme-factory[bot]";
const OWNER = "tester";
const SENTRY_SECRET = "test-token-sentry-signing";

const factoryYaml = (integrations = "") => `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  intake:
    sources:
      - id: alerts
        type: sentry.issue_alert
        filter: { repo: ${SLUG} }
        workflow: acme.triage
  pools:
    workers: { providers: [{ type: local, isolation: direct }] }
  routing: [{ default: workers }]
  defaults: { runner: default, harness: claude-code }
${integrations ? `  integrations:\n${integrations}` : ""}`;
const RUNNER_YAML = `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: default }
spec:
  verify_commands: { test: "true" }
`;
const WORKFLOW_YAML = `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.triage, version: 1 }
spec:
  artifacts: { change: { type: git/change } }
  stages:
    - { id: implement, kind: agent, agent: implement, permissions: workspace_write, outputs: [change] }
`;
/** The workflow, its agent stage under a profile that names the tracker MCP server. */
const PROFILED_WORKFLOW_YAML = WORKFLOW_YAML.replace(
  "agent: implement,",
  "agent: implement, profile: tracker,",
);
const PROFILE_YAML = `apiVersion: factory/v1beta1
kind: TaskProfile
metadata: { name: tracker }
spec:
  mcp: [{ server: tracker, tools: [list_issues] }]
  context: { budget_tokens: 1000 }
`;

type World = {
  dir: string;
  checkout: string;
  stateDir: string;
  forge: AgentForge;
  proxy: FakeGitProxy;
};
const worlds: World[] = [];
const running: UpStarted[] = [];
afterEach(async () => {
  for (const s of running.splice(0)) await s.close().catch(() => undefined);
  for (const w of worlds.splice(0)) {
    await w.proxy.stop();
    await rm(w.dir, { recursive: true, force: true });
  }
});

async function world(options: { mcp?: boolean } = {}): Promise<World> {
  const dir = await mkdtemp(join(tmpdir(), "sf-p2-f56-lifecycle-"));
  const forge = await agentForge({
    dir,
    slug: SLUG,
    bot: BOT,
    files: { "README.md": "# widget\n" },
  });
  forge.grant(OWNER, "write");
  const proxy = await startFakeGitProxy(forge.bare);
  const checkout = join(dir, "checkout");
  for (const [path, text] of Object.entries({
    "factory.yaml": factoryYaml(options.mcp ? MCP_INTEGRATION : ""),
    "runners/default.yaml": RUNNER_YAML,
    "workflows/acme.yaml": options.mcp ? PROFILED_WORKFLOW_YAML : WORKFLOW_YAML,
    ...(options.mcp ? { "profiles/tracker.yaml": PROFILE_YAML } : {}),
  })) {
    await mkdir(dirname(join(checkout, ".factory", path)), { recursive: true });
    await writeFile(join(checkout, ".factory", path), text);
  }
  const stateDir = join(checkout, ".factory-local");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const w = { dir, checkout, stateDir, forge, proxy };
  worlds.push(w);
  return w;
}

/** Starts factory up in `w`; the promise is startUp's, so a test can see it still pending. */
function start(w: World, args: Partial<UpArgs>, agents: Partial<AgentsRuntime> = {}) {
  const rt: UpRuntime = {
    serve: serveNode,
    openStore: (path) => openSqlite(sqliteOpen, path),
    cwd: w.checkout,
    out: () => {},
    err: () => {},
    stop: new Promise(() => {}),
    agents: {
      connection: w.forge.connection,
      bot: {
        login: BOT,
        principal: { kind: "bot", id: BOT, displayName: BOT },
        git: { name: BOT, email: "4242+acme-factory[bot]@users.noreply.github.com" },
      },
      env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: "test-token-anthropic" },
      gitProxy: w.proxy,
      gitCredential: async () => ({
        ok: true,
        value: { token: "test-token-upstream", expiresAt: Date.now() + 3_600_000 },
      }),
      // No agent runs: an attempt finds no harness.
      harnesses: () => ({}),
      cloneUrl: () => w.forge.bare,
      intervalMs: 3_600_000,
      pollMs: 50,
      secrets: memorySecretStore({ "intake.alerts.signing_secret": SENTRY_SECRET }),
      transport: async (url) => {
        throw new Error(`unexpected outbound call to ${url.origin}`);
      },
      ...agents,
    },
  };
  return startUp(
    {
      port: 0,
      stateDir: w.stateDir,
      webDir: undefined,
      demo: false,
      agents: true,
      owner: OWNER,
      devUnsafeLocalSandbox: true,
      ...args,
    },
    rt,
  ).then((result) => {
    if (!result.ok) throw new Error(result.message);
    running.push(result.started);
    return result.started;
  });
}

/** What a request gets: its status, or that nothing answered. */
const statusOf = (response: Promise<Response>) =>
  response.then(
    (r) => r.status,
    () => "refused" as const,
  );

const pending = Symbol("pending");
/** Whether `promise` is still pending after `ms`. */
const stillPending = (promise: Promise<unknown>, ms = 300) =>
  Promise.race([
    promise.then(
      () => "settled",
      () => "settled",
    ),
    new Promise((resolve) => setTimeout(() => resolve(pending), ms)),
  ]);

function deliver(port: number) {
  return fetch(`http://127.0.0.1:${port}/hooks/v1/alerts`, {
    method: "POST",
    ...sentryDelivery(SENTRY_SECRET),
  });
}

/** A Factory MCP JSON-RPC body, and its headers with a session's bearer. */
const MCP_BODY = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
const mcpHeaders = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  "mcp-protocol-version": "2025-06-18",
});

async function until(check: () => boolean, what: string) {
  const deadline = Date.now() + 15_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`never ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("a solo restart", () => {
  it("admits no input while its startup sweep is held", async () => {
    const w = await world();
    // The first start binds port 0 and reports the port it got (#465): the restart below pins
    // that port, so the test never picks and releases a port for the start to rebind.
    const first = await start(w, { hooksPort: 0 });
    const hooksPort = first.agents?.hooks?.port;
    if (hooksPort === undefined) throw new Error("no hooks listener");
    expect((await deliver(hooksPort)).status).toBe(200);
    await first.close();

    // The restart, with its startup sweep held.
    let reached!: () => void;
    const sweeping = new Promise<string>((resolve) => {
      reached = () => resolve("sweeping");
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const restart = start(
      w,
      { hooksPort },
      {
        startupSweep: async (sweep) => {
          reached();
          await held;
          return sweep();
        },
      },
    );
    expect(await Promise.race([sweeping, restart.then(() => "started")])).toBe("sweeping");
    // Nothing is admitted while it is held: the webhook listener isn't open, the server isn't up.
    expect(await statusOf(deliver(hooksPort))).toBe("refused");
    expect(await stillPending(restart)).toBe(pending);
    release();
    const second = await restart;
    expect(second.agents?.input.state).toBe("open");
    expect((await deliver(hooksPort)).status).toBe(200);
  }, 90_000);
});

describe("shutdown", () => {
  /** A sandbox gateway whose close (part of draining the agents' services) the test watches. */
  function watchedGateway(hold = false) {
    const closes: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached!: () => void;
    const closing = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const gateway: AgentSandboxes = {
      types: ["docker"],
      open: async () => ({ ok: false, error: { code: "unavailable", message: "no box here" } }),
      async close() {
        closes.push("gateway");
        reached();
        if (hold) await held;
      },
    };
    return { gateway, closes, closing, release };
  }

  it("admits nothing more once it begins, from a client authenticated before it", async () => {
    const w = await world();
    const watched = watchedGateway(true);
    const s = await start(w, {}, { gateway: watched.gateway });
    const agents = s.agents;
    if (!agents) throw new Error("no agents");
    const token = await agents.factoryMcp()?.sessions.issue({
      runId: "r_lifecycle",
      scopes: ["work.get"],
      expiresAt: Date.now() + 600_000,
    });
    if (!token) throw new Error("no factory MCP");
    const ask = () =>
      fetch(`${s.url}/mcp`, { method: "POST", headers: mcpHeaders(token), body: MCP_BODY });
    expect((await ask()).status).toBe(200);

    // Shutdown, held while it drains the agents' services.
    const closing = s.close();
    await watched.closing;
    expect(agents.input.state).toBe("draining");
    // The client's bearer still authenticates, and nothing is admitted.
    expect(await statusOf(ask())).not.toBe(200);
    const direct = await agents.server.mcp?.(
      new Request(`${s.url}/mcp`, { method: "POST", headers: mcpHeaders(token), body: MCP_BODY }),
    );
    expect(direct?.status).toBe(503);
    expect(
      await agents.coordinator.submitWorkItem({
        title: "Late",
        source: { type: "manual", deliveryId: "late-1" },
        requester: { kind: "user", id: OWNER },
        dedupeKey: "manual:late-1",
        workflow: "acme.triage",
      } as never),
    ).toMatchObject({ ok: false, error: { code: "unavailable" } });
    watched.release();
    await closing;
  }, 90_000);

  it("lets an authenticated request in flight finish before it closes what that request uses", async () => {
    const w = await world();
    const watched = watchedGateway();
    const s = await start(w, { hooksPort: 0 }, { gateway: watched.gateway, drainMs: 30_000 });
    const hooksPort = s.agents?.hooks?.port;
    if (hooksPort === undefined) throw new Error("no hooks listener");
    const agents = s.agents;
    if (!agents) throw new Error("no agents");
    const token = await agents.factoryMcp()?.sessions.issue({
      runId: "r_lifecycle",
      scopes: ["work.get"],
      expiresAt: Date.now() + 600_000,
    });
    if (!token) throw new Error("no factory MCP");

    // An authenticated request whose body is still arriving: admitted, and in flight.
    const url = new URL(`${s.url}/mcp`);
    let inFlight: ReturnType<typeof request> | undefined;
    const answer = new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(
        url,
        {
          method: "POST",
          agent: false,
          headers: { ...mcpHeaders(token), "content-length": String(Buffer.byteLength(MCP_BODY)) },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            body += chunk;
          });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on("error", reject);
      req.write(MCP_BODY.slice(0, 10));
      inFlight = req;
    });
    await until(() => agents.input.inFlight() === 1, "admitted the request");

    const closing = s.close();
    // Shutdown waits for it: nothing the request may use is closed yet.
    expect(await stillPending(closing, 500)).toBe(pending);
    expect(agents.input.state).toBe("draining");
    expect(watched.closes).toEqual([]);
    // While it drains, a signed webhook delivery is not admitted (P2-R3d M2): the listener is still
    // open, and answers so that the sender retries.
    expect(await statusOf(deliver(hooksPort))).not.toBe(200);
    inFlight?.end(MCP_BODY.slice(10));
    const done = await answer;
    expect(done.status).toBe(200);
    expect(done.body).toContain('"tools"');
    await closing;
    expect(watched.closes).toEqual(["gateway"]);

    // The refused delivery may have left a pending admission: the next start replays it, rather
    // than refuse to start (P2-R3f H1), and the sender's retry is the same one run.
    const again = await start(w, { hooksPort }, { gateway: watchedGateway().gateway });
    expect((await deliver(hooksPort)).status).toBe(200);
    const runs = (await (await fetch(`${again.url}/api/v0/runs`)).json()) as {
      workItem?: { title?: string };
    }[];
    expect(runs.filter((r) => r.workItem?.title === "Checkout failed")).toHaveLength(1);
  }, 120_000);
});

describe("solo mode with MCP (P2-R3a H1, the factory up side)", () => {
  it("hands the server its connection routes, through the input gate", async () => {
    const w = await world({ mcp: true });
    const gateway = fakeMcpGateway();
    const s = await start(w, {}, { mcpGateway: gateway.runtime });
    const connections = s.agents?.server.connections;
    if (!connections) throw new Error("no connection routes in solo mode");
    // The routes P2-F47 answers on solo loopback: the team bot's subject, the preflight's.
    expect(connections.teamSubject).toBe("bot:acme");
    expect([...connections.host.servers.keys()]).toEqual(["tracker"]);
    await s.agents?.stopInput();
    expect(() =>
      (connections.broker.preflight as (...a: unknown[]) => unknown)("bot:acme", "tracker"),
    ).toThrow(/starting or stopping/);
  }, 90_000);
});

describe("the input gate", () => {
  it("admits only while open, counts what it admitted until it settles, and drains with a bound", async () => {
    const gate = inputGate();
    expect(
      gate.run(
        () => "in",
        () => "refused",
      ),
    ).toBe("refused");
    gate.open();
    let release!: () => void;
    const held = gate.run(
      () =>
        new Promise<string>((resolve) => {
          release = () => resolve("done");
        }),
      () => Promise.resolve("refused"),
    );
    expect(
      gate.run(
        () => "sync",
        () => "refused",
      ),
    ).toBe("sync");
    expect(() =>
      gate.run(
        () => {
          throw new Error("thrown");
        },
        () => "refused",
      ),
    ).toThrow("thrown");
    expect(gate.inFlight()).toBe(1);
    // Draining: nothing more is admitted, and the drain gives up after its bound.
    expect(await gate.drain(50)).toBe(false);
    expect(gate.state).toBe("draining");
    expect(
      gate.run(
        () => "late",
        () => "refused",
      ),
    ).toBe("refused");
    const drained = gate.drain(30_000);
    release();
    expect(await held).toBe("done");
    expect(await drained).toBe(true);
    expect(gate.inFlight()).toBe(0);
  });

  it("passes each method of an object through it, keeping other properties as they are", () => {
    const gate = inputGate();
    const target = { servers: new Map([["tracker", 1]]), count: (n: number) => n + 1 };
    const wrapped = gated(gate, target);
    expect(() => wrapped.count(1)).toThrow(/starting or stopping/);
    gate.open();
    expect(wrapped.count(1)).toBe(2);
    expect(wrapped.servers).toBe(target.servers);
    expect({ ...wrapped }.count(2)).toBe(3);
  });
});
