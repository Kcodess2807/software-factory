// SPDX-License-Identifier: Apache-2.0
/**
 * What was proven about one version, and the way from there to a commit and a pull request.
 *
 * Nothing counts until it is proven: a check that broke, timed out, never reported or reported on
 * another version is not a pass, whatever else is green. Committing and publishing are requests to
 * the factory. They are done when the run says so, not when the request was taken.
 */
import type {
  ArtifactView,
  CiStewardActionRequest,
  CiStewardStatus,
  EvidenceCard,
  GateRow,
  RunDetailResponse,
  RunId,
  Sha256,
  WorktreeGitStatusView,
} from "@agentrail/contracts";
import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import type { Result } from "../../data/client.ts";
import { clock, minutes, plural } from "../../lib/format.ts";
import { safeHref } from "../../model/links.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Card, CardContent, CardHeader } from "../ui/card.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { CodeBlock } from "../ui/code-block.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { TextArea } from "../ui/text-area.tsx";
import {
  type EvalRead,
  EvalScorecardPanel,
  judgeHistory,
  readScorecard,
} from "./EvalScorecardPanel.tsx";
import type { Act, Revision, ViewState } from "./FactoryShell.tsx";
import {
  filesOf,
  HashLine,
  type Hunk,
  type SelectPatch,
  sameRevision,
  usePatch,
  VersionLock,
  versionProblem,
} from "./PatchDiffPane.tsx";
import {
  disclosureOf,
  EVAL_KIND,
  executionHref,
  type Fact,
  isHoldoutLink,
  isScorecardLink,
} from "./ReviewProof.ts";
import {
  holdReason,
  Icon,
  keyOf,
  LoadError,
  OutcomeNote,
  ShellGuardContext,
  Status,
  shortHash,
  type Tone,
  useHandoff,
  useKept,
  useSend,
  useTabLink,
} from "./ThreadWorkspace.tsx";

export type Steward = CiStewardStatus;
export type StewardAction = CiStewardActionRequest["action"];
/** The server compares the generation, so a command never lands on a newer steward. */
export type StewardControl = (
  runId: RunId,
  request: CiStewardActionRequest,
) => Promise<Result<CiStewardStatus>>;
export type CommitIntent = { revision: Revision; message: string; signoff: true };
export type PublishIntent = { revision: Revision; commit: string; target: "draft" | "existing" };
export interface Props {
  tab: "gates" | "commit";
  state: ViewState;
  revision: Revision;
  detail: RunDetailResponse;
  evidence: EvidenceCard | null;
  artifact: ArtifactView;
  hunks: readonly Hunk[];
  status: WorktreeGitStatusView | null;
  /** The identity the commit is signed off with, as `Name <email>` */
  signer: string | null;
  committed: { sha: string; hash: Sha256 } | null;
  /** What the server says stands in the way. Null: it hasn't said. */
  publishBlockers: readonly string[] | null;
  /** The check whose scanner is confirmed to be missing where the checks run */
  missingScanner: GateRow["name"] | null;
  steward: Steward | null;
  onSteward?: StewardControl;
  onSelectPatch?: SelectPatch;
  onCommit?: (request: CommitIntent) => void;
  onPublish?: (request: PublishIntent) => void;
  canCommit: boolean;
  canRerun: boolean;
  onAct: Act;
  onSetup: (tool: "gitleaks", from: Revision) => void;
  onReview: (approvalId: string) => void;
  onReload: () => void;
  /** The stored scorecards of this version's evaluations, by the check's name, as they were read */
  evals?: EvalReads;
  /** What the server's summary says about these checks */
  facts?: readonly Fact[];
  /** A check a link asks for. It opens and takes the focus once for each new `at`. */
  focus?: { gate: string; at: string } | null;
}
export type EvalReads = {
  loading: boolean;
  /** One check's failed read says nothing about the others, so each has its own `error`. */
  byGate: ReadonlyMap<string, EvalRead & { error: string | null }>;
  /** Reads them again. The run's own reload doesn't: the hashes are still the same. */
  reload: () => void;
};

/* ------------------------------------------------------------------ what a check proves */

export type GateState = "pass" | "fail" | "running" | "blocked" | "waived";
export type Verdict = {
  state: GateState;
  /** Said in words, next to the state */
  text: string;
  /** Whether it counts as met for exactly the versions under review */
  met: boolean;
};

const no = (state: GateState, text: string): Verdict => ({ state, text, met: false });

/** One check, read so that anything short of a proven pass on this version is not a pass. */
export function gateVerdict(
  row: GateRow,
  hashes: readonly Sha256[],
  missingScanner: string | null = null,
): Verdict {
  if (row.name === missingScanner && !row.findings?.length)
    return no("blocked", "The secret scanner isn't installed where the checks run");
  if (!hashes.includes(row.artifactHash)) return no("blocked", "Its result is for another version");
  if (row.state === "pending") return no("running", "Waiting to run");
  if (row.state === "running") return no("running", "Running");
  switch (row.result) {
    case "pass":
      return { state: "pass", text: "Passed", met: true };
    case "waived":
      if (row.enforcement === "hard_mandatory") return no("fail", "This check can't be waived");
      if (!row.waiver?.reason.trim()) return no("fail", "Waived without a recorded reason");
      return { state: "waived", text: "Waived", met: true };
    case "inconclusive":
      return no("blocked", "Inconclusive: a person has to settle it");
    case "error":
      return no("fail", "The check itself broke, which counts as a failure");
    case "fail":
      return no("fail", "Failed");
    default:
      return no("fail", "It finished without a result");
  }
}

/** Only advisory and shadow checks don't block. Anything unknown does. */
export const isMandatory = (row: Pick<GateRow, "enforcement">): boolean =>
  row.enforcement !== "advisory" && row.enforcement !== "shadow";

const covers = (card: EvidenceCard, hashes: readonly Sha256[], name?: string): boolean =>
  hashes.length > 0 &&
  hashes.every((h) =>
    card.approving.some((a) => a.hash === h && (name === undefined || a.name === name)),
  );

