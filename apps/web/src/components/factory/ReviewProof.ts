// SPDX-License-Identifier: Apache-2.0
/**
 * What the review widgets share: the exact version they are about, whether it still is the one on
 * screen, and how the server's proof is read. Pure. Nothing here fetches, and nothing here decides.
 *
 * A proof is only taken for the card it was made from. Whatever doesn't match, adds up wrong or
 * says something the recorded check doesn't is left out, and the check itself speaks.
 */
import {
  type ApprovalView,
  type ArtifactView,
  type Binding,
  type CognitiveTourView,
  type EvidenceCard,
  type EvidenceLink,
  type GateRow,
  type PatchRevision,
  type PyramidSummaryView,
  parseCognitiveTour,
  parseEvalScorecard,
  type RunDetailResponse,
  type Sha256,
} from "@agentrail/contracts";

/** One pinned version. It is a snapshot for the screen, never a write request. */
export interface ReviewKey {
  viewerId: string;
  repo: string;
  worktree: string | null;
  runId: RunDetailResponse["run"]["id"];
  stage: ArtifactView["stage"];
  approvalId: ApprovalView["approvalId"] | null;
  bindings: readonly Binding[];
  revisions: readonly PatchRevision[];
  evidenceHashes: readonly EvidenceCard["evidenceHash"][];
}
export type ReadState =
  | { kind: "loading" | "empty" | "active" }
  | { kind: "error"; message: string }
  | { kind: "stale"; reason: string; replacement: Sha256 | null };
export interface Props {
  scope: ReviewKey;
  state: ReadState;
  onReload: () => void;
}

/* ------------------------------------------------------------------ one version */

export const EVIDENCE_CHANGED = "The evidence changed after you opened this.";

/** A key for state that belongs to exactly this version and this person. */
export const scopeKeyOf = (s: ReviewKey): string =>
  JSON.stringify([
    s.viewerId,
    s.repo,
    s.worktree,
    s.runId,
    s.stage,
    s.approvalId,
    s.bindings.map((b) => [b.name, b.hash]),
    s.revisions.map((r) => [r.hash, r.baseSha, r.headSha]),
    s.evidenceHashes,
  ]);

/** What moved between the pinned version and the newest one, or null while they are the same. */
export function scopeChange(
  pinned: ReviewKey,
  now: ReviewKey,
): { reason: string; replacement: Sha256 | null; evidenceOnly: boolean } | null {
  if (scopeKeyOf(pinned) === scopeKeyOf(now)) return null;
  const moved = now.bindings.find(
    (b) => !pinned.bindings.some((p) => p.name === b.name && p.hash === b.hash),
  );
  if (moved || pinned.bindings.length !== now.bindings.length)
    return {
      reason: "A newer version replaced this one.",
      replacement: moved?.hash ?? null,
      evidenceOnly: false,
    };
  if (JSON.stringify(pinned.revisions) !== JSON.stringify(now.revisions))
    return {
      reason: "The branch or its base moved after you opened this.",
      replacement: null,
      evidenceOnly: false,
    };
  const fresh = now.evidenceHashes.find((h) => !pinned.evidenceHashes.includes(h)) ?? null;
  if (fresh || pinned.evidenceHashes.length !== now.evidenceHashes.length)
    return { reason: EVIDENCE_CHANGED, replacement: fresh, evidenceOnly: true };
  return {
    reason: "This review was opened for something else.",
    replacement: null,
    evidenceOnly: false,
  };
}

/* ------------------------------------------------------------------ the server's proof */

export type Brief = PyramidSummaryView;
export type Fact = Brief["facts"][number];
export type Tour = CognitiveTourView;
export type Stop = Tour["stops"][number];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const count = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const SOURCES = new Set<unknown>(["verifier", "policy", "agent"]);
const TARGETS = new Set<unknown>(["candidate", "deployed", "local_replay"]);

export const EVAL_KIND = "builtin.agentrail_simulation";
const JUDGE_RESULT = { pass: "pass", veto: "fail", inconclusive: "inconclusive", error: "error" };

