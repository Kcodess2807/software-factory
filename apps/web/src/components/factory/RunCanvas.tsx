// SPDX-License-Identifier: Apache-2.0
/**
 * One run drawn as three frames: the crew's stage attempts, the branches and child runs, and what
 * was handed from whom to whom with the decisions in between. Beside it runs the live stream.
 *
 * Every mark stands for a recorded fact. Something missing is said to be missing, and nothing here
 * decides anything: a decision opens the review, a message goes to the attempt it names.
 */
import {
  type ApprovalView,
  type GateSummary,
  type HandoffBinding,
  isRepositoryRelativePath,
  type RunActionRequest,
  type RunDetailResponse,
  type RunId,
  type SessionEvent,
  type StageInstance,
} from "@agentrail/contracts";
import {
  memo,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { REFUSAL_TEXT } from "../../data/actions.ts";
import { clock, money, plural } from "../../lib/format.ts";
import { guidanceProblem, SESSION_LINES } from "../../model/session.ts";
import { RUN_STATE_LABEL, semanticOfRun } from "../../model/states.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Card, CardContent, CardHeader } from "../ui/card.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { TextArea } from "../ui/text-area.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import type { Act, ViewState } from "./FactoryShell.tsx";
import {
  attemptStates,
  conversation,
  type Entry,
  holdReason,
  Icon,
  isLocked,
  type KeyPress,
  keyOf,
  LoadError,
  liveAttempts,
  OutcomeNote,
  pressOf,
  railTone,
  replacedBinding,
  type Session,
  ShellGuardContext,
  StaleNote,
  Status,
  sessionFolder,
  shortHash,
  stageKey,
  stageName,
  type Tone,
  targetKey,
  useAddressed,
  useHandoff,
  useKept,
  useMedia,
  useSend,
  useTabLink,
} from "./ThreadWorkspace.tsx";

export type ActorLane = {
  id: string;
  label: string;
  runId: RunId;
  stage: StageInstance;
  leaseId: string | null;
  targetable: boolean;
};
export type Transfer = { from: string; to: string; at: string; input: HandoffBinding | null };
export interface Props {
  state: ViewState;
  detail: RunDetailResponse;
  lanes: readonly ActorLane[];
  transfers: readonly Transfer[];
  messages: readonly SessionEvent[];
  connection: "connecting" | "live" | "reconnecting" | "offline" | "ended";
  onReview: (id: ApprovalView["approvalId"]) => void;
  onAct: Act;
  onMention?: (target: ActorLane, request: Extract<RunActionRequest, { kind: "guide" }>) => void;
  onOpenFile: (path: string) => void;
  onReload: () => void;
}

/* ------------------------------------------------------------------ the camera */

export type Rect = { x: number; y: number; w: number; h: number };
export type Camera = { x: number; y: number; k: number };
export type View = { w: number; h: number };

const EDGE = 12;
const MIN_ZOOM = 0.3;
const MAX_ZOOM = 1.8;
const clampTo = (n: number, low: number, high: number) => Math.min(Math.max(n, low), high);

/** Fits a frame into what the stream leaves free. If it can't fit, the active item is centered. */
export function fitCamera(frame: Rect, view: View, reserved: number, active?: Rect): Camera {
  const room = { w: view.w - reserved - 2 * EDGE, h: view.h - 2 * EDGE };
  const k = clampTo(Math.min(room.w / frame.w, room.h / frame.h), MIN_ZOOM, MAX_ZOOM);
  const place = (start: number, size: number, free: number, at: number, share = 0) => {
    const slack = free - size * k;
    if (slack >= 0) return EDGE + slack * share - start * k;
    return clampTo(EDGE + free / 2 - at * k, EDGE + slack - start * k, EDGE - start * k);
  };
  const on = active ?? { x: frame.x, y: frame.y, w: 0, h: 0 };
  return {
    k,
    x: place(frame.x, frame.w, room.w, on.x + on.w / 2, 0.5),
    y: place(frame.y, frame.h, room.h, on.y + on.h / 2),
  };
}

/** Zooms around a point of the viewport, which stays where it is. */
export function zoomAt(c: Camera, x: number, y: number, factor: number): Camera {
  const k = clampTo(c.k * factor, MIN_ZOOM, MAX_ZOOM);
  return { k, x: x - ((x - c.x) * k) / c.k, y: y - ((y - c.y) * k) / c.k };
}

/** The smallest pan that brings a node on screen. */
export function reveal(c: Camera, r: Rect, view: View, reserved: number): Camera {
  const shift = (start: number, size: number, free: number) => {
    const low = start;
    const high = start + size;
    if (low < EDGE) return EDGE - low;
    return high > free - EDGE ? Math.max(free - EDGE - high, EDGE - low) : 0;
  };
  const dx = shift(c.x + r.x * c.k, r.w * c.k, view.w - reserved);
  const dy = shift(c.y + r.y * c.k, r.h * c.k, view.h);
  return dx === 0 && dy === 0 ? c : { ...c, x: c.x + dx, y: c.y + dy };
}

const PAN = 60;
/** What a key does to the camera while the canvas itself has the focus. */
export function cameraKey(e: KeyPress, c: Camera, view: View): Camera | "fit" | undefined {
  // Mod + and Mod − stay the browser's own zoom
  if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return undefined;
  switch (e.key) {
    case "ArrowLeft":
      return { ...c, x: c.x + PAN };
    case "ArrowRight":
      return { ...c, x: c.x - PAN };
    case "ArrowUp":
      return { ...c, y: c.y + PAN };
    case "ArrowDown":
      return { ...c, y: c.y - PAN };
    case "+":
    case "=":
      return zoomAt(c, view.w / 2, view.h / 2, 1.25);
    case "-":
      return zoomAt(c, view.w / 2, view.h / 2, 0.8);
    case "0":
      return "fit";
    default:
      return undefined;
  }
}

/* ------------------------------------------------------------------ what is drawn */

type Started = Extract<RunDetailResponse["events"][number], { type: "stage.started" }>["payload"];
type Completed = Extract<
  RunDetailResponse["events"][number],
  { type: "stage.completed" }
>["payload"];

export type CrewNode = Rect & {
  id: string;
  stageId: string;
  /** Position in the workflow's own order */
  depth: number;
  stage: StageInstance | null;
  /** What the workflow says the stage is: an agent's work, a gate, an approval */
  kind: string | undefined;
  state: string;
  started: Started | null;
  completed: Completed | null;
  /**
   * The nodes before it. The run records the workflow's order, retries and iterations, and no more
   * than that: an order is not a dependency.
   */
  after: { id: string; how: "order" | "retry" | "iteration" }[];
};

const NODE = { w: 204, h: 130, gapX: 24, gapY: 36 };
const PAD = 32;
const HEAD = 52;
const COLUMNS = 4;

/** One node per recorded attempt, and one for each stage that hasn't started. */
export function crewNodes(detail: RunDetailResponse): CrewNode[] {
  const rail = detail.run.stages;
  const starts: Started[] = [];
  const ends = new Map<string, Completed>();
  for (const e of detail.events) {
    if (e.type === "stage.started" && e.payload.stage.branch === undefined) starts.push(e.payload);
    else if (e.type === "stage.completed") ends.set(stageKey(e.payload.stage), e.payload);
  }
  const index = new Map(rail.map((s, i) => [s.id, i]));
  const depthOf = (id: string) => {
    for (let at = id; at !== ""; at = at.slice(0, Math.max(at.lastIndexOf("."), 0))) {
      const depth = index.get(at);
      if (depth !== undefined) return depth;
    }
    return rail.length;
  };
  const states = attemptStates(detail);
  const drafts: Omit<CrewNode, keyof Rect | "after">[] = [];
  const reached = new Set<number>();
  for (const p of starts) {
    const id = stageKey(p.stage);
    const depth = depthOf(p.stage.id);
    reached.add(depth);
    drafts.push({
      id,
      stageId: p.stage.id,
      depth,
      stage: p.stage,
      kind: p.kind,
      started: p,
      completed: ends.get(id) ?? null,
      state: states.get(id) ?? "running",
    });
  }
  rail.forEach((s, depth) => {
    if (reached.has(depth)) return;
    drafts.push({
      id: `stage:${s.id}`,
      stageId: s.id,
      depth,
      stage: null,
      kind: s.kind,
      started: null,
      completed: null,
      state: s.state,
    });
  });
  const order = (s: StageInstance | null) => (s ? (s.iteration ?? 0) * 1e6 + s.attempt : 0);
  drafts.sort(
    (a, b) =>
      a.depth - b.depth || a.stageId.localeCompare(b.stageId) || order(a.stage) - order(b.stage),
  );
  let previous: string[] = [];
  let ending: string[] = [];
  return drafts.map((d, i) => {
    const before = drafts[i - 1];
    if (before && before.depth !== d.depth) {
      previous = ending;
      ending = [];
    }
    const again = before?.depth === d.depth && before.stageId === d.stageId;
    const how = before?.stage?.iteration === d.stage?.iteration ? "retry" : "iteration";
    if (again) ending.pop();
    ending.push(d.id);
    return {
      ...d,
      after: again
        ? [{ id: before.id, how }]
        : previous.map((id) => ({ id, how: "order" as const })),
      x: PAD + (i % COLUMNS) * (NODE.w + NODE.gapX),
      y: HEAD + Math.floor(i / COLUMNS) * (NODE.h + NODE.gapY),
      w: NODE.w,
      h: NODE.h,
    };
  });
}

type Fanned = NonNullable<RunDetailResponse["run"]["fanout"]>["branches"][number];
export type BranchRow = {
  key: string;
  stageId: string;
  iteration: number | undefined;
  branch: string;
  /** Undefined when no attempt of the branch was recorded */
  attempt: number | undefined;
  worker: string | undefined;
  from: number | undefined;
  to: number | undefined;
  state: string;
  /** Scores and gates belong to the branch's newest attempt only */
  result: Fanned | undefined;
};

/** Every attempt of every branch. A retry is a row of its own under the attempt it follows. */
export function branchRows(detail: RunDetailResponse): BranchRow[] {
  const { run } = detail;
  const rows = new Map<string, BranchRow>();
  for (const e of detail.events) {
    if (e.type !== "stage.started" && e.type !== "stage.completed") continue;
    const s = e.payload.stage;
    if (s.branch === undefined) continue;
    const key = `${run.id}|${stageKey(s)}`;
    const at = Date.parse(e.occurredAt);
    const row = rows.get(key);
    if (e.type === "stage.started")
      rows.set(key, {
        key,
        stageId: s.id,
        iteration: s.iteration,
        branch: s.branch,
        attempt: s.attempt,
        worker: e.payload.runner,
        from: at,
        to: undefined,
        state: "running",
        result: undefined,
      });
    else if (row) rows.set(key, { ...row, to: at, state: e.payload.outcome });
  }
  for (const b of run.fanout?.branches ?? []) {
    const stageId = run.fanout?.stageId ?? "";
    const mine = [...rows.values()].filter(
      (r) =>
        r.branch === b.branch &&
        r.iteration === b.iteration &&
        (r.stageId === stageId || r.stageId.startsWith(`${stageId}.`)),
    );
    const newest = mine[mine.length - 1];
    const time = (t: string | undefined) => (t === undefined ? undefined : Date.parse(t));
    if (newest)
      rows.set(newest.key, {
        ...newest,
        worker: b.worker ?? newest.worker,
        state: b.state,
        result: b,
      });
    else {
      const key = `${run.id}|${stageId}|${b.iteration ?? ""}|${b.branch}|`;
      rows.set(key, {
        key,
        stageId,
        iteration: b.iteration,
        branch: b.branch,
        attempt: undefined,
        worker: b.worker,
        from: time(b.startedAt),
        to: time(b.endedAt),
        state: b.state,
        result: b,
      });
    }
  }
  return [...rows.values()].sort(
    (a, b) =>
      (a.iteration ?? 0) - (b.iteration ?? 0) ||
      a.branch.localeCompare(b.branch, undefined, { numeric: true }) ||
      a.stageId.localeCompare(b.stageId) ||
      (a.attempt ?? 0) - (b.attempt ?? 0),
  );
}

type Child = Extract<
  RunDetailResponse["events"][number],
  { type: "spawn.planned" }
>["payload"]["children"][number];
const childrenOf = (detail: RunDetailResponse): Child[] =>
  detail.events.flatMap((e) => (e.type === "spawn.planned" ? e.payload.children : []));

/** What was handed over. Restricted material is named as such and nothing more. */
export const transferLabel = (t: Transfer): string =>
  !t.input
    ? "No recorded artifact"
    : t.input.classification === "restricted"
      ? "Restricted material"
      : t.input.name;

type Moment =
  | { kind: "transfer"; key: string; at: number; transfer: Transfer }
  | { kind: "approval"; key: string; at: number | undefined; approval: ApprovalView };

/** Handoffs and approvals in one time order, one column each, so none hides another. */
export function moments(
  detail: Pick<RunDetailResponse, "approvals" | "events">,
  transfers: readonly Transfer[],
): Moment[] {
  const asked = new Map(
    detail.events.flatMap((e) =>
      e.type === "approval.requested"
        ? [[e.payload.approvalId, Date.parse(e.occurredAt)] as const]
        : [],
    ),
  );
  const all: Moment[] = [
    ...transfers.map((transfer, i) => ({
      kind: "transfer" as const,
      key: `t:${i}:${transfer.at}`,
      at: Date.parse(transfer.at),
      transfer,
    })),
    ...(detail.approvals ?? []).map((approval) => ({
      kind: "approval" as const,
      key: `a:${approval.approvalId}`,
      at: asked.get(approval.approvalId),
      approval,
    })),
  ];
  const time = (m: Moment) => m.at ?? Number.POSITIVE_INFINITY;
  return all.sort((a, b) => (time(a) < time(b) ? -1 : time(a) > time(b) ? 1 : 0));
}

export type FrameId = "crew" | "branches" | "handoffs";
const FRAMES: readonly { id: FrameId; label: string }[] = [
  { id: "crew", label: "Crew" },
  { id: "branches", label: "Branches" },
  { id: "handoffs", label: "Handoffs" },
];
const GAP = 110;
const TRACK = 48;
const LANE = 72;
const GUTTER = 128;
const MOMENT = 132;

/** The three frames under each other. Each grows with what it holds and pushes the next one down. */
export function frames(size: {
  nodes: number;
  tracks: number;
  lanes: number;
  moments: number;
}): Record<FrameId, Rect> {
  const rows = Math.ceil(size.nodes / COLUMNS);
  const crew = {
    x: 0,
    y: 0,
    w: 952,
    h: Math.max(580, HEAD + rows * (NODE.h + NODE.gapY) - NODE.gapY + PAD),
  };
  const branches = {
    x: 0,
    y: crew.h + GAP,
    w: 1060,
    h: Math.max(400, HEAD + size.tracks * TRACK + PAD),
  };
  return {
    crew,
    branches,
    handoffs: {
      x: 0,
      y: branches.y + branches.h + GAP,
      w: Math.max(1260, GUTTER + size.moments * MOMENT + PAD),
      h: Math.max(500, HEAD + size.lanes * LANE + PAD),
    },
  };
}

/* ------------------------------------------------------------------ decisions */

/** The check results of exactly the version an approval was opened for, or undefined. */
export function checksFor(
  a: ApprovalView,
  detail: Pick<RunDetailResponse, "run" | "evidence">,
): GateSummary | undefined {
  const covers = (artifacts: readonly { name: string; hash: string }[]) =>
    a.bindsTo.length > 0 &&
    a.bindsTo.every((b) => artifacts.some((x) => x.name === b.name && x.hash === b.hash));
  const card = detail.evidence.find((c) => covers(c.approving));
  if (card) return card.gateSummary;
  return detail.run.artifact && covers([detail.run.artifact]) ? detail.run.gates : undefined;
}

const lockText = (a: ApprovalView, detail: RunDetailResponse): string =>
  a.status === "invalidated" || replacedBinding(a, detail) !== undefined
    ? "a newer version exists"
    : "this view is out of date";

const APPROVAL_TONE: Record<ApprovalView["status"], Tone> = {
  open: "waiting",
  satisfied: "pass",
  changes_requested: "waiting",
  rejected: "fail",
  expired: "neutral",
  invalidated: "stale",
};

function Bindings({
  approval,
  detail,
  locked,
}: {
  approval: ApprovalView;
  detail: RunDetailResponse;
  locked: boolean;
}) {
  const newer = replacedBinding(approval, detail);
  return (
    <ul className="sf-rc__bindings">
      {approval.bindsTo.map((b) => (
        <li key={`${b.name}:${b.hash}`}>
          {b.name}{" "}
          <code className={locked ? "sf-struck" : undefined} title={b.hash}>
            {shortHash(b.hash)}
          </code>
        </li>
      ))}
      {newer && (
        <li>
          Now <code title={newer}>{shortHash(newer)}</code>
        </li>
      )}
    </ul>
  );
}

/** What a reviewer needs to know before opening the review. The decision itself is made there. */
function ReviewPanel({
  approval,
  detail,
  stale,
  style,
  onReview,
  onReload,
  onClose,
}: {
  approval: ApprovalView;
  detail: RunDetailResponse;
  stale: boolean;
  style: React.CSSProperties | undefined;
  onReview: Props["onReview"];
  onReload: () => void;
  onClose: () => void;
}) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => panel.current?.focus(), []);
  const locked = isLocked(approval, detail, stale);
  const checks = checksFor(approval, detail);
  const { canDecide, refusal } = approval.viewer;
  return (
    <div
      ref={panel}
      role="dialog"
      aria-labelledby={`${id}-title`}
      tabIndex={-1}
      className="sf-rc__review"
      data-locked={locked || undefined}
      style={style}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        onClose();
      }}
    >
      <header>
        <h3 id={`${id}-title`}>{approval.policy}</h3>
        <IconButton
          size="sm"
          label="Close"
          icon={<Icon name="close" size={14} />}
          onClick={onClose}
        />
      </header>
      <Status tone={locked ? "stale" : APPROVAL_TONE[approval.status]}>
        {locked ? `Locked: ${lockText(approval, detail)}` : approval.status.replaceAll("_", " ")}
      </Status>
      <Bindings approval={approval} detail={detail} locked={locked} />
      <p>
        {!checks
          ? "The checks of this version aren't available here"
          : checks.total === 0
            ? "No checks are recorded for this version"
            : `${checks.passed} of ${plural(checks.total, "check")} passed`}
        {checks && checks.failed > 0 && `, ${checks.failed} failed`}
        {checks && checks.pending > 0 && `, ${checks.pending} pending`}
      </p>
      <ul className="sf-rc__bindings">
        {approval.quorum.map((q) => (
          <li key={q.group}>
            {q.group}: {q.approvals} of {q.required}
          </li>
        ))}
      </ul>
      {!locked && approval.status === "open" && !canDecide && (
        <p className="sf-muted">
          {refusal ? `${REFUSAL_TEXT[refusal]}.` : "You can read this but not decide it."}
        </p>
      )}
      {!locked && approval.rules?.reason && (
        <p className="sf-muted">A decision needs a written reason.</p>
      )}
      {locked ? (
        <Button size="sm" onClick={onReload}>
          {approval.status === "invalidated" || replacedBinding(approval, detail)
            ? "Load new version"
            : "Reload"}
        </Button>
      ) : (
        <Button size="sm" onClick={() => onReview(approval.approvalId)}>
          {approval.status === "open" && canDecide ? "Review and decide" : "Open the review"}
        </Button>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ the inspector */

function Inspector({
  node,
  detail,
  lanes,
  session,
  stale,
  onOpenFile,
  onClose,
}: {
  node: CrewNode;
  detail: RunDetailResponse;
  lanes: readonly ActorLane[];
  session: Session;
  stale: boolean;
  onOpenFile: (path: string) => void;
  onClose: () => void;
}) {
  const { started, completed } = node;
  const tools = new Map<string, number>();
  const files = new Set<string>();
  let steps: string | undefined;
  for (const { runId, stage, event } of session.events) {
    if (!node.stage || runId !== detail.run.id || stageKey(stage) !== node.id) continue;
    if (event.type === "tool.started" && typeof event.name === "string")
      tools.set(event.name, (tools.get(event.name) ?? 0) + 1);
    if (event.type === "file.changed" && isRepositoryRelativePath(event.path))
      files.add(event.path);
    if (event.type === "plan.updated" && Array.isArray(event.items)) {
      const items: unknown[] = event.items;
      const done = items.filter(
        (i) => typeof i === "object" && i !== null && "done" in i && i.done === true,
      );
      steps = `${done.length} of ${items.length} done`;
    }
  }
  const lane = lanes.find(
    (l) => node.stage && l.runId === detail.run.id && stageKey(l.stage) === node.id,
  );
  const facts: [string, string | undefined][] = [
    ["Participant", lane?.label],
    ["Agent", started?.profile ?? started?.harness],
    ["Model", started?.model],
    ["Runner", started?.runner],
    ["Pool", started?.pool],
    ["Isolation", started ? (started.isolation ?? "Not reported") : undefined],
    ["Steps", steps],
    [
      "Usage",
      completed?.usage &&
        `${money(completed.usage.costUsd)}${
          completed.usage.inputTokens === undefined
            ? ""
            : `, ${completed.usage.inputTokens.toLocaleString("en-US")} tokens in`
        }`,
    ],
    ["Error", completed?.error?.message],
  ];
  const approvals = (detail.approvals ?? []).filter((a) =>
    node.stage ? stageKey(a.stage) === node.id : a.stage.id === node.stageId,
  );
  return (
    <Card as="section" className="sf-rc__inspector" aria-label={`Details of ${node.stageId}`}>
      <CardHeader
        title={node.stageId}
        description={
          node.stage ? stageName(node.stage) : `${node.kind?.replaceAll("_", " ")} · ${node.state}`
        }
        action={
          <IconButton
            size="sm"
            label="Close details"
            icon={<Icon name="close" size={14} />}
            onClick={onClose}
          />
        }
      />
      <CardContent>
        <dl className="sf-tw__facts">
          {facts.map(([name, value]) =>
            value ? (
              <div key={name}>
                <dt>{name}</dt>
                <dd>{value}</dd>
              </div>
            ) : null,
          )}
        </dl>
        {tools.size > 0 && (
          <p>Tools: {[...tools].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join(", ")}</p>
        )}
        {files.size > 0 && (
          <ul className="sf-rc__bindings">
            {[...files].map((path) => (
              <li key={path}>
                <button type="button" className="sf-link" onClick={() => onOpenFile(path)}>
                  {path}
                </button>
              </li>
            ))}
          </ul>
        )}
        {approvals.map((a) => (
          <div key={a.approvalId}>
            <p className="sf-muted">Decision on {stageName(a.stage)}</p>
            <Bindings approval={a} detail={detail} locked={isLocked(a, detail, stale)} />
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

/* ------------------------------------------------------------------ the stream */

export type StreamItem = Entry & { group: "agent" | "handoff" | "you"; path?: string };

/** Recorded events only, in time order. */
export function streamItems(
  entries: readonly Entry[],
  transfers: readonly Transfer[],
  lanes: readonly ActorLane[],
  session: Pick<Session, "paths">,
  runId: RunId,
): StreamItem[] {
  const labels = new Map(lanes.map((l) => [l.id, l.label]));
  const name = (id: string) => labels.get(id) ?? "Unknown participant";
  const items: StreamItem[] = entries.map((e) => {
    // Only this run's diff can be opened from here
    const path = e.key.startsWith(`${runId}|`) ? session.paths.get(e.key) : undefined;
    return {
      ...e,
      group: e.from === "person" || e.kind === "question" ? "you" : "agent",
      ...(path === undefined ? {} : { path }),
    };
  });
  for (const [i, t] of transfers.entries())
    items.push({
      key: `transfer:${i}:${t.at}`,
      at: Date.parse(t.at),
      from: "factory",
      who: `${name(t.from)} to ${name(t.to)}`,
      text: transferLabel(t),
      kind: "note",
      group: "handoff",
    });
  return items.sort((a, b) => a.at - b.at);
}

/** The mention being typed at the caret, without its @. */
export const mentionAt = (text: string, caret: number): string | undefined =>
  text.slice(0, caret).match(/(?:^|\s)@([^\s@]*)$/)?.[1];

/** What may stand right after a name: the end, a space, or punctuation that ends there. */
const ENDS = /^[.,;:!?)\]}"'’”]*(?:\s|$)/u;
const OPENS = /^[("'“‘[{<]+/u;
const MAILBOX = /^[\p{L}\p{N}_.+-]*[\p{L}\p{N}_]$/u;
const DOMAIN = /^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+[.,;:!?)\]}"'’”>]*$/u;

/**
 * Every @ in a text that may address somebody, with the longest known name that stands there in
 * full, or null. Only a whole mail address, code in backticks and an @ on its own are known to
 * address nobody. Whatever else stands before an @, a link included, it counts.
 */
export function mentionsIn(text: string, names: readonly string[]): (string | null)[] {
  const plain = text.replace(/`[^`]*`/g, (code) => " ".repeat(code.length));
  const found: (string | null)[] = [];
  /** Where the last name that was read ends: an @ inside it is part of it */
  let read = 0;
  for (const word of plain.matchAll(/\S+/g)) {
    const [token] = word;
    const first = token.indexOf("@");
    for (let at = first; at >= 0; at = token.indexOf("@", at + 1)) {
      if (at === token.length - 1 || word.index + at < read) continue;
      const rest = plain.slice(word.index + at + 1);
      let name: string | null = null;
      let near = false;
      for (const n of names) {
        if (n === "" || !rest.startsWith(n)) continue;
        near = true;
        if (n.length > (name?.length ?? 0) && ENDS.test(rest.slice(n.length))) name = n;
      }
      const mail =
        at === first &&
        !near &&
        MAILBOX.test(token.slice(0, at).replace(OPENS, "")) &&
        DOMAIN.test(token.slice(at + 1));
      if (!mail) found.push(name);
      if (name) read = word.index + at + 1 + name.length;
    }
  }
  return found;
}

/** Whether a participant can be told something now. On this run, only while its lease is live. */
const canReach = (l: ActorLane, live: readonly Started[], runId: RunId): boolean =>
  l.targetable &&
  l.leaseId !== null &&
  (l.runId !== runId ||
    live.some((a) => a.leaseId === l.leaseId && stageKey(a.stage) === stageKey(l.stage)));

/**
 * Who a message goes to right now, or why it can't be sent. Any @ in the text has to be the one
 * agent that was chosen, still on the same run, attempt and lease. Anything else is refused. It is
 * never sent to everyone instead.
 */
export function addressee(
  text: string,
  picked: ActorLane | null,
  lanes: readonly ActorLane[],
  live: readonly Started[],
  runId: RunId,
  canMention: boolean,
): { to: ActorLane | "current" } | { why: string } {
  const problem = guidanceProblem(text);
  if (problem) return { why: problem };
  const names = lanes.map((l) => l.label);
  const mentions = mentionsIn(text, picked ? [...names, picked.label] : names);
  // Whatever an edit did to the name, a message meant for one agent never becomes one for all.
  // Only the person can take the choice back.
  if (picked && mentions.length === 0)
    return { why: `You chose ${picked.label}, and the message no longer names them.` };
  if (mentions.length > 0) {
    if (!canMention)
      return {
        why: "Messages can't be addressed to one agent here. Remove the @, or put the name in backticks.",
      };
    if (!picked || !mentions.includes(picked.label))
      return {
        why: "Choose who the @ stands for from the list, remove it, or put the name in backticks.",
      };
    if (mentions.some((m) => m !== picked.label))
      return {
        why: "A message goes to one agent. Remove the other @, or put the name in backticks.",
      };
    const now = lanes.find((l) => l.id === picked.id);
    return now &&
      now.label === picked.label &&
      now.leaseId === picked.leaseId &&
      now.runId === picked.runId &&
      stageKey(now.stage) === stageKey(picked.stage) &&
      canReach(now, live, runId)
      ? { to: now }
      : { why: `${picked.label} has moved on since you chose it. Choose it again.` };
  }
  if (live.length === 0) return { why: "No agent attempt is running, so there is nobody to tell." };
  if (live.length > 1)
    return {
      why: canMention
        ? "Several attempts are running. Address one with @."
        : "Several attempts are running, and messages can't be addressed to one of them here.",
    };
  return { to: "current" };
}

const CONNECTION: Record<Props["connection"], { tone: Tone; text: string }> = {
  connecting: { tone: "neutral", text: "Connecting" },
  live: { tone: "running", text: "Live" },
  reconnecting: { tone: "waiting", text: "Reconnecting" },
  offline: { tone: "fail", text: "Disconnected" },
  ended: { tone: "neutral", text: "Session ended" },
};

/**
 * A message and who it is for are one thing. Every change makes a new one, so an answer to what
 * was sent can only ever retire exactly that, never what has been written or chosen since.
 */
export type Message = { text: string; picked: ActorLane | null };
const NO_MESSAGE: Message = { text: "", picked: null };
export const retired = (now: Message, sent: unknown): Message => (now === sent ? NO_MESSAGE : now);

function Messenger({
  state,
  detail,
  lanes,
  hold,
  onAct,
  onMention,
  onReload,
}: {
  state: ViewState;
  detail: RunDetailResponse;
  lanes: readonly ActorLane[];
  hold: string | null;
  onAct: Act;
  onMention: Props["onMention"];
  onReload: () => void;
}) {
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const keep = keyOf("say", detail.run.id);
  const [draft, write] = useKept<Message>(keep, NO_MESSAGE);
  const { text, picked } = draft;
  const [caret, setCaret] = useState(0);
  const [at, setAt] = useState(0);
  const [closed, setClosed] = useState(false);
  const sending = useSend(onAct, detail.run.id, keep);
  const { busy, blocked, outcome, send } = sending;
  const mention = useHandoff(state, detail.run.id, keyOf("mention", detail.run.id), (sent) =>
    write((now) => retired(now, sent)),
  );
  const guard = useContext(ShellGuardContext);

  const running = liveAttempts(detail);
  const query = mentionAt(text, caret)?.toLowerCase();
  const found =
    onMention && query !== undefined && !closed
      ? lanes.filter(
          (l) => canReach(l, running, detail.run.id) && l.label.toLowerCase().includes(query),
        )
      : [];
  const marked = Math.min(at, found.length - 1);
  const to = addressee(text, picked, lanes, running, detail.run.id, onMention !== undefined);
  const address = useAddressed(keep, targetKey(running), text);
  const held =
    holdReason(guard, state, mention.refused) ??
    hold ??
    ((state.pending && !mention.waiting) || (sending.elsewhere && !mention.waiting)
      ? "Waiting for the last request to finish."
      : null);
  const changed = "to" in to && to.to === "current" && address.changed;
  const why =
    held ??
    ("why" in to ? to.why : changed ? "Who gets this changed while you were writing." : null);
  const waiting = busy || mention.waiting;
  const active = found.length > 0 ? `${id}-${marked}` : undefined;
  useEffect(() => {
    if (active) document.getElementById(active)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = (lane: ActorLane) => {
    const start = text.slice(0, caret).lastIndexOf("@");
    const head = `${text.slice(0, start)}@${lane.label} `;
    const next = head + text.slice(caret);
    write(() => ({ text: next, picked: lane }));
    setCaret(head.length);
    requestAnimationFrame(() => {
      field.current?.focus();
      field.current?.setSelectionRange(head.length, head.length);
    });
  };
  const submit = async () => {
    if (why !== null || waiting || blocked || mention.blocked || !("to" in to)) return;
    const request = { kind: "guide", message: text, live: "next_turn" } as const;
    if (to.to !== "current") {
      if (onMention && mention.start(draft)) onMention(to.to, request);
      return;
    }
    if (await send(request, "Accepted. The agent gets it when its turn ends.", draft))
      write((now) => retired(now, draft));
  };
  const name =
    "to" in to
      ? to.to === "current"
        ? running[0] && stageName(running[0].stage)
        : `${to.to.label}, ${stageName(to.to.stage)}`
      : undefined;

  return (
    <div className="sf-rc__messenger">
      {found.length > 0 && (
        <div id={`${id}-list`} role="listbox" aria-label="Agents" className="sf-rc__mentions">
          {found.map((l, i) => (
            // biome-ignore lint/a11y/useFocusableInteractive: as above
            // biome-ignore lint/a11y/useKeyWithClickEvents: Enter in the field takes the marked row
            <div
              key={l.id}
              id={`${id}-${i}`}
              role="option"
              aria-selected={i === marked}
              className="sf-fsh__row"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(l)}
            >
              <span>
                {l.label}
                <span className="sf-muted">{stageName(l.stage)}</span>
              </span>
            </div>
          ))}
        </div>
      )}
      <TextArea
        ref={field}
        aria-label={onMention ? "Message, @ addresses one agent" : "Message the current attempt"}
        {...(onMention
          ? {
              role: "combobox",
              "aria-autocomplete": "list" as const,
              "aria-expanded": found.length > 0,
              "aria-controls": `${id}-list`,
              "aria-activedescendant": active,
            }
          : {})}
        minRows={1}
        maxRows={5}
        placeholder={onMention ? "Message, or @ an agent" : "Guide the current attempt"}
        value={text}
        onChange={(e) => {
          const next = e.target.value;
          address.typed(next);
          write((now) => (next === "" ? NO_MESSAGE : { ...now, text: next }));
          setCaret(e.target.selectionStart);
          setClosed(false);
          setAt(0);
        }}
        onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          const lane = found[marked];
          if (lane) {
            const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
            if (step) {
              e.preventDefault();
              setAt((marked + step + found.length) % found.length);
            } else if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
              e.preventDefault();
              choose(lane);
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setClosed(true);
            }
            return;
          }
          if (e.key !== "Enter" || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.repeat)
            return;
          e.preventDefault();
          void submit();
        }}
      />
      <div className="sf-tw__send">
        <p className="sf-muted" role="status">
          {mention.waiting
            ? "Sent. Waiting for the factory to confirm."
            : (held ?? (text ? (why ?? `Goes to ${name}`) : "Enter sends"))}
        </p>
        {changed && held === null && (
          <Button size="sm" variant="secondary" onClick={address.confirm}>
            Send it to {name}
          </Button>
        )}
        {picked && text !== "" && "why" in to && held === null && !mention.waiting && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              write((now) => ({ ...now, picked: null }));
              address.confirm();
            }}
          >
            Not for {picked.label}
          </Button>
        )}
        {mention.phase === "sent" && (
          <Button size="sm" variant="ghost" onClick={mention.stopWaiting}>
            Don't wait
          </Button>
        )}
        <Button
          size="sm"
          loading={waiting}
          disabled={why !== null || blocked || mention.blocked}
          aria-keyshortcuts="Enter"
          onClick={() => void submit()}
        >
          Send
        </Button>
      </div>
      <OutcomeNote
        outcome={mention.unsure ?? outcome}
        state={state}
        onReload={onReload}
        onArrived={() => {
          if (mention.unsure) return mention.arrived();
          write((now) => retired(now, outcome?.draft));
          sending.arrived();
        }}
        onLost={mention.unsure ? mention.lost : sending.lost}
      />
    </div>
  );
}

/** How many came after the last one that was read. The log rolls, so its length says nothing. */
export function unreadAfter(items: readonly { key: string }[], read: string | undefined): number {
  const at = items.findLastIndex((i) => i.key === read);
  return items.length - 1 - at;
}

type Filter = "all" | "handoff" | "you";
const NEAR = 60;

function Stream({
  hidden,
  items,
  streaming,
  missed,
  trimmed,
  connection,
  onOpenFile,
  onReload,
  children,
}: {
  hidden: boolean;
  items: readonly StreamItem[];
  streaming: boolean;
  missed: number;
  trimmed: boolean;
  connection: Props["connection"];
  onOpenFile: (path: string) => void;
  onReload: () => void;
  children: ReactNode;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [read, setRead] = useState(items.at(-1)?.key);
  const log = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const shown = filter === "all" ? items : items.filter((i) => i.group === filter);
  const last = shown[shown.length - 1];
  const unread = unreadAfter(shown, read);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a longer last message is news as well
  useLayoutEffect(() => {
    const el = log.current;
    if (!el || !following.current) return;
    el.scrollTop = el.scrollHeight;
    setRead(last?.key);
  }, [last?.key, last?.text, hidden]);
  const { tone, text } = CONNECTION[connection];
  const toEnd = () => {
    following.current = true;
    setRead(last?.key);
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  };
  return (
    <aside className="sf-rc__stream" aria-label="Stream" hidden={hidden}>
      <header>
        <h3>Stream</h3>
        <span role="status">
          <Status tone={tone}>{text}</Status>
        </span>
        {(connection === "offline" || connection === "reconnecting") && (
          <Button size="sm" variant="secondary" onClick={onReload}>
            Reconnect
          </Button>
        )}
      </header>
      <SegmentedControl<Filter>
        size="sm"
        fullWidth
        aria-label="Show"
        value={filter}
        onChange={(f) => {
          following.current = true;
          setFilter(f);
        }}
        options={[
          { value: "all", label: "All" },
          { value: "handoff", label: "Handoffs" },
          { value: "you", label: "With you" },
        ]}
      />
      {missed > 0 && (
        <p className="sf-fx-note sf-s" data-s="stale">
          <Icon name="warn" /> {plural(missed, "live event")} didn't arrive.
          <Button size="sm" variant="secondary" onClick={onReload}>
            Resynchronize
          </Button>
        </p>
      )}
      <div
        ref={log}
        className="sf-rc__log"
        role="log"
        aria-label="Messages"
        aria-busy={streaming}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region needs the keyboard
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR;
          if (following.current) setRead(last?.key);
        }}
      >
        {trimmed && <p className="sf-muted">Earlier lines are in the recorded transcript.</p>}
        {shown.length === 0 && <p className="sf-muted">No messages yet.</p>}
        {shown.map((i) => (
          <article key={i.key} data-from={i.from} data-kind={i.kind}>
            <p className="sf-tw__text">{i.text}</p>
            {i.path !== undefined && (
              <button
                type="button"
                className="sf-link"
                onClick={() => i.path !== undefined && onOpenFile(i.path)}
              >
                Open its diff
              </button>
            )}
            <footer className="sf-muted">
              {i.who} · {clock(i.at)}
              {i.note && ` · ${i.note}`}
            </footer>
          </article>
        ))}
      </div>
      {unread > 0 && (
        <Button size="sm" variant="secondary" icon={<Icon name="down" size={14} />} onClick={toEnd}>
          {plural(unread, "new message")}
        </Button>
      )}
      {children}
    </aside>
  );
}

/* ------------------------------------------------------------------ the canvas */

const edgePath = (a: Rect, b: Rect): string => {
  if (a.y === b.y && b.x > a.x) {
    const y = a.y + a.h / 2;
    return `M${a.x + a.w} ${y}H${b.x - 4}`;
  }
  const [x1, y1, x2, y2] = [a.x + a.w / 2, a.y + a.h, b.x + b.w / 2, b.y - 4];
  const mid = (y1 + y2) / 2;
  return `M${x1} ${y1}C${x1} ${mid} ${x2} ${mid} ${x2} ${y2}`;
};

const place = (r: Rect): React.CSSProperties => ({
  left: r.x,
  top: r.y,
  width: r.w,
  height: r.h,
});

const isolationText = (n: CrewNode): string =>
  n.started?.kind !== "agent" && n.started?.isolation === undefined
    ? ""
    : n.started.isolation === undefined
      ? "Isolation unknown"
      : n.started.isolation === "direct"
        ? "Direct: not isolated"
        : `Isolated: ${n.started.isolation.replaceAll("_", " ")}`;

const BRANCH_TONE: Record<string, Tone> = {
  running: "running",
  candidate: "running",
  succeeded: "pass",
  kept: "pass",
  failed: "fail",
  disqualified: "fail",
};

const scoreText = (b: Fanned | undefined): string =>
  !b?.score
    ? "No score"
    : `${b.score.metric} ${b.score.value}${b.score.unit ?? ""}${
        b.score.plusMinus === undefined ? ", uncertainty unknown" : ` ±${b.score.plusMinus}`
      }`;

const branchName = (r: BranchRow): string =>
  [
    r.branch,
    r.iteration !== undefined && `iteration ${r.iteration}`,
    r.attempt === undefined ? "attempt not reported" : `attempt ${r.attempt}`,
  ]
    .filter(Boolean)
    .join(" · ");

const branchFacts = (r: BranchRow): string =>
  [
    r.worker ?? "worker not reported",
    r.result && scoreText(r.result),
    r.result && `${r.result.gates.passed} of ${r.result.gates.total} gates`,
    r.result?.failedGate &&
      `${r.result.failedGate.name}${r.result.failedGate.detail ? `: ${r.result.failedGate.detail}` : ""}`,
  ]
    .filter(Boolean)
    .join(" · ");

const nodeName = (n: CrewNode): string =>
  `${n.stageId}${n.stage && n.stage.attempt > 1 ? `, attempt ${n.stage.attempt}` : ""}`;

const HOW = { order: "follows", retry: "retries", iteration: "repeats" } as const;
/** What came before a node, in the words of what was recorded. */
export const comesAfter = (n: CrewNode, byId: ReadonlyMap<string, CrewNode>): string => {
  const names = n.after.flatMap((a) => {
    const before = byId.get(a.id);
    return before ? [nodeName(before)] : [];
  });
  return names.length > 0 ? `${HOW[n.after[0]?.how ?? "order"]} ${names.join(", ")}` : "";
};

const laneY = (i: number) => HEAD + i * LANE + LANE / 2;
const columnX = (i: number) => GUTTER + i * MOMENT + MOMENT / 2;
/** Keeps a frame's labels at the left edge while the frame runs out of view beside them. */
const pinned = (f: Rect, width: number) =>
  `clamp(0px, calc(var(--sf-cam) - ${f.x}px), ${Math.max(f.w - width, 0)}px)`;

function Diamond({
  id,
  approval,
  detail,
  stale,
  open,
  onFocus,
  onToggle,
}: {
  id: string;
  approval: ApprovalView;
  detail: RunDetailResponse;
  stale: boolean;
  open: boolean;
  onFocus?: () => void;
  onToggle: (approvalId: string) => void;
}) {
  const locked = isLocked(approval, detail, stale);
  const status = approval.status.replaceAll("_", " ");
  return (
    <>
      <button
        type="button"
        id={id}
        className="sf-rc__diamond"
        data-locked={locked || undefined}
        data-status={approval.status}
        aria-expanded={open}
        aria-label={`${approval.policy}, ${locked ? `locked, ${lockText(approval, detail)}` : status}`}
        onFocus={onFocus}
        onClick={() => onToggle(approval.approvalId)}
      >
        <Icon name={locked ? "lock" : approval.status === "satisfied" ? "check" : "clock"} />
      </button>
      <span className="sf-rc__caption">{locked ? "Locked" : status}</span>
    </>
  );
}

/** The three frames. Panning and zooming only move them, so they are not drawn again for it. */
const Scene = memo(function Scene({
  id,
  detail,
  world,
  nodes,
  byId,
  rows,
  spawned,
  events,
  lanes,
  active,
  inspected,
  reviewing,
  stale,
  onShow,
  onInspect,
  onReviewing,
}: {
  id: string;
  detail: RunDetailResponse;
  world: Record<FrameId, Rect>;
  nodes: readonly CrewNode[];
  byId: ReadonlyMap<string, CrewNode>;
  rows: readonly BranchRow[];
  spawned: readonly Child[];
  events: readonly Moment[];
  lanes: readonly ActorLane[];
  active: string | undefined;
  inspected: string | null;
  reviewing: string | null;
  stale: boolean;
  onShow: (r: Rect) => void;
  onInspect: (id: string) => void;
  onReviewing: (approvalId: string) => void;
}) {
  const { run } = detail;
  const reviewers = lanes.length;
  const places = new Map(lanes.map((l, i) => [l.id, i]));
  const lane = (key: string) => places.get(key) ?? -1;
  const now = Date.parse(run.completedAt ?? run.updatedAt);
  let from = now;
  let until = now;
  for (const r of rows) {
    if (r.from !== undefined) from = Math.min(from, r.from);
    if (r.to !== undefined) until = Math.max(until, r.to);
  }
  const span = until - from || 1;
  return (
    <>
      <div className="sf-rc__area" style={place(world.crew)}>
        <h3>
          Crew <span className="sf-muted">Arrows show the workflow's order</span>
        </h3>
        <svg width={world.crew.w} height={world.crew.h} aria-hidden="true">
          <defs>
            {["edge", "active"].map((m) => (
              <marker
                key={m}
                id={`${id}-${m}`}
                viewBox="0 0 8 8"
                refX="6"
                refY="4"
                markerWidth="7"
                markerHeight="7"
                orient="auto"
              >
                <path d="M0 0L8 4L0 8z" data-active={m === "active" || undefined} />
              </marker>
            ))}
          </defs>
          {nodes.flatMap((n) =>
            n.after.map((a) => {
              const p = byId.get(a.id);
              const on = n.state === "running" || undefined;
              return p ? (
                <path
                  key={`${a.id}>${n.id}`}
                  className="sf-rc__edge"
                  data-active={on}
                  data-how={a.how}
                  d={edgePath(p, n)}
                  markerEnd={`url(#${id}-${on ? "active" : "edge"})`}
                />
              ) : null;
            }),
          )}
        </svg>
        {nodes.map((n) => (
          <button
            key={n.id}
            type="button"
            className="sf-rc__node"
            data-active={n.id === active || undefined}
            data-isolation={
              !n.started?.isolation
                ? undefined
                : n.started.isolation === "direct"
                  ? "direct"
                  : "confirmed"
            }
            aria-expanded={inspected === n.id}
            aria-describedby={n.after.length > 0 ? `${id}-after-${n.id}` : undefined}
            style={place(n)}
            onFocus={() => onShow({ ...n, y: n.y + world.crew.y })}
            onClick={() => onInspect(n.id)}
          >
            <strong>{nodeName(n)}</strong>
            <Status tone={railTone(n.state)}>{n.state}</Status>
            <span>
              {n.started?.kind === "agent"
                ? (n.started.profile ?? n.started.harness ?? "Agent not reported")
                : n.kind?.replaceAll("_", " ")}
            </span>
            {n.started?.model && <span className="sf-muted">{n.started.model}</span>}
            {n.started && <small>{isolationText(n)}</small>}
            {n.after.length > 0 && (
              <span id={`${id}-after-${n.id}`} hidden>
                {comesAfter(n, byId)}
              </span>
            )}
          </button>
        ))}
      </div>

      <div className="sf-rc__area" style={place(world.branches)}>
        <h3>Branches</h3>
        {rows.length + spawned.length === 0 && (
          <p className="sf-muted">This run has no branches or child runs.</p>
        )}
        {rows.map((r, i) => (
          <div key={r.key} className="sf-rc__track" style={{ top: HEAD + i * TRACK }}>
            <span
              className="sf-rc__pin"
              style={{ width: 150, left: pinned(world.branches, 150) }}
              title={branchName(r)}
            >
              {branchName(r)}
            </span>
            <div className="sf-rc__time">
              {r.from === undefined ? (
                <em>Time not recorded</em>
              ) : (
                <i
                  data-state={BRANCH_TONE[r.state] ?? "neutral"}
                  style={{
                    left: `${((r.from - from) / span) * 100}%`,
                    width: `${(((r.to ?? now) - r.from) / span) * 100}%`,
                  }}
                />
              )}
            </div>
            <span className="sf-rc__result" title={branchFacts(r)}>
              <Status tone={BRANCH_TONE[r.state] ?? "neutral"}>{r.state}</Status>
              <span>{branchFacts(r)}</span>
            </span>
          </div>
        ))}
        {spawned.map((c, i) => (
          <div
            key={c.runId}
            className="sf-rc__track"
            style={{ top: HEAD + (rows.length + i) * TRACK }}
          >
            <span
              className="sf-rc__pin"
              style={{ width: 150, left: pinned(world.branches, 150) }}
              title={c.title}
            >
              {c.title}
            </span>
            <span className="sf-rc__result" data-wide="">
              <Badge tone="neutral">Child run</Badge>
              <span>
                {c.runId}
                {c.dependsOn.length > 0 && ` · after ${c.dependsOn.join(", ")}`}
              </span>
            </span>
          </div>
        ))}
      </div>

      <div className="sf-rc__area" style={place(world.handoffs)}>
        <h3>Handoffs</h3>
        {[...lanes.map((l) => ({ id: l.id, label: l.label })), { id: "", label: "Reviewers" }].map(
          (l, i) => (
            <div
              key={l.id || "reviewers"}
              className="sf-rc__lane"
              style={{ top: HEAD + i * LANE, height: LANE }}
            >
              <span
                className="sf-rc__pin"
                style={{ width: GUTTER, left: pinned(world.handoffs, GUTTER) }}
                title={l.label}
              >
                {l.label}
              </span>
            </div>
          ),
        )}
        <svg width={world.handoffs.w} height={world.handoffs.h} aria-hidden="true">
          {events.map((m, i) => {
            if (m.kind !== "transfer") return null;
            const [a, b] = [lane(m.transfer.from), lane(m.transfer.to)];
            if (a < 0 || b < 0 || a === b) return null;
            const end = laneY(b) + (b > a ? -6 : 6);
            return (
              <path
                key={m.key}
                className="sf-rc__edge"
                d={`M${columnX(i)} ${laneY(a)}V${end}`}
                markerEnd={`url(#${id}-edge)`}
              />
            );
          })}
        </svg>
        {events.map((m, i) => {
          if (m.kind === "approval") {
            const at = { x: columnX(i) - 22, y: laneY(reviewers) - 28, w: 44, h: 44 };
            return (
              <div key={m.key} className="sf-rc__decision" style={{ left: at.x, top: at.y }}>
                <Diamond
                  id={`${id}-${m.approval.approvalId}`}
                  approval={m.approval}
                  detail={detail}
                  stale={stale}
                  open={reviewing === m.approval.approvalId}
                  onFocus={() => onShow({ ...at, y: at.y + world.handoffs.y })}
                  onToggle={onReviewing}
                />
              </div>
            );
          }
          const [a, b] = [lane(m.transfer.from), lane(m.transfer.to)];
          const known = a >= 0 && b >= 0;
          return (
            <p
              key={m.key}
              className="sf-rc__artifact"
              data-restricted={m.transfer.input?.classification === "restricted" || undefined}
              style={{
                left: columnX(i) + 8,
                top: known ? (laneY(a) + laneY(b)) / 2 - 16 : HEAD - 30,
                width: MOMENT - 16,
              }}
            >
              {transferLabel(m.transfer)}
              <span>{known ? clock(m.at) : "Unknown participant"}</span>
            </p>
          );
        })}
      </div>
    </>
  );
});

