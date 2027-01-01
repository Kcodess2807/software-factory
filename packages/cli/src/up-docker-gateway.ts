/**
 * `factory up --agents` on Docker: P1-30's egress gateway (ADR-0011) behind P1-32's sandbox seam.
 *
 * A Docker sandbox has no network. Its only way out is the gateway, which reaches exactly the
 * model proxy and the git proxy on this host's loopback and, for the model proxy, puts the lane's
 * token in place of the harness's placeholder key. The agent stage asks for that token by name on
 * the model proxy's authority. Each lane has a name of its own: sibling lanes of one run (fanout
 * branches on one worker) hold different leases and tokens, so the lane's provider renames the
 * run's binding to the lane's before the box is made (`bindModelLane`, P2-R3f H2). This module
 * keeps each open lane's token in memory, hands it to the gateway only for that lane's name and
 * authority, and forgets it when the lane closes. A worker relay shares one authority between Git
 * and model traffic, so its token is bound to the model path.
 *
 * The gateway image is built from this repository, once per machine:
 *
 *   docker build -f go/factory-net/Dockerfile.gateway -t agentrail-egress-gateway:local go/factory-net
 *
 * Without it, an attempt is refused with that command instead of starting a box with open egress.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { bindModelLane, modelLaneBindingName } from "@agentrail/agent-stage";
import type { SandboxProvider } from "@agentrail/sandbox";
import { createDockerProvider } from "@agentrail/sandbox/docker";
import { defaultPreviewGatewayImage } from "@agentrail/sandbox/preview";
import { checkoutRoot, type InstallPathOptions, installPrefix } from "./install-paths.ts";
import type { AgentSandboxes, SandboxMcp } from "./up-sandboxes.ts";

export const GATEWAY_IMAGE = "agentrail-egress-gateway:local";
function shellArgument(value: string): string {
  return /^[\w./:-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

export function gatewayBuild(options: InstallPathOptions = {}, image = GATEWAY_IMAGE) {
  const prefix = installPrefix(options.executablePath);
  const context = prefix
    ? join(prefix, "share/factory/gateway")
    : join(checkoutRoot(options.checkoutRoot), "go/factory-net");
  const file = prefix ? "" : ` -f ${shellArgument(join(context, "Dockerfile.gateway"))}`;
  return {
    context,
    command: `docker build${file} -t ${shellArgument(image)} ${shellArgument(context)}`,
  };
}

/** Used only when a runner names no image: a runner for agents should always name one. */
export const DEFAULT_AGENT_IMAGE = "agentrail-agent-runner:local";

type Resolve = NonNullable<Parameters<typeof createDockerProvider>[0]["resolveSecret"]>;

export type DockerGatewayOptions = InstallPathOptions & {
  gatewayImage?: string;
  previewGatewayImage?: string;
  /** Whether this Docker host needs a preview gateway (tests inject). */
  usesPreviewGateway?: () => boolean;
  /** Whether a local image exists (tests inject). */
  hasImage?: (image: string) => boolean;
  /** Whether the Docker daemon answers (tests inject). */
  dockerUp?: () => boolean;
  /** Builds the provider with the resolver and the MCP gateway, when there is one (tests inject). */
  provider?: (resolveSecret: Resolve, mcpGateway?: SandboxMcp["gateway"]) => SandboxProvider;
  /** Hears when Docker can't enforce the default disk limit. */
  onWarning?: (message: string) => void;
};

/**
 * Whether a local image exists. Synchronous, so it blocks the event loop while it runs: bounded
 * to 15 s (a hung Docker daemon then reads as "not built", and the attempt is refused with the
 * build command instead of stalling every timer in the process; P1-37).
 */
function dockerImageExists(image: string): boolean {
  const result = spawnSync("docker", ["image", "inspect", "--format", "{{.Id}}", image], {
    stdio: "ignore",
    timeout: 15_000,
    killSignal: "SIGKILL",
  });
  return result.status === 0;
}

/** Whether the Docker daemon answers, bounded the same way. */
function dockerRunning(): boolean {
  const result = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
    stdio: "ignore",
    timeout: 15_000,
    killSignal: "SIGKILL",
  });
  return result.status === 0;
}

function dockerUsesPreviewGateway(): boolean {
  if (process.platform !== "linux") return true;
  const result = spawnSync("docker", ["info", "--format", "{{.OperatingSystem}}"], {
    encoding: "utf8",
    timeout: 15_000,
    killSignal: "SIGKILL",
  });
  return result.status === 0 && result.stdout.includes("Docker Desktop");
}

