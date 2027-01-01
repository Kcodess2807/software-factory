export * from "./builtin/index.ts";
export {
  type CacheAwareEvaluator,
  type CachedGateResult,
  type CacheInputs,
  type CachePolicy,
  cacheInputsOf,
  cachePolicyOf,
  changeInputsDigest,
  createMemoryGateCache,
  type EnvironmentAwareVerifier,
  environmentDigestOf,
  type GateCache,
  type GateCacheKey,
} from "./cache.ts";
export { type DiffStat, diffStat, touchedPaths } from "./change.ts";
export type * from "./contract.ts";
export { formatDuration, MAX_TIMER_MS, parseDuration } from "./duration.ts";
export {
  autoApprovalOf,
  decideOutcome,
  effectOf,
  gateSummaryOf,
  isMandatory,
  rowOf,
  timedOutFailure,
} from "./enforce.ts";
export { GATE_TIERS, runGatePass } from "./engine.ts";
export {
  buildFeedback,
  type FeedbackOptions,
  formatFeedback,
  type GateFeedback,
  type GateFeedbackEntry,
} from "./feedback.ts";
export {
  failureFingerprint,
  fallbackFingerprint,
  isRepeatedFailure,
  passFingerprint,
} from "./fingerprint.ts";
export { firstMatch, type Glob, type GlobParse, parseGlob, parseGlobs } from "./glob.ts";
export {
  canonicalJson,
  definitionDigest,
  digestOf,
  digestOfSync,
  sha256Hex,
  sha256HexSync,
  toSha256Ref,
} from "./hash.ts";
export { DEFAULT_LIMITS, normalizeOutcome } from "./normalize.ts";
export { DEFAULT_GATE_TIMEOUT_MS, type ResolveGateResult, resolveGate } from "./resolve.ts";
export type * from "./types.ts";
