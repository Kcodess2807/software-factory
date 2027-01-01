import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  defaultEgress,
  egressAllowlist,
  type HarnessFactory,
  modelBaseUrl,
  modelBindingName,
  modelBindings,
} from "@agentrail/agent-stage";
import {
  noCapabilities,
  SandboxError,
  type SandboxProvider,
  type SandboxSpec,
} from "@agentrail/sandbox";
import { gatewayRoutes, type ResolveSandboxSecret } from "@agentrail/sandbox/gateway";
import type { AgentStageOutcome, GitProxy, GitSessionRequest } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { sandboxSpec } from "../../agent-stage/src/sandbox-spec.ts";
import { baseRequest, memoryBlobs } from "../../agent-stage/test/support.ts";
import {
  DOCKER_NOT_RUNNING,
  dockerGatewaySandboxes,
  GATEWAY_IMAGE,
  gatewayBuild,
} from "../src/up-docker-gateway.ts";
import { laneExecutor } from "../src/up-executor.ts";
import type { AttemptLane } from "../src/up-sandboxes.ts";

const context = (runId: string, runToken: string) => ({
  runId,
  stage: { id: "implement", attempt: 1 },
  pool: {
    name: "docker",
    spec: { providers: [{ type: "docker", isolation: "container" as const }] },
  },
  runToken,
  modelProxyUrl: "http://127.0.0.1:7360",
});

type Routes = Awaited<ReturnType<typeof gatewayRoutes>>["routes"];
/** What the fake Docker provider's `create` throws: the gateway it would have started. */
class Provisioned extends Error {
  readonly routes: Routes;
  constructor(routes: Routes) {
    super("no box in this test");
    this.routes = routes;
  }
}

/**
 * The Docker provider as `factory up` builds it, with its resolver, minus Docker: `create`
 * resolves the box's gateway as the real one does when it provisions (`gatewayRoutes`), then
 * throws it (`Provisioned`) in place of a box. `onCreate` may hold a creation open first.
 */
function setup(
  hasImage = true,
  dockerUp = true,
  onCreate?: (spec: SandboxSpec, routes: Routes, signal?: AbortSignal) => Promise<void>,
) {
  let resolve: ResolveSandboxSecret | undefined;
  const sandboxes = dockerGatewaySandboxes({
    hasImage: () => hasImage,
    usesPreviewGateway: () => false,
    dockerUp: () => dockerUp,
    provider: (r): SandboxProvider => {
      resolve = r;
      return {
        id: "docker",
        capabilities: () => ({ ...noCapabilities, egressControl: true, secretInjection: true }),
        list: async () => [],
        async create(spec, signal) {
          const { routes } = await gatewayRoutes(spec, r);
          await onCreate?.(spec, routes, signal);
          throw new Provisioned(routes);
        },
      };
    },
  });
  return {
    sandboxes,
    /** The resolver itself, as a box made without its lane's provider would reach it. */
    resolve: Object.assign(async (b: Parameters<ResolveSandboxSecret>[0]) => resolve?.(b), {
      relayModel: (b: Parameters<ResolveSandboxSecret>[0]) => resolve?.relayModel?.(b) ?? false,
    }),
  };
}

const GIT = "127.0.0.1:7400";

/** The spec the agent stage builds for a box in `lane`, by its own steps (`runAgentAttempt`). */
function specFor(lane: AttemptLane, runId: string): SandboxSpec {
  const entry = lane.sandboxes.docker;
  if (!entry) throw new Error("the lane has no Docker provider");
  const modelProxyUrl = entry.modelProxyUrl ?? lane.modelProxyUrl;
  const capabilities = entry.provider.capabilities();
  const egress = defaultEgress({
    allow: egressAllowlist([modelProxyUrl, `http://${GIT}/session`], {}),
    providerType: "docker",
    isolation: "container",
    capabilities,
  });
  if (!egress.ok) throw new Error(egress.error.message);
  const bindings = modelBindings({
    runId,
    modelProxyUrl,
    network: egress.value,
    isolation: "container",
    capabilities,
    providerType: "docker",
  });
  if (!bindings.ok) throw new Error(bindings.error.message);
  return sandboxSpec({
    providerType: "docker",
    runner: {},
    ttlMs: 10_000,
    network: egress.value,
    labels: {},
    ...(bindings.value ? { secretBindings: bindings.value } : {}),
  });
}

