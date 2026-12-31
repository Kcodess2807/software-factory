// SPDX-License-Identifier: Apache-2.0
/**
 * Pull requests as the forge reports them: what is open and what it builds on, the order in which
 * changes land, and where two of them touch the same code.
 *
 * Nothing here merges, pushes or resolves by itself. Each request names the revision or the heads
 * it was made on, and a change has landed only when the server says it was merged.
 */
import type {
  ArtifactView,
  DiffStat,
  GateSummary,
  QuorumProgress,
  RunId,
  Sha256,
} from "@agentrail/contracts";
import {
  type RefObject,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { plural } from "../../lib/format.ts";
import { safeHref } from "../../model/links.ts";
import { Button } from "../ui/button.tsx";
import { ChangeSummary } from "../ui/change-summary.tsx";
import { CodeBlock } from "../ui/code-block.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Loading, Skeleton } from "../ui/skeleton.tsx";
import { TabStrip } from "./ApprovalHashDrawer.tsx";
import type { ViewState } from "./FactoryShell.tsx";
import { type Steward, type StewardControl, StewardControls } from "./GatesAndCommitPanel.tsx";
import { HashLine } from "./PatchDiffPane.tsx";
import {
  holdReason,
  Icon,
  keyOf,
  LoadError,
  OutcomeNote,
  ShellGuardContext,
  StaleNote,
  Status,
  type Tone,
  useHandoff,
  useKept,
} from "./ThreadWorkspace.tsx";

export type PullKey = { repo: string; number: number; base: string; head: string };
export type Pull = PullKey & {
  link: NonNullable<ArtifactView["pullRequest"]>;
  title: string;
  author: string;
  branch: string;
  runId: RunId | null;
  hash: Sha256 | null;
  status: "draft" | "open" | "queued" | "merged" | "closed";
  /** The number of the pull request it builds on, in the same repository */
  parent: number | null;
  /** Null: the checks aren't known, which is not the same as passed */
  checks: GateSummary | null;
  quorum: QuorumProgress | null;
  size: DiffStat | null;
  evaluation: { score: number; baseline: number; unit: string } | null;
  approvalId: string | null;
  steward: Steward | null;
};
export type QueueEntry = {
  pull: PullKey;
  testedOn: string | null;
  phase: "waiting" | "testing" | "blocked" | "merging" | "landed";
  reason: string | null;
};
export type Collision = {
  id: string;
  path: string;
  pulls: PullKey[];
  kind: "shared-file" | "same-lines" | "conflict" | "resolved";
  edits: { head: string; lines: number; excerpt: string | null }[];
  options: readonly { id: string; label: string; consequences: string }[];
};
export type QueueIntent =
  | { kind: "pause" | "start" }
  | { kind: "enqueue" | "remove" | "move-up"; pull: PullKey };
export type Queue = { revision: string; paused: boolean; entries: QueueEntry[] };
export interface Props {
  state: ViewState;
  tab: "list" | "queue" | "radar";
  pulls: readonly Pull[];
  /** Null: this factory reports no merge queue */
  queue: Queue | null;
  /** Null: nobody has compared the changes */
  collisions: readonly Collision[] | null;
  onTab: (tab: Props["tab"]) => void;
  onThread: (run: RunId) => void;
  onReview: (run: RunId, approvalId: string) => void;
  onQueue?: (revision: string, intent: QueueIntent) => void;
  onResolve?: (collision: Collision, optionId: string) => void;
  onSteward?: StewardControl;
  onReload: () => void;
}

/* ------------------------------------------------------------------ what is known about them */

/** The same number can exist in two repositories. */
export const pullId = (p: Pick<PullKey, "repo" | "number">): string => `${p.repo}#${p.number}`;
const parentId = (p: Pull): string | null => (p.parent === null ? null : `${p.repo}#${p.parent}`);
const short = (sha: string): string => sha.slice(0, 10);
/** The same pull request at the same commit on the same base. */
const sameHead = (a: PullKey, b: PullKey): boolean =>
  pullId(a) === pullId(b) && a.head === b.head && a.base === b.base;

export type PullFilter = "open" | "merged" | "all";
export const filterPulls = (pulls: readonly Pull[], filter: PullFilter): Pull[] =>
  pulls.filter((p) =>
    filter === "all"
      ? true
      : filter === "merged"
        ? p.status === "merged"
        : p.status !== "merged" && p.status !== "closed",
  );

/** What the counts prove. Only a complete set without a failure is green. */
export function checksText(c: GateSummary | null): { tone: Tone; text: string; ok: boolean } {
  if (!c) return { tone: "neutral", text: "Unknown", ok: false };
  if (c.total === 0) return { tone: "neutral", text: "No checks", ok: false };
  const broken = c.failed + c.error;
  const of = `${c.passed + c.waived}/${c.total}`;
  if (broken > 0) return { tone: "fail", text: `${of}, ${broken} failed`, ok: false };
  if (c.inconclusive > 0)
    return { tone: "blocked", text: `${of}, ${c.inconclusive} inconclusive`, ok: false };
  if (c.pending > 0) return { tone: "running", text: `${of}, ${c.pending} pending`, ok: false };
  if (c.passed + c.waived + c.advisory < c.total)
    return { tone: "blocked", text: `${of}, some missing`, ok: false };
  if (c.advisory > 0)
    return { tone: "waiting", text: `${of}, ${plural(c.advisory, "warning")}`, ok: true };
  return { tone: "pass", text: `${of} passed`, ok: true };
}

export function evaluationText(e: Pull["evaluation"]): string {
  if (!e) return "Unknown";
  const change = Number((e.score - e.baseline).toFixed(3));
  const sign = change > 0 ? "+" : change < 0 ? "−" : "±";
  return `${e.score}${e.unit} (${sign}${Math.abs(change)}${e.unit})`;
}

/** Every pull request that builds on this one, however far down. */
export function dependentsOf(pulls: readonly Pull[], id: string): Pull[] {
  const found: Pull[] = [];
  const seen = new Set([id]);
  let next = [id];
  while (next.length > 0) {
    const on = new Set(next);
    const level = pulls.filter((p) => {
      const parent = parentId(p);
      return parent !== null && on.has(parent) && !seen.has(pullId(p));
    });
    for (const p of level) seen.add(pullId(p));
    found.push(...level);
    next = level.map(pullId);
  }
  return found;
}

const waits = (e: QueueEntry): boolean => e.phase === "waiting" || e.phase === "blocked";

/** Why a pull request can't join the queue, or null. */
export function enqueueBlock(pull: Pull, queue: Queue, pulls: readonly Pull[]): string | null {
  const id = pullId(pull);
  if (queue.entries.some((e) => pullId(e.pull) === id && e.phase !== "landed"))
    return "It is already in the queue.";
  if (pull.status === "draft") return "It is still a draft.";
  if (pull.status !== "open") return `It is ${pull.status}.`;
  if (!checksText(pull.checks).ok) return "Its required checks haven't all passed.";
  if (!pull.quorum || pull.quorum.received < pull.quorum.required)
    return "It doesn't have the approvals it needs.";
  const parent = parentId(pull);
  if (parent === null) return null;
  const landed = pulls.some((p) => pullId(p) === parent && p.status === "merged");
  if (landed || queue.entries.some((e) => pullId(e.pull) === parent)) return null;
  return `It builds on #${pull.parent}, which has to go first.`;
}

/** Why an entry can't go one place earlier, or null. */
export function moveUpBlock(queue: Queue, at: number, pulls: readonly Pull[]): string | null {
  const entry = queue.entries[at];
  const above = queue.entries[at - 1];
  if (!entry) return "It isn't in the queue.";
  if (!waits(entry)) return `It is ${entry.phase}.`;
  if (!above) return "It is already first.";
  if (!waits(above)) return `The one before it is ${above.phase}.`;
  const pull = pulls.find((p) => pullId(p) === pullId(entry.pull));
  if (!pull) return "Its details aren't loaded.";
  if (parentId(pull) === pullId(above.pull)) return `It builds on #${above.pull.number}.`;
  return null;
}

export const removeBlock = (entry: QueueEntry): string | null =>
  entry.phase === "merging"
    ? "It is being merged."
    : entry.phase === "landed"
      ? "It has already landed."
      : null;

/** Whose test results a change to the queue throws away, in the queue's order. */
export function affectedBy(queue: Queue, intent: QueueIntent): QueueEntry[] {
  if (!("pull" in intent) || intent.kind === "enqueue") return [];
  const at = queue.entries.findIndex((e) => pullId(e.pull) === pullId(intent.pull));
  if (at < 0) return [];
  // Moving up puts it before its neighbour. Everything from there on was tested in another order.
  return queue.entries
    .slice(intent.kind === "move-up" ? Math.max(at - 1, 0) : at + 1)
    .filter((e) => e.phase !== "landed");
}

/** The same row by its lasting name, whatever its head is now. */
const currentOf = (pulls: readonly Pull[], key: PullKey): Pull | undefined =>
  pulls.find((p) => pullId(p) === pullId(key));

/** Whether an entry or a collision still speaks about the commits the pull requests are at. */
export const isCurrent = (pulls: readonly Pull[], key: PullKey): boolean => {
  const now = currentOf(pulls, key);
  return now !== undefined && sameHead(now, key);
};

/** How many lines a pull request changes in a collision. Null: not known, which isn't zero. */
export const linesIn = (c: Collision, key: PullKey): number | null =>
  c.edits.find((e) => e.head === key.head)?.lines ?? null;

/* ------------------------------------------------------------------ words */

const STATUS: Record<Pull["status"], { tone: Tone; text: string }> = {
  draft: { tone: "neutral", text: "Draft" },
  open: { tone: "running", text: "Open" },
  queued: { tone: "waiting", text: "Queued" },
  merged: { tone: "pass", text: "Merged" },
  closed: { tone: "neutral", text: "Closed" },
};
const PHASE: Record<QueueEntry["phase"], { tone: Tone; text: string }> = {
  waiting: { tone: "waiting", text: "Waiting" },
  testing: { tone: "running", text: "Testing" },
  blocked: { tone: "blocked", text: "Blocked" },
  merging: { tone: "running", text: "Merging" },
  landed: { tone: "pass", text: "Landed" },
};
const KIND: Record<Collision["kind"], { tone: Tone; text: string }> = {
  "shared-file": { tone: "neutral", text: "Same file" },
  "same-lines": { tone: "waiting", text: "Same lines" },
  conflict: { tone: "fail", text: "Conflict" },
  resolved: { tone: "pass", text: "Resolved" },
};

/* ------------------------------------------------------------------ the list */

/** Lines from a pull request to the ones that build on it, between the rows as they stand. */
function Connectors({
  list,
  pulls,
  selected,
}: {
  list: RefObject<HTMLUListElement | null>;
  pulls: readonly Pull[];
  selected: string | null;
}) {
  const [centers, setCenters] = useState<readonly number[]>([]);
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    const measure = () => {
      const top = el.getBoundingClientRect().top;
      const next = [...el.children].map((row) => {
        const box = row.getBoundingClientRect();
        return Math.round(box.top - top + box.height / 2);
      });
      setCenters((now) => (now.join() === next.join() ? now : next));
    };
    measure();
    const watch = new ResizeObserver(measure);
    for (const row of el.children) watch.observe(row);
    return () => watch.disconnect();
  });
  const at = new Map(pulls.map((p, i) => [pullId(p), i]));
  return (
    <svg className="sf-ph__lines" aria-hidden="true">
      {pulls.map((p, i) => {
        const parent = parentId(p);
        const from = parent === null ? undefined : at.get(parent);
        const y = centers[i];
        const up = from === undefined ? undefined : centers[from];
        if (y === undefined) return null;
        return (
          <g key={pullId(p)} data-on={selected === pullId(p) || undefined}>
            <circle cx={up === undefined ? 20 : 44} cy={y} r={4} />
            {up !== undefined && <path d={`M20 ${up}V${y - 8}Q20 ${y} 28 ${y}H40`} />}
          </g>
        );
      })}
    </svg>
  );
}

