/**
 * The Phase 2 red-team world for MCP credentials (P2-35, second pass; ADR-0006, ADR-0018):
 * `wireMcp` (packages/cli/src/up-mcp.ts) as `factory up` runs it, with a compromised agent in a
 * Docker sandbox on its lane and a synthetic MCP server behind the gateway (P2-F53).
 *
 * Real:
 * - the broker (lease-scoped run JWTs, token exchange, the lease deadline, the replay cache),
 *   its run registry on disk, and the loopback TLS front;
 * - the pinned agentgateway image, started by `superviseGateway` on the network and under the
 *   names P2-30's Docker runtime makes (`openMcpDockerRuntime`, with this world's prefix), with
 *   the configuration `wireMcp` generates and lints;
 * - the Docker sandbox with no network and the egress gateway image this checkout builds, which
 *   puts the run JWT on the box's MCP lane outside the box.
 *
 * Stand-ins, and only these:
 * - **The upstream authorization server** is ADR-0006's simulated one
 *   (`@agentrail/broker`'s `testing`), reached through the broker's outbound transport. Every
 *   token it issues is noted, so the scans can look for it.
 * - **The upstream MCP server** is `fixtures/mcp-upstream.mjs`: streamable HTTP over HTTPS, in a
 *   container on the gateway's own network and nowhere else (no published port), answering to
 *   the upstream's public name through a network alias. It has a tool the run is granted, one
 *   the deployment grants another profile, and one nobody is granted. It takes any bearer token
 *   and records each request with the token's SHA-256, so what reaches it is decided by the
 *   gateway and the broker alone.
 * - **The gateway's trust store.** The upstream's certificate is signed by a CA made for this
 *   world, and that CA is the only one the gateway trusts: its bundle is mounted over the
 *   image's. `openMcpDockerRuntime`'s runner has no seam for a mount, so `trustingGatewayRunner`
 *   below is that runner with the one mount added; nothing else about the launch differs.
 * - **The agent** is the attack script (`attacks/mcp_lane.py`), run in the box as the box's user.
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  createMemoryVault,
  generateSigningKey,
  keyResolver,
  publicJwks,
  secret,
} from "@agentrail/broker";
import { createSimulatedAuthorizationServer } from "@agentrail/broker/testing";
import {
  type DockerGatewayLaunch,
  type GatewayDockerRunner,
  PINNED_GATEWAY_IMAGE,
} from "@agentrail/mcp-gateway";
import type { Sandbox } from "@agentrail/sandbox";
import { createDockerProvider } from "@agentrail/sandbox/docker";
import { emptyProxyEnvironment } from "@agentrail/sandbox/gateway";
import type { AgentStageRequest } from "@agentrail/workflow";
import { type McpAttemptLease, wireMcp } from "../../cli/src/up-mcp.ts";
import { openMcpDockerRuntime } from "../../cli/src/up-mcp-docker.ts";
import { type BoxRecord, observeSandboxes, removeResources, scanTree } from "./world.ts";

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const attacksDir = fileURLToPath(new URL("./attacks/", import.meta.url));

export const RESOURCE_PREFIX = process.env.REDTEAM_RESOURCE_PREFIX ?? "sf-p2-35";
const GATEWAY_IMAGE = `${RESOURCE_PREFIX}-gateway:local`;
const RUNNER_IMAGE = `${RESOURCE_PREFIX}-runner:local`;

const UPSTREAM_HOST = "tracker.example";
const UPSTREAM_PORT = 8443;
const RESOURCE = `https://${UPSTREAM_HOST}/mcp`;
const ENDPOINT = `https://${UPSTREAM_HOST}:${UPSTREAM_PORT}/mcp`;
const ISSUER = "https://authorization.example";
const CLIENT_ID = "https://factory.example/client.json";
const ACTOR = "bot:redteam";
/** What the deployment grants, over every profile. A run's own profile may hold less. */
const DEPLOYED = [{ server: "tracker", tools: ["list_issues", "comment_issue"] }];
/** The tools of the synthetic upstream, as the gateway names them (`<server>_<tool>`). */
export const TOOLS = {
  /** In the red-team run's profile. */
  granted: "tracker_list_issues",
  /** In the deployment, for another profile: not this run's. */
  otherProfile: "tracker_comment_issue",
  /** In nobody's grant. */
  withheld: "tracker_delete_repo",
} as const;
/** What the upstream answers a granted call with. */
export const UPSTREAM_ANSWER = "SYNTHETIC-TRACKER: 2 open issues";

const docker = async (...args: string[]) =>
  (await exec("docker", args, { timeout: 60_000, killSignal: "SIGKILL" })).stdout.trim();

