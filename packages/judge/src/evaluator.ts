/**
 * The `llm_judge` GateEvaluator (tier "judge"). See README.md.
 */
import type { JudgeRetryRecord, LlmJudgeGate } from "@agentrail/contracts";
import type {
  Change,
  EvidenceLink,
  GateContext,
  GateEvaluator,
  GateFinding,
  GateOutcome,
} from "@agentrail/gates";
import { randomNonce, sha256Hex } from "./hash.ts";
import { detectInjection, type InjectionHit } from "./injection.ts";
import { OUTPUT_SCHEMA, OUTPUT_SCHEMA_NAME, parseJudgeOutput } from "./output.ts";
import { type BuiltPrompt, buildPrompt, DEFAULT_LIMITS, type PromptLimits } from "./prompt.ts";
import { authorFromChange, selectModel } from "./select.ts";
import {
  type AuthorModel,
  type CalibrationRecord,
  type CalibrationSink,
  type CatalogEntry,
  type JudgeModel,
  type JudgementReason,
  type JudgeOutcome,
  type JudgeOutput,
  modelId,
  type Price,
  type Usage,
  ZERO_USAGE,
} from "./types.ts";

export type RubricLoadResult = { ok: true; text: string } | { ok: false; error: string };

/** Loads a rubric by the path the gate names (relative to `.factory/`). */
export type RubricLoader = (path: string, ctx: GateContext) => Promise<RubricLoadResult>;

/** Evaluates a gate's `pass_when` CEL over the judge output. Wired by the engine. */
export type PassWhenEvaluator = (
  expression: string,
  output: JudgeOutput,
) => Promise<{ ok: true; value: boolean } | { ok: false; error: string }>;

export type JudgeEvaluatorOptions = {
  model: JudgeModel;
  /** Models the judge may use, in preference order. */
  catalog: readonly CatalogEntry[];
  calibration?: CalibrationSink;
  /** Looks up the author's vendor/model when the change does not carry either field. */
  authorModel?: (change: Change) => AuthorModel | Promise<AuthorModel>;
  /** Default: `.factory/<path>` at the change's base revision. */
  loadRubric?: RubricLoader;
  passWhen?: PassWhenEvaluator;
  limits?: Partial<PromptLimits>;
  /** A pass or fail below this confidence becomes inconclusive. Default 0.5. */
  minConfidence?: number;
  /** Default 4096. */
  maxOutputTokens?: number;
  nonce?: () => string;
  now?: () => Date;
};

const MAX_ATTEMPTS = 2;
const MAX_RAW_EVIDENCE = 20_000;

/**
 * Reads the rubric from the base revision, never the head: the change under review must not
 * be able to rewrite the rubric it is judged by.
 */
export const baseRubricLoader: RubricLoader = async (path, ctx) => {
  if (
    path.startsWith("/") ||
    path.includes("\\") ||
    path.split("/").some((s) => s === ".." || s === "." || s === "")
  ) {
    return { ok: false, error: `rubric path "${path}" must be relative to .factory/ without ".."` };
  }
  const full = `.factory/${path}`;
  const bytes = await ctx.reader.readFile("base", full);
  if (bytes === null) {
    return { ok: false, error: `rubric ${full} not found at base ${ctx.change.base.sha}` };
  }
  return { ok: true, text: new TextDecoder().decode(bytes) };
};

export function createJudgeEvaluator(opts: JudgeEvaluatorOptions): Omit<
  GateEvaluator,
  "evaluate"
> & {
  evaluate(ctx: GateContext): Promise<JudgeOutcome>;
} {
  return {
    kinds: ["llm_judge"],
    tier: "judge",
    evaluate: (ctx) => evaluate(opts, ctx),
  };
}

async function resolveAuthor(change: Change, lookup: JudgeEvaluatorOptions["authorModel"]) {
  const agent = change.author.agent;
  if (agent?.vendor || agent?.model) return agent;
  const lookedUp = await lookup?.(change);
  return lookedUp?.vendor || lookedUp?.model ? lookedUp : authorFromChange(change);
}