/** Whether a fact says the same as the one finished check it names. */
function agrees(fact: Record<string, unknown>, card: EvidenceCard): fact is Fact {
  if (fact.evidenceHash !== card.evidenceHash) return false;
  const rows = card.gates.filter((g) => g.name === fact.gate);
  const row = rows[0];
  if (!row || rows.length > 1 || row.artifactHash !== fact.artifactHash || row.state !== "done")
    return false;
  if (!card.approving.some((a) => a.hash === row.artifactHash)) return false;
  switch (fact.kind) {
    case "tests":
      return (
        [fact.passed, fact.failed, fact.skipped, fact.total].every(count) &&
        Number(fact.passed) + Number(fact.failed) + Number(fact.skipped) === fact.total &&
        !(row.result === "pass" && Number(fact.failed) > 0)
      );
    case "agentrail_eval":
      return (
        row.kind === EVAL_KIND &&
        TARGETS.has(fact.target) &&
        (fact.unit === "/100" || fact.unit === "%") &&
        (fact.score === null ||
          (typeof fact.score === "number" && fact.score >= 0 && fact.score <= 100))
      );
    case "judge":
      return (
        row.kind === "llm_judge" &&
        count(fact.attempt) &&
        fact.attempt > 0 &&
        typeof fact.outcome === "string" &&
        Object.hasOwn(JUDGE_RESULT, fact.outcome) &&
        (row.result === "waived" ||
          JUDGE_RESULT[fact.outcome as keyof typeof JUDGE_RESULT] === row.result)
      );
    default:
      return false;
  }
}

/** The summary made from this card, without the numbers that contradict it. Null: there is none. */
export function readBrief(value: unknown, card: EvidenceCard): Brief | null {
  if (!isRecord(value) || value.evidenceHash !== card.evidenceHash) return null;
  const { affected, rationale, facts } = value;
  if (
    !(
      affected === null ||
      (Array.isArray(affected) && affected.every((p) => typeof p === "string"))
    )
  )
    return null;
  if (!Array.isArray(rationale) || !Array.isArray(facts)) return null;
  const good = facts.filter((f): f is Fact => isRecord(f) && agrees(f, card));
  const once = (f: Fact) => good.filter((g) => g.gate === f.gate && g.kind === f.kind).length === 1;
  return {
    evidenceHash: card.evidenceHash,
    affected: affected as string[] | null,
    rationale: rationale.filter(
      (r): r is Brief["rationale"][number] =>
        isRecord(r) && typeof r.text === "string" && SOURCES.has(r.source),
    ),
    facts: good.filter(once),
  };
}

export type TourRead = { tour: Tour | null; problem: string | null };
/** The walkthrough of exactly this card's change. A broken one is a problem, never a shorter tour. */
export function readTour(value: unknown, card: EvidenceCard, artifactHash: Sha256): TourRead {
  if (value === undefined || value === null) return { tour: null, problem: null };
  const tour = parseCognitiveTour(value);
  if (!tour) return { tour: null, problem: "The walkthrough isn't valid, so it isn't shown." };
  if (tour.evidenceHash !== card.evidenceHash || tour.artifactHash !== artifactHash)
    return { tour: null, problem: "The walkthrough is for another version, so it isn't shown." };
  return { tour, problem: null };
}

/** What a tour leaves out. A missing part is named, and nothing is made up to fill it. */
export function tourGaps(tour: Tour): string[] {
  const has = (kind: Stop["kind"]) => tour.stops.some((s) => s.kind === kind);
  return [
    ...(has("hunk") ? [] : ["No change is linked, so read the full diff."]),
    ...(has("proof") ? [] : ["No finished check is linked."]),
  ];
}

/* ------------------------------------------------------------------ places inside a run */

/** A place in a run: one stop of one tour, or one check of one evidence bundle. */
export type Place =
  | { kind: "stop"; tour: Sha256; stop: string }
  | { kind: "gate"; evidence: Sha256; gate: string };
const PLACE =
  /^(?:tour=(sha256:[a-f0-9]{64})&stop=([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})|evidence=(sha256:[a-f0-9]{64})&gate=([a-z][a-z0-9_]{0,62}))$/;

/**
 * The place as the part of a link after `#`. It names ids only, never a path or any text. The run
 * page looks the ids up in the tour it was authorized to read.
 */
export const placeHash = (p: Place): string =>
  p.kind === "stop" ? `tour=${p.tour}&stop=${p.stop}` : `evidence=${p.evidence}&gate=${p.gate}`;