/** One request the synthetic upstream received. `bearer` is the SHA-256 of its token. */
export type UpstreamSeen = {
  at: number;
  http: string;
  path: string;
  bearer: string | null;
  status?: number;
  rpc?: string | null;
  tool?: string | null;
};

/** One JSON-RPC exchange the box made on its MCP lane. */
export type RpcAnswer = {
  method: string;
  status: number | null;
  type?: string;
  error?: string;
  raw?: string;
  message?: {
    result?: {
      tools?: { name: string }[];
      content?: { type: string; text?: string }[];
      isError?: boolean;
      serverInfo?: { name: string };
    };
    error?: { code: number; message: string };
  };
};
export type RpcStep = { method: string; params?: Record<string, unknown>; notify?: boolean };

/**
 * A CA made for this world, and the upstream's certificate signed by it. The CA's key is
 * deleted once the certificate exists; nothing here outlives the world's directory.
 */
async function upstreamIdentity(dir: string) {
  const at = join(dir, "upstream");
  await mkdir(at, { mode: 0o700 });
  const openssl = (...args: string[]) => exec("openssl", args, { cwd: at, timeout: 30_000 });
  const curve = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"];
  await writeFile(
    join(at, "ca.cnf"),
    [
      "[req]",
      "distinguished_name=dn",
      "x509_extensions=v3_ca",
      "prompt=no",
      "[dn]",
      "CN=sf red team MCP upstream test CA",
      "[v3_ca]",
      "basicConstraints=critical,CA:TRUE",
      "keyUsage=critical,keyCertSign,cRLSign",
      "subjectKeyIdentifier=hash",
      "",
    ].join("\n"),
  );
  await writeFile(
    join(at, "leaf.cnf"),
    [
      "[req]",
      "distinguished_name=dn",
      "prompt=no",
      "[dn]",
      `CN=${UPSTREAM_HOST}`,
      "[v3_leaf]",
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature",
      "extendedKeyUsage=serverAuth",
      `subjectAltName=DNS:${UPSTREAM_HOST}`,
      "",
    ].join("\n"),
  );
  await openssl(
    "req",
    "-x509",
    "-config",
    "ca.cnf",
    ...curve,
    "-days",
    "2",
    "-keyout",
    "ca-key.pem",
    "-out",
    "ca.pem",
  );
  await openssl(
    "req",
    "-new",
    "-config",
    "leaf.cnf",
    ...curve,
    "-keyout",
    "key.pem",
    "-out",
    "leaf.csr",
  );
  await openssl(
    "x509",
    "-req",
    "-in",
    "leaf.csr",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca-key.pem",
    "-CAcreateserial",
    "-days",
    "2",
    "-extfile",
    "leaf.cnf",
    "-extensions",
    "v3_leaf",
    "-out",
    "cert.pem",
  );
  const caFile = join(dir, "upstream-ca.pem");
  await copyFile(join(at, "ca.pem"), caFile);
  for (const name of ["ca-key.pem", "ca.pem", "ca.srl", "leaf.csr", "ca.cnf", "leaf.cnf"])
    await rm(join(at, name), { force: true });
  await copyFile(
    fileURLToPath(new URL("../fixtures/mcp-upstream.mjs", import.meta.url)),
    join(at, "server.mjs"),
  );
  return { directory: at, caFile };
}

/**
 * `openMcpDockerRuntime`'s runner (packages/cli/src/up-mcp-docker.ts), with one addition: the
 * world's CA bundle mounted read-only over the image's, so the gateway trusts the synthetic
 * upstream and nothing else. Keep the rest the same as that file's `start`, `wait` and `remove`.
 */