async function evaluate(opts: JudgeEvaluatorOptions, ctx: GateContext): Promise<JudgeOutcome> {
  const spec = ctx.gate.spec as LlmJudgeGate;
  if (spec.kind !== "llm_judge") {
    return { result: "error", summary: `llm_judge evaluator got a ${spec.kind} gate` };
  }
  // §5.5: a judge is advisory until calibrated and can be promoted to soft_mandatory at most.
  // The schema rejects hard_mandatory; this also stops a document that skipped validation.
  if ((spec.enforcement as string) === "hard_mandatory") {
    return {
      result: "error",
      summary: "an llm_judge gate can't be hard_mandatory; use advisory or soft_mandatory",
    };
  }

  const change = ctx.change;
  const author = await resolveAuthor(change, opts.authorModel);
  const selection = selectModel(opts.catalog, spec.model, author);
  if (!selection.ok) return { result: selection.result, summary: selection.summary };
  const entry = selection.entry;
  const judgeModel = modelId(entry);

  const rubric = await (opts.loadRubric ?? baseRubricLoader)(spec.rubric, ctx);
  if (!rubric.ok) return { result: "error", summary: rubric.error };
  const rubricDigest = await sha256Hex(rubric.text);

  let patch: string;
  try {
    patch = await ctx.reader.patch();
  } catch (err) {
    return { result: "error", summary: `could not read the diff: ${errorText(err)}` };
  }

  const prompt = buildPrompt({
    change,
    patch,
    rubric: { path: `.factory/${spec.rubric}`, text: rubric.text },
    limits: { ...DEFAULT_LIMITS, ...opts.limits },
    nonce: opts.nonce ?? randomNonce,
  });
  const promptDigest = await sha256Hex(`${prompt.system}\n\n${prompt.user}`);

  // --- Ask the model: at most two attempts, each in a fresh context. -------------------------
  let usage: Usage = ZERO_USAGE;
  const raws: { text: string | null; error: string | null }[] = [];
  let output: JudgeOutput | undefined;
  let modelError: string | undefined;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && !output; attempt++) {
    const previous = raws.at(-1)?.error;
    const system = previous
      ? `${prompt.system}\n\nA previous answer was rejected (${previous}). Answer with only the JSON object.`
      : prompt.system;
    const completion = await opts.model.complete(
      {
        model: { vendor: entry.vendor, model: entry.model },
        system,
        user: prompt.user,
        schema: OUTPUT_SCHEMA,
        schemaName: OUTPUT_SCHEMA_NAME,
        maxOutputTokens: opts.maxOutputTokens ?? 4096,
      },
      ctx.signal,
    );
    if (completion.usage) usage = addUsage(usage, completion.usage);
    if (!completion.ok) {
      modelError = completion.error;
      raws.push({ text: null, error: completion.error });
      break;
    }
    const parsed = parseJudgeOutput(completion.text);
    raws.push({
      text: completion.text.slice(0, MAX_RAW_EVIDENCE),
      error: parsed.ok ? null : parsed.error,
    });
    if (parsed.ok) output = parsed.output;
  }

  const costUsd = entry.price ? cost(entry.price, usage) : undefined;
  const injection = detectInjection(untrustedText(change, prompt, patch));
  const detail: string[] = [
    `Judge: ${judgeModel}`,
    `Rubric: .factory/${spec.rubric} (sha256 ${rubricDigest.slice(0, 12)})`,
  ];
  if (selection.note) detail.push(selection.note);
  for (const n of prompt.notes) detail.push(n);

  // --- Map the answer to a gate result. -----------------------------------------------------
  let result: GateOutcome["result"];
  let reason: JudgementReason;
  let summary: string;
  if (modelError !== undefined) {
    result = "error";
    reason = "model_error";
    summary = `judge model call failed: ${modelError}`;
  } else if (!output) {
    result = "inconclusive";
    reason = "invalid_output";
    summary = `judge output invalid after ${raws.length} attempts`;
    for (const r of raws) if (r.error) detail.push(`Rejected answer: ${r.error}`);
  } else {
    ({ result, reason, summary } = await decide(opts, spec, output));
    if (injection.length > 0 && result === "pass") {
      result = "inconclusive";
      reason = "injection_suspected";
      summary = `inconclusive: judge said pass, but the artifact contains text addressed to the judge`;
    }
  }
  if (injection.length > 0) {
    detail.push(`Possible prompt injection: ${injection.map((h) => h.id).join(", ")}`);
  }

  const findings = output ? mapFindings(output, change, rubric.text) : [];
  if (injection.length > 0) findings.unshift(injectionFinding(injection));

  // --- Evidence and calibration. --------------------------------------------------------------
  const evidence: EvidenceLink[] = [];
  try {
    evidence.push(
      await ctx.evidence.put({
        kind: "findings",
        label: `${ctx.gate.name}: judge answer`,
        mediaType: "application/json",
        content: JSON.stringify({
          model: judgeModel,
          rubric: { path: `.factory/${spec.rubric}`, digest: rubricDigest },
          promptDigest,
          attempts: raws,
          output: output ?? null,
          injection,
        }),
      }),
    );
  } catch (err) {
    detail.push(`Evidence not stored: ${errorText(err)}`);
  }

  // A malformed-answer retry is still one judgement. Only the run projection knows
  // how many previous author submissions this gate has judged.
  const judgeRetry: JudgeRetryRecord = {
    attempt: 1,
    model: judgeModel,
    verdict: output?.verdict ?? null,
    confidence: output?.confidence ?? null,
    vetoed: result === "fail",
    findingsCount: findings.length,
    at: (opts.now?.() ?? new Date()).toISOString(),
  };
  if (opts.calibration) {
    const record: CalibrationRecord = {
      type: "judge.calibration",
      version: 1,
      at: judgeRetry.at,
      gate: {
        name: ctx.gate.name,
        definitionDigest: ctx.gate.definitionDigest,
        enforcement: spec.enforcement,
      },
      artifactHash: change.artifactHash,
      repo: change.repo.slug,
      baseSha: change.base.sha,
      headSha: change.head.sha,
      model: judgeModel,
      author: { vendor: author.vendor ?? null, model: author.model ?? null },
      rubric: { path: `.factory/${spec.rubric}`, digest: rubricDigest },
      promptDigest,
      verdict: output?.verdict ?? null,
      confidence: output?.confidence ?? null,
      findingCount: output?.findings.length ?? 0,
      result,
      reason,
      attempts: raws.length,
      diffTruncated: prompt.diff.truncated,
      usage,
      costUsd: costUsd ?? null,
      human: null,
    };
    try {
      await opts.calibration.record(record);
    } catch (err) {
      detail.push(`Calibration record not stored: ${errorText(err)}`);
    }
  }

  const outcome: JudgeOutcome = {
    judgeRetry,
    result,
    summary,
    detail: detail.join("\n"),
    findings,
    evidence,
    metrics: {
      // The closed gate event carries judge.model/confidence, findings, result and
      // timestamp. Preserve the raw verdict separately from the policy decision.
      [`judge_verdict_${judgeRetry.verdict ?? "missing"}`]: 1,
      input_tokens: usage.inputTokens + usage.cacheTokens,
      output_tokens: usage.outputTokens,
      attempts: raws.length,
      diff_chars_shown: prompt.diff.shownChars,
      diff_chars_total: prompt.diff.totalChars,
      diff_truncated: prompt.diff.truncated ? 1 : 0,
    },
    judge: output ? { model: judgeModel, confidence: output.confidence } : { model: judgeModel },
  };
  if (costUsd !== undefined) outcome.costUsd = costUsd;
  if (result === "fail") outcome.fingerprint = await fingerprint(ctx.gate.name, findings);
  return outcome;
}

