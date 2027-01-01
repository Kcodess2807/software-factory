import type {
  ApprovalView,
  EvidenceCard,
  EvidenceLink,
  GateRow,
  GateSummary,
} from "@agentrail/contracts";

export const EVAL_SCORECARD_LABEL = "Agentrail evaluation scorecard";
export const HOLDOUT_REPORT_PREFIX = "Agentrail holdout execution ";

/** Only a canonical Agentrail report label can identify an execution in the pass log. */
export function agentrailExecutionId(ref: EvidenceLink): string | undefined {
  if (ref.kind !== "report" || !ref.label) return undefined;
  if (ref.label.startsWith(HOLDOUT_REPORT_PREFIX)) {
    const id = ref.label.slice(HOLDOUT_REPORT_PREFIX.length);
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
      ? id
      : undefined;
  }
  return /^https:\/\/app\.agentrail\.co\/executions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\?attempt=[1-9]\d*)?$/.exec(
    ref.label,
  )?.[1];
}

// Events carry hash and label only. Restore links solely for canonical Agentrail
// execution reports. Never turn arbitrary gate output into a clickable URL.
export function evidenceLinks(kind: GateRow["kind"], refs: EvidenceLink[]): EvidenceLink[] {
  if (kind !== "builtin.agentrail_simulation") return refs;
  return refs.map(({ url: _url, ...ref }) => {
    // Keep scorecards addressable by hash. A holdout ID supports crash recovery only.
    if (ref.label === EVAL_SCORECARD_LABEL || ref.label?.startsWith(HOLDOUT_REPORT_PREFIX))
      return ref;
    if (!ref.label || !agentrailExecutionId(ref)) return ref;
    return { ...ref, url: ref.label, label: "View execution in Agentrail" };
  });
}

/** Shared evidence counts. Shadow rows are informational and stay out of the counts.
 * Unrun gates count toward the total, and only gates still expected to run count as pending.
 */
export function summaryOfRows(rows: Iterable<GateRow>): GateSummary {
  const s: GateSummary = {
    total: 0,
    passed: 0,
    failed: 0,
    advisory: 0,
    inconclusive: 0,
    error: 0,
    waived: 0,
    pending: 0,
  };
  for (const row of rows) {
    if (row.enforcement === "shadow") continue;
    s.total++;
    if (row.state !== "done" || row.result === undefined) {
      if (row.summary !== "Not run") s.pending++;
      continue;
    }
    if (row.result === "pass") s.passed++;
    else if (row.result === "waived") s.waived++;
    else if (row.enforcement === "advisory") s.advisory++;
    else if (row.result === "error") s.error++;
    else if (row.result === "inconclusive") s.inconclusive++;
    else s.failed++;
  }
  return s;
}

export type ReadinessContext = {
  artifactHash?: string;
  current?: boolean;
  status?: ApprovalView["status"] | undefined;
  checking?: boolean;
};

/** One line about the exact artifact under review. Status comes from recorded approvals. */
export function readinessOf(
  rows: readonly GateRow[],
  context: ReadinessContext = {},
): NonNullable<EvidenceCard["readiness"]> {
  if (context.current === false)
    return { state: "not_ready", headline: "Not ready: a newer artifact version is available" };
  if (
    context.artifactHash &&
    rows.some((row) => row.enforcement !== "shadow" && row.artifactHash !== context.artifactHash)
  )
    return {
      state: "not_ready",
      headline: "Not ready: checks ran on a different artifact version",
    };
  const required = rows.filter((row) => row.enforcement.endsWith("_mandatory"));
  const blocking = required.find(
    (row) =>
      row.state === "done" &&
      (row.result === "fail" || row.result === "error" || row.result === "inconclusive"),
  );
  if (blocking) {
    const failures = blocking.metrics?.failed;
    const reason =
      blocking.result === "error"
        ? `${blocking.name} could not run`
        : blocking.result === "inconclusive"
          ? `${blocking.name} needs a decision`
          : blocking.name === "tests"
            ? "tests fail on head"
            : `${blocking.name} failed`;
    const count =
      blocking.result === "fail" && failures && Number.isSafeInteger(failures) && failures > 0
        ? ` (${failures} failure${failures === 1 ? "" : "s"})`
        : "";
    return { state: "not_ready", headline: `Not ready: ${reason}${count}` };
  }
  if (context.checking || required.some((row) => row.state !== "done" || !row.result))
    return {
      state: "pending",
      headline: "Verification pending: required checks are still running",
    };
  const reason = {
    rejected: "the change was rejected",
    changes_requested: "the reviewer requested changes",
    expired: "the approval expired",
    invalidated: "the approval is out of date",
  } as const;
  const status = context.status;
  if (status && status !== "open" && status !== "satisfied")
    return { state: "not_ready", headline: `Not ready: ${reason[status]}` };
  const passed = required.filter((row) => row.result === "pass").length;
  const waived = required.filter((row) => row.result === "waived").length;
  const advisory = rows.filter(
    (row) =>
      row.enforcement === "advisory" && row.state === "done" && row.result && row.result !== "pass",
  ).length;
  const counts = [
    `${passed} of ${required.length} required checks passed`,
    ...(waived ? [`${waived} waived`] : []),
    ...(advisory ? [`${advisory} advisory warning${advisory === 1 ? "" : "s"}`] : []),
  ];
  return {
    state: "ready",
    headline:
      `${status === "satisfied" ? "Approved" : "Ready for review"}: ${counts.join(", ")}`.slice(
        0,
        160,
      ),
  };
}
