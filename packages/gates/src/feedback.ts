/**
 * Feedback to the agent (§5.5 "When a gate fails", step 3): a structured failure artifact, not
 * raw logs. It says which gates failed and which tests, gives a log excerpt capped in tokens,
 * and the command that reproduces each failure.
 */
import type { StageInstance } from "@agentrail/contracts";
import type { Enforcement, GateFinding, GateKind } from "./contract.ts";
import { CHARS_PER_TOKEN, capText } from "./text.ts";
import type { GatePassOutcome, GatePassSummary, GateRunDone, RecordedResult } from "./types.ts";

export type GateFeedbackEntry = {
  gate: string;
  kind: GateKind;
  enforcement: Enforcement;
  result: RecordedResult;
  /** The gate ran out of time. */
  timedOut: boolean;
  summary: string;
  /** Names of the failing tests, from the gate's findings. */
  failingTests: string[];
  /** The gate's findings, most severe first. May be cut to fit the budget. */
  findings: GateFinding[];
  /** Part of the gate's log. Cut to fit the budget; the cut is marked in the text. */
  logExcerpt?: string;
  /** The command that reproduces the result locally. */
  reproduce?: string;
  /** Findings or log were left out to fit the budget. */
  truncated: boolean;
};

export type GateFeedback = {
  runId: string;
  stage: StageInstance;
  passId: string;
  artifactHash: string;
  outcome: Exclude<GatePassOutcome, "satisfied">;
  /** Same fingerprint as the pass: equal on two passes in a row means the same failure. */
  fingerprint?: string;
  /** The gates the agent has to fix: mandatory gates that failed. Cheapest tier first. */
  failures: GateFeedbackEntry[];
  /**
   * Mandatory gates the agent can't fix by changing the artifact: the gate itself kept
   * erroring, or its result needs a person's decision.
   */
  unresolved: GateFeedbackEntry[];
  /** Advisory gates that did not pass. Not blocking, but a reviewer will see them. */
  advisories: GateFeedbackEntry[];
  /** Gates that did not run because the pass stopped. They run on the next attempt. */
  notRun: string[];
  /** The token budget asked for, and a rough count of what the excerpts and findings use. */
  budget: { maxTokens: number; usedTokens: number };
};

export type FeedbackOptions = {
  /** Rough token budget for all log excerpts and findings together. Default 2,000. */
  maxTokens?: number;
  /** Most findings listed per gate. Default 20. */
  maxFindingsPerGate?: number;
};

const SEVERITY_RANK = { high: 0, medium: 1, low: 2, info: 3 } as const;

const findingText = (finding: GateFinding) =>
  [finding.test, finding.path, finding.line, finding.message]
    .filter((v) => v !== undefined)
    .join(" ");

/**
 * Builds the feedback for a pass that did not succeed. Returns null for a satisfied pass.
 *
 * Shadow gates are never included: they are recorded only, and an agent shouldn't be steered
 * by a check that isn't enforced yet. The budget is shared: gates the agent must fix get their
 * findings and log first, then unresolved gates, then advisories.
 */