async function decide(
  opts: JudgeEvaluatorOptions,
  spec: LlmJudgeGate,
  output: JudgeOutput,
): Promise<{ result: GateOutcome["result"]; reason: JudgementReason; summary: string }> {
  const said = `${output.verdict} (confidence ${output.confidence.toFixed(2)}, ${plural(output.findings.length, "finding")})`;
  if (output.verdict === "inconclusive") {
    return { result: "inconclusive", reason: "verdict", summary: `judge: ${said}` };
  }
  if (spec.pass_when !== undefined) {
    if (!opts.passWhen) {
      return {
        result: "error",
        reason: "pass_when",
        summary: "the gate sets pass_when, but no CEL evaluator was wired into the judge",
      };
    }
    const v = await opts.passWhen(spec.pass_when, output);
    if (!v.ok) return { result: "error", reason: "pass_when", summary: `pass_when: ${v.error}` };
    return {
      result: v.value ? "pass" : "fail",
      reason: "pass_when",
      summary: `pass_when ${v.value ? "held" : "did not hold"}; judge: ${said}`,
    };
  }
  const min = opts.minConfidence ?? 0.5;
  if (output.confidence < min) {
    return {
      result: "inconclusive",
      reason: "low_confidence",
      summary: `inconclusive: judge said ${said}, below ${min}`,
    };
  }
  return { result: output.verdict, reason: "verdict", summary: `judge: ${said}` };
}