/** The gateway routes a box made through `lane` gets, or the gateway's refusal. */
async function provision(lane: AttemptLane, spec: SandboxSpec): Promise<Routes | string> {
  const provider = lane.sandboxes.docker?.provider;
  if (!provider) throw new Error("the lane has no Docker provider");
  try {
    await provider.create(spec);
  } catch (error) {
    if (error instanceof Provisioned) return error.routes;
    if (error instanceof SandboxError) return `refused: ${error.message}`;
    throw error;
  }
  throw new Error("the fake provider made a box");
}

/**
 * Whose fake grant a box's model route carries, by name, so a failure never prints a grant:
 * one of `grants`' keys, `another` for any other value, `none` for no token, or the refusal.
 */
function whose(result: Routes | string, grants: Readonly<Record<string, string>>, host: string) {
  if (typeof result === "string") return result;
  const token = result.find((route) => route.host === host)?.token;
  if (token === undefined) return "none";
  return Object.entries(grants).find(([, grant]) => grant === token)?.[0] ?? "another";
}

describe("factory up --agents on Docker: the egress gateway", () => {
  it("accepts loopback and refuses a Linux bridge Git destination for Unix workers", async () => {
    const model = "127.0.0.1:7360";
    const git = "127.0.0.1:7400";
    const bridge = "172.17.0.1:7400";
    const config = (gitHost: string) =>
      gatewayRoutes(
        {
          ttlMs: 10_000,
          network: { mode: "allowlist", allow: [gitHost, model] },
          secretBindings: [{ name: modelBindingName("r_1"), host: model }],
        },
        async () => "test-token-model",
      );
    await expect(config(bridge)).rejects.toThrow("Invalid Docker egress destination");
    await expect(config(git)).resolves.toEqual({
      routes: [
        { host: git, port: 7400 },
        { host: model, port: 7360, token: "test-token-model" },
      ],
    });
  });

  it("preserves the model relay base path and scopes the shared port's credentials", async () => {
    const { sandboxes, resolve } = setup();
    const host = "127.0.0.1:7360";
    const lane = await sandboxes.open(
      { ...context("r_1", "test-token-model"), modelProxyUrl: `http://${host}/model/` },
      new AbortController().signal,
    );
    if (!lane.ok) throw new Error(lane.error.message);
    try {
      const base = lane.value.sandboxes.docker?.modelProxyUrl;
      expect(base).toBe(`http://${host}/model`);
      expect(modelBaseUrl("codex", lane.value.modelProxyUrl)).toBe(
        `http://${host}/model/openai/v1`,
      );
      expect(modelBaseUrl("claude-code", lane.value.modelProxyUrl)).toBe(
        `http://${host}/model/anthropic`,
      );
      const routes = await provision(lane.value, {
        ttlMs: 10_000,
        network: { mode: "allowlist", allow: [host] },
        secretBindings: [{ name: modelBindingName("r_1"), host }],
      });
      expect(routes).toEqual([{ host, port: 7360, token: "test-token-model", relay: true }]);
      // The run's name alone, without the lane's provider, resolves nothing.
      expect(await resolve({ name: modelBindingName("r_1"), host })).toBeUndefined();
    } finally {
      await lane.value.close();
    }
  });

  it("hands a lane's token to the gateway only for that lane's run and the model proxy's authority", async () => {
    const { sandboxes, resolve } = setup();
    const signal = new AbortController().signal;
    const model = "127.0.0.1:7360";
    const grants = { one: "sfrun_test-one" };
    const lane = await sandboxes.open(context("r_1", grants.one), signal);
    if (!lane.ok) throw new Error(lane.error.message);
    expect(lane.value.modelProxyUrl).toBe("http://127.0.0.1:7360");
    expect(lane.value.sandboxes.docker).toMatchObject({ reach: "loopback" });
    expect(whose(await provision(lane.value, specFor(lane.value, "r_1")), grants, model)).toBe(
      "one",
    );
    // Another run's binding through the lane, its own on another authority (the git proxy), or
    // the lane's run name without the lane's provider: nothing.
    expect(whose(await provision(lane.value, specFor(lane.value, "r_2")), grants, model)).toBe(
      "refused: Missing or invalid gateway binding",
    );
    expect(
      await provision(lane.value, {
        ttlMs: 10_000,
        network: { mode: "allowlist", allow: [model, GIT] },
        secretBindings: [{ name: modelBindingName("r_1"), host: GIT }],
      }),
    ).toBe("refused: Missing or invalid gateway binding");
    expect(await resolve({ name: modelBindingName("r_1"), host: model })).toBeUndefined();
    expect(await resolve({ name: "anything", host: model })).toBeUndefined();
    await lane.value.close();
    await lane.value.close();
    expect(whose(await provision(lane.value, specFor(lane.value, "r_1")), grants, model)).toBe(
      "refused: Missing or invalid gateway binding",
    );
  });

  // P2-R3f H2: sibling lanes of one run (fanout branches on one worker) hold different leases.
  for (const first of ["b1", "b2"] as const) {
    const second = first === "b1" ? "b2" : "b1";
    it(`P2-R3f H2: sibling lanes each resolve their own lease's token; ${first} closes first`, async () => {
      const { sandboxes } = setup();
      const model = "127.0.0.1:7360";
      const grants = { b1: "test-token-model-b1", b2: "test-token-model-b2" };
      const signal = new AbortController().signal;
      // Both open before either box's spec is resolved.
      const opened = {
        b1: await sandboxes.open(context("r_fanout", grants.b1), signal),
        b2: await sandboxes.open(context("r_fanout", grants.b2), signal),
      };
      if (!opened.b1.ok || !opened.b2.ok) throw new Error("open failed");
      const lanes = { b1: opened.b1.value, b2: opened.b2.value };
      const resolved = async (branch: "b1" | "b2") =>
        whose(await provision(lanes[branch], specFor(lanes[branch], "r_fanout")), grants, model);
      expect(await resolved("b1")).toBe("b1");
      expect(await resolved("b2")).toBe("b2");

      await lanes[first].close();
      expect(await resolved(second)).toBe(second);
      expect(await resolved(first)).toBe("refused: Missing or invalid gateway binding");

      await lanes[second].close();
      expect(await resolved(second)).toBe("refused: Missing or invalid gateway binding");
      expect(await resolved(first)).toBe("refused: Missing or invalid gateway binding");
    });
  }

  it("lets a canceled attempt stop the sandbox it is creating", async () => {
    const signals: unknown[] = [];
    const { sandboxes } = setup(true, true, async (_spec, _routes, signal) => {
      signals.push(signal);
    });
    const { signal } = new AbortController();
    const lane = await sandboxes.open(context("r_1", "sfrun_test-one"), signal);
    if (!lane.ok) throw new Error(lane.error.message);
    try {
      const attempt = new AbortController().signal;
      const spec = specFor(lane.value, "r_1");
      const created = lane.value.sandboxes.docker?.provider.create(spec, attempt);
      await expect(created).rejects.toBeInstanceOf(Provisioned);
      expect(signals).toEqual([attempt]);
    } finally {
      await lane.value.close();
    }
  });

  it("refuses with the build command when the gateway image isn't built", async () => {
    const { sandboxes } = setup(false);
    const lane = await sandboxes.open(
      context("r_1", "sfrun_test-one"),
      new AbortController().signal,
    );
    expect(lane).toMatchObject({ ok: false, error: { code: "gateway_missing" } });
    if (!lane.ok) expect(lane.error.message).toContain(gatewayBuild().command);
  });

  it("says Docker isn't running instead of calling the image missing", async () => {
    const { sandboxes } = setup(false, false);
    const lane = await sandboxes.open(
      context("r_1", "sfrun_test-one"),
      new AbortController().signal,
    );
    expect(lane).toMatchObject({
      ok: false,
      error: { code: "docker_unavailable", message: DOCKER_NOT_RUNNING },
    });
  });

  it("reports Docker and the gateway image at startup", () => {
    expect(setup(true, true).sandboxes.preflight?.()).toEqual([]);
    expect(setup(true, false).sandboxes.preflight?.()).toEqual([DOCKER_NOT_RUNNING]);
    const missing = setup(false, true).sandboxes.preflight?.() ?? [];
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain(gatewayBuild().command);
  });
});

