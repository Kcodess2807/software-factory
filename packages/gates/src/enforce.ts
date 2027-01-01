/**
 * Enforcement: what a gate's result does to the pass (§2.2, and the §5.5 "When a gate fails"
 * table). Pure functions, so the rules can be read and tested apart from the engine's plumbing.
 */
import type { GateRow, GateSummary } from "@agentrail/contracts";
import type { Enforcement } from "./contract.ts";
import { canonicalJson, sha256HexSync } from "./hash.ts";
import type {
  AutoApproval,
  GateEffect,
  GatePassOutcome,
  GateRunDone,
  GateRunResult,
  GateWaiver,
  InconclusiveResolution,
  RecordedResult,
} from "./types.ts";

export const isMandatory = (enforcement: Enforcement) =>
  enforcement === "soft_mandatory" || enforcement === "hard_mandatory";

// The engine records its timeout flag as the stable failure fingerprint.
// Evaluator results and older logs may have only the producer's exact summary.
export function timedOutFailure(
  gate: string,
  kind: string,
  outcome: {
    result: RecordedResult;
    summary?: string;
    fingerprint?: string;
  },
) {
  if (outcome.result !== "fail") return false;
  const { fingerprint, summary = "" } = outcome;
  if (/^Timed out after \d+(?:ms|[dhms])(?: \d+[dhms])?$/.test(summary))
    return (
      !fingerprint ||
      fingerprint === sha256HexSync(canonicalJson({ gate, parts: ["timeout"] })).slice(0, 32)
    );
  if (kind === "external_check" || kind === "builtin.required_checks")
    return summary === "External check wait timed out or was canceled";
  if (kind === "command" && summary === "Command timed out") return true;
  if (kind === "builtin.secret_scan" && summary === "Secret scan timed out") return true;
  if (kind === "builtin.fail_to_pass" && /^(Base|Head|Head rerun) tests timed out$/.test(summary))
    return true;
  return (
    summary === "Verification timed out" &&
    ["command", "builtin.fail_to_pass", "builtin.secret_scan"].includes(kind)
  );
}

/**
 * | enforcement    | pass   | fail, error or inconclusive                 |
 * | -------------- | ------ | ------------------------------------------- |
 * | shadow         | passed | recorded: no effect on the pass             |
 * | advisory       | passed | advisory: shown, and no auto-approval       |
 * | soft_mandatory | passed | blocks, except a waived verdict             |
 * | hard_mandatory | passed | blocks; there is no waiver                  |
 *
 * Errors and timeouts cannot be waived. A timeout arrives here as a `fail`. A person's
 * answer to an inconclusive result replaces it before the table is read.
 */
export function effectOf(
  enforcement: Enforcement,
  result: RecordedResult,
  decisions: { waiver?: GateWaiver; resolution?: InconclusiveResolution; timedOut?: boolean } = {},
): { effectiveResult: RecordedResult; effect: GateEffect } {
  const effectiveResult =
    result === "inconclusive" && decisions.resolution ? decisions.resolution.resolution : result;
  if (effectiveResult === "pass") return { effectiveResult, effect: "passed" };
  switch (enforcement) {
    case "shadow":
      return { effectiveResult, effect: "recorded" };
    case "advisory":
      return { effectiveResult, effect: "advisory" };
    case "soft_mandatory":
      return {
        effectiveResult,
        effect:
          decisions.waiver && effectiveResult !== "error" && !decisions.timedOut
            ? "waived"
            : "blocks",
      };
    case "hard_mandatory":
      return { effectiveResult, effect: "blocks" };
  }
}

const OUTCOME_OF = { fail: "failed", error: "error", inconclusive: "inconclusive" } as const;

/**
 * The pass outcome from the gates that block it. A failure outranks an error, and an error
 * outranks an inconclusive result: if the artifact is wrong the agent can fix it now, whatever
 * else is unsettled. `stoppedAt` is the first gate with the result that decided the outcome.
 */
