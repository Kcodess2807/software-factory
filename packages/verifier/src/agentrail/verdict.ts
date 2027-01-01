import { type EvalScorecardView, parseEvalScorecard } from "@agentrail/contracts";
import type { GateOutcome } from "@agentrail/gates";
import { SimulationError } from "./client.ts";
import type { SimulationPlan, Verdict } from "./schemas.ts";

const faults = new Map([
  ["product_bug", "Product error"],
  ["product_docs", "Documentation issue"],
  ["missing_surface", "Missing product surface"],
  ["access_blocked", "Access blocked"],
  ["human_only_wall", "Human assistance required"],
  ["agent_mistake", "Agent mistake"],
  ["stale_credential", "Expired test credential"],
]);

// Only expose known categories. Agent-authored text may include secrets or instructions.
export function summarize(v: Verdict, alternate: boolean): GateOutcome {
  if (v.state === "failed" || v.judgingStatus === "failed")
    return { result: "error", summary: "Agentrail could not judge the execution." };
  if (
    v.state !== "judged" ||
    v.judgingStatus !== "judged" ||
    v.runValidity !== "valid" ||
    v.recordComplete !== true ||
    v.recordObservability !== "complete" ||
    v.askType !== "job" ||
    !v.conclusion
  )
    return {
      result: "inconclusive",
      summary: "No complete, valid job verdict. Review the execution.",
    };
  const { kind, tone } = v.conclusion;
  if (tone === "positive") {
    if (kind === "done_expected_route" || kind === "used_the_product")
      return { result: "pass", summary: "The agent completed the job." };
    if (kind === "done_other_route")
      return {
        result: alternate ? "pass" : "inconclusive",
        summary: "The agent completed the job by another route.",
      };
  }
  if (
    tone === "negative" &&
    ["didnt_get_there", "not_reached", "not_reached_other"].includes(kind)
  ) {
    const errors = v.sections
      .filter((s) => s.state === "judged" && ["first_error", "product_error"].includes(s.kind))
      .flatMap((s) => s.items);
    if (errors.some((e) => e.faultClass === "stale_credential"))
      return {
        result: "inconclusive",
        summary: "Refresh the Agentrail test credential and rerun.",
      };
    const first = errors.find((e) => e.faultClass && faults.has(e.faultClass));
    const fault = first?.faultClass && faults.get(first.faultClass);
    const status = first?.value.match(/\bHTTP\s+([45]\d\d)\b/i)?.[1];
    const message = fault
      ? `${fault}${status ? ` (HTTP ${status})` : ""}.`
      : "Review the execution to see where the agent stopped.";
    return {
      result: "fail",
      summary: "The agent could not complete the job.",
      findings: [{ severity: "medium", message }],
    };
  }
  return {
    result: "inconclusive",
    summary: "The verdict does not establish autonomous job completion.",
  };
}

// Accept only service measurements. Never infer a score from a verdict or mark
// two runs comparable just because the repository requested a baseline.
export function scorecardFor(
  raw: unknown,
  plan: SimulationPlan,
  headSha: string | undefined,
  traceUrl: string,
): EvalScorecardView | undefined {
  if (raw === undefined) {
    if (plan.min_score !== undefined || plan.target === "candidate")
      throw new SimulationError("Agentrail returned no evaluation scorecard.");
    return undefined; // Older deployed executions only carry a categorical verdict.
  }
  if (!raw || typeof raw !== "object") throw new SimulationError("Invalid Agentrail scorecard.");
  const data = raw as Record<string, unknown>;
  const holdout = plan.holdout === true;
  const requestedBaseline = plan.baseline_ref !== undefined;
  if (
    (data.target !== undefined && data.target !== plan.target) ||
    (data.headSha !== undefined && data.headSha !== headSha) ||
    (data.holdout !== undefined && data.holdout !== holdout) ||
    (data.provider !== undefined && data.provider !== "agentrail_cloud") ||
    (requestedBaseline && data.baselineRef != null && data.baselineRef !== plan.baseline_ref)
  )
    throw new SimulationError("Agentrail scorecard does not match this evaluation.");
  const behaviors = data.behaviors;
  const card = parseEvalScorecard({
    target: plan.target,
    provider: "agentrail_cloud",
    holdout,
    ...(headSha && { headSha }),
    ...(!holdout && { traceUrl }),
    score: data.score,
    unit: data.unit,
    // A workspace default is not part of the approved gate configuration.
    baseline: requestedBaseline ? (data.baseline ?? null) : null,
    baselineRef: requestedBaseline ? (data.baselineRef ?? null) : null,
    comparable: requestedBaseline && (data.comparable ?? false),
    delta: requestedBaseline ? (data.delta ?? null) : null,
    behaviors:
      holdout && Array.isArray(behaviors)
        ? behaviors.map((row) => ({ id: row?.id, label: null, status: row?.status }))
        : behaviors,
  });
  if (!card) throw new SimulationError("Invalid Agentrail scorecard.");
  if (!holdout) return card;
  // Vendor identifiers may themselves be descriptive. Project only ordinal IDs.
  return parseEvalScorecard({
    ...card,
    behaviors: card.behaviors.map((row, index) => ({ ...row, id: `behavior-${index + 1}` })),
  });
}