/**
 * P2-R3f H2 across the layers: `factory worker`'s executor (`laneExecutor`, with each attempt's
 * own lease token) runs the real agent stage, which builds each box's spec and asks the Docker
 * lane's provider for it. Only the box itself is fake: its gateway is resolved as Docker's is.
 */
describe("P2-R3f H2: two sibling attempts through the agent stage and the Docker lanes", () => {
  const model = "127.0.0.1:7360";
  const grants = { b1: "test-token-model-b1", b2: "test-token-model-b2" };
  // Each attempt's git session is on a port of its own, so a box's spec says whose it is.
  const gitPorts = { b1: 7401, b2: 7402 };
  type Branch = keyof typeof grants;
  const branchOf = (spec: SandboxSpec) =>
    (Object.keys(gitPorts) as Branch[]).find(
      (b) =>
        spec.network?.mode === "allowlist" &&
        spec.network.allow.includes(`127.0.0.1:${gitPorts[b]}`),
    );

  async function siblings() {
    const held = new Map<Branch, { spec: SandboxSpec; routes: Routes; release(): void }>();
    const ready = Promise.withResolvers<void>();
    const { sandboxes, resolve } = setup(true, true, async (spec, routes) => {
      const branch = branchOf(spec);
      if (!branch) throw new Error("a box for no attempt");
      const release = Promise.withResolvers<void>();
      held.set(branch, { spec, routes, release: () => release.resolve() });
      if (held.size === 2) ready.resolve();
      await release.promise;
    });
    // Each attempt opens its git session after its lane: none goes on until both lanes are open.
    const opening = new Set<Branch>();
    const bothOpen = Promise.withResolvers<void>();
    const gitProxy: GitProxy = {
      async open(request: GitSessionRequest) {
        const branch = request.stage.branch as Branch;
        opening.add(branch);
        if (opening.size === 2) bothOpen.resolve();
        await bothOpen.promise;
        return {
          ok: true,
          value: {
            id: `session-${branch}`,
            remoteUrl: `http://127.0.0.1:${gitPorts[branch]}/session-${branch}`,
            expiresAt: request.expiresAt,
          },
        };
      },
      pushes: async () => ({ ok: true, value: [] }),
      close: async () => {},
    };
    const executor = laneExecutor({
      sandboxes,
      modelProxyUrl: `http://${model}`,
      // The worker's: the token of the lease the runner assigned this attempt (`worker.ts`).
      token: async (request) => grants[request.stage.branch as Branch],
      deps: {
        gitProxy,
        gitCredential: async () => ({
          ok: false,
          error: { code: "credential_unavailable", message: "a worker holds no forge credential" },
        }),
        blobs: memoryBlobs(),
        skills: { fetch: async () => ({ ok: false, error: { code: "none", message: "none" } }) },
      },
      // Never started: the attempt ends when its box can't be made.
      harnesses: () => ({ "claude-code": (() => undefined) as unknown as HarnessFactory }),
    });
    const run = (branch: Branch): Promise<AgentStageOutcome> => {
      const request = baseRequest({
        runId: "r_fanout",
        stage: "implement",
        baseSha: "a".repeat(40),
        agent: {
          meta: { name: "fixture", description: "Triage.", permissions: "read_only" },
          instructions: "Triage.",
          digest: `sha256:${"a".repeat(64)}`,
        },
        outputs: [{ name: "triage", type: "factory/triage" }],
      });
      request.stage = { id: "implement", attempt: 1, branch };
      request.pool = {
        name: "docker",
        spec: { providers: [{ type: "docker", isolation: "container" }] },
      };
      return executor.run(request, {
        signal: new AbortController().signal,
        heartbeat: async () => true,
        heartbeatMs: 60_000,
      });
    };
    /** Whose grant a held box's gateway gets if it is resolved again now. */
    const again = async (branch: Branch) => {
      const box = held.get(branch);
      if (!box) throw new Error(`no box for ${branch}`);
      try {
        return whose((await gatewayRoutes(box.spec, resolve)).routes, grants, model);
      } catch (error) {
        return `refused: ${(error as Error).message}`;
      }
    };
    return { held, ready: ready.promise, run, again };
  }

  for (const first of ["b1", "b2"] as const) {
    const second = first === "b1" ? "b2" : "b1";
    it(`each box gets its own lease's model token; ${first} finishes first`, async () => {
      const s = await siblings();
      const runs = { b1: s.run("b1"), b2: s.run("b2") };
      await s.ready;
      const box = (branch: Branch) => s.held.get(branch) as { routes: Routes; release(): void };
      expect(whose(box("b1").routes, grants, model)).toBe("b1");
      expect(whose(box("b2").routes, grants, model)).toBe("b2");

      // The fake box is never made: the attempt ends there, and the executor closes its lane.
      const ended = { kind: "failed", error: { code: "sandbox_failed" } };
      box(first).release();
      expect(await runs[first]).toMatchObject(ended);
      expect(await s.again(second)).toBe(second);
      expect(await s.again(first)).toBe("refused: Missing or invalid gateway binding");

      box(second).release();
      expect(await runs[second]).toMatchObject(ended);
      expect(await s.again(second)).toBe("refused: Missing or invalid gateway binding");
    });
  }
});

