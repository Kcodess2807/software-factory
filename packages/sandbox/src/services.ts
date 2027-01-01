import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { type RunnerService, type RunnerSpec, validateRef } from "@agentrail/contracts";
import { emptyProxyEnvironment } from "./gateway.ts";
import { SandboxError } from "./index.ts";
import { TRANSPORT_TIMEOUT_MS } from "./transport.ts";

type Services = NonNullable<RunnerSpec["services"]>;
/** Return stdout on exit zero, reject otherwise. Only network inspection needs the output. */
export type SidecarExec = (args: readonly string[], signal?: AbortSignal) => Promise<string>;
export type SidecarOptions = {
  runId: string;
  exec?: SidecarExec;
  /** The same owner/scope labels as the workload, for crash recovery. */
  labels?: Readonly<Record<string, string>>;
};
export type SidecarGroup = { destroy(): Promise<void> };

const run = promisify(execFile);
const docker: SidecarExec = async (args, signal) => {
  try {
    const { stdout } = await run("docker", args, {
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      timeout: TRANSPORT_TIMEOUT_MS,
      killSignal: "SIGKILL",
      ...(signal && { signal }),
    });
    if (args[0] === "inspect" && stdout.trim() !== "true")
      throw new SandboxError("unavailable", "Service exited");
    return stdout;
  } catch (error) {
    // A failed run may not have reached container creation.
    if (args[0] === "rm" && /No such container/i.test((error as { stderr?: string }).stderr ?? ""))
      return "";
    // execFile errors contain the command, including service environment and probe arguments.
    throw new SandboxError("unavailable", "Docker sidecar operation failed");
  }
};

function isolatedPool(pool: unknown): boolean {
  if (!pool || typeof pool !== "object" || !("Subnet" in pool) || typeof pool.Subnet !== "string")
    return false;
  if ("Gateway" in pool && pool.Gateway !== "") return false;
  const [address, bits, extra] = pool.Subnet.split("/");
  const family = isIP(address ?? "");
  return (
    !!family &&
    extra === undefined &&
    /^(0|[1-9]\d*)$/.test(bits ?? "") &&
    Number(bits) <= (family === 4 ? 32 : 128)
  );
}

// Older engines can accept the driver options but still assign a host gateway.
async function verifyIsolation(exec: SidecarExec, network: string, signal: AbortSignal) {
  let pools: unknown;
  try {
    pools = JSON.parse(
      await exec(["network", "inspect", "--format", "{{json .IPAM.Config}}", network], signal),
    );
  } catch {
    signal.throwIfAborted();
    throw new SandboxError("unavailable", "Could not inspect Docker sidecar network");
  }
  if (!Array.isArray(pools) || !pools.length || !pools.every(isolatedPool))
    throw new SandboxError("unavailable", "Could not verify Docker sidecar network isolation");
}

function milliseconds(duration: string) {
  const units: Record<string, number> = {
    s: 1000,
    m: 60000,
    h: 3600000,
    d: 86400000,
    w: 604800000,
  };
  return Math.min(
    TRANSPORT_TIMEOUT_MS,
    Number(duration.slice(0, -1)) * (units[duration.slice(-1)] ?? 0),
  );
}