function PullRow({
  pull,
  known,
  props,
  onOpen,
}: {
  pull: Pull;
  /** Whether the pull request it builds on is in this list */
  known: boolean;
  props: Props;
  onOpen: () => void;
}) {
  const checks = checksText(pull.checks);
  const status = STATUS[pull.status];
  const { size } = pull;
  return (
    <li className="sf-ph__row">
      <div className="sf-ph__title">
        <button type="button" onClick={onOpen}>
          {pull.title}
        </button>
        <p className="sf-muted">
          {pullId(pull)} · <code>{pull.branch}</code> · {pull.author}
          {pull.parent !== null && (
            <span className="sf-ph__parent">
              {" "}
              · Builds on #{pull.parent}
              {!known && " (not in this list)"}
            </span>
          )}
        </p>
      </div>
      <div className="sf-ph__cell" data-cell="checks">
        <span className="sf-ph__label">Checks</span>
        <Status tone={checks.tone}>{checks.text}</Status>
      </div>
      <div className="sf-ph__cell" data-cell="eval">
        <span className="sf-ph__label">Evaluation</span>
        {evaluationText(pull.evaluation)}
      </div>
      <div className="sf-ph__cell" data-cell="size">
        <span className="sf-ph__label">Size</span>
        {size ? (
          <>
            <span>+{size.added}</span> <span>−{size.removed}</span>
          </>
        ) : (
          "Unknown"
        )}
      </div>
      <div className="sf-ph__cell" data-cell="steward">
        <StewardControls
          brief
          runId={pull.runId}
          steward={pull.steward}
          onSteward={props.onSteward}
          onReload={props.onReload}
          about={pullId(pull)}
        />
      </div>
      <div className="sf-ph__cell" data-cell="state">
        <Status tone={status.tone}>{status.text}</Status>
      </div>
    </li>
  );
}