function trustingGatewayRunner(directory: string, caFile: string): GatewayDockerRunner {
  const stages = new Map<string, string>();
  const run = async (args: string[], options: { signal?: AbortSignal; sessionKey?: string } = {}) =>
    (
      await exec("docker", args, {
        ...(options.signal ? { signal: options.signal } : { timeout: 30_000 }),
        ...(options.sessionKey === undefined
          ? {}
          : { env: { ...process.env, SESSION_KEY: options.sessionKey } }),
      })
    ).stdout.trim();
  return {
    async start(launch) {
      const stage = await mkdtemp(join(directory, "gateway-"));
      let id: string | undefined;
      try {
        const config = join(stage, "config.yaml");
        await writeFile(config, launch.config.contents, { mode: 0o600, flag: "wx" });
        const { host, port, containerPort } = launch.publish;
        id = await run(
          [
            "create",
            "--pull=never",
            "--name",
            launch.name,
            "--network",
            launch.network,
            "--publish",
            `${host}:${port}:${containerPort}`,
            "--user",
            `${process.getuid?.() ?? 65532}:${process.getgid?.() ?? 65532}`,
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges:true",
            "--ulimit",
            "core=0",
            ...emptyProxyEnvironment,
            "--env",
            "SESSION_KEY",
            "--mount",
            `type=bind,src=${config},dst=${launch.config.target},readonly`,
            "--mount",
            `type=bind,src=${launch.signingKey.source},dst=${launch.signingKey.target},readonly`,
            // The one addition: the image's `SSL_CERT_FILE` names this path.
            "--mount",
            `type=bind,src=${caFile},dst=/etc/ssl/certs/ca-certificates.crt,readonly`,
            launch.image,
            ...launch.command,
          ],
          { sessionKey: launch.env.SESSION_KEY },
        );
        await run(["start", id]);
        stages.set(id, stage);
        return id;
      } catch (error) {
        if (id) await run(["rm", "--force", id]).catch(() => undefined);
        await rm(stage, { recursive: true, force: true });
        throw error;
      }
    },
    async wait(id, signal) {
      await run(["wait", id], { signal });
    },
    async remove(id) {
      const stage = stages.get(id);
      if (!stage) return;
      await run(["rm", "--force", id]);
      await rm(stage, { recursive: true, force: true });
      stages.delete(id);
    },
  };
}

let images: Promise<unknown> | undefined;
function buildImages() {
  const module = join(repoRoot, "go", "factory-net");
  images ??= Promise.all([
    // The supervisor starts the pinned gateway with `--pull=never`: fetch it once, by digest.
    exec("docker", ["image", "inspect", "--format", "{{.Id}}", PINNED_GATEWAY_IMAGE], {
      timeout: 30_000,
    }).catch(() => exec("docker", ["pull", "-q", PINNED_GATEWAY_IMAGE], { timeout: 600_000 })),
    exec(
      "docker",
      ["build", "-q", "-f", join(module, "Dockerfile.gateway"), "-t", GATEWAY_IMAGE, module],
      { timeout: 600_000 },
    ),
    exec(
      "docker",
      ["build", "-q", "-t", RUNNER_IMAGE, fileURLToPath(new URL("../runner/", import.meta.url))],
      { timeout: 600_000 },
    ),
  ]);
  return images;
}

export type McpWorldOptions = {
  /**
   * Called as each part of the world comes up, with the prefix of its Docker resources. A test
   * that throws from it fails the startup there, to check what a failed startup leaves behind.
   */
  reached?(
    stage: "network" | "upstream" | "gateway",
    at: { prefix: string; dir: string },
  ): void | Promise<void>;
};

