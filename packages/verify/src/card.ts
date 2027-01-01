/**
 * The evidence card for one verification: a gate pass's rows, bound to the exact artifact
 * version (the PR at one head and base), validated against `evidence-card.schema.json`.
 *
 * The rows come from the run's events, not from the engine's in-memory summary: `evidenceRows`
 * folds them exactly as the server's projection does (packages/server/src/projection.ts), so the
 * check run and the web app name the same evidence by the same hash (R1 finding CARD-01), and a
 * pass whose publication was interrupted can be published later from the log alone (VER-01).
 * `evidenceHash` is sha256 of the canonical JSON of `{ artifactHash, rows }`.
 *
 * Keep `evidenceRows` and the projection's fold in step; test/card.test.ts compares them.
 */
import {
  type EvidenceCard,
  type FactoryEvent,
  type FileChange,
  type GateRow,
  type IsolationTier,
  type Principal,
  validate,
} from "@agentrail/contracts";
import { type Change, digestOf, type GatePassOutcome, type GateTier } from "@agentrail/gates";
import {
  evidenceLinks,
  type ReadinessContext,
  readinessOf,
  summaryOfRows,
} from "@agentrail/gates/evidence-summary";
import { gitPointer } from "@agentrail/github";

import { buildReviewProof, type ReviewHunk, type ReviewProof } from "./cognitive-tour.ts";

export { type ReadinessContext, readinessOf, summaryOfRows };

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export type CardInput = {
  runId: string;
  workItem: { id: string; title: string; externalId: string; url: string; sourceType: string };
  workflow: { name: string; version: number };
  change: Change & { pullRequest: NonNullable<Change["pullRequest"]> };
  /** The pass's rows, from `evidenceRows`. */
  rows: GateRow[];
  /** When the pass completed (RFC 3339). */
  verifiedAt: string;
  /** Which artifact version of the run this is, from 1. */
  version: number;
  isolation?: IsolationTier;
  /** Known only to the process that ran the pass; 0 when publishing from the log. */
  costUsd?: number;
  durationMs?: number;
  readiness?: ReadinessContext;
  hunks?: readonly ReviewHunk[];
};

export type CardResult =
  | { ok: true; card: EvidenceCard; proof: ReviewProof }
  | { ok: false; error: string };

const STATUS: Record<Change["files"][number]["status"], NonNullable<FileChange["status"]>> = {
  added: "added",
  modified: "modified",
  removed: "deleted",
  renamed: "renamed",
};

/** The projection's guess at a tier for a gate without a plan entry (events before Wave 2). */
function tierOfKind(kind: string): GateTier {
  if (kind === "llm_judge") return "judge";
  if (kind === "external_check" || kind === "builtin.required_checks") return "external";
  if (kind === "command" || kind === "builtin.fail_to_pass" || kind === "builtin.secret_scan")
    return "execution";
  return "static";
}

/** Why a gate did not run: the engine's words, as the projection repeats them. */
function notRunReason(tier: GateTier, stoppedAt: string | undefined): string {
  if (stoppedAt === undefined) return "Not run: the pass ended without a result for this gate.";
  return tier === "judge"
    ? `Not run: the judge runs only once every mandatory gate has passed, and ${stoppedAt} did not.`
    : `Not run: the pass stopped at ${stoppedAt}.`;
}

/**
 * The card rows for `artifactHash` as they stand right after pass `passId` completed, folded
 * from the run's events in log order. Same rules as the server's projection: a pass resets its
 * gates to pending; a result replaces its gate's row; a waiver or a person's resolution edits
 * the row it names; at the pass's end, gates still without a result are "Not run".
 */
export function evidenceRows(
  events: readonly FactoryEvent[],
  artifactHash: string,
  passId: string,
): GateRow[] {
  const rows = new Map<string, Mutable<GateRow>>();
  const tiers = new Map<string, GateTier>();
  const specs = new Map<string, { kind: GateRow["kind"]; enforcement: GateRow["enforcement"] }>();
  for (const e of events) {
    switch (e.type) {
      case "gate.pass_started": {
        const p = e.payload;
        if (p.artifactHash !== artifactHash) {
          for (const g of p.plan ?? [])
            specs.set(g.gate, { kind: g.kind, enforcement: g.enforcement });
          break;
        }
        tiers.clear();
        const plan = new Map((p.plan ?? []).map((g) => [g.gate, g]));
        for (const gate of p.gates) {
          const planned = plan.get(gate);
          const known = planned ?? specs.get(gate) ?? rows.get(gate);
          const kind = known?.kind ?? "command";
          const enforcement = known?.enforcement ?? "hard_mandatory";
          if (planned) specs.set(gate, { kind, enforcement });
          tiers.set(gate, planned?.tier ?? tierOfKind(kind));
          rows.set(gate, { name: gate, kind, enforcement, state: "pending", artifactHash });
        }
        break;
      }
      case "gate.result_recorded": {
        const p = e.payload;
        specs.set(p.gate, { kind: p.kind, enforcement: p.enforcement });
        if (p.artifactHash !== artifactHash) break;
        const row: Mutable<GateRow> = {
          name: p.gate,
          kind: p.kind,
          enforcement: p.enforcement,
          state: "done",
          result: p.result,
          artifactHash: p.artifactHash,
          cached: p.cached,
        };
        if (p.summary !== undefined) row.summary = p.summary;
        if (p.durationMs !== undefined) row.durationMs = p.durationMs;
        if (p.flaky !== undefined) row.flaky = p.flaky;
        if (p.findings !== undefined) row.findings = p.findings;
        if (p.metrics !== undefined) row.metrics = p.metrics;
        if (p.judge !== undefined) row.judge = p.judge;
        if (p.evidence.length > 0) row.evidence = evidenceLinks(p.kind, p.evidence);
        rows.set(p.gate, row);
        break;
      }
      case "gate.waived": {
        const p = e.payload;
        const row = p.artifactHash === artifactHash ? rows.get(p.gate) : undefined;
        if (row) {
          row.result = "waived";
          row.state = "done";
          const by: Principal =
            e.actor.kind === "user"
              ? { kind: "user", id: e.actor.id }
              : { kind: "system", id: "unknown" };
          row.waiver = { by, reason: p.reason, at: e.occurredAt };
        }
        break;
      }
      case "gate.inconclusive_resolved": {
        const p = e.payload;
        const row = p.artifactHash === artifactHash ? rows.get(p.gate) : undefined;
        if (row) {
          row.result = p.resolution;
          row.detail = `Resolved by a person: ${p.reason}`;
        }
        break;
      }
      case "gate.pass_completed": {
        const p = e.payload;
        if (p.artifactHash !== artifactHash) break;
        for (const row of rows.values()) {
          if (row.state === "done") continue;
          const reason = notRunReason(tiers.get(row.name) ?? tierOfKind(row.kind), p.stoppedAt);
          row.summary = "Not run";
          row.detail = reason;
        }
        if (p.passId === passId) return [...rows.values()].map((r) => structuredClone(r));
        break;
      }
      default:
        break;
    }
  }
  throw new Error(`pass ${passId} has not completed in this log`);
}