const STREAM_ROOM = 344;

export function RunCanvas(props: Props) {
  const { state, detail, lanes, transfers, messages, connection } = props;
  const { onReview, onOpenFile, onReload } = props;
  const { run } = detail;
  const id = useId();
  const guard = useContext(ShellGuardContext);
  const stale = guard.stale || state.stale;
  const stacked = useMedia("(max-width: 900px)");
  const phone = useMedia("(max-width: 640px)");
  const compact = useMedia("(max-width: 1180px)");
  const openThread = useTabLink("thread");
  const [frame, setFrame] = useState<FrameId>("crew");
  const [layout, setLayout] = useState<"map" | "list">("map");
  const [stream, setStream] = useState(true);
  const [view, setView] = useState<View>({ w: 1128, h: 806 });
  /** Set once a person has moved the camera. Until then it follows the frame and the active node. */
  const [moved, setMoved] = useState<Camera | null>(null);
  const [inspected, setInspected] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const viewport = useRef<HTMLElement>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const [fold] = useState(sessionFolder);

  const nodes = useMemo(() => crewNodes(detail), [detail]);
  const rows = useMemo(() => branchRows(detail), [detail]);
  const children = useMemo(() => childrenOf(detail), [detail]);
  const events = useMemo(() => moments(detail, transfers), [detail, transfers]);
  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const labels = useMemo(() => new Map(lanes.map((l) => [l.id, l.label])), [lanes]);
  // Other runs speak here only through a participant the owner has confirmed
  const session = useMemo(
    () => fold(messages, [...new Set([run.id, ...lanes.map((l) => l.runId)])]),
    [fold, messages, run.id, lanes],
  );
  const items = useMemo(
    () => streamItems(conversation(detail, session.lines), transfers, lanes, session, run.id),
    [detail, session, transfers, lanes, run.id],
  );

  const [tracks, columns] = [rows.length + children.length, events.length];
  const world = useMemo(
    () =>
      frames({
        nodes: nodes.length,
        tracks,
        lanes: lanes.length + 1,
        moments: columns,
      }),
    [nodes.length, tracks, lanes.length, columns],
  );
  const reserved = stream && !stacked ? STREAM_ROOM : 0;
  const active = nodes.find((n) => n.state === "running" || n.state === "waiting");
  const auto = fitCamera(world[frame], view, reserved, frame === "crew" ? active : undefined);
  const camera = moved ?? auto;
  const latest = useRef(camera);
  const seen = useRef({ view, reserved });
  useLayoutEffect(() => {
    latest.current = camera;
    seen.current = { view, reserved };
  });
  const moveTo = useCallback((next: Camera) => {
    latest.current = next;
    setMoved(next);
  }, []);
  const show = useCallback(
    (r: Rect) => {
      const next = reveal(latest.current, r, seen.current.view, seen.current.reserved);
      if (next !== latest.current) moveTo(next);
    },
    [moveTo],
  );
  const inspect = useCallback(
    (key: string) => setInspected((was) => (was === key ? null : key)),
    [],
  );
  const toggleReview = useCallback(
    (key: string) => setReviewing((was) => (was === key ? null : key)),
    [],
  );
  const release = useCallback(() => {
    const el = viewport.current;
    for (const pointer of pointers.current.keys())
      if (el?.hasPointerCapture(pointer)) el.releasePointerCapture(pointer);
    pointers.current.clear();
  }, []);

  const drawn = layout === "map" && nodes.length > 0;
  useEffect(() => {
    const el = viewport.current;
    // The viewport comes and goes with the layout
    if (!drawn || !el) return;
    const size = new ResizeObserver(() => {
      // Hidden, it has no size, and what it had is still the best guess
      if (el.clientWidth > 0) setView({ w: el.clientWidth, h: el.clientHeight });
    });
    size.observe(el);
    // React listens to wheel passively, so it can't keep a pinch from zooming the whole page
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const box = el.getBoundingClientRect();
      const next = zoomAt(
        latest.current,
        e.clientX - box.left,
        e.clientY - box.top,
        Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.005)),
      );
      moveTo(next);
    };
    el.addEventListener("wheel", wheel, { passive: false });
    // A drag must not go on where the pointer can no longer be seen to end it
    window.addEventListener("blur", release);
    return () => {
      size.disconnect();
      el.removeEventListener("wheel", wheel);
      window.removeEventListener("blur", release);
      release();
    };
  }, [drawn, moveTo, release]);

  const onPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0 || (e.target as Element).closest("button, a, [data-solid]")) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const from = pointers.current.get(e.pointerId);
    if (!from) return;
    const other = [...pointers.current].find(([p]) => p !== e.pointerId)?.[1];
    const to = { x: e.clientX, y: e.clientY };
    pointers.current.set(e.pointerId, to);
    const share = other ? 2 : 1;
    let next = {
      ...latest.current,
      x: latest.current.x + (to.x - from.x) / share,
      y: latest.current.y + (to.y - from.y) / share,
    };
    if (other) {
      const box = e.currentTarget.getBoundingClientRect();
      const apart = (p: { x: number; y: number }) => Math.hypot(p.x - other.x, p.y - other.y);
      next = zoomAt(
        next,
        (to.x + other.x) / 2 - box.left,
        (to.y + other.y) / 2 - box.top,
        apart(to) / Math.max(apart(from), 1),
      );
    }
    moveTo(next);
  };
  const zoom = (factor: number) =>
    moveTo(zoomAt(camera, (view.w - reserved) / 2, view.h / 2, factor));

  const node = nodes.find((n) => n.id === inspected);
  const approval = detail.approvals?.find((a) => a.approvalId === reviewing);
  const diamondId = (a: ApprovalView) => `${id}-${a.approvalId}`;
  const closeReview = () => {
    setReviewing(null);
    if (approval) document.getElementById(diamondId(approval))?.focus();
  };
  const offline = connection === "offline" || connection === "reconnecting";
  const hold =
    offline || connection === "connecting"
      ? "Not connected, so nothing can be sent."
      : connection === "ended"
        ? "The session has ended."
        : null;

  const reviewAt = events.findIndex(
    (m) => m.kind === "approval" && m.approval.approvalId === reviewing,
  );
  const anchor = {
    x: camera.x + (world.handoffs.x + columnX(reviewAt)) * camera.k,
    y: camera.y + (world.handoffs.y + laneY(lanes.length)) * camera.k,
  };
  const below = anchor.y < view.h / 2;
  const gap = Math.max((below ? anchor.y : view.h - anchor.y) + 30, EDGE);
  const reviewStyle =
    phone || layout === "list"
      ? undefined
      : {
          left: clampTo(anchor.x - 160, EDGE, Math.max(view.w - reserved - 320 - EDGE, EDGE)),
          ...(below ? { top: gap } : { bottom: gap }),
          maxHeight: view.h - gap - EDGE,
        };
  const review = approval && (
    <ReviewPanel
      key={approval.approvalId}
      approval={approval}
      detail={detail}
      stale={stale}
      style={reviewStyle}
      onReview={onReview}
      onReload={onReload}
      onClose={closeReview}
    />
  );
  return (
    <div className="sf-rc" data-stale={stale || undefined} aria-busy={state.loading}>
      {state.error !== null && <LoadError text={state.error} onReload={onReload} />}
      {state.stale && !guard.stale && <StaleNote onReload={onReload} />}
      <div className="sf-rc__bar">
        {/* biome-ignore lint/a11y/useSemanticElements: a group of buttons is not a fieldset */}
        <div role="group" aria-label="Frame" className="sf-fx-row">
          {FRAMES.map((f) => (
            <Button
              key={f.id}
              size="sm"
              variant={f.id === frame ? "primary" : "secondary"}
              aria-pressed={f.id === frame}
              onClick={() => {
                setFrame(f.id);
                setMoved(null);
              }}
            >
              {f.label}
            </Button>
          ))}
        </div>
        <SegmentedControl
          size="sm"
          aria-label="Layout"
          value={layout}
          onChange={setLayout}
          options={[
            { value: "map", label: "Map" },
            { value: "list", label: "List" },
          ]}
        />
        {layout === "map" && (
          // biome-ignore lint/a11y/useSemanticElements: as above
          <div role="group" aria-label="Zoom" className="sf-fx-row">
            <IconButton
              size="sm"
              label="Zoom out"
              icon={<Icon name="dash" />}
              disabled={camera.k <= MIN_ZOOM}
              onClick={() => zoom(0.8)}
            />
            <output aria-label="Zoom level">{Math.round(camera.k * 100)}%</output>
            <IconButton
              size="sm"
              label="Zoom in"
              icon={<Icon name="plus" />}
              disabled={camera.k >= MAX_ZOOM}
              onClick={() => zoom(1.25)}
            />
            <Button size="sm" variant="secondary" onClick={() => moveTo(auto)}>
              Fit
            </Button>
            <Tooltip content="Keep the active step in view as the run moves on">
              <Button
                size="sm"
                variant="secondary"
                aria-pressed={moved === null}
                onClick={() => setMoved(null)}
              >
                {moved === null ? "Following" : "Follow"}
              </Button>
            </Tooltip>
          </div>
        )}
        {!stacked && (
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={stream}
            onClick={() => {
              // The stream covers part of the frame, so bring the active node back beside it
              if (!stream && compact) setMoved(null);
              setStream(!stream);
            }}
          >
            {stream ? "Hide stream" : "Show stream"}
          </Button>
        )}
        <Status tone={semanticOfRun(run.status)}>{RUN_STATE_LABEL[run.status]}</Status>
      </div>
      <div className="sf-rc__frame" data-layout={layout}>
        {nodes.length === 0 ? (
          <div className="sf-rc__empty">
            {state.loading ? (
              <>
                <Skeleton height={130} width={204} />
                <span className="sf-sr" role="status">
                  Loading the run
                </span>
              </>
            ) : (
              <>
                <p>
                  <strong>No stages yet.</strong> The run is{" "}
                  {RUN_STATE_LABEL[run.status].toLowerCase()}.{run.detail && ` ${run.detail}`}
                </p>
                {openThread && (
                  <Button size="sm" variant="secondary" onClick={openThread}>
                    Back to Thread
                  </Button>
                )}
              </>
            )}
          </div>
        ) : layout === "list" ? (
          <div className="sf-rc__list">
            <h3>Crew</h3>
            <ol>
              {nodes.map((n) => (
                <li key={n.id}>
                  <button
                    type="button"
                    className="sf-link"
                    aria-expanded={inspected === n.id}
                    onClick={() => inspect(n.id)}
                  >
                    {nodeName(n)}
                  </button>
                  <Status tone={railTone(n.state)}>{n.state}</Status>
                  <span className="sf-muted">
                    {[isolationText(n), comesAfter(n, byId)].filter(Boolean).join(" · ")}
                  </span>
                </li>
              ))}
            </ol>
            <h3>Branches</h3>
            {rows.length + children.length === 0 && (
              <p className="sf-muted">This run has no branches or child runs.</p>
            )}
            <ol>
              {rows.map((r) => (
                <li key={r.key}>
                  <strong>{branchName(r)}</strong>
                  <Status tone={BRANCH_TONE[r.state] ?? "neutral"}>{r.state}</Status>
                  <span className="sf-muted">{branchFacts(r)}</span>
                </li>
              ))}
              {children.map((c) => (
                <li key={c.runId}>
                  <strong>{c.title}</strong>
                  <span className="sf-muted">
                    Child run {c.runId}
                    {c.dependsOn.length > 0 && ` · after ${c.dependsOn.join(", ")}`}
                  </span>
                </li>
              ))}
            </ol>
            <h3>Handoffs</h3>
            {events.length === 0 && <p className="sf-muted">Nothing was handed over yet.</p>}
            <ol>
              {events.map((m) =>
                m.kind === "approval" ? (
                  <li key={m.key} className="sf-rc__decision">
                    <Diamond
                      id={`${id}-${m.approval.approvalId}`}
                      approval={m.approval}
                      detail={detail}
                      stale={stale}
                      open={reviewing === m.approval.approvalId}
                      onToggle={toggleReview}
                    />
                    <strong>{m.approval.policy}</strong>
                  </li>
                ) : (
                  <li key={m.key}>
                    <strong>{transferLabel(m.transfer)}</strong>
                    <span className="sf-muted">
                      {labels.get(m.transfer.from) ?? "Unknown participant"} to{" "}
                      {labels.get(m.transfer.to) ?? "unknown participant"} · {clock(m.at)}
                    </span>
                  </li>
                ),
              )}
            </ol>
          </div>
        ) : (
          <div className="sf-rc__stage">
            <section
              ref={viewport}
              className="sf-rc__viewport"
              aria-label="Run canvas"
              aria-describedby={`${id}-help`}
              aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown + - 0"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: the keyboard pans and zooms it
              tabIndex={0}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={(e) => pointers.current.delete(e.pointerId)}
              onPointerCancel={release}
              onLostPointerCapture={(e) => pointers.current.delete(e.pointerId)}
              onBlur={release}
              onKeyDown={(e) => {
                if (e.key === "Escape") release();
                if (e.target !== e.currentTarget) return;
                const next = cameraKey(pressOf(e), camera, view);
                if (!next) return;
                e.preventDefault();
                if (next === "fit") moveTo(auto);
                else moveTo(next);
              }}
            >
              <p id={`${id}-help`} className="sf-sr">
                Arrow keys pan, plus and minus zoom, 0 fits the frame. The list layout has the same
                actions.
              </p>
              <div
                className="sf-rc__world"
                style={
                  {
                    transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.k})`,
                    "--sf-cam": `${-camera.x / camera.k}px`,
                  } as React.CSSProperties
                }
              >
                <Scene
                  id={id}
                  detail={detail}
                  world={world}
                  nodes={nodes}
                  byId={byId}
                  rows={rows}
                  spawned={children}
                  events={events}
                  lanes={lanes}
                  active={active?.id}
                  inspected={inspected}
                  reviewing={reviewing}
                  stale={stale}
                  onShow={show}
                  onInspect={inspect}
                  onReviewing={toggleReview}
                />
              </div>
              <svg
                className="sf-rc__minimap"
                viewBox={`0 0 ${Math.max(...FRAMES.map((f) => world[f.id].w))} ${world.handoffs.y + world.handoffs.h}`}
                aria-hidden="true"
              >
                {FRAMES.map(({ id: f }) => (
                  <rect
                    key={f}
                    data-on={f === frame || undefined}
                    x={world[f].x}
                    y={world[f].y}
                    width={world[f].w}
                    height={world[f].h}
                  />
                ))}
                <rect
                  data-view=""
                  x={-camera.x / camera.k}
                  y={-camera.y / camera.k}
                  width={(view.w - reserved) / camera.k}
                  height={view.h / camera.k}
                />
              </svg>
            </section>
            {review}
          </div>
        )}
        {!drawn && review}
        {node && (
          <Inspector
            node={node}
            detail={detail}
            lanes={lanes}
            session={session}
            stale={stale}
            onOpenFile={onOpenFile}
            onClose={() => setInspected(null)}
          />
        )}
        <Stream
          hidden={!stream && !stacked}
          items={items}
          streaming={session.streaming}
          missed={session.missed}
          trimmed={session.lines.length >= SESSION_LINES}
          connection={connection}
          onOpenFile={onOpenFile}
          onReload={onReload}
        >
          <Messenger
            key={run.id}
            state={state}
            detail={detail}
            lanes={lanes}
            hold={hold}
            onAct={props.onAct}
            onMention={props.onMention}
            onReload={onReload}
          />
        </Stream>
      </div>
    </div>
  );
}