export function buildFeedback(
  summary: GatePassSummary,
  options: FeedbackOptions = {},
): GateFeedback | null {
  if (summary.outcome === "satisfied") return null;
  const maxTokens = Math.max(0, options.maxTokens ?? 2_000);
  const maxFindings = Math.max(0, options.maxFindingsPerGate ?? 20);

  const done = summary.results.filter((r): r is GateRunDone => r.status === "done");
  const blocking = done.filter((r) => r.effect === "blocks");
  const groups = {
    failures: blocking.filter((r) => r.effectiveResult === "fail"),
    unresolved: blocking.filter((r) => r.effectiveResult !== "fail"),
    advisories: done.filter((r) => r.effect === "advisory"),
  };
  const all = [...groups.failures, ...groups.unresolved, ...groups.advisories];

  // Findings first: they are short and name the failing tests. Logs share what is left.
  let remaining = maxTokens * CHARS_PER_TOKEN;
  const built = new Map<GateRunDone, GateFeedbackEntry>();
  for (const result of all) {
    const sorted = [...(result.outcome.findings ?? [])].sort(
      (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity],
    );
    const kept: GateFinding[] = [];
    for (const finding of sorted) {
      const cost = findingText(finding).length;
      if (kept.length >= maxFindings || cost > remaining) break;
      kept.push(finding);
      remaining -= cost;
    }
    // An `info` finding is a note about a test, such as one that failed on base and passes now.
    const failingTests = [
      ...new Set(
        sorted.flatMap((f) => (f.test !== undefined && f.severity !== "info" ? [f.test] : [])),
      ),
    ];
    built.set(result, {
      gate: result.gate,
      kind: result.kind,
      enforcement: result.enforcement,
      result: result.effectiveResult,
      timedOut: result.timedOut,
      summary: result.outcome.summary,
      failingTests,
      findings: kept,
      ...(result.outcome.reproduce !== undefined ? { reproduce: result.outcome.reproduce } : {}),
      truncated: kept.length < sorted.length,
    });
  }
  const withLogs = all.filter((r) => r.outcome.detail !== undefined);
  for (const [i, result] of withLogs.entries()) {
    const entry = built.get(result) as GateFeedbackEntry;
    // An even share of what is left, so the first gate can't use the whole budget.
    const share = Math.floor(remaining / (withLogs.length - i));
    const detail = result.outcome.detail as string;
    if (share <= 0) {
      entry.truncated = true;
      continue;
    }
    const capped = capText(detail, share);
    entry.logExcerpt = capped.text;
    entry.truncated ||= capped.truncated;
    remaining -= Math.min(remaining, capped.text.length);
  }

  const entries = (results: GateRunDone[]) => results.map((r) => built.get(r) as GateFeedbackEntry);
  return {
    runId: summary.runId,
    stage: summary.stage,
    passId: summary.passId,
    artifactHash: summary.artifactHash,
    outcome: summary.outcome,
    ...(summary.fingerprint !== undefined ? { fingerprint: summary.fingerprint } : {}),
    failures: entries(groups.failures),
    unresolved: entries(groups.unresolved),
    advisories: entries(groups.advisories),
    notRun: summary.results.flatMap((r) => (r.status === "not_run" ? [r.gate] : [])),
    budget: {
      maxTokens,
      usedTokens: Math.ceil((maxTokens * CHARS_PER_TOKEN - remaining) / CHARS_PER_TOKEN),
    },
  };
}

function formatEntry(entry: GateFeedbackEntry): string[] {
  const lines = [`### ${entry.gate} (${entry.kind}): ${entry.result}`, "", entry.summary];
  if (entry.failingTests.length > 0) {
    lines.push("", "Failing tests:", ...entry.failingTests.map((test) => `- ${test}`));
  }
  const other = entry.findings.filter((f) => f.test === undefined);
  if (other.length > 0) {
    lines.push("", "Findings:");
    for (const f of other) {
      const where =
        f.path !== undefined ? `${f.path}${f.line !== undefined ? `:${f.line}` : ""}: ` : "";
      lines.push(`- [${f.severity}] ${where}${f.message}`);
    }
  }
  if (entry.reproduce !== undefined) lines.push("", `Reproduce: \`${entry.reproduce}\``);
  if (entry.logExcerpt !== undefined)
    lines.push("", "Log excerpt:", "```", entry.logExcerpt, "```");
  if (entry.truncated)
    lines.push("", "(Some findings or log lines were left out to fit the budget.)");
  return lines;
}

/** The feedback as Markdown, for the agent's next attempt. */
export function formatFeedback(feedback: GateFeedback): string {
  const lines: string[] = [`## Gate feedback: ${feedback.outcome}`];
  const section = (title: string, note: string, entries: GateFeedbackEntry[]) => {
    if (entries.length === 0) return;
    lines.push("", `**${title}** ${note}`);
    for (const entry of entries) lines.push("", ...formatEntry(entry));
  };
  section("Fix these.", "These mandatory gates failed on your change.", feedback.failures);
  section(
    "Not yours to fix.",
    "These gates broke or need a person's decision. Don't change the artifact for them.",
    feedback.unresolved,
  );
  section("Advisory.", "Not blocking, but a reviewer will see these.", feedback.advisories);
  if (feedback.notRun.length > 0) {
    lines.push("", `Not run yet, because the pass stopped: ${feedback.notRun.join(", ")}.`);
  }
  return `${lines.join("\n")}\n`;
}