/**
 * The newest evidence a run has for one version. The server makes a card for each artifact. Another
 * run's card never counts, not even for the same hash: its checks ran under its own rules.
 */
export const evidenceFor = (
  cards: readonly EvidenceCard[],
  runId: RunId,
  hash: Sha256,
  /** The artifact's name. Two artifacts may have the same bytes, and each needs its own checks. */
  name?: string,
): EvidenceCard | null => cards.find((c) => c.runId === runId && covers(c, [hash], name)) ?? null;

export type Readiness = {
  ok: boolean;
  /** Everything that keeps this version from being approved or published */
  blockers: string[];
  warnings: string[];
};

/** Whether every check that has to pass did, on exactly these versions. */
export function readinessOf(
  card: EvidenceCard | null,
  hashes: readonly Sha256[],
  {
    missingScanner = null,
    needsChecks = true,
  }: {
    missingScanner?: string | null;
    /** Whether having no required check at all is a gap */
    needsChecks?: boolean;
  } = {},
): Readiness {
  const blockers: string[] = [];
  const warnings: string[] = [];
  if (!card) blockers.push("There is no evidence for this version.");
  else if (!covers(card, hashes)) blockers.push("The evidence is for another version.");
  else {
    let mandatory = 0;
    for (const row of card.gates) {
      const { met, text } = gateVerdict(row, hashes, missingScanner);
      if (isMandatory(row)) {
        mandatory += 1;
        if (!met) blockers.push(`${row.name}: ${text}.`);
      } else if (!met && row.enforcement === "advisory") warnings.push(`${row.name}: ${text}.`);
    }
    if (card.gateSummary.total > card.gates.length)
      blockers.push(
        `${plural(card.gateSummary.total - card.gates.length, "check result")} missing.`,
      );
    if (card.readiness && card.readiness.state !== "ready") {
      if (blockers.length === 0) blockers.push(`${card.readiness.headline}.`.replace(/\.\.$/, "."));
    } else if (needsChecks && mandatory === 0 && !card.readiness)
      blockers.push("No required check is recorded for this version.");
  }
  return { ok: blockers.length === 0, blockers, warnings };
}

/** What the approvals of this version still need. The newest of each policy speaks for it. */
export function approvalLocks(
  detail: Pick<RunDetailResponse, "approvals">,
  hash: Sha256,
): string[] {
  const newest = new Map(
    (detail.approvals ?? [])
      .filter((a) => a.bindsTo.some((b) => b.hash === hash))
      .map((a) => [`${a.policy}|${a.stage.id}`, a]),
  );
  return [...newest.values()].flatMap((a) => {
    if (a.status === "satisfied") return [];
    if (a.status !== "open") return [`${a.policy}: ${a.status.replaceAll("_", " ")}.`];
    const open = a.quorum.filter((q) => q.approvals < q.required);
    if (open.length === 0) return [`${a.policy}: still open.`];
    return open.map((q) => `${a.policy}: ${q.approvals} of ${q.required} from ${q.group}.`);
  });
}

type Committing = Pick<
  Props,
  "canCommit" | "onCommit" | "status" | "signer" | "committed" | "revision" | "hunks"
>;
const stagedIn = (hunks: readonly Hunk[]) => hunks.filter((h) => h.accepted && h.included);

/** Why this version can't be committed. */
export function commitLocks(
  p: Committing,
  form: { message: string; attested: boolean },
  ready: Readiness,
): string[] {
  const locks: string[] = [];
  if (!p.onCommit) return ["Commits can't be made from here on this factory yet."];
  if (!p.canCommit) return ["You can't commit to this worktree."];
  if (p.committed?.hash === p.revision.hash)
    return [`This version is already committed as ${p.committed.sha.slice(0, 10)}.`];
  locks.push(...ready.blockers);
  if (!p.status) locks.push("The worktree's state isn't known.");
  else if (p.status.conflicted > 0)
    locks.push(`${plural(p.status.conflicted, "file")} in conflict.`);
  if (stagedIn(p.hunks).length === 0) locks.push("Nothing is staged.");
  if (!p.signer) locks.push("It isn't known who would sign off this commit.");
  else if (!form.attested) locks.push("The sign-off isn't confirmed.");
  if (!form.message.trim()) locks.push("The commit has no message.");
  return locks;
}

type Publishing = Pick<
  Props,
  | "publishBlockers"
  | "onPublish"
  | "status"
  | "committed"
  | "revision"
  | "artifact"
  | "hunks"
  | "steward"
  | "detail"
  | "evidence"
>;

/** Why this version can't be published. The server checks all of it again. */
export function publishLocks(p: Publishing, ready: Readiness): string[] {
  if (!p.onPublish) return ["Publishing isn't available from here on this factory yet."];
  const locks = [...ready.blockers, ...approvalLocks(p.detail, p.revision.hash)];
  const { committed, revision, status } = p;
  if (!committed) locks.push("This version isn't committed yet.");
  else if (
    committed.hash !== revision.hash ||
    committed.sha !== revision.headSha ||
    p.artifact.hash !== revision.hash
  )
    locks.push("The commit isn't the version under review.");
  if (!status) locks.push("The worktree's state isn't known.");
  else if (status.conflicted > 0) locks.push(`${plural(status.conflicted, "file")} in conflict.`);
  if (stagedIn(p.hunks).length === 0) locks.push("Nothing is staged.");
  if (p.steward?.state === "fixing" || p.steward?.state === "stopping")
    locks.push("CI Steward may still push a fix. Wait for it, or stop it.");
  if (p.publishBlockers === null) locks.push("The factory hasn't said whether this may go out.");
  else locks.push(...p.publishBlockers);
  return [...new Set(locks)];
}

/* ------------------------------------------------------------------ staging */

export type FileStage = { path: string; accepted: string[]; included: string[]; locked: boolean };

/** Which of a file's accepted hunks go into the commit. Rejected ones are the diff's business. */
export const stagesOf = (hunks: readonly Hunk[]): FileStage[] =>
  filesOf(hunks, undefined, []).map((f) => {
    const accepted = f.hunks.filter((h) => h.accepted);
    return {
      path: f.path,
      accepted: accepted.map((h) => h.id),
      included: accepted.filter((h) => h.included).map((h) => h.id),
      locked: f.hunks.some((h) => h.locked !== null),
    };
  });

