/** From a runner and a pool to a sandbox: the provider, the spec, the egress policy. */
import type { IsolationTier, PoolSpec, RunnerSpec } from "@agentrail/contracts";
import type {
  EgressPolicy,
  SandboxCapabilities,
  SandboxProvider,
  SandboxSpec,
} from "@agentrail/sandbox";
import { SandboxError } from "@agentrail/sandbox";
import { fail, ok, type Step } from "./errors.ts";

/** One sandbox provider the executor can use, keyed by the pool's provider `type`. */
export type SandboxEntry = {
  provider: SandboxProvider;
  /**
   * The base environment of every process in the sandbox: `PATH` and `LANG`
   * at least, as they are inside the box. Never credentials.
   */
  env: Readonly<Record<string, string>>;
  /**
   * How the box reaches the git proxy. Default `loopback`: the Docker provider relays the box's
   * loopback ports to the host proxies through its egress gateway (ADR-0011), so a loopback git
   * session URL works unchanged on Linux and macOS.
   */
  reach?: "loopback" | "docker";
  /** The model proxy as this provider's boxes see it. Default: the executor's `modelProxyUrl`. */
  modelProxyUrl?: string;
};

export type ChosenProvider = {
  type: string;
  isolation: IsolationTier;
  entry: SandboxEntry;
  reach: "loopback" | "docker";
};

/** The pool's first provider the executor has and the runner accepts. */
export function chooseProvider(
  poolName: string,
  pool: PoolSpec,
  runner: RunnerSpec,
  sandboxes: Readonly<Record<string, SandboxEntry>>,
): Step<ChosenProvider> {
  const accepted = runner.isolation;
  for (const candidate of pool.providers) {
    const entry = sandboxes[candidate.type];
    if (!entry) continue;
    if (runner.services && Object.keys(runner.services).length && candidate.type !== "docker")
      continue;
    if (accepted && !accepted.includes(candidate.isolation)) continue;
    return ok({
      type: candidate.type,
      isolation: candidate.isolation,
      entry,
      reach: entry.reach ?? "loopback",
    });
  }
  const types = pool.providers.map((p) => `${p.type} (${p.isolation})`).join(", ") || "none";
  return fail(
    "no_sandbox_provider",
    `pool ${poolName} offers ${types}; none is configured on this worker${accepted ? ` with isolation ${accepted.join(" or ")}` : ""}`,
    false,
  );
}

const UNITS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/** `10m`, `8h`, `7d` → milliseconds. */
export function parseDuration(text: string): number | undefined {
  const match = /^([1-9][0-9]*)([smhdw])$/.exec(text);
  if (!match) return undefined;
  return Number(match[1]) * (UNITS[match[2] as string] as number);
}

/** Time for setup and teardown on top of the attempt's own limit. */
export const SETUP_MARGIN_MS = 15 * 60_000;
export const DEFAULT_TTL_MS = 2 * 3_600_000;

/** The sandbox lifetime: the attempt's wall-clock limit plus a margin, capped by the runner's TTL. */
export function sandboxTtl(runner: RunnerSpec, maxMinutes: number | undefined): number {
  const runnerTtl = runner.lifetime?.ttl ? parseDuration(runner.lifetime.ttl) : undefined;
  const fromLimit =
    maxMinutes !== undefined ? Math.ceil(maxMinutes * 60_000) + SETUP_MARGIN_MS : undefined;
  const candidates = [runnerTtl, fromLimit].filter((n): n is number => n !== undefined);
  return candidates.length > 0 ? Math.min(...candidates) : DEFAULT_TTL_MS;
}

/** `host[:port]` of a URL, for an egress allowlist. `undefined` for URLs without a host (`file:`). */
export function hostPattern(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (!parsed.hostname) return undefined;
    return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  } catch {
    return undefined;
  }
}

/** The hosts the box may reach: the proxies it was given, plus what the runner allows. */
export function egressAllowlist(urls: readonly string[], runner: RunnerSpec): string[] {
  const hosts = urls.map(hostPattern).filter((h): h is string => h !== undefined);
  return [...new Set([...hosts, ...(runner.egress?.allow ?? [])])];
}

export type EgressInput = {
  allow: readonly string[];
  providerType: string;
  isolation: IsolationTier;
  capabilities: SandboxCapabilities;
};

/**
 * The default egress decision: an allowlist where the provider controls
 * egress; no policy for a `direct` (unisolated, trusted solo) provider, which
 * has nothing to enforce it with; refused otherwise.
 */
export function defaultEgress(input: EgressInput): Step<EgressPolicy | undefined> {
  if (input.capabilities.egressControl) return ok({ mode: "allowlist", allow: [...input.allow] });
  if (input.isolation === "direct") return ok(undefined);
  return fail(
    "egress_unsupported",
    `the ${input.providerType} provider can't restrict egress to ${input.allow.join(", ") || "the proxies"}`,
    false,
  );
}

