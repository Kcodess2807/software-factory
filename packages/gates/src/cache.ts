/**
 * The gate result cache (§5.5): results are keyed by (gate definition digest, artifact hash,
 * base SHA), so an unchanged combination is never re-run. For an evaluator that can read the
 * change's mutable metadata (title, body, labels, author, the work item), the key also holds a
 * digest of that metadata: the artifact hash covers the commits, not a title a maintainer
 * corrects or a label someone adds (R1 finding GATE-01). For an execution-tier gate the key also
 * holds the verifier's digest of the runner and isolation it ran in: the same commits can pass in
 * one image and fail in another.
 */
import type { Change, GateEvaluator, GateOutcome, GateTier, VerifierProvider } from "./contract.ts";
import { digestOfSync } from "./hash.ts";

export type GateCacheKey = {
  /** `sha256:<hex>` of the gate's spec. */
  definitionDigest: string;
  /** `sha256:<hex>` of the artifact version. */
  artifactHash: string;
  /** The change's base commit. */
  baseSha: string;
  /**
   * `changeInputsDigest(change)`, for evaluators whose `cacheInputsOf` is "change". Absent for
   * evaluators that read only the artifact.
   */
  inputsDigest?: string;
  /**
   * `environmentDigestOf(verifier, runner)`, for execution-tier gates: the runner and isolation
   * the gate ran in. Absent when the verifier doesn't say.
   */
  environmentDigest?: string;
};

export type CachedGateResult = {
  outcome: GateOutcome;
  /** How long the evaluation took when it ran. */
  durationMs: number;
  /** RFC 3339 time the result was first recorded. */
  recordedAt: string;
};

/** Where the engine keeps results between passes. A store may be shared by several engines. */
export interface GateCache {
  get(key: GateCacheKey): Promise<CachedGateResult | undefined>;
  set(key: GateCacheKey, value: CachedGateResult): Promise<void>;
}

/**
 * Which results of an evaluator may be reused:
 *
 * - "always": pass, fail and inconclusive. Right when the result depends only on the gate's
 *   definition and the change.
 * - "pass_only": only a pass. Right when a failure can heal without a new artifact version,
 *   such as a CI check that is re-run.
 * - "never": the result depends on something outside the change, such as other open runs.
 *
 * An `error` and a timeout are never cached, whatever the policy.
 */
export type CachePolicy = "always" | "pass_only" | "never";

/**
 * What an evaluator's result may depend on, besides its definition:
 *
 * - "change": the artifact and the change's mutable metadata (title, body, labels, author, the
 *   work item). Right for anything that reads `ctx.change` beyond its commits and files.
 * - "artifact": only the artifact version (commits and files). Right for the execution tier,
 *   whose sandbox sees the checkouts and nothing else.
 */
export type CacheInputs = "artifact" | "change";

/**
 * An evaluator may say how its results cache by carrying `cache` and `cacheInputs` properties.
 * The gate contract doesn't have the fields yet, so they are optional and read structurally.
 */
export type CacheAwareEvaluator = GateEvaluator & {
  readonly cache?: CachePolicy;
  readonly cacheInputs?: CacheInputs;
};

const TIER_DEFAULT: Record<GateTier, CachePolicy> = {
  static: "always",
  execution: "always",
  // An external check that failed or was missing may be re-run upstream on the same commit.
  external: "pass_only",
  judge: "always",
};

/** The evaluator's own `cache` policy, or the default for its tier. */
export function cachePolicyOf(evaluator: GateEvaluator): CachePolicy {
  const own = (evaluator as CacheAwareEvaluator).cache;
  return own === "always" || own === "pass_only" || own === "never"
    ? own
    : TIER_DEFAULT[evaluator.tier];
}

const TIER_INPUTS: Record<GateTier, CacheInputs> = {
  static: "change",
  // The verifier sandbox gets the base and head checkouts, never the PR's metadata.
  execution: "artifact",
  external: "change",
  judge: "change",
};

/** The evaluator's own `cacheInputs`, or the default for its tier. */
export function cacheInputsOf(evaluator: GateEvaluator): CacheInputs {
  const own = (evaluator as CacheAwareEvaluator).cacheInputs;
  return own === "artifact" || own === "change" ? own : TIER_INPUTS[evaluator.tier];
}

/**
 * `sha256:<hex>` of what evaluators can read on a change that its artifact hash doesn't cover:
 * the pull request's title, body and draft flag, the work item, the author and the labels. Two
 * passes over the same artifact with different metadata get different digests.
 */
export function changeInputsDigest(change: Change): string {
  const pr = change.pullRequest;
  return digestOfSync({
    pullRequest: pr ? { title: pr.title, body: pr.body, draft: pr.draft } : null,
    workItem: change.workItem ?? null,
    author: change.author,
    labels: change.labels,
  });
}

/**
 * A verifier may say what an execution-tier gate's result depends on besides the gate and the
 * change, by carrying an `environmentDigest` function: `sha256:<hex>` of the runner a gate
 * resolves to and how it is isolated. The verifier contract doesn't have the field yet, so it is
 * optional and read structurally.
 */
export type EnvironmentAwareVerifier = VerifierProvider & {
  readonly environmentDigest?: (runner: string | undefined) => string | Promise<string>;
};

/**
 * The verifier's digest of the environment a gate naming `runner` runs in, or undefined when it
 * has none or can't resolve the runner (the gate then fails to start, and an error isn't cached).
 */
export async function environmentDigestOf(
  verifier: VerifierProvider | undefined,
  runner: string | undefined,
): Promise<string | undefined> {
  try {
    return await (verifier as EnvironmentAwareVerifier | undefined)?.environmentDigest?.(runner);
  } catch {
    return undefined;
  }
}

const keyText = (key: GateCacheKey) =>
  `${key.definitionDigest}\n${key.artifactHash}\n${key.baseSha}\n${key.inputsDigest ?? ""}\n${key.environmentDigest ?? ""}`;

/**
 * An in-memory cache for one process. Entries are copied in and out, so callers can't change a
 * stored result. When `maxEntries` is reached the oldest entry is dropped.
 */
export function createMemoryGateCache(options: { maxEntries?: number } = {}): GateCache & {
  readonly size: number;
  clear(): void;
} {
  const maxEntries = Math.max(1, options.maxEntries ?? 10_000);
  const entries = new Map<string, CachedGateResult>();
  return {
    async get(key) {
      const found = entries.get(keyText(key));
      return found ? structuredClone(found) : undefined;
    },
    async set(key, value) {
      const text = keyText(key);
      entries.delete(text);
      entries.set(text, structuredClone(value));
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
    },
    get size() {
      return entries.size;
    },
    clear() {
      entries.clear();
    },
  };
}