function PullDetail({
  pull,
  props,
  hold,
  queueWhy,
  onEnqueue,
  onClose,
}: {
  pull: Pull;
  props: Props;
  hold: string | null;
  /** Why it can't be queued, null when it can. Undefined: there is no queue to join. */
  queueWhy: string | null | undefined;
  onEnqueue: () => void;
  onClose: () => void;
}) {
  const { runId, approvalId, size, quorum } = pull;
  const checks = checksText(pull.checks);
  const href = safeHref(pull.link.url);
  const children = dependentsOf(props.pulls, pullId(pull));
  const count = pull.checks;
  return (
    <Dialog
      open
      className="sf-fsh__dialog"
      width={720}
      title={pull.title}
      description={`${pullId(pull)} by ${pull.author}`}
      onOpenChange={(open) => !open && onClose()}
      footer={
        <>
          {runId !== null && (
            <Button size="sm" variant="secondary" onClick={() => props.onThread(runId)}>
              Open thread
            </Button>
          )}
          {queueWhy !== undefined && (
            <Button
              size="sm"
              variant="secondary"
              disabled={hold !== null || queueWhy !== null}
              title={hold ?? queueWhy ?? undefined}
              onClick={onEnqueue}
            >
              Add to the merge queue
            </Button>
          )}
          {runId !== null && approvalId !== null && (
            <Button
              size="sm"
              disabled={hold !== null}
              title={hold ?? undefined}
              onClick={() => props.onReview(runId, approvalId)}
            >
              Review
            </Button>
          )}
        </>
      }
    >
      <div className="sf-fv">
        <div className="sf-fx-row">
          <Status tone={STATUS[pull.status].tone}>{STATUS[pull.status].text}</Status>
          <Status tone={checks.tone}>{`Checks: ${checks.text}`}</Status>
          {href && (
            <a href={href} target="_blank" rel="noreferrer">
              Open #{pull.link.number} on the forge
            </a>
          )}
        </div>
        <div className="sf-fv__hashes">
          <HashLine label="Head" hash={pull.head} />
          <HashLine label="Base" hash={pull.base} />
          {pull.hash ? (
            <HashLine label="Artifact" hash={pull.hash} />
          ) : (
            <span className="sf-muted">No artifact of this factory belongs to it.</span>
          )}
        </div>
        <ChangeSummary
          title="At this head"
          changes={[
            {
              label: "Size",
              change: size
                ? `${plural(size.files, "file")}, ${size.added} added, ${size.removed} removed`
                : "Unknown",
              tone: "neutral",
            },
            {
              label: "Approvals",
              change: quorum ? `${quorum.received} of ${quorum.required}` : "Unknown",
              tone: "neutral",
            },
            { label: "Evaluation", change: evaluationText(pull.evaluation), tone: "neutral" },
          ]}
        />
        {count && (
          <p>
            {count.passed} passed, {count.failed} failed, {count.error} broken, {count.inconclusive}{" "}
            inconclusive, {count.pending} pending, {count.waived} waived, {count.advisory} advisory,
            of {count.total}.
          </p>
        )}
        <section aria-label="Related pull requests">
          <h3>Related</h3>
          <p>
            {pull.parent === null ? "Builds on its base branch." : `Builds on #${pull.parent}.`}{" "}
            {children.length > 0 && `Under it: ${children.map((c) => `#${c.number}`).join(", ")}.`}
          </p>
        </section>
        <section aria-label="CI Steward">
          <h3>CI Steward</h3>
          <StewardControls
            runId={runId}
            steward={pull.steward}
            onSteward={props.onSteward}
            onReload={props.onReload}
          />
          {pull.steward?.state === "exhausted" && runId !== null && (
            <Button size="sm" variant="secondary" onClick={() => props.onThread(runId)}>
              Take over in the thread
            </Button>
          )}
        </section>
        {queueWhy && <p className="sf-muted">Not ready for the merge queue: {queueWhy}</p>}
        {hold && <p className="sf-muted">{hold}</p>}
      </div>
    </Dialog>
  );
}

function PullList({ props, onOpen }: { props: Props; onOpen: (id: string) => void }) {
  const { pulls, state } = props;
  const [filter, setFilter] = useKept<PullFilter>(keyOf("pull-filter"), "open");
  const [selected, setSelected] = useState<string | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const shown = filterPulls(pulls, filter);
  const ids = new Set(shown.map(pullId));
  return (
    <>
      <SegmentedControl<PullFilter>
        size="sm"
        aria-label="Which pull requests"
        value={filter}
        onChange={(next) => setFilter(() => next)}
        options={(["open", "merged", "all"] as const).map((f) => ({
          value: f,
          label: { open: "Open", merged: "Merged", all: "All" }[f],
          count: filterPulls(pulls, f).length,
        }))}
      />
      {shown.length > 0 ? (
        <div className="sf-ph__list">
          <ul ref={list} aria-label="Pull requests">
            {shown.map((p) => {
              const parent = parentId(p);
              return (
                <PullRow
                  key={pullId(p)}
                  pull={p}
                  known={parent === null || ids.has(parent)}
                  props={props}
                  onOpen={() => {
                    setSelected(pullId(p));
                    onOpen(pullId(p));
                  }}
                />
              );
            })}
          </ul>
          {/* After the list, so the rows are there to be measured */}
          <Connectors list={list} pulls={shown} selected={selected} />
        </div>
      ) : state.loading ? (
        <Loading label="Loading pull requests" className="sf-fv__stack">
          <Skeleton height={68} />
          <Skeleton height={68} />
        </Loading>
      ) : pulls.length === 0 ? (
        <EmptyState
          title="No pull requests"
          text="They show here once this factory opens one, or the forge reports one."
        />
      ) : (
        <EmptyState
          title="No pull request matches"
          text={`${plural(pulls.length, "other pull request")} ${pulls.length === 1 ? "isn't" : "aren't"} shown.`}
          action={
            <Button size="sm" variant="secondary" onClick={() => setFilter(() => "all")}>
              Clear filter
            </Button>
          }
        />
      )}
    </>
  );
}

/* ------------------------------------------------------------------ the merge queue */

const INTENT: Record<QueueIntent["kind"], (n: string) => string> = {
  pause: () => "Pause landing",
  start: () => "Start landing",
  enqueue: (n) => `Add ${n} to the queue`,
  remove: (n) => `Remove ${n} from the queue`,
  "move-up": (n) => `Move ${n} up`,
};
const intentText = (i: QueueIntent): string =>
  INTENT[i.kind]("pull" in i ? `#${i.pull.number}` : "");

const STEP = 54;

function QueueDiagram({ queue, pulls }: { queue: Queue; pulls: readonly Pull[] }) {
  const { entries } = queue;
  const at = new Map(entries.map((e, i) => [pullId(e.pull), i]));
  return (
    <div
      className="sf-ph__graph"
      aria-hidden="true"
      style={{ height: (entries.length + 1) * STEP }}
    >
      <svg aria-hidden="true" width="56" height={(entries.length + 1) * STEP}>
        {entries.map((e, i) => {
          const y = (i + 1) * STEP + STEP / 2;
          const parent = currentOf(pulls, e.pull)?.parent;
          const from =
            parent === null || parent === undefined
              ? undefined
              : at.get(`${e.pull.repo}#${parent}`);
          return (
            <g key={pullId(e.pull)} data-phase={e.phase}>
              <path d={`M16 ${y - STEP + 6}V${y - 6}`} />
              <circle cx={16} cy={y} r={6} />
              {from !== undefined && (
                <path className="sf-ph__on" d={`M22 ${(from + 1) * STEP + STEP / 2}H44V${y}H22`} />
              )}
            </g>
          );
        })}
        <circle cx={16} cy={STEP / 2} r={6} />
      </svg>
      <ol>
        <li>Base branch</li>
        {entries.map((e) => (
          <li key={pullId(e.pull)}>
            <strong>#{e.pull.number}</strong>
            <span className="sf-muted">
              {e.testedOn ? `tested on ${short(e.testedOn)}` : "not tested yet"}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function MergeQueue({
  props,
  queue,
  off,
  onAsk,
}: {
  props: Props;
  queue: Queue;
  /** Nothing may be asked for right now */
  off: boolean;
  onAsk: (intent: QueueIntent) => void;
}) {
  const { pulls } = props;
  const { entries, paused } = queue;
  const can = props.onQueue !== undefined;
  const start = paused
    ? intentBlock({ revision: queue.revision, intent: { kind: "start" } }, queue, pulls)
    : null;
  return (
    <div className="sf-fv__stack">
      <div className="sf-fx-row">
        <Status tone={paused ? "waiting" : "running"}>
          {paused ? "Landing is paused" : "Landing is on"}
        </Status>
        <span className="sf-muted">Order {queue.revision}</span>
        <span className="sf-fv__push" />
        {can && (
          <Button
            size="sm"
            variant={paused ? "primary" : "secondary"}
            disabled={off || start !== null}
            onClick={() => onAsk({ kind: paused ? "start" : "pause" })}
          >
            {paused ? "Start landing" : "Pause landing"}
          </Button>
        )}
      </div>
      {start && (
        <p className="sf-fx-note sf-s" data-s="stale" role="status">
          <Icon name="lock" />{" "}
          <span>Landing can't start: {start} Reload, or take what changed out of the queue.</span>
        </p>
      )}
      <p className="sf-muted">
        Each change is tested together with everything before it, then landed with a merge commit.
        Pausing doesn't undo a merge that is done.
      </p>
      {entries.length === 0 ? (
        <EmptyState
          title="The queue is empty"
          text="Open a pull request that is ready and add it."
        />
      ) : (
        <div className="sf-ph__queue">
          <QueueDiagram queue={queue} pulls={pulls} />
          <ol className="sf-ph__order" aria-label="Landing order">
            {entries.map((e, i) => {
              const pull = currentOf(pulls, e.pull);
              const current = e.phase === "landed" || isCurrent(pulls, e.pull);
              const phase = PHASE[e.phase];
              const checks = checksText(pull?.checks ?? null);
              const up = moveUpBlock(queue, i, pulls);
              const out = removeBlock(e);
              const name = `#${e.pull.number}`;
              return (
                <li key={pullId(e.pull)} data-stale={!current || undefined}>
                  <div className="sf-fx-row">
                    <span>{i + 1}.</span>
                    <strong>{pull?.title ?? pullId(e.pull)}</strong>
                  </div>
                  <div className="sf-fx-row">
                    <Status tone={phase.tone}>{phase.text}</Status>
                    <Status tone={checks.tone}>{checks.text}</Status>
                    {!current && <Status tone="stale">Head changed</Status>}
                  </div>
                  <p className="sf-muted">
                    {pullId(e.pull)} at <code>{short(e.pull.head)}</code> on{" "}
                    <code>{short(e.pull.base)}</code>
                    {pull && pull.parent !== null && `, after #${pull.parent}`}
                    {e.testedOn ? (
                      <>
                        , tested on <code>{short(e.testedOn)}</code>
                      </>
                    ) : (
                      ", not tested yet"
                    )}
                  </p>
                  {e.reason && <p>{e.reason}</p>}
                  {!current && (
                    <p>
                      {pull
                        ? `It is at ${short(pull.head)} now, so what was tested no longer counts.`
                        : "The forge doesn't report this pull request any more."}
                    </p>
                  )}
                  {can && e.phase !== "landed" && (
                    <div className="sf-fx-row">
                      <Button
                        size="sm"
                        variant="secondary"
                        aria-label={`Move ${name} up`}
                        disabled={off || !current || up !== null}
                        title={up ?? undefined}
                        onClick={() => onAsk({ kind: "move-up", pull: e.pull })}
                      >
                        Move up
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Remove ${name}`}
                        disabled={off || out !== null}
                        title={out ?? undefined}
                        onClick={() => onAsk({ kind: "remove", pull: e.pull })}
                      >
                        Remove
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        </div>
      )}
      {!can && <p className="sf-muted">The queue can't be changed from here.</p>}
    </div>
  );
}

/** What was asked for, on the revision it was asked on. */
type Asked = { revision: string; intent: QueueIntent };

/** Whether the queue can still do what is being confirmed. */
export function intentBlock(
  asked: Asked,
  queue: Queue | null,
  pulls: readonly Pull[],
): string | null {
  if (!queue || queue.revision !== asked.revision)
    return "The queue changed while you were deciding.";
  const { intent } = asked;
  if (intent.kind === "start") {
    // Landing takes the whole queue, so every entry has to be at the commit that was queued
    const moved = queue.entries.filter((e) => e.phase !== "landed" && !isCurrent(pulls, e.pull));
    return moved.length === 0
      ? null
      : `${moved.map((e) => `#${e.pull.number}`).join(", ")} changed since ${moved.length === 1 ? "it was" : "they were"} queued.`;
  }
  if (!("pull" in intent)) return null;
  const pull = currentOf(pulls, intent.pull);
  if (intent.kind !== "remove" && !isCurrent(pulls, intent.pull))
    return "The pull request has a new head.";
  if (intent.kind === "enqueue") return pull ? enqueueBlock(pull, queue, pulls) : "It is gone.";
  const at = queue.entries.findIndex((e) => pullId(e.pull) === pullId(intent.pull));
  const entry = queue.entries[at];
  if (!entry) return "It isn't in the queue.";
  return intent.kind === "remove" ? removeBlock(entry) : moveUpBlock(queue, at, pulls);
}

/* ------------------------------------------------------------------ the conflict radar */

function Radar({
  props,
  collisions,
  onOpen,
}: {
  props: Props;
  collisions: readonly Collision[];
  onOpen: (id: string) => void;
}) {
  const columns = new Map<string, PullKey>();
  for (const c of collisions) for (const p of c.pulls) columns.set(pullId(p), p);
  const rows = [...collisions].sort((a, b) => a.path.localeCompare(b.path));
  if (rows.length === 0)
    return <EmptyState title="No overlaps" text="No two open changes touch the same file." />;
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, so the keyboard has to reach it
    <section className="sf-ph__radar" aria-label="Overlaps between pull requests" tabIndex={0}>
      <table>
        <caption>Lines each pull request changes in files that others change too</caption>
        <thead>
          <tr>
            <th scope="col">Path</th>
            <th scope="col">Overlap</th>
            {[...columns].map(([id, key]) => (
              <th key={id} scope="col">
                {id}
                <span className="sf-muted">
                  {currentOf(props.pulls, key)?.branch ?? short(key.head)}
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((c) => {
            const kind = KIND[c.kind];
            return (
              <tr key={c.id}>
                <th scope="row">
                  <code>{c.path}</code>
                </th>
                <td>
                  <Status tone={kind.tone}>{kind.text}</Status>
                </td>
                {[...columns.keys()].map((id) => {
                  const mine = c.pulls.find((p) => pullId(p) === id);
                  if (!mine) return <td key={id}>Not touched</td>;
                  const lines = linesIn(c, mine);
                  const text = lines === null ? "Unknown" : plural(lines, "line");
                  return (
                    <td key={id} data-kind={c.kind}>
                      <button
                        type="button"
                        aria-label={`${c.path} in ${id}: ${text}, ${kind.text.toLowerCase()}. Compare`}
                        onClick={() => onOpen(c.id)}
                      >
                        {text}
                      </button>
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

function CollisionDetail({
  collision,
  props,
  off,
  onResolve,
  onClose,
}: {
  collision: Collision;
  props: Props;
  off: boolean;
  onResolve: (optionId: string) => void;
  onClose: () => void;
}) {
  const id = useId();
  const [choice, setChoice] = useState<string | null>(null);
  const [sure, setSure] = useState(false);
  const moved = collision.pulls.filter((p) => !isCurrent(props.pulls, p));
  const kind = KIND[collision.kind];
  const option = collision.options.find((o) => o.id === choice);
  const open = collision.kind !== "resolved" && moved.length === 0 && collision.options.length > 0;
  return (
    <Dialog
      open
      className="sf-fsh__dialog"
      width={860}
      title={collision.path}
      onOpenChange={(next) => !next && onClose()}
      footer={
        open && props.onResolve ? (
          <Button
            size="sm"
            disabled={off || !option || !sure}
            onClick={() => option && onResolve(option.id)}
          >
            Apply this choice
          </Button>
        ) : undefined
      }
    >
      <div className="sf-fv">
        <Status tone={kind.tone}>{kind.text}</Status>
        {moved.length > 0 && (
          <div className="sf-fx-note sf-s" data-s="stale" role="alert">
            <Icon name="lock" />
            <span>
              {moved.map((p) => pullId(p)).join(" and ")} changed since this was compared, so
              nothing can be chosen for it.
            </span>
            <Button size="sm" variant="secondary" onClick={props.onReload}>
              Reload
            </Button>
          </div>
        )}
        <div className="sf-ph__excerpts">
          {collision.pulls.map((p) => {
            const edit = collision.edits.find((e) => e.head === p.head);
            return (
              <section key={pullId(p)} aria-label={pullId(p)}>
                <h3>{pullId(p)}</h3>
                <HashLine label="Head" hash={p.head} struck={moved.includes(p)} />
                {edit?.excerpt ? (
                  <CodeBlock code={edit.excerpt} filename={plural(edit.lines, "line")} />
                ) : (
                  <p className="sf-muted">
                    {edit
                      ? `${plural(edit.lines, "line")} changed. The text isn't available.`
                      : "What it changes here isn't known."}
                  </p>
                )}
              </section>
            );
          })}
        </div>
        {open && (
          <fieldset className="sf-fv__stack sf-ph__options">
            <legend>How to settle it</legend>
            {collision.options.map((o) => (
              <label
                key={o.id}
                className="sf-fx-option"
                data-checked={choice === o.id || undefined}
              >
                <input
                  type="radio"
                  name={`${id}-option`}
                  checked={choice === o.id}
                  disabled={off || !props.onResolve}
                  onChange={() => {
                    setChoice(o.id);
                    setSure(false);
                  }}
                />
                <span>
                  <strong>{o.label}</strong>
                  <span className="sf-muted">{o.consequences}</span>
                </span>
              </label>
            ))}
            {option && props.onResolve && (
              <label className="sf-ph__sure">
                <input
                  type="checkbox"
                  checked={sure}
                  disabled={off}
                  onChange={(e) => setSure(e.target.checked)}
                />
                <span>
                  I want “{option.label}” in{" "}
                  {collision.pulls.map((p) => `#${p.number}`).join(" and ")}. Their checks and
                  approvals start over.
                </span>
              </label>
            )}
            {!props.onResolve && <p className="sf-muted">It can't be settled from here.</p>}
          </fieldset>
        )}
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ the hub */

export function PullRequestHub(props: Props) {
  const { state, tab, pulls, queue, collisions, onReload } = props;
  const id = useId();
  const guard = useContext(ShellGuardContext);
  const [opened, setOpened] = useState<string | null>(null);
  const [compared, setCompared] = useState<string | null>(null);
  const [asked, setAsked] = useState<Asked | null>(null);
  const done = useCallback(() => {}, []);
  // One change to the queue or to a conflict at a time: the answer comes through one shared state
  const sent = useHandoff(state, "pulls", keyOf("pulls"), done);
  const hold = holdReason(guard, state, sent.refused);
  const off = hold !== null || sent.blocked || state.pending;

  const pull = pulls.find((p) => pullId(p) === opened);
  const collision = collisions?.find((c) => c.id === compared);
  const barred = asked && intentBlock(asked, queue, pulls);
  const hit = asked && queue && !barred ? affectedBy(queue, asked.intent) : [];
  const orphans =
    asked?.intent.kind === "remove" && queue
      ? dependentsOf(pulls, pullId(asked.intent.pull)).filter((p) =>
          queue.entries.some((e) => pullId(e.pull) === pullId(p)),
        )
      : [];
  const order = queue?.entries.map((e) => `#${e.pull.number}`).join(", ") ?? "";
  const confirm = () => {
    if (!asked || off || barred || !props.onQueue) return;
    setAsked(null);
    if (sent.start(asked)) props.onQueue(asked.revision, asked.intent);
  };
  const clashes = collisions?.filter((c) => c.kind === "conflict").length ?? 0;

  return (
    <div className="sf-fv sf-ph" aria-busy={state.loading}>
      <h2>Pull requests</h2>
      <TabStrip
        id={id}
        label="Pull request views"
        value={tab}
        onChange={props.onTab}
        tabs={[
          { id: "list", label: "List" },
          { id: "queue", label: "Merge queue", count: queue?.entries.length ?? 0 },
          { id: "radar", label: "Conflict radar", count: clashes },
        ]}
      />
      {(state.stale || guard.stale) && <StaleNote onReload={onReload} />}
      {state.error !== null &&
        (sent.refused ? (
          <p className="sf-fx-note sf-s" data-s="fail" role="alert">
            <Icon name="warn" /> <span>Nothing was changed: {state.error}</span>
          </p>
        ) : (
          <LoadError text={state.error} onReload={onReload} />
        ))}
      <OutcomeNote
        outcome={sent.unsure}
        state={state}
        onReload={onReload}
        onArrived={sent.arrived}
        onLost={sent.lost}
      />
      {sent.waiting && (
        <div className="sf-fx-row" role="status">
          <Status tone="running">Asked for</Status>
          <span>Nothing has changed until the server reports it.</span>
          {sent.phase === "sent" && (
            <Button size="sm" variant="ghost" onClick={sent.stopWaiting}>
              Stop waiting
            </Button>
          )}
        </div>
      )}
      <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-tab-${tab}`}>
        {tab === "list" && (
          <div className="sf-fv__stack">
            <PullList props={props} onOpen={setOpened} />
          </div>
        )}
        {tab === "queue" &&
          (queue ? (
            <>
              <p role="status" className="sf-sr">
                {queue.entries.length > 0 && `Landing order: ${order}`}
              </p>
              <MergeQueue
                props={props}
                queue={queue}
                off={off}
                onAsk={(intent) => setAsked({ revision: queue.revision, intent })}
              />
            </>
          ) : state.loading ? (
            <Loading label="Loading the merge queue">
              <Skeleton height={160} />
            </Loading>
          ) : (
            <EmptyState
              title="No merge queue here"
              text="This factory doesn't report a landing order yet."
            />
          ))}
        {tab === "radar" &&
          (collisions ? (
            <Radar props={props} collisions={collisions} onOpen={setCompared} />
          ) : state.loading ? (
            <Loading label="Loading the conflict radar">
              <Skeleton height={160} />
            </Loading>
          ) : (
            <EmptyState
              title="No conflict radar here"
              text="Nobody has compared the open changes, so overlaps aren't known."
            />
          ))}
      </div>

      {pull && !asked && (
        <PullDetail
          key={pullId(pull)}
          pull={pull}
          props={props}
          hold={hold}
          queueWhy={queue && props.onQueue ? enqueueBlock(pull, queue, pulls) : undefined}
          onEnqueue={() => {
            if (!queue) return;
            const { repo, number, base, head } = pull;
            setOpened(null);
            setAsked({
              revision: queue.revision,
              intent: { kind: "enqueue", pull: { repo, number, base, head } },
            });
          }}
          onClose={() => setOpened(null)}
        />
      )}
      {collision && (
        <CollisionDetail
          // Another head is another comparison: a choice never outlives the text it was made on
          key={`${collision.id}|${collision.pulls.map((p) => p.head).join("|")}`}
          collision={collision}
          props={props}
          off={off}
          onResolve={(optionId) => {
            if (off || !props.onResolve) return;
            setCompared(null);
            if (sent.start({ collision: collision.id, optionId }))
              props.onResolve(collision, optionId);
          }}
          onClose={() => setCompared(null)}
        />
      )}
      {asked && (
        <Dialog
          open
          className="sf-fsh__dialog"
          title={`${intentText(asked.intent)}?`}
          onOpenChange={(open) => !open && setAsked(null)}
          footer={
            <>
              <Button size="sm" variant="secondary" onClick={() => setAsked(null)}>
                Cancel
              </Button>
              <Button size="sm" disabled={off || barred !== null} onClick={confirm}>
                {intentText(asked.intent)}
              </Button>
            </>
          }
        >
          <div className="sf-fv">
            {barred ? (
              <p className="sf-fx-note sf-s" data-s="stale" role="alert">
                <Icon name="lock" /> <span>{barred} Close this and look again.</span>
              </p>
            ) : (
              <>
                {"pull" in asked.intent && <HashLine label="Head" hash={asked.intent.pull.head} />}
                <p>
                  {asked.intent.kind === "pause"
                    ? "Nothing more lands until you start it again. A merge that is under way may still finish."
                    : asked.intent.kind === "start"
                      ? "Changes that pass their checks land in the order shown."
                      : hit.length > 0
                        ? `These are tested again: ${hit.map((e) => `#${e.pull.number}`).join(", ")}.`
                        : "No other entry is affected."}
                </p>
                {orphans.length > 0 && (
                  <p>
                    {orphans.map((p) => `#${p.number}`).join(", ")}{" "}
                    {orphans.length === 1 ? "builds" : "build"} on it and can't land without it.
                  </p>
                )}
              </>
            )}
          </div>
        </Dialog>
      )}
    </div>
  );
}