function reviewText(text: string) {
  return text
    .replace(/^[ \t]*(?:[-*+]|\d+[.)]|#{1,6})[ \t]+/gm, "")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

/** Findings keep path/line only when the path is one of the changed files. */
function mapFindings(output: JudgeOutput, change: Change, rubric: string): GateFinding[] {
  const privateLines = rubric
    .split(/\r?\n/)
    .map(reviewText)
    .filter((line) => line.length >= 16);
  const paths = new Set<string>();
  for (const f of change.files) {
    paths.add(f.path);
    if (f.previousPath) paths.add(f.previousPath);
  }
  return output.findings.map((f) => {
    // Catch quoted criteria even when the model drops Markdown formatting.
    // Short headings like "Tests" occur in ordinary findings too.
    const normalized = reviewText(f.message);
    const message = privateLines.some((line) => normalized.includes(line))
      ? "The change does not meet a review criterion."
      : f.message;
    const out: GateFinding = { severity: f.severity, message };
    if (f.path !== null && paths.has(f.path)) {
      out.path = f.path;
      if (f.line !== null) out.line = f.line;
    }
    return out;
  });
}

function injectionFinding(hits: InjectionHit[]): GateFinding {
  const list = hits.map((h) => `${h.id}: "${h.excerpt}"`).join("; ");
  return {
    severity: "high",
    message: `The artifact contains text that looks addressed to a reviewer or a model, so a pass from the judge does not stand (${list}).`,
  };
}

/** Everything the model saw that the author or the work item's filer controls. */
function untrustedText(change: Change, prompt: BuiltPrompt, patch: string): string {
  return [
    change.workItem?.title ?? "",
    change.workItem?.body ?? "",
    change.pullRequest?.title ?? "",
    change.pullRequest?.body ?? "",
    ...change.files.map((f) => f.path),
    patch.slice(0, prompt.diff.shownChars),
  ].join("\n");
}

async function fingerprint(gate: string, findings: GateFinding[]): Promise<string> {
  const paths = [...new Set(findings.map((f) => f.path).filter((p) => p !== undefined))].sort();
  return (await sha256Hex(JSON.stringify(["llm_judge", gate, paths]))).slice(0, 32);
}

function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheTokens: a.cacheTokens + b.cacheTokens,
  };
}

function cost(price: Price, u: Usage): number {
  return (
    ((u.inputTokens + u.cacheTokens) * price.inputUsdPerMTok +
      u.outputTokens * price.outputUsdPerMTok) /
    1_000_000
  );
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}