export const DOCKER_NOT_RUNNING =
  "Docker isn't running, or this user can't reach it (`docker info` failed). Start Docker; agent stages in Docker pools fail until it answers";

const SANDBOX_ENV = {
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  LANG: "C.UTF-8",
};

export function dockerGatewaySandboxes(options: DockerGatewayOptions = {}): AgentSandboxes {
  const gatewayImage = options.gatewayImage ?? GATEWAY_IMAGE;
  const previewGatewayImage = options.previewGatewayImage ?? defaultPreviewGatewayImage;
  // A lane's own binding name → that lane's token, for one authority, while the lane is open.
  const bindings = new Map<string, { token: string; authority: string; relay: boolean }>();
  const bindingFor = ({ name, host }: Parameters<Resolve>[0]) => {
    const binding = bindings.get(name);
    return binding?.authority === host ? binding : undefined;
  };
  // The coordinator's MCP gateway (P2-39): its own per-lease bindings first, then the model's.
  let mcp: SandboxMcp | undefined;
  const resolveSecret: Resolve = Object.assign(
    async (binding: Parameters<Resolve>[0]) =>
      (await mcp?.resolveSecret(binding)) ?? bindingFor(binding)?.token,
    { relayModel: (binding: Parameters<Resolve>[0]) => bindingFor(binding)?.relay === true },
  );
  let provider: SandboxProvider | undefined;
  const hasImage = options.hasImage ?? dockerImageExists;
  const dockerUp = options.dockerUp ?? dockerRunning;
  const missingImage = () =>
    `the Docker egress gateway image ${gatewayImage} isn't built on this machine. Run: ${gatewayBuild(options, gatewayImage).command}`;
  return {
    types: ["docker"],
    preflight() {
      if (!dockerUp()) return [DOCKER_NOT_RUNNING];
      const problems = hasImage(gatewayImage) ? [] : [missingImage()];
      if (
        (options.usesPreviewGateway ?? dockerUsesPreviewGateway)() &&
        !hasImage(previewGatewayImage)
      )
        problems.push(
          `the Docker preview gateway image ${previewGatewayImage} is missing; Docker stages will have no preview. Install it before running preview stages.`,
        );
      return problems;
    },
    async open(context) {
      if (!hasImage(gatewayImage))
        return {
          ok: false,
          error: dockerUp()
            ? { code: "gateway_missing", message: missingImage() }
            : { code: "docker_unavailable", message: DOCKER_NOT_RUNNING },
        };
      provider ??= (
        options.provider ??
        ((resolve, mcpGateway) =>
          createDockerProvider({
            image: DEFAULT_AGENT_IMAGE,
            containerNamePrefix: "agentrail-agent",
            gatewayImage,
            previewGatewayImage,
            resolveSecret: resolve,
            ...(mcpGateway ? { mcpGateway } : {}),
            ...(options.onWarning ? { onWarning: options.onWarning } : {}),
          }))
      )(resolveSecret, mcp?.gateway);
      const { port, pathname } = new URL(context.modelProxyUrl);
      if (!port)
        return {
          ok: false,
          error: { code: "gateway_config", message: "the model proxy has no explicit port" },
        };
      const authority = `127.0.0.1:${port}`;
      const basePath = pathname.replace(/\/+$/, "");
      const modelProxyUrl = `http://${authority}${basePath}`;
      const name = modelLaneBindingName(context.runId, randomUUID());
      bindings.set(name, { token: context.runToken, authority, relay: basePath === "/model" });
      let closed = false;
      const shared = provider;
      // The shared provider, with every box this lane makes bound to the lane's own token.
      const box: SandboxProvider = {
        id: shared.id,
        capabilities: () => shared.capabilities(),
        list: (labels) => shared.list(labels),
        create: (spec, signal) => shared.create(bindModelLane(spec, context.runId, name), signal),
      };
      return {
        ok: true,
        value: {
          sandboxes: {
            docker: {
              provider: box,
              env: SANDBOX_ENV,
              reach: "loopback",
              modelProxyUrl,
            },
          },
          modelProxyUrl,
          async close() {
            if (closed) return;
            closed = true;
            bindings.delete(name);
          },
        },
      };
    },
    async close() {
      bindings.clear();
    },
    useMcp(next) {
      mcp = next;
      // A provider made before it (none is: it is called before any lane) would lack the gateway.
      provider = undefined;
    },
  };
}