/**
 * What a click on a file's box asks for. Taking a file out remembers what was in, so putting it
 * back doesn't bring in the hunks that had been left out one by one.
 */
export function toggleFile(
  file: FileStage,
  remembered: readonly string[] | undefined,
): { include: string[]; remember: string[] | undefined } {
  if (file.included.length > 0) return { include: [], remember: file.included };
  const back = remembered?.filter((id) => file.accepted.includes(id)) ?? [];
  return { include: back.length > 0 ? back : file.accepted, remember: undefined };
}

/* ------------------------------------------------------------------ CI Steward */

export const stewardText = (s: Steward): { tone: Tone; text: string } => {
  switch (s.state) {
    case "off":
      return { tone: "neutral", text: "Off" };
    case "watching":
      return { tone: "running", text: "Watching" };
    case "fixing":
      return { tone: "running", text: `Fixing ${s.attempt}/${s.maxAttempts}` };
    case "checking":
      return { tone: "running", text: "Checking" };
    case "paused":
      return { tone: "waiting", text: "Paused" };
    case "stopping":
      return { tone: "waiting", text: "Stopping" };
    case "stopped":
      return { tone: "neutral", text: "Stopped" };
    case "exhausted":
      return { tone: "blocked", text: "Exhausted" };
    default:
      return { tone: "fail", text: "Error" };
  }
};

/** What can be asked of the steward now. Used-up attempts are never handed out again from here. */
export function stewardActions(s: Steward): Record<StewardAction, boolean> {
  const at = (...states: Steward["state"][]) => states.includes(s.state);
  return {
    pause: s.canStop && at("watching", "fixing", "checking"),
    resume: s.canEnable && at("off", "paused", "stopped", "error") && s.attempt < s.maxAttempts,
    stop: s.canStop && !at("off", "stopping", "stopped"),
  };
}

type StewardTurn = {
  turn: number;
  action: StewardAction | null;
  /** The status on screen when the last command was sent */
  seen: string;
  /** What the server answered, shown until the view has something newer */
  answer: Steward | null;
  problem: string | null;
};
const NO_TURN: StewardTurn = { turn: 0, action: null, seen: "", answer: null, problem: null };

/** What a refused or lost command means, said so that nobody takes it for done. */
export function stewardProblem(r: Extract<Result, { ok: false }>, action: StewardAction): string {
  if (r.status === 409 || r.code === "stale_binding")
    return "CI Steward changed since this was loaded, so nothing was sent on. Reload to see its state.";
  if (r.code !== undefined || (r.status !== undefined && r.status < 500))
    return `CI Steward refused to ${action}: ${r.error}`;
  return `${r.error}. The command may have arrived all the same. Reload to see.`;
}

/** The same steward, and the same pending command, in every view that shows it. */
export function useSteward(
  runId: RunId | null,
  steward: Steward | null,
  onSteward: StewardControl | undefined,
) {
  const [now, set] = useKept<StewardTurn>(keyOf("steward", steward?.scopeId ?? ""), NO_TURN);
  const print = JSON.stringify(steward);
  const shown = steward && now.answer && now.seen === print ? now.answer : steward;
  const act = async (action: StewardAction) => {
    if (!onSteward || runId === null || !shown || !stewardActions(shown)[action]) return;
    let turn = 0;
    set((n) => {
      // Stop never waits for another command. Nothing else overtakes one.
      if (n.action !== null && (action !== "stop" || n.action === "stop")) return n;
      turn = n.turn + 1;
      return { turn, action, seen: print, answer: n.answer, problem: null };
    });
    if (turn === 0) return;
    let answer: Steward | null = null;
    let problem: string | null = null;
    try {
      const r = await onSteward(runId, {
        scopeId: shown.scopeId,
        expectedGeneration: shown.generation,
        action,
      });
      if (!r.ok) problem = stewardProblem(r, action);
      else if (r.value.scopeId === shown.scopeId) answer = r.value;
      else problem = "The answer was about another pull request. Reload to see this one.";
    } catch {
      problem = "The connection dropped, so the command may have arrived. Reload to see.";
    }
    set((n) => {
      if (n.turn === turn) return { ...n, action: null, answer: answer ?? n.answer, problem };
      // Stop overtook this one. Its answer still says which generation the next Stop has to name.
      return n.action !== null && answer ? { ...n, answer } : n;
    });
  };
  return {
    shown,
    pending: now.action,
    problem: now.problem,
    usable: onSteward !== undefined && runId !== null,
    act,
  };
}

const ACTION_LABEL = { pause: "Pause", resume: "Resume", stop: "Stop" } as const;
const ACTION_DOING = { pause: "Pausing", resume: "Resuming", stop: "Stopping" } as const;