it("uses the shipped gateway context and reports its build command", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sf-p1-39-gateway-")));
  try {
    const executablePath = join(root, "bin", "factory");
    mkdirSync(join(root, "bin"));
    writeFileSync(executablePath, "");
    const installed = join(root, "share/factory/gateway");
    const checkout = gatewayBuild({ executablePath: null });
    expect(checkout).toEqual({
      context: resolve(import.meta.dirname, "../../../go/factory-net"),
      command: expect.stringContaining(
        resolve(import.meta.dirname, "../../../go/factory-net/Dockerfile.gateway"),
      ),
    });
    const command = `docker build -t agentrail-egress-gateway:local ${installed}`;
    expect(gatewayBuild({ executablePath })).toEqual({ context: installed, command });
    const sandboxes = dockerGatewaySandboxes({
      executablePath,
      hasImage: () => false,
      dockerUp: () => true,
    });
    const lane = await sandboxes.open(
      context("r_1", "sfrun_test-one"),
      new AbortController().signal,
    );
    expect(lane).toMatchObject({
      ok: false,
      error: {
        code: "gateway_missing",
        message: expect.stringContaining(command),
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("passes absolute gateway paths to the shell from an unrelated directory", () => {
  const checkoutRoot = "/tmp/operator's checkout";
  const build = gatewayBuild({ executablePath: null, checkoutRoot });
  const args = execFileSync("sh", ["-c", `docker() { printf '%s\\n' "$@"; }; ${build.command}`], {
    cwd: tmpdir(),
    encoding: "utf8",
  })
    .trimEnd()
    .split("\n");
  expect(args).toEqual([
    "build",
    "-f",
    join(checkoutRoot, "go/factory-net/Dockerfile.gateway"),
    "-t",
    "agentrail-egress-gateway:local",
    join(checkoutRoot, "go/factory-net"),
  ]);
});

it("identifies the missing optional preview gateway image at startup", () => {
  const sandboxes = dockerGatewaySandboxes({
    dockerUp: () => true,
    hasImage: (image) => image === GATEWAY_IMAGE,
    previewGatewayImage: "sf-p2-f73-gateway:test",
    usesPreviewGateway: () => true,
  });
  expect(sandboxes.preflight?.()).toEqual([
    expect.stringMatching(/sf-p2-f73-gateway:test.*no preview/),
  ]);
});