// A test adapter can ignore cancellation. Never let it hold readiness open.
async function probe(exec: SidecarExec, args: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  let abort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    await Promise.race([exec(args, signal), aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function ready(
  exec: SidecarExec,
  name: string,
  check: RunnerService["healthcheck"],
  signal: AbortSignal,
) {
  // timeout bounds each probe. The overall deadline also bounds long intervals and retry counts.
  const timeout = milliseconds(check?.timeout ?? "30s");
  const deadline = AbortSignal.timeout(TRANSPORT_TIMEOUT_MS);
  const stop = AbortSignal.any([signal, deadline]);
  const command = check
    ? ["exec", name, ...check.cmd]
    : ["inspect", "--format", "{{.State.Running}}", name];
  try {
    for (let left = check?.retries ?? 3; left > 0; left--) {
      stop.throwIfAborted();
      try {
        await probe(exec, command, AbortSignal.any([stop, AbortSignal.timeout(timeout)]));
        return;
      } catch {
        stop.throwIfAborted();
        if (left > 1)
          await delay(milliseconds(check?.interval ?? "1s"), undefined, { signal: stop });
      }
    }
  } catch {
    signal.throwIfAborted();
  }
  throw new SandboxError("timeout", "Docker sidecar did not become ready");
}

/**
 * Own a new internal bridge, never join an existing network. Start the whole group before
 * probing so a service can depend on a sibling. The caller removes the workload before destroy.
 */
export async function startSidecarServices(
  networkName: string,
  services: Services,
  options: SidecarOptions,
  signal: AbortSignal = new AbortController().signal,
): Promise<SidecarGroup> {
  signal.throwIfAborted();
  const plan = structuredClone(services);
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(networkName) ||
    ["host", "none", "bridge"].includes(networkName) ||
    !options.runId ||
    !validateRef("runner.schema.json#/$defs/RunnerSpec/properties/services", plan).ok
  )
    throw new SandboxError("invalid", "Invalid sidecar network or service declaration");
  const exec = options.exec ?? docker;
  const labels = Object.entries({ ...options.labels, "sf-sidecar": options.runId }).flatMap(
    ([key, value]) => ["--label", `${key}=${value}`],
  );
  const containers = new Map<string, RunnerService>();
  let closing: Promise<void> | undefined;
  async function cleanup() {
    signal.removeEventListener("abort", abort);
    const removals = await Promise.allSettled(
      [...containers.keys()].map(async (name) => {
        await exec(["rm", "-f", "-v", name]);
        containers.delete(name);
      }),
    );
    if (removals.some((r) => r.status === "rejected"))
      throw new SandboxError("unavailable", "Could not remove Docker sidecars");
    await exec(["network", "rm", networkName]);
  }
  function destroy() {
    closing ??= cleanup().catch((error) => {
      closing = undefined;
      throw error;
    });
    return closing;
  }
  function abort() {
    void destroy().catch(() => {}); // Explicit destroy can retry cleanup.
  }
  // Do not interrupt create/run mid-command: wait for the daemon's bounded response before
  // removing by name. A failed network create must never remove somebody else's bridge.
  // An internal bridge still assigns an address to the host by default.
  // Require isolation for both families, including daemon-enabled IPv6.
  await exec([
    "network",
    "create",
    "--internal",
    "-o",
    "com.docker.network.bridge.gateway_mode_ipv4=isolated",
    "-o",
    "com.docker.network.bridge.gateway_mode_ipv6=isolated",
    ...labels,
    networkName,
  ]);
  let started = false;
  try {
    await verifyIsolation(exec, networkName, signal);
    for (const [alias, service] of Object.entries(plan)) {
      signal.throwIfAborted();
      const name = `sf-p2-04-${randomUUID()}`;
      containers.set(name, service);
      const args = [
        "run",
        "--detach",
        "--name",
        name,
        "--network",
        networkName,
        "--network-alias",
        alias,
        ...labels,
        "--security-opt",
        "no-new-privileges:true",
        "--cap-drop",
        "ALL",
        "--memory",
        "512m",
        "--pids-limit",
        "128",
        "--cpus",
        "1",
        "--read-only",
        "--tmpfs",
        "/tmp:rw,nosuid,nodev",
        ...emptyProxyEnvironment,
      ];
      // Official images otherwise start as root and require SETUID/CHOWN. Keep the
      // capabilities dropped and use the image's service account and disposable data.
      if (/^(?:docker\.io\/library\/)?postgres[:@]/.test(service.image))
        args.push(
          "--user",
          "postgres",
          "--tmpfs",
          "/var/run/postgresql:rw,nosuid,nodev,mode=1777",
          "--env",
          "PGDATA=/tmp/pgdata",
        );
      if (/^(?:docker\.io\/library\/)?redis[:@]/.test(service.image))
        args.push("--user", "redis", "--tmpfs", "/data:rw,nosuid,nodev,mode=1777");
      for (const [key, value] of Object.entries(service.env ?? {}))
        args.push("--env", `${key}=${value}`);
      for (const port of service.ports ?? []) args.push("--expose", String(port));
      await exec([...args, service.image]);
    }
    for (const [name, service] of containers) await ready(exec, name, service.healthcheck, signal);
    signal.throwIfAborted();
    signal.addEventListener("abort", abort, { once: true });
    started = true;
    return { destroy };
  } finally {
    if (!started) await destroy();
  }
}
