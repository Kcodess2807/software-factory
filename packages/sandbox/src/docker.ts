import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  emptyProxyEnvironment,
  gatewayRelay,
  gatewayRoutes,
  gatewaySocketDir,
  type McpGateway,
  prepareGateway,
  type ResolveSandboxSecret,
  removeGatewayVolume,
} from "./gateway.ts";
import { noCapabilities, SandboxError, type SandboxProvider, type SandboxSpec } from "./index.ts";
import { type DockerPreview, prepareDockerPreview, previewNamespace } from "./preview.ts";
import { positiveNumber, referenceProvider, unsupported } from "./reference.ts";
import { type SidecarGroup, startSidecarServices } from "./services.ts";
import { capture, TRANSPORT_TIMEOUT_MS } from "./transport.ts";

/** Baseline flags. A provider with a resolver also advertises secretInjection. */
export const dockerCapabilities = Object.freeze({
  ...noCapabilities,
  egressControl: true,
  exposedPorts: true,
});

const host = createHash("sha256")
  .update(`${hostname()}:${process.getuid?.()}${previewNamespace ? ":" + previewNamespace : ""}`)
  .digest("hex")
  .slice(0, 16);
const ownerLabel = "io.agentrail.owner";
const scopeLabel = "io.agentrail.scope";
export const dockerProcessOwner = `${host}-${process.pid}`;