export function StewardControls({
  runId,
  steward,
  onSteward,
  onReload,
  about,
  brief = false,
}: {
  runId: RunId | null;
  steward: Steward | null;
  onSteward?: StewardControl;
  onReload: () => void;
  /** What it works on, for the buttons' names where several are on screen */
  about?: string;
  /** Only the state and Stop */
  brief?: boolean;
}) {
  const { shown, pending, problem, usable, act } = useSteward(runId, steward, onSteward);
  if (!shown)
    return brief ? null : <p className="sf-muted">CI Steward isn't available for this change.</p>;
  const { tone, text } = stewardText(shown);
  const can = stewardActions(shown);
  const used = Math.min(shown.attempt, shown.maxAttempts);
  const buttons = (["pause", "resume", "stop"] as const).filter(
    (a) => (!brief || a === "stop") && (can[a] || pending === a),
  );
  return (
    <div className="sf-gc__steward">
      <div className="sf-fx-row">
        <span role="status">
          <Status tone={pending ? "waiting" : tone}>
            {pending ? ACTION_DOING[pending] : text}
          </Status>
        </span>
        <span className="sf-gc__budget">
          <span aria-hidden="true">
            {shown.maxAttempts <= 10 &&
              Array.from({ length: shown.maxAttempts }, (_, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the marks are the same but for their place
                <i key={i} data-used={i < used || undefined} />
              ))}
          </span>
          <span className="sf-muted">
            {used} of {shown.maxAttempts} attempts
          </span>
        </span>
        {usable &&
          buttons.map((a) => (
            <Button
              key={a}
              size="sm"
              variant={a === "stop" ? "destructive" : "secondary"}
              aria-label={about ? `${ACTION_LABEL[a]} CI Steward on ${about}` : undefined}
              disabled={!can[a] || pending === a || (pending !== null && a !== "stop")}
              onClick={() => void act(a)}
            >
              {ACTION_LABEL[a]}
            </Button>
          ))}
      </div>
      {problem && (
        <div className="sf-fx-note sf-s" data-s="fail" role="alert">
          <Icon name="warn" /> <span>{problem}</span>
          <Button size="sm" variant="secondary" onClick={onReload}>
            Reload
          </Button>
        </div>
      )}
      {!brief && (
        <>
          {!usable && <p className="sf-muted">It can't be controlled from here.</p>}
          {shown.state === "exhausted" && (
            <p>All attempts are used. It writes nothing more: a person has to look at this.</p>
          )}
          {shown.state === "stopping" && (
            <p>A fix that was already on its way may still land. Its checks will run again.</p>
          )}
          {shown.lastFailureReason && <p>Last failure: {shown.lastFailureReason}</p>}
          {shown.attempts.length > 0 && (
            <ol className="sf-fv__plain" aria-label="Attempts">
              {shown.attempts.map((a) => (
                <li key={a.number}>
                  <strong>Attempt {a.number}</strong> {a.outcome.replaceAll("_", " ")}
                  <span className="sf-muted">
                    {" "}
                    {clock(Date.parse(a.startedAt))}
                    {a.finishedAt === null ? ", still open" : ""}
                  </span>
                  <br />
                  {a.summary}
                  <br />
                  <span className="sf-muted">
                    Head <code>{a.headSha}</code>
                    {a.artifactHash && (
                      <>
                        , artifact <code>{a.artifactHash}</code>
                      </>
                    )}
                  </span>
                </li>
              ))}
            </ol>
          )}
          <p className="sf-muted">Every fix it pushes needs fresh checks and a fresh approval.</p>
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ gates and evals */

const GATE_TONE: Record<GateState, Tone> = {
  pass: "pass",
  fail: "fail",
  running: "running",
  blocked: "blocked",
  waived: "waiting",
};
const GATE_WORD: Record<GateState, string> = {
  pass: "Pass",
  fail: "Fail",
  running: "Running",
  blocked: "Blocked",
  waived: "Waived",
};
const ENFORCEMENT: Record<GateRow["enforcement"], string> = {
  hard_mandatory: "Required",
  soft_mandatory: "Required, can be waived",
  advisory: "Advisory",
  shadow: "Recorded only",
};

const took = (ms: number): string =>
  ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : minutes(ms / 60_000);

/** An advisory failure warns. It never looks like the failure of a check that has to pass. */
const toneOf = (row: GateRow, v: Verdict): Tone =>
  v.state === "fail" && !isMandatory(row)
    ? row.enforcement === "shadow"
      ? "neutral"
      : "waiting"
    : row.enforcement === "shadow"
      ? "neutral"
      : GATE_TONE[v.state];

/** What Retry does under a check. A failed read is asked for again itself, not only the run. */
export const retryOf = (
  gate: string,
  evals: EvalReads | undefined,
  onReload: () => void,
): (() => void) => {
  const failed = evals?.byGate.get(gate)?.error ?? null;
  return evals && failed !== null ? evals.reload : onReload;
};

const NO_READ: EvalRead = { scorecard: null, scenarioId: null };

function GateDetails({ row, props }: { row: GateRow; props: Props }) {
  const metrics = Object.entries(row.metrics ?? {});
  const evaluation = row.kind === EVAL_KIND;
  const facts = props.facts ?? [];
  const inline = "scorecard" in row ? readScorecard(JSON.stringify(row.scorecard)) : null;
  const read =
    props.evals?.byGate.get(row.name) ?? (inline ? { ...NO_READ, scorecard: inline } : NO_READ);
  const holdout = disclosureOf(row, facts, read.scorecard);
  const events = props.detail.events;
  const history = useMemo(
    () => (row.kind === "llm_judge" ? judgeHistory(events, row.name, row.artifactHash) : []),
    [events, row.kind, row.name, row.artifactHash],
  );
  const fact = facts.find((f) => f.kind === "agentrail_eval" && f.gate === row.name);
  const attached = evaluation && row.evidence?.some((e) => isScorecardLink(e) || isHoldoutLink(e));
  const failed = props.evals?.byGate.get(row.name)?.error ?? null;
  const panel = (evaluation || row.kind === "llm_judge") && (
    <EvalScorecardPanel
      surface="gates"
      gate={row.name}
      state={
        attached && props.evals?.loading
          ? { kind: "loading" }
          : attached && failed !== null
            ? { kind: "error", message: failed }
            : row.artifactHash !== props.revision.hash
              ? {
                  kind: "stale",
                  reason: "This result is for another version.",
                  replacement: props.revision.hash,
                }
              : { kind: "active" }
      }
      row={row}
      headSha={props.revision.headSha}
      read={read}
      fact={fact?.kind === "agentrail_eval" ? fact : null}
      holdout={holdout}
      history={history}
      onReload={retryOf(row.name, props.evals, props.onReload)}
    />
  );
  // Nothing of a holdout's own text is put on the page, and neither is text that might be one's
  if (holdout !== "open")
    return (
      <div className="sf-gc__details">
        {row.waiver && <p>Waived: {row.waiver.reason}</p>}
        {panel}
        {holdout === "unknown" && (
          <p className="sf-muted">
            The record doesn't say whether this is a holdout, so its details aren't shown.
          </p>
        )}
      </div>
    );
  return (
    <div className="sf-gc__details">
      {panel}
      {row.waiver && (
        <p>
          Waived by {row.waiver.by.displayName ?? row.waiver.by.id} on{" "}
          {new Date(row.waiver.at).toLocaleDateString("en-GB")}: {row.waiver.reason}
        </p>
      )}
      {row.findings && row.findings.length > 0 && (
        <ul className="sf-fv__plain">
          {row.findings.map((f) => (
            <li key={`${f.path}:${f.line}:${f.test}:${f.message}`}>
              <strong>{f.severity}</strong>{" "}
              {f.path && (
                <code>
                  {f.path}
                  {f.line !== undefined && `:${f.line}`}
                </code>
              )}{" "}
              {f.test && <code>{f.test}</code>} {f.message}
            </li>
          ))}
        </ul>
      )}
      {row.detail && <CodeBlock code={row.detail} filename="Output" maxHeight={280} />}
      {row.reproduce && <CodeBlock code={row.reproduce} language="bash" filename="Reproduce" />}
      {metrics.length > 0 && (
        <dl className="sf-tw__facts">
          {metrics.map(([name, value]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {row.evidence && row.evidence.length > 0 ? (
        <ul className="sf-fv__plain" aria-label="Evidence">
          {row.evidence.map((e) => {
            const href = evaluation ? executionHref(e.url) : safeHref(e.url);
            const label = e.label ?? e.kind.replaceAll("_", " ");
            return (
              <li key={e.hash}>
                {href ? (
                  <a href={href} target="_blank" rel="noopener noreferrer">
                    {label}
                  </a>
                ) : (
                  label
                )}{" "}
                <code>{e.hash}</code>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="sf-muted">No separate evidence file is attached to this check.</p>
      )}
    </div>
  );
}

function GateItem({
  props,
  row,
  verdict,
  open,
  scanner,
  rerun,
  onOpen,
  onSetup,
}: {
  props: Props;
  row: GateRow;
  verdict: Verdict;
  open: boolean;
  /** Its scanner is missing, and nothing else is wrong with it */
  scanner: boolean;
  /** Undefined: it can't be asked for */
  rerun: (() => void) | undefined;
  onOpen: () => void;
  onSetup: () => void;
}) {
  const id = useId();
  const name = useRef<HTMLButtonElement>(null);
  const asked = props.focus?.gate === row.name ? props.focus.at : null;
  useEffect(() => {
    if (asked !== null) name.current?.focus();
  }, [asked]);
  const text =
    disclosureOf(row, props.facts, props.evals?.byGate.get(row.name)?.scorecard) === "open"
      ? row.summary
      : null;
  return (
    <li className="sf-gc__gate" data-state={verdict.state}>
      <Status tone={toneOf(row, verdict)}>{GATE_WORD[verdict.state]}</Status>
      <div className="sf-gc__about">
        <button
          ref={name}
          type="button"
          className="sf-gc__name"
          aria-expanded={open}
          aria-controls={`${id}-details`}
          onClick={onOpen}
        >
          {row.name}
        </button>
        <p>
          {verdict.text}
          {text && `. ${text}`}
        </p>
        <p className="sf-muted">
          {[
            ENFORCEMENT[row.enforcement] ?? "Required",
            row.durationMs !== undefined && took(row.durationMs),
            row.cached && "from cache",
            row.flaky && "flaky",
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      </div>
      <div className="sf-gc__does">
        {scanner && (
          <Button size="sm" onClick={onSetup}>
            Fix gitleaks
          </Button>
        )}
        {rerun && (
          <Button size="sm" variant="secondary" aria-label={`Re-run ${row.name}`} onClick={rerun}>
            Re-run
          </Button>
        )}
      </div>
      {scanner && (
        <p className="sf-gc__fix">
          Install the pinned gitleaks on the machine that runs the checks, then run this check
          again. Setup & Environments has the version and the steps. Nothing is installed from this
          page.
        </p>
      )}
      <div id={`${id}-details`} hidden={!open} className="sf-gc__more">
        {open && <GateDetails row={row} props={props} />}
      </div>
    </li>
  );
}

function Gates({ props, card, hold }: { props: Props; card: EvidenceCard | null; hold: boolean }) {
  const { revision, state, onReload } = props;
  const { runId, hash } = revision;
  // Kept, so coming back from Setup finds the check that was open
  const [open, setOpen] = useKept(keyOf("gate", runId), "");
  const asked = props.focus ?? null;
  const at = asked?.at ?? null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: each link opens its check once
  useEffect(() => {
    if (asked) setOpen(() => asked.gate);
  }, [at]);
  const { send, busy, blocked, outcome, arrived, lost } = useSend(
    props.onAct,
    runId,
    keyOf("rerun", runId),
  );
  const rerun = (gate?: string) =>
    void send(
      gate === undefined ? { kind: "rerun_gate" } : { kind: "rerun_gate", gate },
      `Asked to run ${gate ?? "every check"} again. The result shows here when it is recorded.`,
      gate ?? "",
    );
  const mayRun = props.canRerun && !hold && !state.pending && !blocked && !busy;
  const rows = card?.gates ?? [];
  const judged = (r: GateRow) =>
    r.kind === "external_check" || r.kind === "llm_judge" || r.kind === EVAL_KIND;
  const list = (mine: readonly GateRow[], label: string, none: string) =>
    mine.length === 0 ? (
      <p className="sf-muted">{none}</p>
    ) : (
      <ul className="sf-gc__gates" aria-label={label}>
        {mine.map((row) => {
          const verdict = gateVerdict(row, [hash], props.missingScanner);
          return (
            <GateItem
              key={row.name}
              props={props}
              row={row}
              verdict={verdict}
              open={open === row.name}
              scanner={row.name === props.missingScanner && !row.findings?.length}
              rerun={mayRun && row.state === "done" ? () => rerun(row.name) : undefined}
              onOpen={() => setOpen((now) => (now === row.name ? "" : row.name))}
              onSetup={() => {
                setOpen(() => row.name);
                props.onSetup("gitleaks", revision);
              }}
            />
          );
        })}
      </ul>
    );
  return (
    <>
      <OutcomeNote
        outcome={outcome}
        state={state}
        onReload={onReload}
        onArrived={arrived}
        onLost={lost}
      />
      <div className="sf-gc__panels">
        <Card as="section" aria-label="Checks">
          <CardHeader
            title="Checks"
            description="Commands, policies and built-in checks"
            action={
              mayRun && rows.length > 0 ? (
                <Button size="sm" variant="secondary" onClick={() => rerun()}>
                  Re-run all
                </Button>
              ) : undefined
            }
          />
          <CardContent>
            {list(
              rows.filter((r) => !judged(r)),
              "Checks",
              "No check has reported on this version.",
            )}
          </CardContent>
        </Card>
        <Card as="section" aria-label="External checks and evaluations">
          <CardHeader
            title="External checks & evaluations"
            description="Reported by other systems or judged by a model"
          />
          <CardContent>
            {list(
              rows.filter(judged),
              "External checks and evaluations",
              "None has reported on this version.",
            )}
            {card && card.claims.length > 0 && (
              <section className="sf-gc__claims" aria-label="What the agent says">
                <h4>
                  What the agent says <Badge>Unverified</Badge>
                </h4>
                <ul className="sf-fv__plain">
                  {card.claims.map((c) => (
                    <li key={c.text}>{c.text}</li>
                  ))}
                </ul>
              </section>
            )}
          </CardContent>
        </Card>
      </div>
      {!props.canRerun && <p className="sf-muted">You can't run checks again here.</p>}
    </>
  );
}

/* ------------------------------------------------------------------ commit and publish */

/** Where a push would go, as far as it is known. */
type Destination = { repo: string | null; branch: string | null; pr: number | null };
/** What is being confirmed: exactly what will be sent, and exactly what is shown. */
export type PublishAsk = { intent: PublishIntent; to: Destination };

export const askPublish = (
  p: Pick<Props, "revision" | "artifact" | "status">,
  commit: string,
): PublishAsk => {
  const pr = p.status?.pr ?? p.artifact.pullRequest;
  return {
    intent: { revision: p.revision, commit, target: pr ? "existing" : "draft" },
    to: {
      repo: p.artifact.git?.repo ?? null,
      branch: p.status?.branch ?? null,
      pr: pr?.number ?? null,
    },
  };
};

/** Whether asking now would ask for the very same thing. If not, the person has to look again. */
export const sameAsk = (a: PublishAsk, b: PublishAsk): boolean =>
  sameRevision(a.intent.revision, b.intent.revision) &&
  a.intent.commit === b.intent.commit &&
  a.intent.target === b.intent.target &&
  a.to.repo === b.to.repo &&
  a.to.branch === b.to.branch &&
  a.to.pr === b.to.pr;

/** The words of a confirmation come from what will be sent, never from what is around it. */
export const askText = ({ intent, to }: PublishAsk): { title: string; send: string } =>
  intent.target === "existing"
    ? { title: `Push to pull request #${to.pr}?`, send: "Push" }
    : { title: "Push and open a draft pull request?", send: "Push & open draft" };

type Form = { message: string };
type Sent = ReturnType<typeof useHandoff>;
const NO_FORM: Form = { message: "" };
const NO_MEMORY: Readonly<Record<string, readonly string[]>> = {};

function Locks({ label, locks }: { label: string; locks: readonly string[] }) {
  if (locks.length === 0) return null;
  return (
    <section className="sf-gc__locks sf-s" data-s="waiting" aria-label={label}>
      <strong>
        <Icon name="lock" size={14} /> {label}
      </strong>
      <ul>
        {locks.map((l) => (
          <li key={l}>{l}</li>
        ))}
      </ul>
    </section>
  );
}

function Commit({
  props,
  ready,
  hold,
  patch,
  form,
  onForm,
  committing,
  publishing,
}: {
  props: Props;
  ready: Readiness;
  hold: string | null;
  patch: ReturnType<typeof usePatch>;
  form: Form;
  onForm: (next: Form) => void;
  committing: Sent;
  publishing: Sent;
}) {
  const { state, revision, artifact, hunks, status, signer, committed, onReload } = props;
  const { runId, hash } = revision;
  const id = useId();
  const toDiff = useTabLink("diff");
  // Signing off is about one version and one person, never about the next one
  const [attested, setAttested] = useKept(keyOf("signoff", runId, hash, signer ?? ""), false);
  const [memory, setMemory] = useKept(keyOf("staged", runId), NO_MEMORY);
  const [confirm, setConfirm] = useState<PublishAsk | null>(null);
  const sending = committing.waiting || publishing.waiting;
  const wait =
    hold ??
    (sending || committing.blocked || publishing.blocked || state.pending
      ? "Waiting for the last request to finish."
      : null);

  const stages = stagesOf(hunks);
  const toCommit = commitLocks(props, { message: form.message, attested }, ready);
  const toPublish = publishLocks(props, ready);
  const pr = status?.pr ?? artifact.pullRequest;
  const prHref = safeHref(pr?.url);
  const canPublish = wait === null && toPublish.length === 0;
  // A confirmation is for the version and the destination it was opened on. A refresh that changes
  // neither only holds it up.
  const confirming =
    confirm &&
    committed &&
    toPublish.length === 0 &&
    patch.lock === null &&
    sameAsk(confirm, askPublish(props, committed.sha))
      ? confirm
      : null;
  const [dropped, setDropped] = useState(false);
  useEffect(() => {
    if (!confirm || confirming) return;
    setConfirm(null);
    setDropped(true);
  }, [confirm, confirming]);

  const stageOff = wait !== null || !props.onSelectPatch;
  const stageAll = (on: boolean) => {
    const all = stages.flatMap((f) => f.accepted);
    if (!on)
      setMemory((now) => ({
        ...now,
        ...Object.fromEntries(
          stages.filter((f) => f.included.length > 0).map((f) => [f.path, f.included]),
        ),
      }));
    void patch.include(on ? all : [], all);
  };
  const commit = () => {
    if (!props.onCommit || wait !== null || toCommit.length > 0) return;
    if (committing.start(form))
      props.onCommit({ revision, message: form.message.trim(), signoff: true });
  };
  const publish = () => {
    if (!props.onPublish || !confirming || !canPublish) return;
    setConfirm(null);
    if (publishing.start(confirming.intent)) props.onPublish(confirming.intent);
  };
  const answer = (h: Sent, what: string) => (
    <>
      {h.refused && state.error !== null && (
        <p className="sf-fx-note sf-s" data-s="fail" role="alert">
          <Icon name="warn" />{" "}
          <span>
            {what} was refused: {state.error}
          </span>
        </p>
      )}
      <OutcomeNote
        outcome={h.unsure}
        state={state}
        onReload={onReload}
        onArrived={h.arrived}
        onLost={h.lost}
      />
      {h.phase === "sent" && (
        <Button size="sm" variant="ghost" onClick={h.stopWaiting}>
          Stop waiting
        </Button>
      )}
    </>
  );

  return (
    <div className="sf-gc__columns">
      <aside className="sf-gc__rail" aria-label="The version and its state">
        <Card as="section" aria-label="Artifact">
          <CardHeader title={artifact.name} description={artifact.type} />
          <CardContent>
            <div className="sf-fv__stack">
              <HashLine label="Artifact" hash={hash} struck={patch.lock !== null} />
              <span className="sf-fv__hash">
                <span className="sf-muted">Base</span> <code>{revision.baseSha}</code>
              </span>
              <span className="sf-fv__hash">
                <span className="sf-muted">Head</span> <code>{revision.headSha}</code>
              </span>
              {pr && (
                <p>
                  {prHref ? (
                    <a href={prHref} target="_blank" rel="noreferrer">
                      Pull request #{pr.number}
                    </a>
                  ) : (
                    `Pull request #${pr.number}`
                  )}
                </p>
              )}
            </div>
          </CardContent>
        </Card>
        <Locks label="Publishing is locked" locks={hold ? [hold] : toPublish} />
        <Card as="section" aria-label="CI Steward">
          <CardHeader
            title="CI Steward"
            description="Repairs failing checks, a few times at most"
          />
          <CardContent>
            <StewardControls
              runId={runId}
              steward={props.steward}
              onSteward={props.onSteward}
              onReload={onReload}
            />
          </CardContent>
        </Card>
      </aside>

      <div className="sf-fv__stack">
        <Card as="section" aria-label="Staged files">
          <CardHeader
            title="Staged files"
            description={
              status
                ? [
                    status.branch,
                    `${status.ahead} ahead, ${status.behind} behind`,
                    status.conflicted > 0 && `${status.conflicted} in conflict`,
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : "The worktree's state isn't known"
            }
            action={
              stages.length > 0 ? (
                <div className="sf-fx-row">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={
                      stageOff || stages.every((f) => f.included.length === f.accepted.length)
                    }
                    onClick={() => stageAll(true)}
                  >
                    Stage all
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={stageOff || stages.every((f) => f.included.length === 0)}
                    onClick={() => stageAll(false)}
                  >
                    Unstage all
                  </Button>
                </div>
              ) : undefined
            }
          />
          <CardContent>
            {stages.length === 0 ? (
              <EmptyState
                bare
                title="No files to stage"
                text="The change has no hunks here."
                action={
                  toDiff && (
                    <Button size="sm" variant="secondary" onClick={toDiff}>
                      Open the diff
                    </Button>
                  )
                }
              />
            ) : (
              <ul className="sf-gc__files">
                {stages.map((f) => {
                  const { accepted, included } = f;
                  const some = included.length > 0 && included.length < accepted.length;
                  return (
                    <li key={f.path}>
                      <Checkbox
                        label={f.path}
                        checked={included.length > 0 && !some}
                        indeterminate={some}
                        disabled={stageOff || accepted.length === 0 || f.locked}
                        description={
                          accepted.length === 0
                            ? "Every hunk was rejected. Accept one in the diff to stage it."
                            : f.locked
                              ? "Some of it can't be chosen on its own."
                              : `${included.length} of ${plural(accepted.length, "accepted hunk")}`
                        }
                        onChange={() => {
                          const { include, remember } = toggleFile(f, memory[f.path]);
                          setMemory(({ [f.path]: _, ...rest }) =>
                            remember ? { ...rest, [f.path]: remember } : rest,
                          );
                          void patch.include(include, accepted);
                        }}
                      />
                    </li>
                  );
                })}
              </ul>
            )}
            {!props.onSelectPatch && stages.length > 0 && (
              <p className="sf-muted">Files can't be staged one by one on this factory yet.</p>
            )}
            {patch.refused && (
              <p className="sf-fx-note sf-s" data-s="fail" role="alert">
                <Icon name="warn" /> <span>The selection wasn't saved: {patch.refused}</span>
              </p>
            )}
          </CardContent>
        </Card>

        <Card as="section" aria-label="Commit">
          <CardHeader title="Commit" description="Stays on this machine until you publish it" />
          <CardContent>
            <div className="sf-fv__stack">
              <TextArea
                label="Commit message"
                minRows={4}
                value={form.message}
                disabled={committing.waiting}
                onChange={(e) => onForm({ message: e.target.value })}
              />
              <Checkbox
                variant="card"
                label="I certify the Developer Certificate of Origin for this commit"
                description={
                  signer
                    ? `Signed-off-by: ${signer}`
                    : "Nobody is known to sign it off. Set your Git name and email in Setup."
                }
                checked={attested && signer !== null}
                disabled={signer === null || committing.waiting}
                onChange={(e) => {
                  const { checked } = e.target;
                  setAttested(() => checked);
                }}
              />
              {committed && (
                <p>
                  Last commit <code>{committed.sha}</code>
                  {committed.hash !== hash && " holds an earlier version"}
                </p>
              )}
              {answer(committing, "The commit")}
              <Button
                loading={committing.waiting}
                disabled={wait !== null || toCommit.length > 0}
                aria-describedby={`${id}-commit`}
                onClick={commit}
              >
                Commit with sign-off
              </Button>
              <p id={`${id}-commit`} className="sf-muted">
                {wait ?? toCommit[0] ?? "Ready to commit exactly this version."}
              </p>
            </div>
          </CardContent>
        </Card>

        <Card as="section" aria-label="Publish">
          <CardHeader
            title={pr ? `Pull request #${pr.number}` : "Pull request"}
            description="The factory checks everything again before anything leaves this machine"
          />
          <CardContent>
            <div className="sf-fv__stack">
              {answer(publishing, "Publishing")}
              {dropped && !confirm && (
                <p className="sf-fx-note sf-s" data-s="stale" role="status">
                  <Icon name="warn" /> Something changed while you were confirming, so nothing was
                  published.
                </p>
              )}
              <Button
                loading={publishing.waiting}
                disabled={!canPublish}
                aria-describedby={`${id}-publish`}
                onClick={() => {
                  if (!committed) return;
                  setDropped(false);
                  setConfirm(askPublish(props, committed.sha));
                }}
              >
                {pr ? `Push to pull request #${pr.number}` : "Push & open draft PR"}
              </Button>
              <p id={`${id}-publish`} className="sf-muted">
                {wait ?? toPublish[0] ?? "Ready. You confirm the destination next."}
              </p>
            </div>
          </CardContent>
        </Card>
      </div>

      {confirming && (
        <Dialog
          open
          className="sf-fsh__dialog"
          title={askText(confirming).title}
          onOpenChange={(open) => !open && setConfirm(null)}
          footer={
            <>
              <Button size="sm" variant="secondary" onClick={() => setConfirm(null)}>
                Cancel
              </Button>
              <Button size="sm" disabled={!canPublish} onClick={publish}>
                {askText(confirming).send}
              </Button>
            </>
          }
        >
          <dl className="sf-gc__facts">
            <dt>Repository</dt>
            <dd>{confirming.to.repo ?? "Not reported"}</dd>
            <dt>Branch</dt>
            <dd>{confirming.to.branch ?? "Not reported"}</dd>
            <dt>Commit</dt>
            <dd>
              <code>{confirming.intent.commit}</code>
            </dd>
            <dt>Artifact</dt>
            <dd>
              <code>{confirming.intent.revision.hash}</code>
            </dd>
          </dl>
        </Dialog>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ the panel */

export function GatesAndCommitPanel(props: Props) {
  const { tab, state, revision, detail, artifact, onReload } = props;
  const guard = useContext(ShellGuardContext);
  const patch = usePatch(props);
  const { runId, hash } = revision;
  // Details of another run prove nothing here, and neither does its evidence
  const card =
    detail.run.id === runId
      ? (evidenceFor(detail.evidence, runId, hash, artifact.name) ??
        (props.evidence && evidenceFor([props.evidence], runId, hash, artifact.name)))
      : null;
  const checks = readinessOf(card, [hash], { missingScanner: props.missingScanner });
  const version = versionProblem(revision, artifact);
  const outdated = patch.lock?.text ?? version?.text ?? (state.stale || guard.stale ? "" : null);
  const ready: Readiness =
    outdated === null
      ? checks
      : { ...checks, ok: false, blockers: ["This isn't the current version.", ...checks.blockers] };
  const [form, setForm] = useKept(keyOf("message", runId), NO_FORM);
  const committing = useHandoff(state, runId, keyOf("commit", runId), (sent) =>
    setForm((now) => (now === sent ? NO_FORM : now)),
  );
  const publishing = useHandoff(state, runId, keyOf("publish", runId), () => {});
  // A refused commit leaves its error in the state. It was an answer, not a failed refresh.
  const refused = committing.refused || publishing.refused;
  const hold = patch.lock?.text ?? version?.text ?? holdReason(guard, state, refused);
  const open = detail.approvals?.findLast(
    (a) => a.status === "open" && a.bindsTo.some((b) => b.hash === hash),
  );
  const waiting = card?.gates.some(
    (r) => isMandatory(r) && gateVerdict(r, [hash], props.missingScanner).state === "running",
  );
  const tone: Tone =
    outdated !== null
      ? "stale"
      : ready.ok
        ? "pass"
        : waiting
          ? "running"
          : card
            ? "fail"
            : "blocked";
  const word =
    outdated !== null
      ? "Locked"
      : ready.ok
        ? "Required checks passed"
        : waiting
          ? "Checks are running"
          : "Not ready";
  return (
    <div className="sf-fv sf-gc" data-locked={hold !== null || undefined} aria-busy={state.loading}>
      <header className="sf-gc__head">
        <h2>{tab === "gates" ? "Gates & Evals" : "Commit & PR"}</h2>
        <div role="status" className="sf-fx-row">
          <Status tone={tone}>{word}</Status>
          <span>{ready.blockers[0] ?? ready.warnings[0]}</span>
          {ready.blockers.length > 1 && (
            <span className="sf-muted">and {ready.blockers.length - 1} more</span>
          )}
        </div>
        {tab === "gates" && <HashLine label="Artifact" hash={hash} struck={outdated !== null} />}
        {open && (
          <Button size="sm" variant="secondary" onClick={() => props.onReview(open.approvalId)}>
            Open the review of {shortHash(hash)}
          </Button>
        )}
      </header>
      {patch.lock ? (
        <VersionLock {...patch.lock} onReload={patch.reload} />
      ) : version ? (
        <VersionLock text={version.text} from={hash} to={version.now} onReload={onReload} />
      ) : outdated !== null ? (
        <VersionLock
          text="This view is out of date. Drafts are kept."
          from={hash}
          to={null}
          onReload={onReload}
        />
      ) : (
        state.error !== null && !refused && <LoadError text={state.error} onReload={onReload} />
      )}
      {tab === "gates" ? (
        <Gates props={props} card={card} hold={hold !== null} />
      ) : (
        <Commit
          props={props}
          ready={ready}
          hold={hold}
          patch={patch}
          form={form}
          onForm={(next) => setForm(() => next)}
          committing={committing}
          publishing={publishing}
        />
      )}
    </div>
  );
}
