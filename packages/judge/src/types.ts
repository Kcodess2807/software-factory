/**
 * Types for the advisory LLM judge (architecture plan §2.2 and §5.5, "LLM judge").
 */
import type { JudgeRetryRecord } from "@agentrail/contracts";
import type { GateOutcome, GateResult } from "@agentrail/gates";

/** One evaluation, including a transport failure after model selection. */
export type JudgeOutcome = GateOutcome & { judgeRetry?: JudgeRetryRecord };

/** A concrete model: `vendor` as in a ModelSelector ("openai", "anthropic"), `model` its id. */
export type ModelRef = { vendor: string; model: string };

/** "vendor/model", the form GateOutcome.judge.model and the ledger use. */
export function modelId(ref: ModelRef): string {
  return `${ref.vendor}/${ref.model}`;
}

export type Usage = { inputTokens: number; outputTokens: number; cacheTokens: number };

export const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cacheTokens: 0 };

/** One structured-completion call. Everything the model sees is in here; there is no history. */
export type JudgeRequest = {
  model: ModelRef;
  /** Trusted instructions: the judge's rules and the rubric. */
  system: string;
  /** The work item and the artifact, delimited as untrusted data. */
  user: string;
  /** JSON Schema the answer must match. Adapters pass it to the vendor's structured-output feature. */
  schema: Record<string, unknown>;
  schemaName: string;
  maxOutputTokens: number;
};

/**
 * The model's answer as raw text (a JSON document when the model behaved), plus usage.
 * A transport or vendor failure is a value, not a throw.
 */
export type JudgeCompletion =
  | { ok: true; text: string; usage: Usage }
  | { ok: false; error: string; usage?: Usage };

/** The only way the judge reaches a model. */
export interface JudgeModel {
  complete(request: JudgeRequest, signal: AbortSignal): Promise<JudgeCompletion>;
}

/** USD per million tokens. Cache tokens are charged at the input price, as model-proxy does. */
export type Price = { inputUsdPerMTok: number; outputUsdPerMTok: number };

/** A model the judge may use. Catalog order is preference order. */
export type CatalogEntry = ModelRef & { price?: Price };

/** Who wrote the artifact, as far as anyone knows. Both fields optional: unknown is allowed. */
export type AuthorModel = { vendor?: string; model?: string };

/** What the judge returns, after strict validation. */
export type JudgeVerdict = "pass" | "fail" | "inconclusive";

export type JudgeOutputFinding = {
  severity: "info" | "low" | "medium" | "high";
  message: string;
  path: string | null;
  line: number | null;
};

export type JudgeOutput = {
  verdict: JudgeVerdict;
  findings: JudgeOutputFinding[];
  confidence: number;
};

/**
 * Why the gate result differs from (or equals) the model's verdict. One value per record so the
 * calibration queue can filter on it.
 */
export type JudgementReason =
  | "verdict"
  | "low_confidence"
  | "invalid_output"
  | "injection_suspected"
  | "pass_when"
  | "model_error";

/**
 * One calibration record per judgement that reached a model. Plain JSON, so the ledger can store
 * it as is. `human` stays null here; the calibration queue fills it when a person decides.
 * See README.md, "Calibration records".
 */
export type CalibrationRecord = {
  type: "judge.calibration";
  version: 1;
  /** ISO 8601. */
  at: string;
  gate: { name: string; definitionDigest: string; enforcement: string };
  artifactHash: string;
  repo: string;
  baseSha: string;
  headSha: string;
  /** "vendor/model". */
  model: string;
  /** The author's vendor and model as the judge saw them; null when unknown. */
  author: { vendor: string | null; model: string | null };
  rubric: { path: string; digest: string };
  /** sha256 of system + user prompt of the first attempt. */
  promptDigest: string;
  /** The model's verdict, or null when no valid output arrived. */
  verdict: JudgeVerdict | null;
  confidence: number | null;
  findingCount: number;
  /** The gate result the evaluator reported. */
  result: Exclude<GateResult, "waived">;
  reason: JudgementReason;
  attempts: number;
  diffTruncated: boolean;
  usage: Usage;
  costUsd: number | null;
  human: null;
};

export interface CalibrationSink {
  record(record: CalibrationRecord): Promise<void>;
}