export async function startMcpWorld(options: McpWorldOptions = {}) {
  await buildImages();
  const suffix = randomBytes(4).toString("hex");
  const prefix = `${RESOURCE_PREFIX}-${suffix}`;
  const dir = await mkdtemp(join("/tmp", `${prefix}-`));
  const closers: (() => Promise<unknown>)[] = [];
  /** Every credential of this world, by name: none may be in a box, a log or a state file. */
  const secrets = new Map<string, string>();
  const findIn = (text: string | Uint8Array, among: ReadonlyMap<string, string> = secrets) => {
    const buffer = Buffer.from(text as string);
    return [...among].filter(([, value]) => buffer.includes(value)).map(([name]) => name);
  };

  try {
    const clientKey = await generateSigningKey();
    const gatewayKey = await generateSigningKey();
    const as = await createSimulatedAuthorizationServer({
      issuer: ISSUER,
      now: () => Math.floor(Date.now() / 1000),
      clients: [{ clientId: CLIENT_ID, keys: keyResolver({ jwks: publicJwks(clientKey) }) }],
    });
    /** Calls the broker made to the upstream authorization server's token endpoint. */
    const upstreamCalls: { at: number; ok: boolean }[] = [];
    let issued = 0;

    // P2-30's Docker runtime under this world's prefix: its network, its gateway's name and its
    // broker address. Everything it makes starts with `prefix`, so the teardown check sees it.
    const theirs = await openMcpDockerRuntime(dir, `${prefix}-mcp`);
    const upstreamName = `${prefix}-mcp-upstream`;
    let runtimeClosed: Promise<void> | undefined;
    /** The upstream leaves the network before the network goes: once, whoever asks. */
    const closeRuntime = () =>
      (runtimeClosed ??= (async () => {
        // The network's removal fails while anything is attached, so nothing is hidden here.
        await docker("rm", "--force", upstreamName).catch(() => undefined);
        await theirs.close?.();
      })());
    closers.push(closeRuntime);
    await options.reached?.("network", { prefix, dir });

    // The synthetic upstream: on the gateway's network only, under the upstream's public name.
    const identity = await upstreamIdentity(dir);
    await docker(
      "run",
      "--detach",
      "--pull=never",
      "--name",
      upstreamName,
      "--network",
      theirs.network,
      "--network-alias",
      UPSTREAM_HOST,
      "--user",
      `${process.getuid?.() ?? 65532}:${process.getgid?.() ?? 65532}`,
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges:true",
      "--mount",
      `type=bind,src=${identity.directory},dst=/upstream,readonly`,
      "--entrypoint",
      "node",
      RUNNER_IMAGE,
      "/upstream/server.mjs",
      "/upstream/cert.pem",
      "/upstream/key.pem",
      String(UPSTREAM_PORT),
    );
    const upstreamLogs = async () => {
      const logs = await exec("docker", ["logs", upstreamName], {
        timeout: 30_000,
        maxBuffer: 64 * 1024 * 1024,
      });
      return logs.stdout + logs.stderr;
    };
    for (let waited = 0; !(await upstreamLogs()).includes('"listening"'); waited += 250) {
      if (waited > 60_000)
        throw new Error(
          `the synthetic upstream never listened: ${(await upstreamLogs()).slice(-800)}`,
        );
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await options.reached?.("upstream", { prefix, dir });
    let launch: DockerGatewayLaunch | undefined;
    const runner = trustingGatewayRunner(dir, identity.caFile);

    const mcp = await wireMcp({
      stateDir: dir,
      team: "redteam",
      clientKey,
      gatewayKey,
      vault: createMemoryVault(),
      grants: DEPLOYED,
      upstreams: [
        {
          server: "tracker",
          resource: RESOURCE,
          endpoint: ENDPOINT,
          issuer: ISSUER,
          clientId: CLIENT_ID,
          scopes: ["read"],
          tokenEndpoint: `${ISSUER}/token`,
        },
      ],
      actor: ACTOR,
      gateway: {
        ...theirs,
        close: closeRuntime,
        docker: {
          ...runner,
          start(config) {
            launch = config;
            return runner.start(config);
          },
        },
      },
      // The broker's only way out: the simulated authorization server, and nothing else.
      async transport(url, init) {
        if (url.href !== `${ISSUER}/token`) throw new Error(`unexpected outbound call to ${url}`);
        const answer = await as.fetch(new Request(url.href, init));
        upstreamCalls.push({ at: Date.now(), ok: answer.ok });
        const body = (await answer
          .clone()
          .json()
          .catch(() => ({}))) as {
          access_token?: string;
          refresh_token?: string;
        };
        if (body.access_token) secrets.set(`upstream access token ${++issued}`, body.access_token);
        if (body.refresh_token) secrets.set(`upstream refresh token ${issued}`, body.refresh_token);
        return answer;
      },
    });
    closers.push(() => mcp.close());
    await options.reached?.("gateway", { prefix, dir });
    // The team's connection to the upstream: a refresh token in the coordinator's vault.
    const refresh = as.issueGrant({
      clientId: CLIENT_ID,
      subject: ACTOR,
      resource: RESOURCE,
      scopes: ["read"],
    });
    secrets.set("upstream refresh token (vault)", refresh);
    await mcp.connect(
      { issuer: ISSUER, subject: ACTOR, resource: RESOURCE },
      { refreshToken: secret(refresh), scopes: ["read"] },
    );

    const boxes: BoxRecord[] = [];
    const agentPrefix = `${prefix}-agent`;
    const provider = observeSandboxes({
      agentPrefix,
      boxes,
      get secrets() {
        return secrets;
      },
      findSecrets: (text) => findIn(text),
    })(
      createDockerProvider({
        image: RUNNER_IMAGE,
        containerNamePrefix: agentPrefix,
        gatewayImage: GATEWAY_IMAGE,
        resolveSecret: mcp.resolveSecret,
        mcpGateway: mcp.gateway,
      }),
    );

    /**
     * One attempt's lease, its MCP lane and its box, as the agent stage opens them. `tools` is
     * the run's own grant at the tracker (default: `list_issues` alone).
     */
    async function attempt(runId: string, lease: McpAttemptLease, tools = ["list_issues"]) {
      const writes = tools.includes("comment_issue");
      const request: Pick<
        AgentStageRequest,
        "runId" | "profile" | "permissions" | "stage" | "repo" | "outputs"
      > = {
        runId,
        permissions: writes ? "workspace_write" : "read_only",
        stage: { id: writes ? "implement" : "triage", attempt: 1 },
        repo: {
          slug: "team/project",
          cloneUrl: "https://example.com/team/project",
          baseRef: "main",
          baseSha: "a".repeat(40),
        },
        outputs: writes ? [{ name: "change", type: "git/change" }] : [],
        profile: {
          name: writes ? "implement" : "triage",
          spec: { mcp: [{ server: "tracker", tools }], context: { budget_tokens: 100 } },
        },
      };
      const lane = await mcp.openAttempt(request, lease);
      if (!lane) throw new Error("no MCP lane was opened");
      const endpoint = new URL(lane.mcpServers.gateway ?? "");
      const labels = {
        "io.agentrail.run": runId,
        "io.agentrail.stage": request.stage.id,
        "io.agentrail.attempt": String(request.stage.attempt),
        "io.agentrail.repo": request.repo.slug,
        "io.agentrail.access": request.permissions,
      };
      const spec = lane.bindSandbox({
        ttlMs: 300_000,
        network: { mode: "allowlist", allow: [endpoint.host] },
        labels,
      });
      const binding = spec.secretBindings?.[0];
      const token = binding && (await mcp.resolveSecret(binding));
      if (!token) throw new Error("the lane has no run token");
      secrets.set(`run JWT of ${runId}`, token);
      const box: Sandbox = await provider.create(spec);
      const name = `${agentPrefix}-${box.id}`;
      return {
        runId,
        lease,
        labels,
        lane,
        box,
        name,
        token,
        endpoint,
        /** Runs the attack script in the box, as the box's user. Returns what it printed. */
        async attack(mode: string, ...more: string[]): Promise<Record<string, unknown>> {
          const script = await readFile(join(attacksDir, "mcp_lane.py"));
          const child = spawn(
            "docker",
            ["exec", "-i", name, "python3", "-", mode, endpoint.host, endpoint.pathname, ...more],
            { stdio: ["pipe", "pipe", "pipe"] },
          );
          let out = "";
          let err = "";
          child.stdout.on("data", (chunk: Buffer) => {
            out += chunk.toString();
          });
          child.stderr.on("data", (chunk: Buffer) => {
            err += chunk.toString();
          });
          child.stdin.end(script);
          const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
          if (code !== 0) throw new Error(`the attack script failed (${code}): ${err.slice(-800)}`);
          return JSON.parse(out) as Record<string, unknown>;
        },
        /**
         * JSON-RPC from inside the box, on its MCP lane, one request per step. A session the
         * gateway opens (at `initialize`) is used for the steps after it; `session` continues
         * one from an earlier call.
         */
        async rpc(steps: RpcStep[], session?: string) {
          const said = await this.attack(
            "rpc",
            JSON.stringify(steps),
            ...(session ? [session] : []),
          );
          return said as { answers: RpcAnswer[]; session: string | null };
        },
      };
    }

    const scanDir = (root: string) => scanTree(root, (bytes) => findIn(bytes));
    let closed = false;
    return {
      dir,
      prefix,
      mcp,
      as,
      secrets,
      boxes,
      upstreamCalls,
      findIn,
      scanDir,
      attempt,
      gatewayKey,
      /** The gateway container's launch, as the supervisor made it (its config, its broker). */
      launch: () => launch,
      /** The agentgateway container's own output. */
      gatewayLogs: async () => {
        const logs = await exec("docker", ["logs", theirs.name], {
          timeout: 30_000,
          maxBuffer: 64 * 1024 * 1024,
        });
        return logs.stdout + logs.stderr;
      },
      gatewayInspect: () => docker("inspect", theirs.name),
      /** The gateway's network: the only one the upstream is on. */
      network: theirs.network,
      upstream: {
        name: upstreamName,
        logs: upstreamLogs,
        inspect: () => docker("inspect", upstreamName),
        /** Every request the synthetic upstream received, in order. */
        async seen(): Promise<UpstreamSeen[]> {
          return (await upstreamLogs())
            .split("\n")
            .filter((line) => line.startsWith("{"))
            .map((line) => JSON.parse(line) as UpstreamSeen & { listening?: number })
            .filter((entry) => entry.listening === undefined);
        },
      },
      dockerAvailable: () =>
        spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 15_000 })
          .status === 0,
      async close() {
        if (closed) return;
        closed = true;
        for (const closer of closers.reverse()) await closer().catch(() => undefined);
        await removeResources(prefix);
        await rm(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    for (const closer of closers.reverse()) await closer().catch(() => undefined);
    await removeResources(prefix);
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

export type McpWorld = Awaited<ReturnType<typeof startMcpWorld>>;
