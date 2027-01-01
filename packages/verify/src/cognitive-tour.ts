import {
  type CognitiveTourStop,
  type CognitiveTourView,
  type EvidenceCard,
  type GateRow,
  type PyramidSummaryView,
  parseCognitiveTour,
  parseEvalScorecard,
  type RunSummary,
} from "@agentrail/contracts";
import { digestOf } from "@agentrail/workflow";

export type ReviewHunk = { id: string; path: string; artifactHash?: string };
export type ReviewProof = { pyramid: PyramidSummaryView; tour: CognitiveTourView };
type Fact = PyramidSummaryView["facts"][number];

function factFor(row: GateRow, evidenceHash: string): Fact | undefined {
  if (row.state !== "done" || !row.result || row.result === "waived") return;
  const key = { evidenceHash, artifactHash: row.artifactHash, gate: row.name };
  const m = row.metrics;
  if (row.kind === "llm_judge") {
    const attempt = m?.attempt ?? 1;
    if (!Number.isSafeInteger(attempt) || attempt < 1) return;
    return { ...key, kind: "judge", attempt, outcome: row.result === "fail" ? "veto" : row.result };
  }
  if (row.kind === "builtin.agentrail_simulation") {
    // Never infer a deployment target or disclose a holdout from a free-form summary.
    const scorecard = parseEvalScorecard("scorecard" in row ? row.scorecard : undefined);
    if (!scorecard) return;
    return {
      ...key,
      kind: "agentrail_eval",
      target: scorecard.target,
      score: scorecard.holdout ? null : scorecard.score,
      unit: scorecard.unit,
    };
  }
  if (!m) return;
  const { passed, failed, skipped } = m;
  if (passed === undefined || failed === undefined || skipped === undefined) return;
  const total = passed + failed + skipped;
  if (
    ![passed, failed, skipped, total].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    (m.total !== undefined && m.total !== total)
  )
    return;
  return { ...key, kind: "tests", passed, failed, skipped, total };
}

/** The diff must be the coordinator's full revision, never a file excerpt. If Git quoted
 * an ambiguous filename, omit the links rather than shifting later hunk numbers. */
export function reviewHunks(diff: string): ReviewHunk[] {
  const hunks: ReviewHunk[] = [];
  for (const file of diff.split(/(?<=\n)(?=diff --git )/)) {
    const [header, ...parts] = file.split(/(?<=\n)(?=@@ -\d)/);
    if (!header || !parts.length) continue;
    const path =
      /^\+\+\+ b\/([^\t\n]+)/m.exec(header)?.[1] ??
      (/^\+\+\+ \/dev\/null$/m.test(header) ? /^--- a\/([^\t\n]+)/m.exec(header)?.[1] : undefined);
    if (
      !path ||
      /[\\\p{Cc}]|^[A-Za-z]+:/u.test(path) ||
      path.split("/").some((part) => !part || part === "." || part === "..")
    )
      return [];
    for (const _ of parts) hunks.push({ id: `h${hunks.length + 1}`, path });
  }
  return hunks;
}

/** Only structured gate outcomes feed the proof. Never copy judge output, logs or patch text. */
export function buildReviewProof({
  run,
  change,
  hunks,
  card,
}: {
  run: Pick<RunSummary, "id" | "riskTier">;
  change: { hash: string; name?: string };
  hunks: readonly ReviewHunk[];
  card: EvidenceCard;
}): ReviewProof {
  const { hash: artifactHash } = change;
  const { evidenceHash } = card;
  if (
    run.id !== card.runId ||
    !card.approving.some(
      (a) => a.hash === artifactHash && (change.name === undefined || a.name === change.name),
    ) ||
    card.gates.some((g) => g.artifactHash !== artifactHash) ||
    (card.riskTier && run.riskTier && card.riskTier !== run.riskTier)
  )
    throw new Error("Review proof does not match the run and change");
  const risk = card.riskTier ?? run.riskTier;
  const paths = card.files && new Set(card.files.map((f) => f.path));
  const affected = paths
    ? [...paths]
    : hunks.length
      ? [...new Set(hunks.map((h) => h.path))]
      : null;
  const facts: Fact[] = [];
  const verdict =
    card.readiness?.headline.replace(/[\p{Cc}]/gu, " ").trim() ||
    `${card.gateSummary.passed} of ${card.gateSummary.total} checks passed`;
  const stops: CognitiveTourStop[] = [
    {
      id: "intent",
      kind: "intent",
      title: card.workItem.title.replace(/[\p{Cc}]/gu, " ").trim() || "Review change",
      summary: verdict,
      source: "verifier",
    },
  ];
  for (const [i, h] of hunks.entries()) {
    if (
      h.id !== `h${i + 1}` ||
      (h.artifactHash !== undefined && h.artifactHash !== artifactHash) ||
      (paths && !paths.has(h.path))
    )
      throw new Error("Hunk does not belong to the ordered patch");
    stops.push({
      id: h.id,
      kind: "hunk",
      title: h.path,
      summary: `Review change ${i + 1} of ${hunks.length}`,
      source: "verifier",
      target: { path: h.path, hunkId: h.id, artifactHash },
    });
  }
  for (const row of card.gates) {
    if (row.state !== "done" || !row.result) continue;
    const fact = factFor(row, evidenceHash);
    if (fact) facts.push(fact);
    stops.push({
      id: `proof:${row.name}`,
      kind: "proof",
      title: row.name,
      gate: row.name,
      summary: `${row.enforcement} · ${row.result}`,
      source: "verifier",
    });
  }
  const protectedCount = card.files?.filter((f) => f.protected).length;
  const scope = affected === null ? "Scope not reported" : `${affected.length} affected paths`;
  const riskText = `${risk ? `${risk} risk` : "Risk unknown"} · ${scope}${protectedCount ? ` · ${protectedCount} protected` : ""}`;
  stops.push({
    id: "risk",
    kind: "risk",
    title: "Risk and scope",
    source: "policy",
    summary: riskText,
  });
  const pyramid: PyramidSummaryView = {
    evidenceHash,
    affected,
    rationale: [
      { source: "verifier", text: verdict },
      { source: "policy", text: riskText },
    ],
    facts,
  };
  const body = { artifactHash, evidenceHash, stops };
  const tour = parseCognitiveTour({ ...body, hash: digestOf({ runId: run.id, pyramid, ...body }) });
  if (!tour) throw new Error("Invalid cognitive tour");
  return { pyramid, tour };
}