/** Paths a protected_paths gate flagged, from its findings. */
export function protectedPathsOf(rows: readonly GateRow[]): Set<string> {
  const paths = new Set<string>();
  for (const r of rows)
    if (r.kind === "builtin.protected_paths" && r.result === "fail")
      for (const f of r.findings ?? []) if (f.path) paths.add(f.path);
  return paths;
}

export type CheckConclusion = "success" | "neutral" | "failure" | "action_required";

/**
 * The forge conclusion, from the pass outcome and each gate's enforcement (§2.2, CARD-02). A
 * blocking failure or error is `failure`; an inconclusive mandatory gate waits on a person
 * (`action_required`); a satisfied pass is `success`, or `neutral` when an advisory gate did not
 * pass (an inconclusive advisory judge informs and does not block).
 */
export function conclusionOf(outcome: GatePassOutcome, rows: readonly GateRow[]): CheckConclusion {
  if (outcome === "failed" || outcome === "error") return "failure";
  if (outcome === "inconclusive") return "action_required";
  const active = rows.filter((r) => r.enforcement !== "shadow");
  if (active.length === 0) return "neutral";
  if (active.some((r) => r.enforcement === "advisory" && r.result !== "pass")) return "neutral";
  return "success";
}

export async function buildEvidenceCard(input: CardInput): Promise<CardResult> {
  const { change, rows } = input;
  const pointer = gitPointer(change);
  const flagged = protectedPathsOf(rows);
  const files: FileChange[] = change.files.map((f) => ({
    path: f.path,
    added: f.added,
    removed: f.removed,
    status: STATUS[f.status],
    ...(flagged.has(f.path) ? { protected: true } : {}),
  }));
  const durationMs = input.durationMs ?? 0;
  const card: EvidenceCard = {
    runId: input.runId,
    workItem: {
      id: input.workItem.id,
      title: input.workItem.title,
      externalId: input.workItem.externalId,
      url: input.workItem.url,
      sourceType: input.workItem.sourceType,
      domain: "software",
    },
    workflow: input.workflow,
    approving: [
      {
        name: "change",
        type: "git/pull_request",
        hash: change.artifactHash,
        version: input.version,
        label: `PR #${change.pullRequest.number}`,
        url: change.pullRequest.url,
        git: {
          repo: pointer.repo,
          commit: pointer.commit,
          baseRef: pointer.baseRef,
          baseCommit: pointer.baseCommit,
          pullRequest: pointer.pullRequest,
        },
      },
    ],
    evidenceHash: await digestOf({ artifactHash: change.artifactHash, rows }),
    verifiedAt: input.verifiedAt,
    ...(input.isolation ? { verifier: { isolation: input.isolation } } : {}),
    gates: rows,
    gateSummary: summaryOfRows(rows),
    readiness: readinessOf(rows, { ...input.readiness, artifactHash: change.artifactHash }),
    claims: [],
    files,
    diffStat: {
      files: change.files.length,
      added: change.files.reduce((n, f) => n + f.added, 0),
      removed: change.files.reduce((n, f) => n + f.removed, 0),
    },
    cost: { usd: input.costUsd ?? 0 },
    time: { activeMs: durationMs, wallMs: durationMs },
  };
  const checked = validate("EvidenceCard", card);
  if (!checked.ok) {
    const first = checked.errors[0];
    return {
      ok: false,
      error: `the evidence card does not match its schema: ${first?.pointer || "/"} ${first?.message ?? ""}`,
    };
  }
  try {
    const proof = buildReviewProof({
      run: { id: card.runId },
      change: { name: "change", hash: change.artifactHash },
      hunks: input.hunks ?? [],
      card,
    });
    return { ok: true, card, proof };
  } catch {
    return { ok: false, error: "Review proof does not match the evidence card" };
  }
}