/**
 * The name of the run's model-proxy binding in `SandboxSpec.secretBindings`, as the executor
 * builds the spec. The egress gateway puts the token it resolves to in place of the harness's
 * placeholder key outside the box (ADR-0011). Sibling lanes of one run (fanout branches, each
 * with its own lease and token) build the same name, so a provider they share renames it to
 * the lane's own first (`bindModelLane`).
 */
export function modelBindingName(runId: string): string {
  return `model-proxy:${runId}`;
}

/** One lane's own model binding name: the run's, then the lane's id after a `/` (P2-R3f H2). */
export function modelLaneBindingName(runId: string, lane: string): string {
  return `${modelBindingName(runId)}/${lane}`;
}

/**
 * The spec with the run's model binding renamed to one lane's own (P2-R3f H2): a resolver
 * shared by sibling lanes then finds only that lane's token, and only while the lane is open.
 * Any other binding is left as it is; a model binding of another run resolves to nothing.
 */
export function bindModelLane(spec: SandboxSpec, runId: string, name: string): SandboxSpec {
  const run = modelBindingName(runId);
  if (!spec.secretBindings?.some((binding) => binding.name === run)) return spec;
  return {
    ...spec,
    secretBindings: spec.secretBindings.map((binding) =>
      binding.name === run ? { ...binding, name } : binding,
    ),
  };
}

/** Only a provider that enforces the MCP route may attach its opaque lease binding. */
export function bindMcpSandbox(
  spec: SandboxSpec,
  binding: NonNullable<SandboxSpec["secretBindings"]>[number],
): SandboxSpec {
  if (
    spec.network?.mode !== "allowlist" ||
    !spec.network.allow.includes(binding.host) ||
    spec.secretBindings?.some(({ host }) => host === binding.host)
  )
    throw new SandboxError("invalid", "MCP requires its own allowlisted gateway authority");
  return { ...spec, secretBindings: [...(spec.secretBindings ?? []), binding] };
}

/**
 * The model proxy's binding, when the provider adds credentials outside the box. A provider
 * that restricts egress but can't add them leaves the box unable to authenticate: refused.
 */
export function modelBindings(input: {
  runId: string;
  modelProxyUrl: string;
  network: EgressPolicy | undefined;
  isolation: IsolationTier;
  capabilities: SandboxCapabilities;
  providerType: string;
}): Step<SandboxSpec["secretBindings"]> {
  if (input.network?.mode !== "allowlist") return ok(undefined);
  const host = hostPattern(input.modelProxyUrl);
  if (!input.capabilities.secretInjection) {
    if (input.isolation === "direct") return ok(undefined);
    return fail(
      "model_key_unavailable",
      `the ${input.providerType} provider can't add the run's model key outside the sandbox (no secret resolver configured)`,
      false,
    );
  }
  if (!host) return fail("model_key_unavailable", "the model proxy URL has no host", false);
  return ok([{ name: modelBindingName(input.runId), host }]);
}

export function sandboxSpec(input: {
  providerType?: string;
  runner: RunnerSpec;
  ttlMs: number;
  network: EgressPolicy | undefined;
  labels: Record<string, string>;
  secretBindings?: SandboxSpec["secretBindings"];
}): SandboxSpec {
  const { runner } = input;
  const spec: SandboxSpec = {
    ttlMs: input.ttlMs,
    labels: input.labels,
  };
  if (runner.services && Object.keys(runner.services).length) {
    if (input.providerType !== "docker")
      throw new SandboxError("unsupported", "Runner services require Docker");
    spec.services = runner.services;
  }
  if (input.network) spec.network = input.network;
  if (input.secretBindings?.length) spec.secretBindings = input.secretBindings;
  if (runner.environment?.image) spec.image = runner.environment.image;
  if (runner.environment?.devcontainer) spec.devcontainer = runner.environment.devcontainer;
  const r = runner.resources;
  if (input.providerType === "docker") {
    spec.resources = {
      cpus: 2,
      memoryMiB: 2048,
      pids: 512,
      ...(r?.disk_gb === undefined ? { defaultDiskGiB: 10 } : {}),
    };
  }
  if (r) {
    spec.resources = {
      ...spec.resources,
      cpus: r.cpu,
      memoryMiB: Math.max(1, Math.ceil(r.memory_gb * 1024)),
      ...(r.disk_gb !== undefined ? { diskGiB: r.disk_gb } : {}),
      ...(r.gpu ? { gpu: { type: "any", count: r.gpu } } : {}),
      ...(r.pids !== undefined ? { pids: r.pids } : {}),
    };
  }
  return spec;
}