export function decideOutcome(results: readonly GateRunResult[]): {
  outcome: GatePassOutcome;
  stoppedAt?: string;
  blocking: GateRunDone[];
} {
  const blocking = results.filter(
    (r): r is GateRunDone => r.status === "done" && r.effect === "blocks",
  );
  for (const result of ["fail", "error", "inconclusive"] as const) {
    const first = blocking.find((b) => b.effectiveResult === result);
    if (first) return { outcome: OUTCOME_OF[result], stoppedAt: first.gate, blocking };
  }
  const missing = results.find((r) => r.status === "not_run" && isMandatory(r.enforcement));
  if (missing) return { outcome: "error", stoppedAt: missing.gate, blocking };
  return { outcome: "satisfied", blocking };
}

/**
 * Whether the run may be auto-approved after this pass. It may not when the pass isn't
 * satisfied, when an advisory gate did not pass or reported a finding above "info", or when a
 * gate was waived: a person overrode a check, so a person should also approve.
 */
export function autoApprovalOf(
  outcome: GatePassOutcome,
  results: readonly GateRunResult[],
): AutoApproval {
  const blockedBy: AutoApproval["blockedBy"] = [];
  for (const r of results) {
    if (r.status === "not_run") {
      if (r.enforcement !== "shadow") blockedBy.push({ gate: r.gate, reason: "did not run" });
      continue;
    }
    if (r.effect === "blocks") {
      blockedBy.push({ gate: r.gate, reason: `mandatory gate: ${r.effectiveResult}` });
    } else if (r.effect === "waived") {
      blockedBy.push({ gate: r.gate, reason: "waived by a person" });
    } else if (r.effect === "advisory") {
      blockedBy.push({ gate: r.gate, reason: `advisory gate: ${r.effectiveResult}` });
    } else if (r.effect === "passed" && r.enforcement === "advisory") {
      const notable = (r.outcome.findings ?? []).filter((f) => f.severity !== "info").length;
      if (notable > 0) {
        blockedBy.push({
          gate: r.gate,
          reason: `advisory gate: ${notable} finding${notable === 1 ? "" : "s"}`,
        });
      }
    }
  }
  return { allowed: outcome === "satisfied" && blockedBy.length === 0, blockedBy };
}

/** The evidence-card row for one gate. */
export function rowOf(result: GateRunResult, artifactHash: string): GateRow {
  const base = {
    name: result.gate,
    kind: result.kind,
    enforcement: result.enforcement,
    artifactHash,
  };
  if (result.status === "not_run") {
    return { ...base, state: "pending", summary: result.reason.message };
  }
  const { outcome } = result;
  const row: GateRow = {
    ...base,
    state: "done",
    result: result.effect === "waived" ? "waived" : result.effectiveResult,
    summary: result.resolution
      ? `${outcome.summary} (inconclusive; a person resolved it as ${result.resolution.resolution})`
      : outcome.summary,
    durationMs: result.durationMs,
    cached: result.cached,
  };
  if (outcome.detail !== undefined) row.detail = outcome.detail;
  if (outcome.reproduce !== undefined) row.reproduce = outcome.reproduce;
  if (outcome.flaky) row.flaky = true;
  if (outcome.findings) row.findings = outcome.findings;
  if (outcome.evidence) row.evidence = outcome.evidence;
  if (outcome.metrics) row.metrics = outcome.metrics;
  if (outcome.judge) row.judge = outcome.judge;
  if (result.effect === "waived" && result.waiver) {
    row.waiver = { by: result.waiver.by, reason: result.waiver.reason, at: result.waiver.at };
  }
  return row;
}

/**
 * Counts for the evidence card. Each gate that isn't a shadow gate lands in exactly one count,
 * so the counts add up to `total`. Shadow gates are recorded only: a failing one must not show
 * as failing, so they are left out of every count, `total` included.
 */
export function gateSummaryOf(results: readonly GateRunResult[]): GateSummary {
  const summary: GateSummary = {
    total: 0,
    passed: 0,
    failed: 0,
    advisory: 0,
    inconclusive: 0,
    error: 0,
    waived: 0,
    pending: 0,
  };
  for (const r of results) {
    if (r.enforcement === "shadow") continue;
    summary.total++;
    if (r.status === "not_run") summary.pending++;
    else if (r.effect === "passed") summary.passed++;
    else if (r.effect === "waived") summary.waived++;
    else if (r.effect === "advisory") summary.advisory++;
    else if (r.effectiveResult === "error") summary.error++;
    else if (r.effectiveResult === "inconclusive") summary.inconclusive++;
    else summary.failed++;
  }
  return summary;
}