export function parsePlace(hash: string): Place | null {
  const m = PLACE.exec(hash.replace(/^#/, ""));
  if (!m) return null;
  return m[1]
    ? { kind: "stop", tour: m[1] as Sha256, stop: m[2] }
    : { kind: "gate", evidence: m[3] as Sha256, gate: m[4] };
}

/** Where a stop leads, or why it leads nowhere. */
export type Target =
  | { to: "plan" }
  | { to: "hunk"; path: string; hunkId: string }
  | { to: "gate"; gate: string }
  | { to: null; why: string };
export function targetOf(stop: Stop, hasPlan: boolean): Target {
  switch (stop.kind) {
    case "intent":
      return hasPlan ? { to: "plan" } : { to: null, why: "No spec was supplied with this change." };
    case "hunk":
      return stop.target?.hunkId
        ? { to: "hunk", path: stop.target.path, hunkId: stop.target.hunkId }
        : { to: null, why: "The exact lines of this stop aren't linked. Use the full diff." };
    case "proof":
      return stop.gate
        ? { to: "gate", gate: stop.gate }
        : { to: null, why: "This stop doesn't name its check." };
    case "risk":
      return { to: null, why: "The summary above lists the risk and the affected paths." };
  }
}

/* ------------------------------------------------------------------ what may be shown */

/** The label the verifier gives a stored scorecard, and the start of a holdout's report label. */
const SCORECARD_LABEL = "Agentrail evaluation scorecard";
const HOLDOUT_LABEL = "Agentrail holdout execution ";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const EXECUTION = new RegExp(
  `^https://app\\.agentrail\\.co/executions/${UUID}(?:\\?attempt=[1-9][0-9]{0,8})?$`,
);

/**
 * The one form of execution link a person may open from a result. Everything else, such as HTTP,
 * another host or port, credentials, a fragment or one more parameter, is no link at all.
 */
export const executionHref = (url: string | undefined): string | null =>
  url !== undefined && EXECUTION.test(url) ? url : null;

export const isScorecardLink = (e: EvidenceLink): boolean =>
  e.kind === "report" && e.label === SCORECARD_LABEL;
export const isHoldoutLink = (e: EvidenceLink): boolean =>
  e.kind === "report" && e.label?.startsWith(HOLDOUT_LABEL) === true;

/**
 * One check of one artifact. Two artifacts under one decision may run checks of the same name, and
 * what was stored for one of them must never speak for the other.
 */
export const checkKey = (row: GateRow): string =>
  JSON.stringify([
    row.artifactHash,
    row.name,
    ...(row.evidence ?? [])
      .filter((e) => isScorecardLink(e) || isHoldoutLink(e))
      .map((e) => e.hash),
  ]);

/** What the server's summary says about this evaluation of this artifact. */
export const evalFactOf = (row: GateRow, facts: readonly Fact[]) =>
  facts.find(
    (f): f is Extract<Fact, { kind: "agentrail_eval" }> =>
      f.kind === "agentrail_eval" && f.gate === row.name && f.artifactHash === row.artifactHash,
  ) ?? null;

/**
 * Whether an evaluation's own text may be shown. Only a producer's positive word counts: its
 * scorecard, a link it makes for open scenarios alone, or a score it withholds for holdouts.
 * `unknown` is treated as a holdout.
 */
export function disclosureOf(
  row: GateRow,
  facts: readonly Fact[] = [],
  scorecard: { holdout: boolean } | null = null,
): "open" | "holdout" | "unknown" {
  if (row.kind !== EVAL_KIND) return "open";
  const inline = scorecard ?? parseEvalScorecard("scorecard" in row ? row.scorecard : undefined);
  if (inline?.holdout || row.evidence?.some(isHoldoutLink)) return "holdout";
  if (inline) return "open";
  if (row.evidence?.some((e) => executionHref(e.url) !== null)) return "open";
  const fact = evalFactOf(row, facts);
  if (fact) return fact.score === null ? "holdout" : "open";
  return "unknown";
}

/** A check's one line of text, or null when it might give a holdout away. */
export const summaryOf = (
  row: GateRow,
  facts?: readonly Fact[],
  scorecard?: { holdout: boolean } | null,
): string | null => (disclosureOf(row, facts, scorecard) === "open" ? (row.summary ?? null) : null);