export function isDeadDockerOwner(owner: string): boolean {
  const [machine, pid, extra] = owner.split("-");
  if (machine !== host || !pid || !/^[1-9]\d{0,9}$/.test(pid) || extra !== undefined) return false;
  try {
    process.kill(Number(pid), 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export function dockerOwnerLabels(scope: string): Record<string, string> {
  return { [scopeLabel]: scope, [ownerLabel]: dockerProcessOwner };
}

export type DockerSandboxSpec = SandboxSpec;

const execDocker = promisify(execFile);
// Docker reports these at container creation, before the workload starts.
const unsupportedQuota =
  /storage.opt.*(?:supported only|not supported|unsupported)|(?:does not support|unsupported).*storage.opt|unknown (?:storage )?option.*size|quota.*not supported/i;

export function createDockerProvider(options: {
  image: string;
  containerNamePrefix?: string;
  /** Apply the untrusted verifier's user and kernel restrictions. */
  untrusted?: boolean;
  /** Locally built, trusted factory-net gateway image. Used only for non-empty allowlists. */
  gatewayImage?: string;
  /** Trusted Node image for Docker Desktop's isolated preview gateway. */
  previewGatewayImage?: string;
  /** Resolves a run-scoped binding outside the sandbox. */
  resolveSecret?: ResolveSandboxSecret;
  /** Trusted host-local MCP listener, exposed as gateway.factory.internal:<port>.
   * Each run must explicitly allow that authority and supply its binding. */
  mcpGateway?: McpGateway;
  /** Called once if `defaultDiskGiB` can't be enforced and sandboxes start without a quota. */
  onWarning?: (message: string) => void;
}): SandboxProvider {
  const docker = (args: readonly string[]) => ({ command: "docker", args });
  // Docker refuses `--cpus` above the host's CPU count (a GitHub runner for a private repository
  // has 2), so a runner's request is capped at what the Docker host has. Asked once; if Docker
  // can't say, the request is passed through as given.
  let hostCpus: Promise<number | undefined> | undefined;
  const dockerHostCpus = () =>
    (hostCpus ??= capture(docker(["info", "--format", "{{.NCPU}}"])).then(
      (out) => {
        const n = Number.parseInt(out.toString("utf8").trim(), 10);
        return Number.isSafeInteger(n) && n > 0 ? n : undefined;
      },
      () => undefined,
    ));
  // The containerd image store accepts `--storage-opt size=` and does not enforce it.
  let quotaIgnored: Promise<boolean> | undefined;
  const dockerIgnoresQuota = () =>
    (quotaIgnored ??= capture(docker(["info", "--format", "{{json .DriverStatus}}"])).then(
      (out) => out.toString("utf8").includes("io.containerd.snapshotter"),
      () => false,
    ));
  let quotaUnsupported = false;
  let quotaWarned = false;
  async function startContainer(args: string[], resources: SandboxSpec["resources"]) {
    const quota = resources?.diskGiB ?? resources?.defaultDiskGiB;
    if (quota !== undefined) {
      positiveNumber(quota, "diskGiB", false);
      if (!quotaUnsupported && (await dockerIgnoresQuota())) quotaUnsupported = true;
      if (!quotaUnsupported) {
        try {
          await execDocker(
            "docker",
            ["run", "--storage-opt", `size=${Math.ceil(quota * 1024)}M`, ...args.slice(1)],
            {
              env: { PATH: process.env.PATH, HOME: process.env.HOME },
              timeout: TRANSPORT_TIMEOUT_MS,
              killSignal: "SIGKILL",
            },
          );
          return;
        } catch (error) {
          const { code, killed, stderr } = error as {
            code?: number;
            killed?: boolean;
            stderr?: string;
          };
          if (killed) throw new SandboxError("timeout", "Starting the Docker sandbox timed out");
          if (code !== 125 || !unsupportedQuota.test(stderr ?? "")) {
            throw new SandboxError(
              "unavailable",
              "Could not start sandbox container with a disk quota",
            );
          }
          quotaUnsupported = true;
        }
      }
      if (resources?.diskGiB !== undefined)
        unsupported("disk size limits on this Docker storage driver");
      if (!quotaWarned) {
        quotaWarned = true;
        options.onWarning?.(
          `Docker can't enforce the default ${quota} GiB disk limit on this host, so sandboxes run without one`,
        );
      }
    }
    await capture(docker(args));
  }
  const prefix = options.containerNamePrefix ?? "sf-p0-06";
  let startup: Promise<void> | undefined;

  async function reapStale() {
    const found = await capture(
      docker([
        "ps",
        "-a",
        "--no-trunc",
        "--filter",
        `label=${scopeLabel}=${prefix}`,
        "--format",
        `{{.ID}} {{.Label "${ownerLabel}"}}`,
      ]),
    );
    for (const line of found.toString().trim().split("\n")) {
      const [id, owner] = line.split(" ");
      if (!id || !/^[a-f0-9]{64}$/.test(id) || !owner || !isDeadDockerOwner(owner)) continue;
      await remove(id, `id=${id}`);
    }
    const networks = await capture(
      docker([
        "network",
        "ls",
        "--filter",
        "label=sf-sidecar",
        "--filter",
        `label=${scopeLabel}=${prefix}`,
        "--no-trunc",
        "--format",
        `{{.ID}} {{.Label "${ownerLabel}"}}`,
      ]),
    );
    for (const line of networks.toString().trim().split("\n")) {
      const [id, owner] = line.split(" ");
      if (!id || !/^[a-f0-9]{64}$/.test(id) || !owner || !isDeadDockerOwner(owner)) continue;
      await capture(docker(["network", "rm", "--force", id]));
    }
    const volumes = await capture(
      docker([
        "volume",
        "ls",
        "--filter",
        `label=${scopeLabel}=${prefix}`,
        "--format",
        `{{.Name}} {{.Label "${ownerLabel}"}}`,
      ]),
    );
    for (const line of volumes.toString().trim().split("\n")) {
      const [name, owner] = line.split(" ");
      if (name && owner && isDeadDockerOwner(owner)) await removeGatewayVolume(name);
    }
  }

  function start() {
    startup ??= reapStale().catch((error) => {
      startup = undefined;
      throw error;
    });
    return startup;
  }

  async function remove(container: string, filter: string) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await capture(docker(["rm", "--force", container]));
        return;
      } catch (error) {
        if (error instanceof SandboxError && error.code === "timeout") throw error;
        const found = await capture(docker(["ps", "-a", "-q", "--filter", filter]));
        if (!found.length) return;
        // A stopped --rm container is already being removed by Docker, and `rm --force` fails
        // while that runs. Removing a large writable layer can take seconds on a small CI runner;
        // Docker finishes it on its own, so don't wait for it (waiting counted against the gate's
        // time and made gates time out).
        const state = await capture(
          docker(["inspect", "--format", "{{.State.Status}}", container]),
        ).then(
          (out) => out.toString("utf8").trim(),
          () => "",
        );
        if (state === "" || state === "removing") return;
        await delay(100);
      }
    }
    throw new SandboxError("unavailable", "Could not remove sandbox container");
  }

  const provider = referenceProvider({
    id: "docker",
    isolation: "container",
    capabilities: Object.freeze({
      ...dockerCapabilities,
      secretInjection: !!options.resolveSecret,
    }),
    async provision(id, spec: DockerSandboxSpec, signal) {
      const allowlist = spec.network?.mode === "allowlist";
      if (spec.devcontainer !== undefined && spec.image === undefined) {
        throw new SandboxError("invalid", "Resolve devcontainer to an image before provisioning");
      }

      const image = spec.image ?? options.image;
      if (!image || image.startsWith("-"))
        throw new SandboxError("invalid", "Invalid image reference");
      const name = `${prefix}-${id}`;
      const root = `/tmp/${name}`;
      const gatewayName = `${name}-gateway`;
      const args = ["run", "--detach", "--init", "--rm", "--name", name];
      for (const [key, value] of Object.entries({ ...spec.labels, ...dockerOwnerLabels(prefix) })) {
        args.push("--label", `${key}=${value}`);
      }
      if (options.untrusted) {
        args.push("--user", "65534:65534", "--env", "HOME=/tmp");
      }
      const services =
        spec.services && Object.keys(spec.services).length ? spec.services : undefined;
      const networkName = "sf-p2-04-" + id;
      if (services && spec.network?.mode === "allow-all")
        throw new SandboxError("invalid", "Sidecars require an isolated Docker network");
      if (options.untrusted || allowlist || services)
        args.push("--cap-drop=ALL", "--security-opt=no-new-privileges");
      if (spec.network?.mode !== "allow-all")
        args.push(...emptyProxyEnvironment, "--network", services ? networkName : "none");
      const pids = spec.resources?.pids ?? (options.untrusted ? 512 : undefined);
      if (pids !== undefined) {
        positiveNumber(pids, "pids");
        args.push("--pids-limit", String(pids));
      }
      if (spec.resources?.cpus !== undefined) {
        positiveNumber(spec.resources.cpus, "cpus", false);
        const available = await dockerHostCpus();
        const cpus =
          available === undefined ? spec.resources.cpus : Math.min(spec.resources.cpus, available);
        args.push("--cpus", String(cpus));
      }
      if (spec.resources?.memoryMiB !== undefined) {
        positiveNumber(spec.resources.memoryMiB, "memoryMiB");
        args.push("--memory", `${spec.resources.memoryMiB}m`);
      }

      await start();
      const invoke = (argv: readonly string[], opts?: { stdin?: boolean }) =>
        docker(opts?.stdin === false ? ["exec", name, ...argv] : ["exec", "-i", name, ...argv]);
      const policy = await gatewayRoutes(spec, options.resolveSecret, options.mcpGateway);
      const { routes, connect } = policy;
      const hasGateway = routes.length > 0 || !!connect;
      const seconds = Math.ceil(spec.ttlMs / 1000) + 5;
      let preview: DockerPreview | undefined;
      let sidecars: SidecarGroup | undefined;
      let released = false;
      const destroy = async () => {
        if (released) return;
        // Force-removing PID 1 tears down the entire workload PID namespace,
        // including detached preview servers. Attempt independent sidecars even
        // if the daemon fails one removal; a later destroy can retry each one.
        const results = await Promise.allSettled([
          remove(name, `name=^/${name}$`),
          ...(hasGateway ? [remove(gatewayName, `name=^/${gatewayName}$`)] : []),
        ]);
        const cleanup = await Promise.allSettled([
          hasGateway ? removeGatewayVolume(gatewayName) : undefined,
          preview?.close(),
          sidecars?.destroy(),
        ]);
        for (const result of [...results, ...cleanup])
          if (result.status === "rejected") throw result.reason;
        released = true;
      };
      try {
        // The reference timer starts after provision returns. Leave a grace period for provision
        // so very short leases still start, then let Docker enforce crash-time expiration.
        let activate: (() => Promise<void>) | undefined;
        if (services) {
          // After readiness only destroy() can detach the workload before removing its network.
          signal?.throwIfAborted();
          const startup = new AbortController();
          const cancel = () => startup.abort(signal?.reason);
          signal?.addEventListener("abort", cancel, { once: true });
          try {
            sidecars = await startSidecarServices(
              networkName,
              services,
              {
                runId: spec.labels?.["io.agentrail.run"] ?? id,
                labels: dockerOwnerLabels(prefix),
              },
              startup.signal,
            );
          } finally {
            signal?.removeEventListener("abort", cancel);
          }
          signal?.throwIfAborted();
        }
        if (spec.ports?.length) {
          try {
            const os = (
              await capture(docker(["info", "--format", "{{.OperatingSystem}}"]))
            ).toString();
            preview = await prepareDockerPreview({
              name: `${name}-preview`,
              ports: spec.ports,
              desktop: process.platform !== "linux" || os.includes("Docker Desktop"),
              seconds: seconds + 120,
              labels: dockerOwnerLabels(prefix),
              ...(options.previewGatewayImage ? { gatewayImage: options.previewGatewayImage } : {}),
              remove,
              removeVolume: removeGatewayVolume,
            });
          } catch {
            // A preview is optional. Start the same sandbox without a preview mount or relay.
          }
        }
        if (hasGateway) {
          const ownerLabels = Object.entries(dockerOwnerLabels(prefix)).flatMap(([key, value]) => [
            "--label",
            `${key}=${value}`,
          ]);
          activate = await prepareGateway(
            gatewayName,
            options.gatewayImage ?? "agentrail-egress-gateway:local",
            ownerLabels,
            policy,
            seconds,
          );
          if (connect) {
            for (const key of ["HTTPS_PROXY", "https_proxy"])
              args.push("--env", `${key}=http://127.0.0.1:${connect.port}`);
            for (const key of ["NO_PROXY", "no_proxy"])
              args.push("--env", `${key}=host.docker.internal,127.0.0.1,gateway.factory.internal`);
          }
          if (routes.some((route) => route.host.startsWith("gateway.factory.internal:")))
            args.push("--add-host", "gateway.factory.internal:127.0.0.1");
          args.push(
            "--add-host",
            "host.docker.internal:127.0.0.1",
            "--mount",
            `type=volume,src=${gatewayName},dst=${gatewaySocketDir},readonly,volume-nocopy`,
          );
        }
        async function startWorkload(preview: DockerPreview | undefined) {
          const workloadArgs = preview ? [...args, "--mount", preview.mount] : [...args];
          if (hasGateway || preview) {
            const ready = `${root}-listening`;
            workloadArgs.push(
              "--entrypoint",
              "python3",
              image,
              "-I",
              "-c",
              gatewayRelay,
              String(seconds),
              ready,
              preview ? (spec.ports?.join(",") ?? "") : "",
              ...routes.map((route) => String(route.port)),
              ...(connect ? [String(connect.port)] : []),
            );
            await startContainer(workloadArgs, spec.resources);
            await capture(
              invoke(
                [
                  "python3",
                  "-c",
                  "import os,sys,time\ndeadline=time.monotonic()+30\nwhile not os.path.exists(sys.argv[1]):\n if time.monotonic() >= deadline: sys.exit(1)\n time.sleep(0.05)",
                  ready,
                ],
                { stdin: false },
              ),
            );
          } else {
            await startContainer(
              [...workloadArgs, "--entrypoint", "sleep", image, String(seconds)],
              spec.resources,
            );
          }
        }
        try {
          await startWorkload(preview);
        } catch (error) {
          if (!preview) throw error;
          // A bind mount can be present but unwritable to the relay (e.g. under SELinux).
          await remove(name, `name=^/${name}$`);
          await preview.close();
          preview = undefined;
          await startWorkload(undefined);
        }
        await capture(
          invoke(["python3", "-c", "import sys; assert sys.version_info >= (3, 12)"], {
            stdin: false,
          }),
        );
        await capture(invoke(["mkdir", "-m", "700", root], { stdin: false }));
        // The gateway lease begins after a potentially slow sandbox image pull.
        await activate?.();
        signal?.throwIfAborted();
      } catch (error) {
        await destroy();
        throw error;
      }

      return {
        root,
        invoke,
        ...(preview
          ? { expose: preview.expose }
          : spec.ports?.length
            ? {
                async expose() {
                  throw new SandboxError("unsupported", "Docker preview unavailable; no preview");
                },
              }
            : {}),
        async stop() {
          if (hasGateway || preview || sidecars) return destroy();
          await capture(docker(["stop", "--time", "0", name]));
        },
        destroy,
      };
    },
  });
  return {
    ...provider,
    async list(labels) {
      await start();
      return provider.list(labels);
    },
  };
}
