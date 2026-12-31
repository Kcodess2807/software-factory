// SPDX-License-Identifier: Apache-2.0
/**
 * One run as a conversation: where it runs, what was attached, what the agent said and asked, the
 * composer that steers it, and beside it the plan and how full the agent's context is.
 *
 * It renders what its props say and reports what a person asked for. It never fetches, never
 * guesses a missing fact, and offers an action only when the owner passed the callback for it.
 * Everything a person types survives a refusal, a refresh and a stale view.
 */
import {
  type ApprovalView,
  type ArtifactView,
  isRepositoryRelativePath,
  type PlanComment,
  type QuestionView,
  type RunActionRequest,
  type RunDetailResponse,
  type RunId,
  type SessionEvent,
  type Sha256,
  type StageInstance,
} from "@agentrail/contracts";
import {
  createContext,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { refusalMessage } from "../../data/actions.ts";
import { clock, minutes, plural } from "../../lib/format.ts";
import { safeHref } from "../../model/links.ts";
import {
  addSessionEvent,
  emptySessionLog,
  GUIDANCE_MAX,
  guidanceProblem,
  SESSION_LINES,
  type SessionLine,
  type SessionLog,
} from "../../model/session.ts";
import { RUN_STATE_LABEL, semanticOfRun } from "../../model/states.ts";
import { Button } from "../ui/button.tsx";
import { Card, CardContent, CardHeader } from "../ui/card.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Kbd } from "../ui/kbd.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { TextArea } from "../ui/text-area.tsx";
import { TextField } from "../ui/text-field.tsx";
import type { Act, Choice, Mode, Scope, ViewState } from "./FactoryShell.tsx";

export type Source = {
  service: "Sentry" | "Linear" | "GitHub";
  url: string;
  title: string | null;
  status: "resolving" | "ready" | "denied" | "failed";
};
/** `plannedMs` and `intervals` count milliseconds from the run's start, on one axis. */
export type Step = {
  id: string;
  label: string;
  stage: StageInstance | null;
  locked: string | null;
  plannedMs: [number, number] | null;
  intervals: { start: number; end: number | null; kind: "active" | "blocked" }[];
};
export type ContextMeter = {
  stage: StageInstance;
  used: number;
  capacity: number;
  buckets: Partial<Record<"system" | "tools" | "files" | "conversation" | "output", number>>;
};
export interface Props {
  state: ViewState;
  scope: Scope;
  detail: RunDetailResponse | null;
  messages: readonly SessionEvent[];
  choices: readonly Choice[];
  choice: Choice | null;
  sources: readonly Source[];
  plan: ArtifactView | null;
  steps: readonly Step[];
  context: ContextMeter | null;
  onChoice: (choice: Choice) => void;
  /** The whole ordered list of links that should be attached. */
  onSources?: (urls: string[]) => void;
  onSavePlan?: (id: RunId, original: Sha256, steps: Step[], comments: PlanComment[]) => void;
  onReview: (approvalId: string) => void;
  onNewTask: (choice: Choice | null, sources: readonly Source[]) => void;
  onAsk?: (text: string) => void;
  canGuide: boolean;
  canAnswer: boolean;
  onAct: Act;
  onReload: () => void;
}

/* ------------------------------------------------------------------ shared by the factory views */

/** What the shell knows that no view under it can: whether anything may be written, and why not. */
export type ShellGuard = { stale: boolean; reason: string | null };
export const ShellGuardContext = createContext<ShellGuard>({ stale: false, reason: null });

export const STALE_TEXT = "This view is out of date. Reload to act on the current version.";

/** Why nothing may be sent right now. A failed refresh leaves old facts on screen, so it counts. */
export const holdReason = (
  guard: ShellGuard,
  state: ViewState,
  /** The error on screen is the answer to the last attempt, which may be tried again */
  refused = false,
): string | null =>
  guard.stale || state.stale
    ? STALE_TEXT
    : (guard.reason ??
      (state.loading
        ? "Refreshing. Sending is back in a moment."
        : state.error !== null && !refused
          ? "The last refresh failed, so this may be out of date. Reload before you send."
          : null));

/* Unsent work outlives the view it was typed in: it is kept by key above the views, for as long as
   the shell stands. A request that is still on its way writes its answer to the same place. */
export type Keep = {
  read: <T>(key: string, initial: T) => T;
  write: <T>(key: string, initial: T, change: (now: T) => T) => void;
  forget: (key: string) => void;
  subscribe: (changed: () => void) => () => void;
};
/** A kept value's key. The kind comes first, so no id from outside can name another kind. */
export const keyOf = (kind: string, ...parts: string[]): string => JSON.stringify([kind, ...parts]);

export function createKeep(): Keep {
  const kept = new Map<string, unknown>();
  const listeners = new Set<() => void>();
  const read = <T,>(key: string, initial: T): T => (kept.has(key) ? (kept.get(key) as T) : initial);
  return {
    read,
    write: (key, initial, change) => {
      const now = read(key, initial);
      const next = change(now);
      if (next === now) return;
      if (next === initial) kept.delete(key);
      else kept.set(key, next);
      for (const changed of listeners) changed();
    },
    forget: (key) => {
      if (!kept.delete(key)) return;
      for (const changed of listeners) changed();
    },
    subscribe: (changed) => {
      listeners.add(changed);
      return () => listeners.delete(changed);
    },
  };
}
const KeepContext = createContext<Keep | null>(null);

/** Keeps drafts for everything under it, or passes on the shell's keep when there is one. */
export function KeepDrafts({ keep, children }: { keep?: Keep; children: ReactNode }) {
  const shared = useContext(KeepContext);
  const [own] = useState(createKeep);
  return <KeepContext.Provider value={keep ?? shared ?? own}>{children}</KeepContext.Provider>;
}

/** State that is kept by key. `initial` has to be the same value every time. */
export function useKept<T>(key: string, initial: T): [T, (change: (now: T) => T) => void] {
  const shared = useContext(KeepContext);
  const [own] = useState(createKeep);
  const keep = shared ?? own;
  const read = () => keep.read(key, initial);
  const value = useSyncExternalStore(keep.subscribe, read, read);
  const write = useCallback(
    (change: (now: T) => T) => keep.write(key, initial, change),
    [keep, key, initial],
  );
  return [value, write];
}

export function useForget(): (key: string) => void {
  const shared = useContext(KeepContext);
  return useCallback((key: string) => shared?.forget(key), [shared]);
}

/** One stage attempt, everywhere: retries, loop iterations and branches never share a key. */
export const stageKey = (s: StageInstance): string =>
  [s.id, s.iteration ?? "", s.branch ?? "", s.attempt].join("|");

export const stageName = (s: StageInstance): string =>
  [
    s.id,
    s.iteration === undefined ? "" : `iteration ${s.iteration}`,
    s.branch === undefined ? "" : `branch ${s.branch}`,
    `attempt ${s.attempt}`,
  ]
    .filter(Boolean)
    .join(" · ");

export const shortHash = (hash: string): string => hash.replace(/^sha256:/, "").slice(0, 10);

type Started = Extract<RunDetailResponse["events"][number], { type: "stage.started" }>["payload"];

/**
 * The agent attempts that can be told something now, as the coordinator counts them: started, not
 * finished, and under a lease that was granted and not ended, disputed or taken over by a person.
 */
export function liveAttempts(
  detail: Pick<RunDetailResponse, "run" | "events" | "sandbox">,
): Started[] {
  if (detail.run.status !== "running") return [];
  const newest = new Map<string, Started>();
  const finished = new Set<string>();
  const leases = new Map<string, string>();
  const over = new Set<string>();
  for (const e of detail.events) {
    if (e.type === "stage.started") {
      if (e.payload.kind === "agent")
        newest.set(`${e.payload.stage.id}|${e.payload.stage.branch ?? ""}`, e.payload);
    } else if (e.type === "stage.completed") finished.add(stageKey(e.payload.stage));
    else if (e.type === "lease.granted") leases.set(stageKey(e.payload.stage), e.payload.leaseId);
    else if (e.type === "lease.expired" || e.type === "lease.released") over.add(e.payload.leaseId);
    else if (e.type === "lease.conflict_detected")
      for (const id of e.payload.leaseIds) over.add(id);
  }
  if (detail.sandbox?.control) over.add(detail.sandbox.control.leaseId);
  return [...newest.values()].flatMap((p) => {
    const leaseId = leases.get(stageKey(p.stage)) ?? p.leaseId;
    return leaseId === undefined || over.has(leaseId) || finished.has(stageKey(p.stage))
      ? []
      : [{ ...p, leaseId }];
  });
}

/** The stage a blocked run stands at, and its kind when the run says it. */
export function blockedAt(
  detail: Pick<RunDetailResponse, "run" | "events">,
): { stage: StageInstance; kind: string | undefined } | undefined {
  const last = detail.events.findLast((e) => e.type === "run.status_changed");
  if (last?.type !== "run.status_changed" || last.payload.to !== "blocked") return undefined;
  const { stage } = last.payload;
  return stage && { stage, kind: detail.run.stages.find((s) => s.id === stage.id)?.kind };
}

/** What each recorded attempt came to. A retry never speaks for the attempt before it. */
export function attemptStates(
  detail: Pick<RunDetailResponse, "run" | "events">,
): Map<string, string> {
  const states = new Map<string, string>();
  const newest = new Map<string, StageInstance>();
  for (const e of detail.events) {
    if (e.type === "stage.started") {
      states.set(stageKey(e.payload.stage), "running");
      newest.set(`${e.payload.stage.id}|${e.payload.stage.branch ?? ""}`, e.payload.stage);
    } else if (e.type === "stage.completed")
      states.set(
        stageKey(e.payload.stage),
        e.payload.outcome === "succeeded" ? "done" : e.payload.outcome,
      );
  }
  const rail = new Map(detail.run.stages.map((s) => [s.id, s]));
  const latest = new Set([...newest.values()].map(stageKey));
  for (const [key, state] of states)
    if (state === "running" && !latest.has(key)) states.set(key, "ended");
  for (const s of newest.values()) {
    const key = stageKey(s);
    const known = rail.get(s.id)?.state;
    if (states.get(key) === "running" && s.branch === undefined && known) states.set(key, known);
  }
  return states;
}

/** The newer version of anything this approval was opened for. */
export function replacedBinding(
  a: ApprovalView,
  detail: Pick<RunDetailResponse, "artifacts">,
): string | undefined {
  for (const b of a.bindsTo) {
    const newer = detail.artifacts?.find(
      (x) => x.name === b.name && x.hash === b.hash,
    )?.supersededBy;
    if (newer) return newer;
  }
  return undefined;
}

/** A decision on something that changed since is never offered, wherever the approval is shown. */
export const isLocked = (
  a: ApprovalView,
  detail: Pick<RunDetailResponse, "artifacts">,
  stale: boolean,
): boolean => stale || a.status === "invalidated" || replacedBinding(a, detail) !== undefined;

/** The live session as every view reads it: the same events, once each, in one order. */
export type Session = SessionLog & {
  events: readonly SessionEvent[];
  /** The file a line is about, by the line's key */
  paths: ReadonlyMap<string, string>;
  /** Whether a message is still arriving, so it isn't announced word by word */
  streaming: boolean;
};

/**
 * Folds the session stream. Only events of the given runs count, and they are matched by run,
 * attempt and lease, so a sequence number that restarts on a new lease is never mistaken for a
 * repeat. It keeps its place: a stream that only grew costs one step per new event, and any other
 * change starts over. What it returned before never changes.
 */
export function sessionFolder(): (
  messages: readonly SessionEvent[],
  runs: readonly RunId[],
) => Session {
  let seen: readonly SessionEvent[] = [];
  let from = "";
  let open = new Set<string>();
  const none = (): Session => ({
    ...emptySessionLog(),
    events: [],
    paths: new Map(),
    streaming: false,
  });
  let session = none();
  return (messages, runs) => {
    const grew =
      from === runs.join(" ") &&
      messages.length >= seen.length &&
      seen.every((e, i) => e === messages[i]);
    if (!grew) {
      session = none();
      open = new Set();
    }
    const fresh = messages.slice(grew ? seen.length : 0);
    seen = messages;
    from = runs.join(" ");
    if (fresh.length === 0) return session;
    let log: SessionLog = session;
    const events = [...session.events];
    const paths = new Map(session.paths);
    for (const e of fresh) {
      if (!runs.includes(e.runId)) continue;
      const leaseId = `${e.runId}|${stageKey(e.stage)}|${e.leaseId}`;
      if (e.seq <= (log.seen[leaseId] ?? Number.NEGATIVE_INFINITY)) continue;
      const { event } = e;
      // The end of a turn marks its open tools as cancelled in place, so give it lines of its own
      if (event.type === "turn.completed")
        log = { ...log, lines: log.lines.map((l) => ({ ...l })) };
      log = addSessionEvent(log, { ...e, leaseId });
      events.push(e);
      const message = `${leaseId}|${String(event.messageId)}`;
      if (event.type === "message.delta") open.add(message);
      else if (event.type === "message.completed") open.delete(message);
      else if (event.type === "turn.completed") {
        for (const m of open) if (m.startsWith(`${leaseId}|`)) open.delete(m);
      } else if (event.type === "file.changed" && isRepositoryRelativePath(event.path))
        paths.set(`${leaseId}:file:${e.seq}`, event.path);
    }
    session = { ...log, events, paths, streaming: open.size > 0 };
    return session;
  };
}

export type KeyPress = {
  key: string;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
};

export const isMac = (): boolean =>
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

/** Command on a Mac, Ctrl elsewhere, and never both. */
export const hasMod = (e: KeyPress, mac: boolean): boolean =>
  mac ? Boolean(e.metaKey) && !e.ctrlKey : Boolean(e.ctrlKey) && !e.metaKey;

const isPlain = (e: KeyPress): boolean =>
  !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && !e.repeat && !e.isComposing;

export const pressOf = (e: ReactKeyboardEvent): KeyPress => ({
  key: e.key,
  shiftKey: e.shiftKey,
  altKey: e.altKey,
  ctrlKey: e.ctrlKey,
  metaKey: e.metaKey,
  repeat: e.repeat,
  isComposing: e.nativeEvent.isComposing,
});

/** Where an arrow, Home or End takes the focus in a row of tabs. Focus only: Enter activates. */
export function tabTarget<T extends string>(
  ids: readonly T[],
  current: T,
  key: string,
): T | undefined {
  const at = ids.indexOf(current);
  if (key === "Home") return ids[0];
  if (key === "End") return ids[ids.length - 1];
  if (key === "ArrowRight") return ids[(at + 1) % ids.length];
  if (key === "ArrowLeft") return ids[(at - 1 + ids.length) % ids.length];
  return undefined;
}

export function useMedia(query: string): boolean {
  const subscribe = useCallback(
    (changed: () => void) => {
      const media = window.matchMedia(query);
      media.addEventListener("change", changed);
      return () => media.removeEventListener("change", changed);
    },
    [query],
  );
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => false,
  );
}

const ICONS = {
  check: "M3 8.5 6.5 12 13 4.5",
  close: "M4 4l8 8M12 4l-8 8",
  clock: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM8 5v3.2l2.2 1.3",
  dash: "M3.5 8h9",
  dot: "M8 6.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6Z",
  play: "M5.5 3.5v9l7-4.5z",
  plus: "M8 3v10M3 8h10",
  menu: "M2.5 4.5h11M2.5 8h11M2.5 11.5h11",
  search: "M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9ZM10.4 10.4l3.1 3.1",
  up: "M8 13V3.5M4 7l4-4 4 4",
  down: "M8 3v9.5M4 9l4 4 4-4",
  grip: "M6 4v.01M10 4v.01M6 8v.01M10 8v.01M6 12v.01M10 12v.01",
  lock: "M4 7.5h8v6H4zM5.5 7.5V5a2.5 2.5 0 0 1 5 0v2.5",
  edit: "M3 13l.7-3L10.5 3.2l2.3 2.3L6 12.3zM9.3 4.4l2.3 2.3",
  note: "M3 3.5h10v7H7.5L4.5 13v-2.5H3z",
  warn: "M8 2.5 14 13H2zM8 6.5v3M8 11.2v.01",
  thread: "M3 4h10M3 8h7M3 12h9",
  inbox: "M2.5 9.5 4 3.5h8l1.5 6v3h-11zM2.5 9.5H6l1 1.5h2l1-1.5h3.5",
  branch:
    "M5 5.5v5M5 5.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3ZM5 13.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3ZM11 6.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3ZM11 6.5c0 2.5-6 1.5-6 4",
  fleet: "M3 3h4v4H3zM9 3h4v4H9zM3 9h4v4H3zM9 9h4v4H9z",
  shield: "M8 2.5 13 4v4c0 3-2.2 4.7-5 5.7C5.2 12.7 3 11 3 8V4z",
  gear: "M8 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4ZM8 2.5V4M8 12v1.5M2.5 8H4M12 8h1.5M4.1 4.1l1.1 1.1M10.8 10.8l1.1 1.1M11.9 4.1l-1.1 1.1M5.2 10.8l-1.1 1.1",
} as const;
export type IconName = keyof typeof ICONS;

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg
      className="sf-fx-icon"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={name === "grip" ? 2 : 1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICONS[name]} />
    </svg>
  );
}

export type Tone = "pass" | "fail" | "waiting" | "blocked" | "stale" | "running" | "neutral";
const TONE_ICON: Record<Tone, IconName> = {
  pass: "check",
  fail: "close",
  waiting: "clock",
  blocked: "lock",
  stale: "warn",
  running: "play",
  neutral: "dash",
};

/** A state is always a word and an icon; the color only repeats it. */
export function Status({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className="sf-fx-status sf-s" data-s={tone}>
      <Icon name={TONE_ICON[tone]} size={12} />
      {children}
    </span>
  );
}

const RAIL_TONE: Record<string, Tone> = {
  done: "pass",
  running: "running",
  waiting: "waiting",
  pending: "neutral",
  skipped: "neutral",
  failed: "fail",
};
export const railTone = (state: string): Tone => RAIL_TONE[state] ?? "neutral";

type TabItem<T extends string> = { id: T; label: string; panel: string; unavailable?: string };

/** Tabs where the arrow keys move the focus and Enter or Space opens the focused one. */
function TabRow<T extends string>({
  label,
  tabs,
  value,
  onChange,
  idOf,
}: {
  label: string;
  tabs: readonly TabItem<T>[];
  value: T;
  onChange: (id: T) => void;
  idOf: (id: T) => string;
}) {
  const [focused, setFocused] = useState<T | null>(null);
  const ids = tabs.map((t) => t.id);
  return (
    <div className="sf-fx-tabs" role="tablist" aria-label={label}>
      {tabs.map((t) => (
        <button
          key={t.id}
          id={idOf(t.id)}
          type="button"
          role="tab"
          aria-selected={t.id === value}
          aria-controls={t.unavailable ? undefined : t.panel}
          aria-disabled={t.unavailable ? true : undefined}
          title={t.unavailable}
          tabIndex={t.id === (focused ?? value) ? 0 : -1}
          onFocus={() => setFocused(t.id)}
          onBlur={() => setFocused(null)}
          onClick={() => !t.unavailable && onChange(t.id)}
          onKeyDown={(e) => {
            const to = tabTarget(ids, t.id, e.key);
            if (to === undefined || e.altKey || e.ctrlKey || e.metaKey) return;
            e.preventDefault();
            document.getElementById(idOf(to))?.focus();
          }}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

export type WorkspaceTab = "thread" | "canvas" | "diff" | "gates" | "commit";
export const WORKSPACE_TABS: readonly { id: WorkspaceTab; label: string }[] = [
  { id: "thread", label: "Thread" },
  { id: "canvas", label: "Canvas" },
  { id: "diff", label: "Diff & Review" },
  { id: "gates", label: "Gates & Evals" },
  { id: "commit", label: "Commit & PR" },
];

const TabLinks = createContext<(tab: WorkspaceTab) => (() => void) | undefined>(() => undefined);

/** Opens a sibling tab of the run, or undefined where there is no such tab to open. */
export const useTabLink = (tab: WorkspaceTab) => useContext(TabLinks)(tab);

/** The run's five views in their fixed order. A view nobody supplied can't be opened. */
export function WorkspaceTabs({
  tab,
  panels,
  onTab,
}: {
  tab: WorkspaceTab;
  panels: Partial<Record<WorkspaceTab, ReactNode>>;
  onTab: (tab: WorkspaceTab) => void;
}) {
  const id = useId();
  const links = useCallback(
    (to: WorkspaceTab) => (panels[to] === undefined ? undefined : () => onTab(to)),
    [panels, onTab],
  );
  return (
    <KeepDrafts>
      <TabLinks.Provider value={links}>
        <TabRow
          label="Run views"
          value={tab}
          onChange={onTab}
          idOf={(t) => `${id}-tab-${t}`}
          tabs={WORKSPACE_TABS.map((t) => ({
            ...t,
            panel: `${id}-panel-${t.id}`,
            ...(panels[t.id] === undefined ? { unavailable: "Not available for this run" } : {}),
          }))}
        />
        {WORKSPACE_TABS.filter((t) => panels[t.id] !== undefined).map((t) => (
          <div
            key={t.id}
            id={`${id}-panel-${t.id}`}
            role="tabpanel"
            aria-labelledby={`${id}-tab-${t.id}`}
            hidden={t.id !== tab}
          >
            {/* Only the open view does work. Its drafts are kept while it is closed. */}
            {t.id === tab ? panels[t.id] : null}
          </div>
        ))}
      </TabLinks.Provider>
    </KeepDrafts>
  );
}

/* ------------------------------------------------------------------ attached links */

export type SourceRef = { service: Source["service"]; id: string; url: string; label: string };

/**
 * An issue or pull request link we can look up, read from the parsed host and path. The query, the
 * fragment and anything after the issue are dropped; credentials, ports and lookalike hosts refuse
 * the link.
 */
export function sourceRef(raw: string): SourceRef | undefined {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return undefined;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return undefined;
  const p = u.pathname.split("/").filter(Boolean);
  const name = /^[\w.-]+$/;
  if (u.hostname === "github.com") {
    const [owner = "", repo = "", kind = "", number = ""] = p;
    if (!name.test(owner) || !name.test(repo) || !/^\d+$/.test(number)) return undefined;
    if (kind !== "issues" && kind !== "pull") return undefined;
    const label = `${owner}/${repo}#${number}`;
    return {
      service: "GitHub",
      id: `github:${label.toLowerCase()}`,
      url: `https://github.com/${owner}/${repo}/${kind}/${number}`,
      label,
    };
  }
  if (u.hostname === "linear.app") {
    const [workspace = "", kind, key = ""] = p;
    if (!name.test(workspace) || kind !== "issue" || !/^[a-z][a-z0-9]*-\d+$/i.test(key))
      return undefined;
    const label = key.toUpperCase();
    return {
      service: "Linear",
      id: `linear:${workspace.toLowerCase()}/${label}`,
      url: `https://linear.app/${workspace}/issue/${label}`,
      label,
    };
  }
  const org = u.hostname.match(/^([a-z0-9-]+)\.sentry\.io$/)?.[1];
  if (u.hostname === "sentry.io" || org) {
    const long = p[0] === "organizations";
    const owner = long ? p[1] : org;
    const [kind, issue = ""] = long ? p.slice(2) : p;
    if (!owner || !name.test(owner) || kind !== "issues" || !/^\d+$/.test(issue)) return undefined;
    return {
      service: "Sentry",
      id: `sentry:${owner.toLowerCase()}/${issue}`,
      url: long
        ? `https://${u.hostname}/organizations/${owner}/issues/${issue}`
        : `https://${u.hostname}/issues/${issue}`,
      label: `${owner} ${issue}`,
    };
  }
  return undefined;
}

/** Every link we recognise in a text, once each, in the order they appear. */
export function sourcesIn(text: string): SourceRef[] {
  const found = new Map<string, SourceRef>();
  for (const [link] of text.matchAll(/https:\/\/[^\s<>"'`]+/gi)) {
    const ref = sourceRef(link.replace(/[).,;:!?\]}]+$/, ""));
    if (ref && !found.has(ref.id)) found.set(ref.id, ref);
  }
  return [...found.values()];
}

/** The attached links after `text` is added, or undefined when it brings nothing new. */
export function withSources(urls: readonly string[], text: string): string[] | undefined {
  const have = new Set(urls.map((u) => sourceRef(u)?.id ?? u));
  const fresh = sourcesIn(text).filter((r) => !have.has(r.id));
  return fresh.length === 0 ? undefined : [...urls, ...fresh.map((r) => r.url)];
}

const SOURCE_TEXT: Record<Source["status"], { tone: Tone; text: string }> = {
  resolving: { tone: "running", text: "Looking up" },
  ready: { tone: "pass", text: "Attached" },
  denied: { tone: "blocked", text: "No access" },
  failed: { tone: "fail", text: "Lookup failed" },
};

export function SourceChips({
  sources,
  errors = {},
  disabled = false,
  onRetry,
  onRemove,
}: {
  sources: readonly Source[];
  /** Why a lookup failed, by url */
  errors?: Record<string, string>;
  disabled?: boolean;
  onRetry?: (url: string) => void;
  onRemove?: (url: string) => void;
}) {
  if (sources.length === 0) return null;
  return (
    <ul className="sf-fx-chips" aria-label="Attached references">
      {sources.map((s) => {
        const label = sourceRef(s.url)?.label ?? s.url;
        const { tone, text } = SOURCE_TEXT[s.status];
        const broken = s.status === "denied" || s.status === "failed";
        return (
          <li key={s.url} className="sf-fx-chip">
            <Status tone={tone}>{text}</Status>
            <span className="sf-fx-chip__text">
              {s.service}{" "}
              <a href={safeHref(s.url)} target="_blank" rel="noreferrer">
                {label}
              </a>
              {s.title && <> {s.title}</>}
              {broken && errors[s.url] && <span className="sf-muted"> {errors[s.url]}</span>}
            </span>
            {s.status === "denied" && (
              <a className="sf-link" href="/connections" target="_blank" rel="noreferrer">
                Connect {s.service}
              </a>
            )}
            {broken && onRetry && (
              <Button size="sm" variant="ghost" disabled={disabled} onClick={() => onRetry(s.url)}>
                Retry
              </Button>
            )}
            {onRemove && (
              <IconButton
                size="sm"
                label={`Remove ${label}`}
                disabled={disabled}
                icon={<Icon name="close" size={12} />}
                onClick={() => onRemove(s.url)}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

/* ------------------------------------------------------------------ where it runs */

export const MODES: readonly { id: Mode; label: string; note: string }[] = [
  {
    id: "local-isolated",
    label: "Local Isolated Sandbox",
    note: "Runs on this machine in its own worktree. The sandbox runtime is shown once an attempt starts.",
  },
  {
    id: "direct-local",
    label: "Direct Local",
    note: "Runs as you, on this machine, with no isolation.",
  },
  {
    id: "cloud-microvm",
    label: "Cloud Isolated MicroVM",
    note: "Runs on a remote machine and is billed separately.",
  },
];
export const modeLabel = (mode: Mode): string => MODES.find((m) => m.id === mode)?.label ?? mode;

/** What `mode` offers for a repository. Another mode's providers are never a substitute. */
export const choicesFor = (choices: readonly Choice[], repo: string, mode: Mode): Choice[] =>
  choices.filter((c) => c.repo === repo && c.mode === mode);

export const sameChoice = (a: Choice, b: Choice): boolean =>
  a.repo === b.repo && a.mode === b.mode && a.providerId === b.providerId;

/** The choice as it is offered now, or null: gone, unavailable, or for another place or mode. */
export const stillOffered = (
  choices: readonly Choice[],
  choice: Choice | null,
  repo: string,
  mode: Mode,
): Choice | null =>
  (choice &&
    choicesFor(choices, repo, mode).find((c) => sameChoice(c, choice) && c.unavailable === null)) ??
  null;

/** Shared by New task and the thread, so both offer the same choices with the same warnings. */
export function ExecutionPicker({
  choices,
  repo,
  mode,
  choice,
  disabled = false,
  onMode,
  onChoice,
}: {
  choices: readonly Choice[];
  repo: string;
  mode: Mode;
  choice: Choice | null;
  disabled?: boolean;
  onMode: (mode: Mode) => void;
  onChoice: (choice: Choice) => void;
}) {
  const id = useId();
  const offered = choicesFor(choices, repo, mode);
  return (
    <div className="sf-fx-exec">
      <div className="sf-fx-options" role="radiogroup" aria-label="Where it runs">
        {MODES.map((m) => {
          const none = choicesFor(choices, repo, m.id).length === 0;
          return (
            <label key={m.id} className="sf-fx-option" data-checked={m.id === mode || undefined}>
              <input
                type="radio"
                name={`${id}-mode`}
                checked={m.id === mode}
                disabled={disabled || none}
                aria-describedby={`${id}-${m.id}`}
                onChange={() => onMode(m.id)}
              />
              <span>
                <strong>{m.label}</strong>
                <span id={`${id}-${m.id}`} className="sf-muted">
                  {none ? "No provider offers this for the repository." : m.note}
                </span>
              </span>
            </label>
          );
        })}
      </div>
      {mode === "direct-local" && (
        <p className="sf-fx-note sf-s" data-s="waiting">
          <Icon name="warn" /> Nothing separates the agent from the rest of your account on this
          machine.
        </p>
      )}
      <div className="sf-fx-options" role="radiogroup" aria-label="Provider">
        {offered.map((c) => {
          const checked = choice !== null && sameChoice(choice, c);
          return (
            <label key={c.providerId} className="sf-fx-option" data-checked={checked || undefined}>
              <input
                type="radio"
                name={`${id}-provider`}
                checked={checked}
                disabled={disabled || c.unavailable !== null}
                onChange={() => onChoice(c)}
              />
              <span>
                <strong>{c.label}</strong>
                {c.unavailable !== null && <span className="sf-muted">{c.unavailable}</span>}
              </span>
            </label>
          );
        })}
        {offered.length === 0 && (
          <p className="sf-muted">
            {repo ? `No provider runs ${repo} this way.` : "Choose a repository first."}
          </p>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ the conversation */

export type Entry = {
  key: string;
  at: number;
  from: "person" | "agent" | "factory";
  who: string;
  text: string;
  kind: SessionLine["kind"];
  note?: string;
};

const DELIVERY: Record<string, string> = {
  interrupted: "Delivered, the running turn was stopped",
  next_turn: "Delivered with the next turn",
  injected: "Delivered into the running turn",
  unsupported: "Not delivered: this agent can't take live guidance",
  not_delivered: "Not delivered: the attempt ended first",
};

/** What people and agents said, in time order, from recorded events and the live stream only. */
export function conversation(
  detail: RunDetailResponse | null,
  lines: readonly SessionLine[],
): Entry[] {
  const out: Entry[] = [];
  const asked = new Set<string>();
  if (detail?.workItem) {
    const w = detail.workItem;
    out.push({
      key: `work:${w.id}`,
      at: Date.parse(w.createdAt),
      from: "person",
      who: w.requester.displayName ?? w.requester.id,
      text: w.body ? `${w.title}\n\n${w.body}` : w.title,
      kind: "text",
    });
  }
  const sent = new Map<string, Entry>();
  for (const e of detail?.events ?? []) {
    const at = Date.parse(e.occurredAt);
    const who = "id" in e.actor && e.actor.id ? e.actor.id : "Someone";
    if (e.type === "session.guidance_sent") {
      const entry: Entry = {
        key: e.id,
        at,
        from: "person",
        who,
        text: e.payload.message,
        kind: "text",
        note: `Sent to ${stageName(e.payload.stage)}`,
      };
      sent.set(e.payload.guidanceId, entry);
      out.push(entry);
    } else if (e.type === "session.guidance_delivered") {
      const entry = sent.get(e.payload.guidanceId);
      if (entry) entry.note = DELIVERY[e.payload.outcome] ?? e.payload.outcome;
    } else if (e.type === "run.input_requested") {
      asked.add(e.payload.question);
      out.push({
        key: e.id,
        at,
        from: "agent",
        who: stageName(e.payload.stage),
        text: e.payload.question,
        kind: "question",
      });
    } else if (e.type === "run.input_received") {
      out.push({
        key: e.id,
        at,
        from: "person",
        who,
        text: e.payload.answer,
        kind: "text",
        note: "Answer",
      });
    }
  }
  for (const l of lines) {
    if (l.kind === "question" && asked.has(l.text)) continue;
    out.push({
      key: l.key,
      at: l.at,
      from: l.kind === "gap" ? "factory" : "agent",
      who: l.stage,
      text: l.text,
      kind: l.kind,
      ...(l.status ? { note: l.status === "ok" ? "done" : l.status } : {}),
    });
  }
  return out.sort((a, b) => a.at - b.at);
}

function Transcript({
  entries,
  streaming,
  loading,
  trimmed,
}: {
  entries: readonly Entry[];
  streaming: boolean;
  loading: boolean;
  trimmed: boolean;
}) {
  return (
    <>
      {trimmed && (
        <p className="sf-muted">
          Showing the latest {SESSION_LINES} live lines. The recorded transcript keeps them all.
        </p>
      )}
      <div
        className="sf-tw__log"
        role="log"
        aria-label="Conversation"
        aria-busy={streaming || loading}
      >
        {entries.map((e) =>
          e.from === "person" ? (
            <article key={e.key} className="sf-tw__person" aria-label={`${e.who} wrote`}>
              <p className="sf-tw__text">{e.text}</p>
              <footer className="sf-muted">
                {e.who} · {clock(e.at)}
                {e.note && ` · ${e.note}`}
              </footer>
            </article>
          ) : (
            <article key={e.key} className="sf-tw__agent" data-kind={e.kind} aria-label={e.who}>
              <span className="sf-tw__mark" aria-hidden="true">
                {e.from === "agent" ? e.who.slice(0, 1).toUpperCase() : "!"}
              </span>
              <div>
                <p className="sf-tw__text">{e.text}</p>
                <footer className="sf-muted">
                  {e.who} · {clock(e.at)}
                  {e.note && ` · ${e.note}`}
                </footer>
              </div>
            </article>
          ),
        )}
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ actions on the run */

export type Outcome = {
  ok: boolean;
  text: string;
  /** Nobody knows whether it arrived */
  unknown?: boolean;
  /** The draft it was sent from, to retire once it is known to have arrived */
  draft?: unknown;
};
type Sending = { busy: boolean; outcome: Outcome | null };
const QUIET: Sending = { busy: false, outcome: null };

/**
 * One request per run at a time. An owner's pending state says nothing about what is pending, so it
 * can only be read as an answer while there is a single request it can be about.
 */
function useClaim(run: RunId, what: string) {
  const [holder, set] = useKept(keyOf("flight", run), "");
  const drop = useCallback(() => set((now) => (now === what ? "" : now)), [set, what]);
  return {
    elsewhere: holder !== "" && holder !== what,
    take: (): boolean => {
      let taken = false;
      set((now) => {
        taken = now === "";
        return taken ? what : now;
      });
      return taken;
    },
    drop,
  };
}

const ARRIVED = "You confirmed that it arrived.";

/**
 * Sends one action at a time for the draft kept under `key`. The answer goes to that draft's own
 * run, whatever is on screen by then. Only a refusal with a code is known to have changed nothing.
 * Any other failure may hide a request that arrived, so nothing more is sent until the person has
 * looked and says so.
 */
export function useSend(onAct: Act, runId: RunId, key: string) {
  const [{ busy, outcome }, set] = useKept<Sending>(keyOf("send", key), QUIET);
  const claim = useClaim(runId, keyOf("send", key));
  const send = async (
    request: RunActionRequest,
    accepted: string,
    draft: unknown,
  ): Promise<boolean> => {
    if (outcome?.unknown || !claim.take()) return false;
    set(() => ({ busy: true, outcome: null }));
    let next: Outcome;
    try {
      const r = await onAct(runId, request);
      next = r.ok
        ? { ok: true, text: accepted }
        : r.code
          ? { ok: false, text: refusalMessage(r.code, r.error) }
          : { ok: false, unknown: true, text: `${r.error}. This may have arrived all the same.` };
    } catch {
      next = {
        ok: false,
        unknown: true,
        text: "The connection dropped before the factory answered, so this may have arrived.",
      };
    }
    set(() => ({ busy: false, outcome: { ...next, draft } }));
    claim.drop();
    return next.ok;
  };
  return {
    busy,
    outcome,
    /** Something is on its way, or nobody knows whether it arrived */
    blocked: busy || claim.elsewhere || outcome?.unknown === true,
    elsewhere: claim.elsewhere,
    send,
    /** The person has looked: it isn't there */
    lost: () => set(() => QUIET),
    /** The person has looked: it is there */
    arrived: () =>
      set((now) => ({
        busy: false,
        outcome: { ...now.outcome, ok: true, text: ARRIVED, unknown: false },
      })),
  };
}

export function OutcomeNote({
  outcome,
  state,
  onReload,
  onArrived,
  onLost,
}: {
  outcome: Outcome | null;
  state: ViewState;
  onReload: () => void;
  onArrived: () => void;
  onLost: () => void;
}) {
  const [reloaded, setReloaded] = useState(false);
  if (!outcome) return null;
  return (
    <div
      className="sf-fx-note sf-s"
      data-s={outcome.ok ? "pass" : "fail"}
      role={outcome.ok ? "status" : "alert"}
    >
      <Icon name={outcome.ok ? "check" : "warn"} />
      <span>
        {outcome.text}
        {outcome.unknown && " Reload and look for it before you send again."}
      </span>
      {outcome.unknown && (
        <Button
          size="sm"
          variant="secondary"
          onClick={() => {
            setReloaded(true);
            onReload();
          }}
        >
          Reload
        </Button>
      )}
      {outcome.unknown &&
        reloaded &&
        [
          { label: "It arrived", choose: onArrived },
          { label: "It didn't arrive", choose: onLost },
        ].map(({ label, choose }) => (
          <Button
            key={label}
            size="sm"
            variant="ghost"
            disabled={state.loading || state.error !== null}
            onClick={() => {
              setReloaded(false);
              choose();
            }}
          >
            {label}
          </Button>
        ))}
    </div>
  );
}

/**
 * A request handed over through a callback that returns nothing. The owner answers through its
 * view state: it goes pending, then ends with an error or without one.
 */
export type Handoff = {
  phase: "idle" | "sent" | "pending" | "accepted" | "refused" | "unsure";
  /** The draft that was handed over, exactly as it was */
  draft: unknown;
  /** What it was refused with */
  error: string | null;
};
const NOTHING: Handoff = { phase: "idle", draft: null, error: null };
const isWaiting = (h: Handoff): boolean => h.phase === "sent" || h.phase === "pending";

export const nextHandoff = (
  now: Handoff,
  { loading, pending, error }: Pick<ViewState, "loading" | "pending" | "error">,
): Handoff => {
  // A refusal is over once the owner says something else, a failed refresh included
  if (now.phase === "refused") return loading || error !== now.error ? NOTHING : now;
  if (!isWaiting(now)) return now;
  if (pending) return now.phase === "pending" ? now : { ...now, phase: "pending" };
  if (error !== null) return { ...now, phase: "refused", error };
  return now.phase === "pending" ? { ...now, phase: "accepted" } : now;
};

/**
 * Follows one such request from start to end. An answer counts only if this view watched for it
 * all along: a request that was still open when the view closed is unsure from then on, whatever
 * the owner's state says when the view is back.
 */
export function useHandoff(
  state: ViewState,
  runId: RunId,
  key: string,
  onAccepted: (draft: unknown) => void,
) {
  const [now, set] = useKept<Handoff>(keyOf("handoff", key), NOTHING);
  const { elsewhere, take, drop } = useClaim(runId, keyOf("handoff", key));
  const { loading, pending, error } = state;
  useEffect(() => {
    set((h) => nextHandoff(h, { loading, pending, error }));
  }, [set, loading, pending, error]);
  useEffect(() => {
    if (!isWaiting(now)) drop();
    if (now.phase !== "accepted") return;
    set(() => NOTHING);
    onAccepted(now.draft);
  });
  useEffect(
    () => () => {
      set((h) => (isWaiting(h) ? { ...h, phase: "unsure" } : h));
      drop();
    },
    [set, drop],
  );
  const refused = now.phase === "refused" && !loading && error === now.error;
  const unsure: Outcome | null =
    now.phase === "unsure"
      ? { ok: false, unknown: true, text: "Nobody confirmed this one, so it may have arrived." }
      : null;
  return {
    phase: now.phase,
    waiting: isWaiting(now),
    /** Its own answer is the error on screen, so it may be tried again */
    refused,
    unsure,
    blocked: isWaiting(now) || elsewhere || unsure !== null,
    start: (draft: unknown): boolean => {
      if (isWaiting(now) || unsure || !take()) return false;
      set(() => ({ phase: "sent", draft, error: null }));
      return true;
    },
    /** The person doesn't wait any longer. It may still have arrived. */
    stopWaiting: () => set((h) => (h.phase === "sent" ? { ...h, phase: "unsure" } : h)),
    elsewhere,
    lost: () => set((h) => (h.phase === "unsure" ? NOTHING : h)),
    arrived: () => {
      if (now.phase !== "unsure") return;
      set(() => NOTHING);
      onAccepted(now.draft);
    },
  };
}

/** The option a digit picks while the decision card has the focus. */
export function optionKey(e: KeyPress, options: number): number | undefined {
  if (!isPlain(e) || !/^[1-9]$/.test(e.key)) return undefined;
  const at = Number(e.key) - 1;
  return at < options ? at : undefined;
}

const isTyping = (el: EventTarget | null): boolean =>
  el instanceof HTMLElement &&
  (el.isContentEditable ||
    el.matches("textarea, select, input:not([type=radio]):not([type=checkbox])"));

function DecisionCard({
  question,
  runId,
  run,
  state,
  canAnswer,
  locked,
  onAct,
  onReload,
  focusRef,
}: {
  question: QuestionView;
  runId: RunId;
  /** The key of the run, for what is kept about it */
  run: string;
  state: ViewState;
  canAnswer: boolean;
  locked: boolean;
  onAct: Act;
  onReload: () => void;
  focusRef: RefObject<HTMLFieldSetElement | null>;
}) {
  const id = useId();
  const keep = keyOf("answer", run, question.questionId);
  const [answer, write] = useKept(keep, "");
  const setAnswer = (text: string) => write(() => text);
  const { busy, blocked, outcome, send, arrived, lost } = useSend(onAct, runId, keep);
  const options = question.options ?? [];
  // An accepted answer stays as it is until the run shows it and this card goes away
  const off = !canAnswer || locked || blocked || outcome?.ok === true;
  const submit = async () => {
    if (off || !answer.trim()) return;
    await send(
      { kind: "answer", questionId: question.questionId, text: answer },
      "Answer sent. The agent picks it up when the run resumes.",
      answer,
    );
  };
  return (
    <fieldset
      ref={focusRef}
      className="sf-tw__decision"
      tabIndex={-1}
      aria-describedby={`${id}-meta`}
      onKeyDown={(e) => {
        const at = isTyping(e.target) ? undefined : optionKey(pressOf(e), options.length);
        if (at === undefined || off) return;
        e.preventDefault();
        setAnswer(options[at] ?? "");
        document.getElementById(`${id}-${at}`)?.focus();
      }}
    >
      <legend>
        <Status tone="waiting">Needs an answer</Status> {question.question}
      </legend>
      <p id={`${id}-meta`} className="sf-muted">
        {stageName(question.stage)} asks {question.owner.displayName ?? question.owner.id}
      </p>
      {options.map((o, i) => (
        <label key={o} className="sf-fx-option" data-checked={answer === o || undefined}>
          <input
            id={`${id}-${i}`}
            type="radio"
            name={`${id}-answer`}
            checked={answer === o}
            disabled={off}
            aria-keyshortcuts={i < 9 ? String(i + 1) : undefined}
            onChange={() => setAnswer(o)}
          />
          <span>{o}</span>
          {i < 9 && <Kbd keys={String(i + 1)} />}
        </label>
      ))}
      {options.length === 0 && (
        <TextArea
          label="Your answer"
          value={answer}
          disabled={off}
          onChange={(e) => setAnswer(e.target.value)}
        />
      )}
      {!canAnswer && (
        <p className="sf-muted">You can't answer this run's questions. Its requester can.</p>
      )}
      <OutcomeNote
        outcome={outcome}
        state={state}
        onReload={onReload}
        onArrived={arrived}
        onLost={lost}
      />
      <Button disabled={off || !answer.trim()} loading={busy} onClick={() => void submit()}>
        Submit answer
      </Button>
    </fieldset>
  );
}

export type ComposerMode = "live" | "blocked" | "ask";
export type ComposerIntent = "next_turn" | "interrupt" | "ask";

/** What Enter means. Guiding a blocked run is always an explicit button, never a key. */
export function composerKey(
  e: KeyPress,
  mode: ComposerMode,
  mac: boolean,
): ComposerIntent | undefined {
  if (e.key !== "Enter" || e.isComposing || e.repeat || e.shiftKey || e.altKey) return undefined;
  const bare = !e.ctrlKey && !e.metaKey;
  if (mode === "ask") return bare ? "ask" : undefined;
  if (mode === "blocked") return undefined;
  return bare ? "next_turn" : hasMod(e, mac) ? "interrupt" : undefined;
}

/** Which attempts, under which leases, a message written now would reach. */
export const targetKey = (attempts: readonly Started[]): string =>
  attempts.map((a) => `${stageKey(a.stage)}|${a.leaseId ?? ""}`).join(" ") || "none";

/**
 * Remembers who a draft was begun for. When that changes, the draft waits until the person has
 * seen who gets it now.
 */
export function useAddressed(key: string, target: string, text: string) {
  const [begun, set] = useKept(keyOf("to", key), "");
  return {
    changed: text !== "" && begun !== "" && begun !== target,
    confirm: () => set(() => target),
    typed: (next: string) => {
      if (text === "" && next !== "") set(() => target);
    },
  };
}

/** What is being written. Every change makes a new one, so only what was sent is ever retired. */
export type Words = { text: string };
const NO_WORDS: Words = { text: "" };
export const spent = (now: Words, sent: unknown): Words => (now === sent ? NO_WORDS : now);

function Composer({
  detail,
  run: runKey,
  state,
  canGuide,
  sources,
  onAct,
  onAsk,
  onSources,
  onReload,
}: {
  detail: RunDetailResponse;
  /** The key of the run, for what is kept about it */
  run: string;
  state: ViewState;
  canGuide: boolean;
  sources: readonly Source[];
  onAct: Act;
  onAsk?: (text: string) => void;
  onSources?: (urls: string[]) => void;
  onReload: () => void;
}) {
  const guard = useContext(ShellGuardContext);
  const [asking, setAsking] = useState(false);
  // A question is never one keystroke away from being guidance, so each has a draft of its own
  const [guidance, writeGuidance] = useKept<Words>(keyOf("act", runKey), NO_WORDS);
  const [question, writeQuestion] = useKept<Words>(keyOf("ask", runKey), NO_WORDS);
  const sending = useSend(onAct, detail.run.id, keyOf("act", runKey));
  const { busy, blocked, outcome, send } = sending;
  const retire = (sent: unknown) => writeGuidance((now) => spent(now, sent));
  const asked = useHandoff(state, detail.run.id, keyOf("ask", runKey), (sent) =>
    writeQuestion((now) => spent(now, sent)),
  );
  // Two pastes can arrive before the owner has re-rendered, so remember what was asked for last
  const wanted = useRef<readonly string[]>([]);
  useEffect(() => {
    wanted.current = sources.map((s) => s.url);
  }, [sources]);

  const { run } = detail;
  const mode: ComposerMode = asking ? "ask" : run.status === "blocked" ? "blocked" : "live";
  const targets = liveAttempts(detail);
  const stop = blockedAt(detail);
  // Only an agent's stage that failed a check takes guidance
  const guidable = run.blocked?.reason === "gate_failed" && stop?.kind === "agent";
  const names = targets.map((t) => stageName(t.stage)).join(", ");
  const target =
    mode === "blocked"
      ? stop
        ? `the blocked run, at ${stageName(stop.stage)}`
        : "the blocked run"
      : targets.length > 1
        ? `all ${targets.length} running attempts: ${names}`
        : names;
  const to = useAddressed(
    keyOf("act", runKey),
    mode === "blocked"
      ? keyOf("blocked", stop ? stageKey(stop.stage) : "")
      : keyOf("live", targetKey(targets)),
    guidance.text,
  );
  const { text } = asking ? question : guidance;
  const hold =
    holdReason(guard, state, asking && asked.refused) ??
    ((state.pending && !asked.waiting) || (asking ? asked.elsewhere : sending.elsewhere)
      ? "Waiting for the last request to finish."
      : null);
  const why =
    hold ??
    (asking
      ? onAsk
        ? null
        : "Chat isn't available right now. Your question is kept."
      : !canGuide
        ? "Only the run's requester or a maintainer can guide it."
        : mode === "blocked" && !guidable
          ? "Guidance can't unblock this. It only helps where an agent's work failed a check."
          : mode === "live" && targets.length === 0
            ? "No agent attempt is running, so there is nothing to guide."
            : to.changed
              ? "Who gets this changed while you were writing."
              : null);
  const problem = asking
    ? text.trim()
      ? undefined
      : "Write a question first"
    : mode === "live"
      ? guidanceProblem(text)
      : text.trim()
        ? undefined
        : "Write the guidance first";
  const over = mode === "live" && text.length > GUIDANCE_MAX;
  const off = why !== null || problem !== undefined;

  const submit = async (intent: ComposerIntent | "resume") => {
    if (off) return;
    if (intent === "ask") {
      if (asking && onAsk && asked.start(question)) onAsk(question.text);
      return;
    }
    if (asking || blocked) return;
    const request: RunActionRequest =
      intent === "resume"
        ? { kind: "guide", message: text }
        : { kind: "guide", message: text, live: intent };
    const accepted = {
      resume: "Guidance accepted. The run starts again with it.",
      next_turn: "Accepted. The agent gets it when its turn ends.",
      interrupt: "Accepted. The running turn is being stopped.",
    }[intent];
    if (await send(request, accepted, guidance)) retire(guidance);
  };

  return (
    <div className="sf-tw__composer">
      {(onAsk || asking) && (
        <SegmentedControl
          size="sm"
          aria-label="What the message does"
          value={asking ? "ask" : "act"}
          onChange={(v) => setAsking(v === "ask")}
          options={[
            { value: "act", label: "Act" },
            { value: "ask", label: "Chat" },
          ]}
        />
      )}
      <TextArea
        aria-label={asking ? "Ask about this run" : "Guide the agent"}
        minRows={1}
        maxRows={8}
        value={text}
        placeholder={
          asking
            ? "Ask about this run. Nothing changes."
            : mode === "blocked"
              ? "Say what the agent should do differently"
              : "Guide the agent"
        }
        error={over ? problem : undefined}
        onChange={(e) => {
          const next = e.target.value;
          if (asking) return writeQuestion(() => (next === "" ? NO_WORDS : { text: next }));
          to.typed(next);
          writeGuidance(() => (next === "" ? NO_WORDS : { text: next }));
        }}
        onPaste={(e) => {
          const next = onSources && withSources(wanted.current, e.clipboardData.getData("text"));
          if (!next) return;
          wanted.current = next;
          onSources(next);
        }}
        onKeyDown={(e) => {
          const intent = composerKey(pressOf(e), mode, isMac());
          if (!intent) return;
          e.preventDefault();
          void submit(intent);
        }}
      />
      <div className="sf-tw__send">
        <p className="sf-muted" role="status">
          {asked.waiting && asking
            ? "Sent. Waiting for the factory to confirm."
            : (why ??
              (asking
                ? "Read only"
                : mode === "blocked"
                  ? "The run is blocked. Your guidance starts it again."
                  : `Goes to ${target}`))}
        </p>
        {!asking && to.changed && hold === null && target !== "" && (
          <Button size="sm" variant="secondary" onClick={to.confirm}>
            Send it to {target}
          </Button>
        )}
        {asking && asked.phase === "sent" && (
          <Button size="sm" variant="ghost" onClick={asked.stopWaiting}>
            Don't wait
          </Button>
        )}
        {mode === "ask" && (
          <Button
            size="sm"
            loading={asked.waiting}
            disabled={off || asked.blocked}
            onClick={() => void submit("ask")}
          >
            Ask
          </Button>
        )}
        {mode === "blocked" && (
          <Button
            size="sm"
            loading={busy}
            disabled={off || blocked}
            onClick={() => void submit("resume")}
          >
            Guide and resume
          </Button>
        )}
        {mode === "live" && (
          <>
            <Button
              size="sm"
              variant="secondary"
              disabled={off || blocked}
              aria-keyshortcuts="Meta+Enter Control+Enter"
              aria-label={target ? `Interrupt ${target}` : "Interrupt"}
              title={target ? `Stops the running turn of ${target}` : undefined}
              iconRight={<Kbd keys={["mod", "enter"]} />}
              onClick={() => void submit("interrupt")}
            >
              Interrupt
            </Button>
            <Button
              size="sm"
              loading={busy}
              disabled={off || blocked}
              aria-keyshortcuts="Enter"
              iconRight={<Kbd keys="enter" />}
              onClick={() => void submit("next_turn")}
            >
              Send after this turn
            </Button>
          </>
        )}
      </div>
      {asking ? (
        <OutcomeNote
          outcome={asked.unsure}
          state={state}
          onReload={onReload}
          onArrived={asked.arrived}
          onLost={asked.lost}
        />
      ) : (
        <OutcomeNote
          outcome={outcome}
          state={state}
          onReload={onReload}
          onArrived={() => {
            retire(outcome?.draft);
            sending.arrived();
          }}
          onLost={sending.lost}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ the plan */

/** Only work that hasn't started and that nobody locked can still be changed. */
export const isEditable = (s: Step): boolean =>
  s.locked === null && s.stage === null && s.intervals.length === 0;

/** Moves a step, unless it would have to pass one that can't be changed. */
export function moveStep(steps: readonly Step[], id: string, to: number): readonly Step[] {
  const from = steps.findIndex((s) => s.id === id);
  if (from < 0 || to < 0 || to >= steps.length || from === to) return steps;
  if (!steps.slice(Math.min(from, to), Math.max(from, to) + 1).every(isEditable)) return steps;
  const next = [...steps];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

const canPass = (neighbour: Step | undefined): boolean =>
  neighbour !== undefined && isEditable(neighbour);

/**
 * The steps being edited as the run stands now. A step that has started is shown as the run has it,
 * and one the run has added since, such as a retry, stands where the run put it. A step the person
 * has `seen` and that is missing was removed by them, so it stays out.
 */
export function reconcile(
  edited: readonly Step[],
  live: readonly Step[],
  seen: readonly Step[] = edited,
): Step[] {
  const now = new Map(live.map((s) => [s.id, s]));
  const steps = edited.map((s) => {
    const l = now.get(s.id);
    return l && !isEditable(l) ? l : s;
  });
  const known = new Set([...seen, ...edited].map((s) => s.id));
  live.forEach((l, i) => {
    if (known.has(l.id)) return;
    const before = live.slice(0, i).findLast((b) => steps.some((s) => s.id === b.id));
    steps.splice(before ? steps.findIndex((s) => s.id === before.id) + 1 : 0, 0, l);
  });
  return steps;
}

/**
 * Changes the plan as the run stands now, and writes down only what the change was about. A step
 * that has started is judged by the run, but what the person wrote about it stays as they wrote it.
 * What the run has added by then counts as seen from here on, under the name it was seen with.
 */
export function changeSteps(
  d: Pick<PlanDraft, "seen" | "steps">,
  live: readonly Step[],
  change: (steps: readonly Step[]) => readonly Step[],
): Pick<PlanDraft, "seen" | "steps"> {
  const written = new Map(d.steps.map((s) => [s.id, s]));
  const known = new Set(d.seen.map((s) => s.id));
  return {
    seen: [...d.seen, ...live.filter((l) => !known.has(l.id))],
    steps: change(reconcile(d.steps, live, d.seen)).map((s) =>
      isEditable(s) ? s : (written.get(s.id) ?? s),
    ),
  };
}

/** New names for steps that have started since, which the run will never carry. */
export function lateNames(d: Pick<PlanDraft, "seen" | "steps">, live: readonly Step[]): Step[] {
  const before = new Map(d.seen.map((s) => [s.id, s.label]));
  const now = new Map(live.map((s) => [s.id, s]));
  return d.steps.filter((s) => {
    const l = now.get(s.id);
    const was = before.get(s.id);
    return l && !isEditable(l) && was !== undefined && s.label !== was && s.label !== l.label;
  });
}

/**
 * Whether a new version is the one that was sent: the same names in the same order. Newly added
 * non-editable steps (such as retries) don't count against it, while any step the person removed
 * or sent under another name must not be skipped.
 */
export function carries(
  live: readonly Step[],
  sent: readonly Step[],
  seen: readonly Step[] = sent,
): boolean {
  const sentIds = new Set(sent.map((s) => s.id));
  const removed = seen.filter((s) => !sentIds.has(s.id));
  const removedIds = new Set(removed.map((s) => s.id));
  const removedLabels = new Set(removed.map((s) => s.label));
  if (live.some((l) => removedIds.has(l.id))) return false;
  let reachable = new Array<boolean>(sent.length + 1).fill(false);
  reachable[0] = true;
  for (const l of live) {
    const skippable = !isEditable(l) && !sentIds.has(l.id) && !removedLabels.has(l.label);
    const next = new Array<boolean>(sent.length + 1).fill(false);
    for (let j = 0; j <= sent.length; j++) {
      if (!reachable[j]) continue;
      if (skippable) next[j] = true;
      if (j < sent.length && l.label === sent[j]?.label) next[j + 1] = true;
    }
    reachable = next;
  }
  return reachable[sent.length] === true;
}

/**
 * Whether the edit no longer fits what happened: a step that started was removed, or stands on the
 * other side of the steps around it than it does in the run.
 */
export function clashes(edited: readonly Step[], live: readonly Step[]): boolean {
  const place = new Map(edited.map((s, i) => [s.id, i]));
  const order = new Map(live.map((s, i) => [s.id, i]));
  return live.some((fixed, at) => {
    if (isEditable(fixed)) return false;
    const now = place.get(fixed.id);
    if (now === undefined) return true;
    return edited.some((s, i) => {
      const was = order.get(s.id);
      // A step added by the edit can only follow work that is already fixed
      return was === undefined ? i < now : i < now ? was > at : i > now && was < at;
    });
  });
}

const elapsed = (ms: number): string =>
  ms < 60_000 ? `${Math.round(ms / 1000)}s` : minutes(ms / 60_000);

export type PlanBar = { kind: "planned" | "active" | "over" | "blocked"; from: number; to: number };

/** A step's bars. Work past the planned end is its own bar, and waiting is never called work. */
export function planBars(step: Step, now: number): PlanBar[] {
  const bars: PlanBar[] = [];
  const due = step.plannedMs?.[1] ?? Number.POSITIVE_INFINITY;
  if (step.plannedMs) bars.push({ kind: "planned", from: step.plannedMs[0], to: due });
  for (const i of step.intervals) {
    const end = i.end ?? Math.max(now, i.start);
    if (!(end >= i.start)) continue;
    if (i.kind === "blocked") bars.push({ kind: "blocked", from: i.start, to: end });
    else {
      if (i.start < due) bars.push({ kind: "active", from: i.start, to: Math.min(end, due) });
      if (end > due) bars.push({ kind: "over", from: Math.max(i.start, due), to: end });
    }
  }
  return bars;
}

const sum = (bars: readonly PlanBar[], ...kinds: PlanBar["kind"][]): number =>
  bars.filter((b) => kinds.includes(b.kind)).reduce((n, b) => n + b.to - b.from, 0);

function PlanVsActual({ steps, now }: { steps: readonly Step[]; now: number }) {
  const rows = steps.map((step) => ({ step, bars: planBars(step, now) }));
  const all = rows.flatMap((r) => r.bars);
  if (all.length === 0) return <p className="sf-muted">No timings are recorded yet.</p>;
  const from = Math.min(...all.map((b) => b.from));
  const span = Math.max(...all.map((b) => b.to)) - from || 1;
  const name = (s: Step) => (s.stage && s.stage.attempt > 1 ? `${s.label} (retry)` : s.label);
  return (
    <>
      <div className="sf-tw__chart" aria-hidden="true">
        {rows.map(({ step, bars }) => (
          <div key={step.id} className="sf-tw__chartrow">
            <span title={name(step)}>{name(step)}</span>
            <div className="sf-tw__track">
              {bars.map((b) => (
                <i
                  key={`${b.kind}:${b.from}`}
                  data-bar={b.kind}
                  style={{
                    left: `${((b.from - from) / span) * 100}%`,
                    width: `${((b.to - b.from) / span) * 100}%`,
                  }}
                />
              ))}
              {step.stage && step.intervals.length === 0 && <em>Actual time unknown</em>}
            </div>
          </div>
        ))}
        <div className="sf-tw__key">
          <span data-bar="planned">Planned</span>
          <span data-bar="active">Active</span>
          <span data-bar="over">Over plan</span>
          <span data-bar="blocked">Waiting</span>
        </div>
      </div>
      <details>
        <summary>Show as a table</summary>
        <div className="sf-fx-scroll">
          <table className="sf-table">
            <thead>
              <tr>
                <th scope="col">Step</th>
                <th scope="col">Planned</th>
                <th scope="col">Active</th>
                <th scope="col">Over plan</th>
                <th scope="col">Waiting</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ step, bars }) => {
                const known = step.intervals.length > 0;
                const none = step.stage ? "Unknown" : "Not started";
                return (
                  <tr key={step.id}>
                    <th scope="row">{name(step)}</th>
                    <td>{step.plannedMs ? elapsed(sum(bars, "planned")) : "Unplanned"}</td>
                    <td>{known ? elapsed(sum(bars, "active", "over")) : none}</td>
                    <td>{known && step.plannedMs ? elapsed(sum(bars, "over")) : "–"}</td>
                    <td>{known ? elapsed(sum(bars, "blocked")) : none}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </details>
    </>
  );
}

function RenameField({
  step,
  label,
  onLabel,
  onCommit,
  onCancel,
}: {
  step: Step;
  label: string;
  onLabel: (label: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  return (
    <div className="sf-tw__rename">
      <TextField
        ref={input}
        size="sm"
        aria-label={`Rename ${step.label}`}
        value={label}
        onChange={(e) => onLabel(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") {
            e.stopPropagation();
            onCancel();
          } else if (e.key === "Enter") {
            e.preventDefault();
            onCommit();
          }
        }}
      />
      <IconButton
        size="sm"
        label={`Use this name for ${step.label}`}
        icon={<Icon name="check" size={14} />}
        onClick={onCommit}
      />
      <IconButton
        size="sm"
        label={`Keep the name ${step.label}`}
        icon={<Icon name="close" size={14} />}
        onClick={onCancel}
      />
    </div>
  );
}

/** What is typed and not finished, by the step it is about. Starting another loses none of it. */
type Typed = ReadonlyMap<string, string>;
const having = (typed: Typed, id: string, text: string): Typed => new Map(typed).set(id, text);
const without = (typed: Typed, id: string): Typed => {
  const rest = new Map(typed);
  rest.delete(id);
  return rest;
};
const NONE: Typed = new Map();
/** Everything a person has done to one version of the plan, the unfinished parts included. */
export type PlanDraft = {
  hash: Sha256;
  /** The version it was begun on, to compare with */
  from: readonly Step[];
  /** Every step the person has had in front of them, under the name it had then */
  seen: readonly Step[];
  steps: readonly Step[];
  comments: readonly PlanComment[];
  renames: Typed;
  remarks: Typed;
  /** A new step that is typed but not added */
  adding: string;
  /** Exactly the steps that went out last */
  sent: readonly Step[];
  /** The owner accepted them, and the version that carries them hasn't arrived yet */
  saved: boolean;
};
export const beginPlan = (hash: Sha256, steps: readonly Step[]): PlanDraft => ({
  hash,
  from: steps,
  seen: steps,
  steps,
  sent: [],
  comments: [],
  renames: NONE,
  remarks: NONE,
  adding: "",
  saved: false,
});
const NOTHING_TYPED: Pick<PlanDraft, "comments" | "renames" | "remarks" | "adding"> = {
  comments: [],
  renames: NONE,
  remarks: NONE,
  adding: "",
};
/** A draft with nothing in it doesn't hold on to its version. */
export const isDirtyPlan = (d: PlanDraft | null): d is PlanDraft =>
  d !== null &&
  (d.steps !== d.from ||
    d.comments.length > 0 ||
    d.renames.size > 0 ||
    d.remarks.size > 0 ||
    d.adding !== "");

/**
 * What is left of a draft once the owner has accepted it. Its comments are delivered, so nothing
 * can send them again. Changed steps wait for the version that carries them.
 */
export const acceptedPlan = (d: PlanDraft): PlanDraft | null =>
  d.steps === d.from ? null : { ...d, comments: [], saved: true };

function PlanPanel({
  state,
  run: runKey,
  detail,
  plan,
  steps,
  locked,
  onSave,
  onReload,
}: {
  state: ViewState;
  /** The key of the run, for what is kept about it */
  run: string;
  detail: RunDetailResponse;
  plan: ArtifactView | null;
  steps: readonly Step[];
  locked: string | null;
  onSave: Props["onSavePlan"];
  onReload: () => void;
}) {
  const [kept, write] = useKept<PlanDraft | null>(keyOf("plan", runKey), null);
  const [said, setSaid] = useState("");
  const dragging = useRef<string | null>(null);
  const saving = useHandoff(state, detail.run.id, keyOf("plan", runKey), (sent) => {
    write((d) => (d && d === sent ? acceptedPlan(d) : d));
    setSaid("The plan was accepted");
  });

  const current =
    plan?.type === "text/spec" &&
    plan.supersededBy === undefined &&
    plan.availability?.state !== "tombstoned"
      ? plan
      : null;
  const draft = isDirtyPlan(kept) ? kept : null;
  const { comments, renames, remarks, adding } = draft ?? NOTHING_TYPED;
  // Against another version, nothing of the run's belongs among the person's own steps
  const shown = draft
    ? reconcile(draft.steps, steps, draft.hash === current?.hash ? draft.seen : steps)
    : steps;
  const replaced = draft !== null && draft.hash !== current?.hash;
  const landed = replaced && draft.saved && carries(steps, draft.sent, draft.seen);
  const clash = draft !== null && !replaced && clashes(shown, steps);
  const discard = () => write(() => null);
  useEffect(() => {
    if (landed) write(() => null);
  }, [landed, write]);

  const readOnly = !onSave
    ? "Plan edits can't be saved from here yet."
    : !current
      ? plan
        ? "This plan was replaced, so it can't be edited."
        : null
      : null;
  const editing =
    Boolean(onSave && current) &&
    locked === null &&
    !replaced &&
    !saving.waiting &&
    !saving.unsure &&
    !draft?.saved;
  /** Every change belongs to the version it was made on, from the first keystroke on. */
  const change = (next: (d: PlanDraft) => PlanDraft) => {
    if (!editing || !current) return;
    write((d) => ({
      ...next(isDirtyPlan(d) ? d : beginPlan(current.hash, steps)),
      saved: false,
    }));
  };
  const edit = (next: (steps: readonly Step[]) => readonly Step[], what: string) => {
    change((d) => ({ ...d, ...changeSteps(d, steps, next) }));
    setSaid(what);
  };
  const move = (step: Step, to: number) => {
    if (moveStep(shown, step.id, to) === shown) return;
    edit((s) => moveStep(s, step.id, to), `${step.label} is now step ${to + 1}`);
  };
  const add = () => {
    const label = adding.trim();
    if (!label) return;
    let n = 1;
    while (shown.some((s) => s.id === `new-${n}`)) n += 1;
    const step: Step = {
      id: `new-${n}`,
      label,
      stage: null,
      locked: null,
      plannedMs: null,
      intervals: [],
    };
    change((d) => ({
      ...d,
      ...changeSteps(d, steps, (all) => [...all, step]),
      adding: "",
    }));
    setSaid(`Added ${label}`);
  };
  const waiting = state.pending || saving.waiting || draft?.saved === true;
  const hold = holdReason(useContext(ShellGuardContext), state, saving.refused);
  const unfinished = renames.size > 0 || remarks.size > 0 || adding.trim() !== "";
  // What is being typed about a step that has started or is gone has no field to finish it in
  const known = new Map(shown.map((s) => [s.id, s]));
  const stranded = [
    ...[...renames].flatMap(([id, text]) => {
      const s = known.get(id);
      return s && isEditable(s) ? [] : [{ what: "renames" as const, id, text }];
    }),
    ...[...remarks].flatMap(([id, text]) =>
      known.has(id) ? [] : [{ what: "remarks" as const, id, text }],
    ),
  ];
  // Once it is accepted, the new version answers for every name
  const late = draft && !draft.saved ? lateNames(draft, steps) : [];
  const labelOf = (id: string) =>
    [...shown, ...(draft?.from ?? [])].find((s) => s.id === id)?.label ?? "a step that is gone";
  const states = attemptStates(detail);
  const rail = new Map(detail.run.stages.map((s) => [s.id, s]));
  const agents = new Map(
    detail.events.flatMap((e) =>
      e.type === "stage.started"
        ? [[stageKey(e.payload.stage), e.payload.profile ?? e.payload.harness] as const]
        : [],
    ),
  );
  const statusOf = (s: Step) => {
    if (s.stage === null) return "pending";
    const known = states.get(stageKey(s.stage));
    if (known) return known;
    const item = rail.get(s.stage.id);
    return item && (item.attempts ?? 1) === s.stage.attempt ? item.state : "unknown";
  };
  const done = shown.filter((s) => statusOf(s) === "done").length;
  const end = detail.run.completedAt ?? detail.run.updatedAt;

  return (
    <>
      <Card as="section" aria-label="Plan">
        <CardHeader
          title="Plan"
          titleAs="h2"
          description={
            current ? (
              <>
                {done} of {plural(shown.length, "step")} done · version{" "}
                <code title={current.hash}>{shortHash(current.hash)}</code>
              </>
            ) : (
              `${done} of ${plural(shown.length, "step")} done`
            )
          }
        />
        <CardContent className="sf-tw__plan">
          {replaced && !landed && (
            <div className="sf-fx-note sf-s" data-s="stale" role="alert">
              <Icon name="warn" />
              <div>
                <p>
                  You edited <code className="sf-struck">{shortHash(draft.hash)}</code>
                  {current ? (
                    <>
                      , and the plan is now <code>{shortHash(current.hash)}</code>.
                    </>
                  ) : (
                    ", and that plan was replaced."
                  )}{" "}
                  Your edits are kept below but can't be saved over it.
                </p>
                <div className="sf-tw__compare">
                  <span>Before</span>
                  <span>Your edits</span>
                  <span>Now</span>
                  <ol aria-label="The version you edited">
                    {draft.from.map((s) => (
                      <li key={s.id}>{s.label}</li>
                    ))}
                  </ol>
                  <ol aria-label="Your edits">
                    {draft.steps.map((s) => (
                      <li key={s.id}>{s.label}</li>
                    ))}
                  </ol>
                  <ol aria-label="The current version">
                    {steps.map((s) => (
                      <li key={s.id}>{s.label}</li>
                    ))}
                  </ol>
                </div>
                {[...new Set([...renames.values(), ...remarks.values(), adding])].map(
                  (text) =>
                    text && (
                      <p key={text}>
                        Not finished: <q>{text}</q>
                      </p>
                    ),
                )}
                <Button size="sm" variant="secondary" onClick={discard}>
                  Discard my edits and use the current plan
                </Button>
              </div>
            </div>
          )}
          {steps.length === 0 && draft === null ? (
            <p className="sf-muted">
              {state.loading ? "Loading the plan" : "This run has no plan yet."}
            </p>
          ) : (
            <ol className="sf-tw__steps">
              {shown.map((s, i) => {
                const free = editing && isEditable(s);
                const status = statusOf(s);
                const agent = s.stage && agents.get(stageKey(s.stage));
                return (
                  <li
                    key={s.id}
                    onDragOver={(e) => {
                      const id = dragging.current;
                      if (id && moveStep(shown, id, i) !== shown) e.preventDefault();
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      const from = shown.find((x) => x.id === dragging.current);
                      dragging.current = null;
                      if (from) move(from, i);
                    }}
                  >
                    <div className="sf-tw__step">
                      {free ? (
                        <button
                          type="button"
                          className="sf-tw__grip"
                          draggable
                          aria-label={`Reorder ${s.label}`}
                          aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                          onDragStart={(e) => {
                            dragging.current = s.id;
                            e.dataTransfer.effectAllowed = "move";
                            e.dataTransfer.setData("text/plain", s.label);
                          }}
                          onDragEnd={() => {
                            dragging.current = null;
                          }}
                          onKeyDown={(e) => {
                            if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
                            e.preventDefault();
                            move(s, e.key === "ArrowUp" ? i - 1 : i + 1);
                          }}
                        >
                          <Icon name="grip" />
                        </button>
                      ) : (
                        <span className="sf-tw__grip" title={s.locked ?? undefined}>
                          <Icon name={s.locked !== null ? "lock" : "dot"} />
                        </span>
                      )}
                      <div className="sf-tw__label">
                        {free && renames.has(s.id) ? (
                          <RenameField
                            step={s}
                            label={renames.get(s.id) ?? ""}
                            onLabel={(text) =>
                              change((d) => ({ ...d, renames: having(d.renames, s.id, text) }))
                            }
                            onCancel={() =>
                              change((d) => ({ ...d, renames: without(d.renames, s.id) }))
                            }
                            onCommit={() => {
                              const next = (renames.get(s.id) ?? "").trim();
                              change((d) => ({ ...d, renames: without(d.renames, s.id) }));
                              if (!next || next === s.label) return;
                              edit(
                                (all) =>
                                  all.map((x) => (x.id === s.id ? { ...x, label: next } : x)),
                                `Renamed to ${next}`,
                              );
                            }}
                          />
                        ) : (
                          <span>{s.label}</span>
                        )}
                        <span className="sf-muted">
                          {[
                            agent,
                            s.stage && s.stage.attempt > 1 && `attempt ${s.stage.attempt}`,
                            s.plannedMs === null && s.stage && "unplanned",
                            s.locked,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      </div>
                      <Status tone={railTone(status)}>{status}</Status>
                    </div>
                    {editing && (
                      <div className="sf-tw__tools">
                        {free && (
                          <>
                            <IconButton
                              size="sm"
                              label={`Move ${s.label} up`}
                              icon={<Icon name="up" size={14} />}
                              disabled={!canPass(shown[i - 1])}
                              onClick={() => move(s, i - 1)}
                            />
                            <IconButton
                              size="sm"
                              label={`Move ${s.label} down`}
                              icon={<Icon name="down" size={14} />}
                              disabled={!canPass(shown[i + 1])}
                              onClick={() => move(s, i + 1)}
                            />
                            <IconButton
                              size="sm"
                              label={`Rename ${s.label}`}
                              icon={<Icon name="edit" size={14} />}
                              onClick={() =>
                                // Asked for twice, it stays as it was typed
                                change((d) => ({
                                  ...d,
                                  renames: d.renames.has(s.id)
                                    ? d.renames
                                    : having(d.renames, s.id, s.label),
                                }))
                              }
                            />
                            <IconButton
                              size="sm"
                              label={`Remove ${s.label}`}
                              icon={<Icon name="close" size={14} />}
                              onClick={() => {
                                // What was being typed about this step goes with it, and nothing else
                                change((d) => ({
                                  ...d,
                                  renames: without(d.renames, s.id),
                                  remarks: without(d.remarks, s.id),
                                }));
                                edit(
                                  (all) => all.filter((x) => x.id !== s.id),
                                  `Removed ${s.label}`,
                                );
                              }}
                            />
                          </>
                        )}
                        <IconButton
                          size="sm"
                          label={`Comment on ${s.label}`}
                          icon={<Icon name="note" size={14} />}
                          pressed={remarks.has(s.id)}
                          onClick={() =>
                            change((d) => ({
                              ...d,
                              // Closing an empty comment is fine. Text only goes by Cancel.
                              remarks:
                                d.remarks.get(s.id) === ""
                                  ? without(d.remarks, s.id)
                                  : having(d.remarks, s.id, d.remarks.get(s.id) ?? ""),
                            }))
                          }
                        />
                      </div>
                    )}
                    {editing && remarks.has(s.id) && (
                      <div className="sf-tw__remark">
                        <TextArea
                          label={`Comment on ${s.label}`}
                          hint="A comment asks for a change. It doesn't edit the plan."
                          minRows={2}
                          value={remarks.get(s.id)}
                          onChange={(e) => {
                            const text = e.target.value;
                            change((d) => ({ ...d, remarks: having(d.remarks, s.id, text) }));
                          }}
                        />
                        <div className="sf-fx-row">
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              change((d) => ({ ...d, remarks: without(d.remarks, s.id) }))
                            }
                          >
                            Cancel
                          </Button>
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={!remarks.get(s.id)?.trim()}
                            onClick={() =>
                              change((d) => ({
                                ...d,
                                comments: [
                                  ...d.comments,
                                  { text: (remarks.get(s.id) ?? "").trim(), quote: s.label },
                                ],
                                remarks: without(d.remarks, s.id),
                              }))
                            }
                          >
                            Add comment
                          </Button>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
          {comments.length > 0 && (
            <ul className="sf-tw__comments" aria-label="Comments to send">
              {comments.map((c, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: comments have only their place
                <li key={i}>
                  <span>
                    <strong>{c.quote}</strong> {c.text}
                  </span>
                  {editing && (
                    <IconButton
                      size="sm"
                      label={`Remove the comment on ${c.quote}`}
                      icon={<Icon name="close" size={12} />}
                      onClick={() =>
                        change((d) => ({ ...d, comments: d.comments.filter((x) => x !== c) }))
                      }
                    />
                  )}
                </li>
              ))}
            </ul>
          )}
          {editing && (
            <form
              className="sf-tw__add"
              onSubmit={(e) => {
                e.preventDefault();
                add();
              }}
            >
              <TextField
                size="sm"
                aria-label="New step"
                placeholder="Add a step"
                value={adding}
                onChange={(e) => {
                  const text = e.target.value;
                  change((d) => ({ ...d, adding: text }));
                }}
              />
              <Button type="submit" size="sm" variant="secondary" disabled={!adding.trim()}>
                Add
              </Button>
            </form>
          )}
          {!replaced &&
            stranded.map((t) => (
              <p key={`${t.what}:${t.id}`} className="sf-fx-note sf-s" data-s="waiting">
                <Icon name="warn" />
                <span>
                  {t.what === "renames" ? "The new name for" : "Your comment on"} {labelOf(t.id)}{" "}
                  can no longer be finished: <q>{t.text}</q>
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!editing}
                  onClick={() => change((d) => ({ ...d, [t.what]: without(d[t.what], t.id) }))}
                >
                  Drop it
                </Button>
              </p>
            ))}
          {!replaced &&
            late.map((s) => (
              <p key={s.id} className="sf-fx-note sf-s" data-s="waiting">
                <Icon name="warn" />
                <span>
                  {labelOf(s.id)} started before it could be renamed to <q>{s.label}</q>
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!editing}
                  onClick={() =>
                    change((d) => ({
                      ...d,
                      steps: d.steps.map(
                        (x) => steps.find((l) => l.id === s.id && x.id === l.id) ?? x,
                      ),
                    }))
                  }
                >
                  Keep the old name
                </Button>
              </p>
            ))}
          {readOnly && <p className="sf-muted">{readOnly}</p>}
          {locked !== null && <p className="sf-muted">{locked} Your edits are kept.</p>}
          {clash && (
            <p className="sf-fx-note sf-s" data-s="fail" role="alert">
              <Icon name="warn" /> A step you moved or removed has started. Discard your edits to
              continue from the plan as it is now.
            </p>
          )}
          {onSave && draft && !replaced && (
            <div className="sf-tw__save">
              <p className="sf-muted" role="status">
                {draft.saved
                  ? "Accepted. Waiting for the new version."
                  : waiting
                    ? "Sent. Waiting for the factory to confirm."
                    : late.length > 0
                      ? "A step you renamed has started under its old name."
                      : unfinished
                        ? "Finish or cancel what you are typing before you save."
                        : (hold ?? "Not saved. Saving replaces the version you reviewed.")}
              </p>
              {draft.saved && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => write((d) => d && { ...d, saved: false })}
                >
                  Edit again
                </Button>
              )}
              <Button size="sm" variant="ghost" disabled={saving.waiting} onClick={discard}>
                Discard
              </Button>
              <Button
                size="sm"
                loading={state.pending}
                disabled={
                  !editing ||
                  waiting ||
                  saving.blocked ||
                  clash ||
                  late.length > 0 ||
                  unfinished ||
                  hold !== null
                }
                onClick={() => {
                  const sent = { ...draft, sent: shown };
                  if (!saving.start(sent)) return;
                  write(() => sent);
                  onSave(detail.run.id, draft.hash, [...shown], [...draft.comments]);
                }}
              >
                Save plan
              </Button>
            </div>
          )}
          {saving.phase === "sent" && (
            <div className="sf-fx-row">
              <p className="sf-muted">A saved plan hasn't been confirmed yet.</p>
              <Button size="sm" variant="ghost" onClick={saving.stopWaiting}>
                Don't wait
              </Button>
            </div>
          )}
          <OutcomeNote
            outcome={saving.unsure}
            state={state}
            onReload={onReload}
            onArrived={saving.arrived}
            onLost={saving.lost}
          />
          {saving.refused && (
            <p className="sf-fx-note sf-s" data-s="fail" role="alert">
              <Icon name="warn" /> The plan wasn't saved. {state.error}
            </p>
          )}
          <span className="sf-sr" role="status">
            {said}
          </span>
        </CardContent>
      </Card>
      {steps.length > 0 && (
        <Card as="section" aria-label="Plan vs. actual">
          <CardHeader title="Plan vs. Actual" titleAs="h2" />
          <CardContent>
            <PlanVsActual steps={steps} now={Date.parse(end) - Date.parse(detail.run.createdAt)} />
          </CardContent>
        </Card>
      )}
    </>
  );
}

/* ------------------------------------------------------------------ the context window */

const BUCKETS = [
  { id: "system", label: "System" },
  { id: "tools", label: "Tools" },
  { id: "files", label: "Files" },
  { id: "conversation", label: "Conversation" },
  { id: "output", label: "Command output" },
] as const;
type BucketId = (typeof BUCKETS)[number]["id"] | "other" | "free";
const CELLS = 200;

export type ContextView = {
  percent: number;
  rows: { id: BucketId; label: string; tokens: number }[];
  /** One entry per decorative cell */
  cells: BucketId[];
};

/**
 * The meter's numbers as shown, or undefined when its capacity means nothing. Parts that add up to
 * more than the total are left out rather than scaled to fit.
 */
export function contextView(m: ContextMeter): ContextView | undefined {
  if (!Number.isFinite(m.capacity) || m.capacity <= 0) return undefined;
  if (!Number.isFinite(m.used) || m.used < 0) return undefined;
  const parts = BUCKETS.flatMap((b) => {
    const tokens = m.buckets[b.id];
    return tokens === undefined ? [] : [{ ...b, tokens }];
  });
  const total = parts.reduce((n, p) => n + p.tokens, 0);
  const sound = parts.every((p) => Number.isFinite(p.tokens) && p.tokens >= 0) && total <= m.used;
  const rows: ContextView["rows"] = sound ? [...parts] : [];
  const rest = m.used - (sound ? total : 0);
  if (rest > 0)
    rows.push({ id: "other", label: rows.length > 0 ? "Not classified" : "Used", tokens: rest });
  const cells: BucketId[] = [];
  let upTo = 0;
  for (const r of rows) {
    upTo += r.tokens;
    while (cells.length < CELLS && ((cells.length + 0.5) / CELLS) * m.capacity <= upTo)
      cells.push(r.id);
  }
  while (cells.length < CELLS) cells.push("free");
  return { percent: Math.round((m.used / m.capacity) * 100), rows, cells };
}

function ContextWindow({
  meter,
  ended,
  started,
}: {
  meter: ContextMeter | null;
  /** The attempt it measured is over, so it tells how full it was */
  ended: boolean;
  started: Started | undefined;
}) {
  const view = meter ? contextView(meter) : undefined;
  const n = (tokens: number) => tokens.toLocaleString("en-US");
  if (!meter || !view)
    return started?.initialContextTokens === undefined ? null : (
      <Card as="section" aria-label="Context window">
        <CardHeader title="Context Window" titleAs="h2" description={stageName(started.stage)} />
        <CardContent>
          <p>At start: {n(started.initialContextTokens)} tokens</p>
          <p className="sf-muted">This agent doesn't report how full its context is now.</p>
        </CardContent>
      </Card>
    );
  const text = `${n(meter.used)} of ${n(meter.capacity)} tokens, ${view.percent}%`;
  return (
    <Card as="section" aria-label="Context window">
      <CardHeader
        title="Context Window"
        titleAs="h2"
        description={`${stageName(meter.stage)}${ended ? " · ended" : ""}`}
      />
      <CardContent>
        {/* biome-ignore lint/a11y/useSemanticElements: the exact text and the cells are its content */}
        <div
          role="meter"
          aria-label="Context used"
          aria-valuemin={0}
          aria-valuemax={meter.capacity}
          aria-valuenow={Math.min(meter.used, meter.capacity)}
          aria-valuetext={text}
        >
          <p className="sf-tw__used">{text}</p>
          <div className="sf-tw__cells" aria-hidden="true">
            {view.cells.map((c, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: cells are positional
              <i key={i} data-bucket={c} />
            ))}
          </div>
        </div>
        <ul className="sf-tw__buckets">
          {view.rows.map((r) => (
            <li key={r.id}>
              <i data-bucket={r.id} aria-hidden="true" /> {r.label} <span>{n(r.tokens)}</span>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

/* ------------------------------------------------------------------ the workspace */

const FINAL = new Set([
  "succeeded",
  "no_op",
  "rejected",
  "failed",
  "expired",
  "canceled",
  "rolled_back",
]);

function BootFacts({ detail }: { detail: RunDetailResponse }) {
  const last = detail.events.findLast(
    (e) => e.type === "stage.started" && e.payload.kind === "agent",
  );
  if (last?.type !== "stage.started") return null;
  const p = last.payload;
  const facts: [string, string | undefined][] = [
    ["Attempt", stageName(p.stage)],
    ["Agent", p.profile ?? p.harness],
    ["Model", p.model],
    ["Runner", p.runner],
    ["Pool", p.pool],
    ["Isolation", p.isolation ?? "Not reported"],
  ];
  return (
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
  );
}

/** Whether an element is somewhere the person would have to scroll to. */
function useOffscreen(ref: RefObject<HTMLElement | null>, watch: string | undefined): boolean {
  const [off, setOff] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!watch || !el || typeof IntersectionObserver === "undefined") return setOff(false);
    const observer = new IntersectionObserver(([entry]) => setOff(!entry?.isIntersecting));
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, watch]);
  return off;
}

export function ThreadWorkspace(props: Props) {
  const { state, scope, messages, choices, choice, sources, plan, steps, context } = props;
  // Only the run in scope is this thread, however recently another one arrived
  const detail = props.detail?.run.id === scope.runId ? props.detail : null;
  const elsewhere = props.detail !== null && detail === null && scope.runId !== null;
  const { onChoice, onSources, onNewTask, onReload } = props;
  const id = useId();
  const guard = useContext(ShellGuardContext);
  const locked = guard.stale || state.stale;
  const narrow = useMedia("(max-width: 1180px)");
  const [tab, setTab] = useState<"thread" | "plan">("thread");
  const [mode, setMode] = useState<Mode>(choice?.mode ?? "local-isolated");
  const [changing, setChanging] = useState(false);
  const [other, setOther] = useState<Choice | null>(null);
  const [fold] = useState(sessionFolder);
  const runId = detail?.run.id;
  const log = useMemo(
    () => fold(messages, runId === undefined ? [] : [runId]),
    [fold, messages, runId],
  );
  const entries = useMemo(() => conversation(detail, log.lines), [detail, log]);
  // What is kept about a run is kept once. Reached through another worktree it is the same run, and
  // an answer nobody has confirmed yet has to be found there as well.
  const runKey = keyOf("run", runId ?? "");
  // The record of an answer takes the place of what was kept about giving it
  const forget = useForget();
  const answered = useMemo(
    () =>
      (detail?.events ?? []).flatMap((e) =>
        e.type === "run.input_received" ? [e.payload.questionId] : [],
      ),
    [detail],
  );
  useEffect(() => {
    for (const id of answered) {
      const answer = keyOf("answer", runKey, id);
      forget(answer);
      forget(keyOf("send", answer));
    }
  }, [answered, runKey, forget]);
  const openGates = useTabLink("gates");
  const pendingCard = useRef<HTMLFieldSetElement>(null);
  const scrolled = useRef({ thread: 0, plan: 0 });
  const restore = useRef(false);
  const question = detail?.question;
  const offscreen = useOffscreen(pendingCard, question?.questionId);
  const ready = sources.filter((s) => s.status === "ready");

  const picked = stillOffered(choices, choice, scope.repo, mode);
  const pickedOther = stillOffered(choices, other, scope.repo, mode);

  const chosenMode = choice?.mode;
  useEffect(() => {
    if (chosenMode) setMode(chosenMode);
  }, [chosenMode]);
  // Each tab goes back to where it was read, as the two columns would
  useLayoutEffect(() => {
    if (restore.current) window.scrollTo({ top: scrolled.current[tab] });
    restore.current = false;
  }, [tab]);

  if (!detail) {
    if (state.loading || elsewhere)
      return (
        <div className="sf-tw" role="status" aria-busy="true">
          <Spinner /> Loading the thread
        </div>
      );
    if (state.error !== null)
      return (
        <div className="sf-tw">
          <LoadError text={state.error} onReload={onReload} />
        </div>
      );
    return (
      <div className="sf-tw">
        <EmptyState
          title="No thread is open"
          text={`Start a task in ${scope.repo || "a repository"}, or pick a recent thread.`}
          action={
            <Button size="sm" onClick={() => onNewTask(picked, ready)}>
              New task
            </Button>
          }
        />
      </div>
    );
  }

  const { run } = detail;
  const verifyOnly = !detail.workItem && !run.stages.some((s) => s.kind === "agent");
  const frozen = !FINAL.has(run.status);
  const hold =
    holdReason(guard, state) ?? (state.pending ? "Waiting for the last request to finish." : null);
  const open = (detail.approvals ?? []).filter((a) => a.status === "open");
  const last = detail.events.findLast(
    (e) => e.type === "stage.started" && e.payload.kind === "agent",
  );
  const latest = last?.type === "stage.started" ? last.payload : undefined;
  // While something runs, a meter of anything else would be read as its own
  const running = liveAttempts(detail);
  const isMeasured = (a: Started) => context && stageKey(a.stage) === stageKey(context.stage);
  const measured =
    running.some(isMeasured) || (running.length === 0 && latest && isMeasured(latest))
      ? context
      : null;
  // A person who has taken the attempt over hasn't ended it
  const over =
    measured !== null &&
    ["done", "failed", "canceled", "ended"].includes(
      attemptStates(detail).get(stageKey(measured.stage)) ?? "",
    );
  const choose = (next: Mode) => {
    setMode(next);
    const offered = choicesFor(choices, scope.repo, next).filter((c) => c.unavailable === null);
    if (offered.length === 1 && offered[0]) onChoice(offered[0]);
  };
  const urls = sources.map((s) => s.url);

  const thread = (
    <>
      <section className="sf-tw__setup" aria-label="Task context">
        {frozen && !changing ? (
          <p className="sf-tw__exec">
            <strong>
              {choice ? `${modeLabel(choice.mode)} · ${choice.label}` : "Execution not reported"}
            </strong>
            <span className="sf-muted">Fixed while the run is active</span>
            <Button size="sm" variant="ghost" onClick={() => setChanging(true)}>
              Use something else in a new task
            </Button>
          </p>
        ) : (
          <>
            <ExecutionPicker
              choices={choices}
              repo={scope.repo}
              mode={mode}
              choice={frozen ? other : choice}
              onMode={frozen ? setMode : choose}
              onChoice={frozen ? setOther : onChoice}
            />
            <div className="sf-fx-row">
              {frozen ? (
                <>
                  <Button
                    size="sm"
                    disabled={pickedOther === null}
                    onClick={() => {
                      setChanging(false);
                      onNewTask(pickedOther, ready);
                    }}
                  >
                    Start a new task with this
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setChanging(false)}>
                    Keep the current run
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={picked === null}
                  onClick={() => onNewTask(picked, ready)}
                >
                  New task
                </Button>
              )}
            </div>
          </>
        )}
        <SourceChips
          sources={sources}
          onRetry={onSources && (() => onSources(urls))}
          onRemove={onSources && ((url) => onSources(urls.filter((u) => u !== url)))}
        />
        <BootFacts detail={detail} />
      </section>
      {verifyOnly && (
        <EmptyState
          title="This run only checks a change"
          text="It has no agent conversation. Its evidence is under Gates & Evals."
          action={
            openGates && (
              <Button size="sm" variant="secondary" onClick={openGates}>
                Open Gates & Evals
              </Button>
            )
          }
        />
      )}
      {!verifyOnly && (
        <Transcript
          entries={entries}
          streaming={log.streaming}
          loading={state.loading}
          trimmed={log.lines.length >= SESSION_LINES}
        />
      )}
      {open.map((a) => (
        <Card as="section" key={a.approvalId} aria-label={`Approval ${a.policy}`}>
          <CardHeader
            title="Waiting for a decision"
            description={`${a.policy} · ${stageName(a.stage)}`}
            action={
              <Button
                size="sm"
                disabled={isLocked(a, detail, locked)}
                onClick={() => props.onReview(a.approvalId)}
              >
                Review
              </Button>
            }
          />
          <CardContent>
            {a.bindsTo.map((b) => (
              <p key={`${b.name}:${b.hash}`} className="sf-muted">
                {b.name}{" "}
                <code
                  className={isLocked(a, detail, locked) ? "sf-struck" : undefined}
                  title={b.hash}
                >
                  {shortHash(b.hash)}
                </code>
              </p>
            ))}
          </CardContent>
        </Card>
      ))}
      {question && (
        <DecisionCard
          key={`${runKey}|${question.questionId}`}
          question={question}
          runId={run.id}
          run={runKey}
          state={state}
          canAnswer={props.canAnswer}
          locked={hold !== null}
          onAct={props.onAct}
          onReload={onReload}
          focusRef={pendingCard}
        />
      )}
      <div className="sf-tw__dock">
        {question && offscreen && (
          <Button
            size="sm"
            variant="secondary"
            icon={<Icon name="clock" size={14} />}
            onClick={() => {
              pendingCard.current?.scrollIntoView({ block: "center" });
              pendingCard.current?.focus({ preventScroll: true });
            }}
          >
            Jump to the question
          </Button>
        )}
        {!verifyOnly && (
          <Composer
            key={runKey}
            detail={detail}
            run={runKey}
            state={state}
            canGuide={props.canGuide}
            sources={sources}
            onAct={props.onAct}
            onAsk={props.onAsk}
            onSources={onSources}
            onReload={onReload}
          />
        )}
      </div>
    </>
  );
  const aside = (
    <>
      <PlanPanel
        key={runKey}
        state={state}
        run={runKey}
        detail={detail}
        plan={plan}
        steps={steps}
        locked={locked ? STALE_TEXT : guard.reason}
        onSave={props.onSavePlan}
        onReload={onReload}
      />
      <ContextWindow meter={measured} ended={over} started={latest} />
    </>
  );
  const panel = (which: "thread" | "plan") => ({
    id: `${id}-${which}`,
    hidden: narrow && tab !== which,
    ...(narrow ? { role: "tabpanel", "aria-labelledby": `${id}-tab-${which}` } : {}),
  });

  return (
    <div className="sf-tw" data-stale={locked || undefined}>
      <header className="sf-tw__head">
        <h2>{run.workItem.title}</h2>
        <Status tone={semanticOfRun(run.status)}>{RUN_STATE_LABEL[run.status]}</Status>
        {state.loading && (
          <span className="sf-muted" role="status">
            <Spinner /> Refreshing
          </span>
        )}
      </header>
      {state.error !== null && <LoadError text={state.error} onReload={onReload} />}
      {state.stale && !guard.stale && <StaleNote onReload={onReload} />}
      {narrow && (
        <TabRow
          label="Thread and plan"
          value={tab}
          onChange={(next) => {
            scrolled.current[tab] = window.scrollY;
            restore.current = true;
            setTab(next);
          }}
          idOf={(t) => `${id}-tab-${t}`}
          tabs={[
            { id: "thread", label: "Thread", panel: `${id}-thread` },
            { id: "plan", label: "Plan", panel: `${id}-plan` },
          ]}
        />
      )}
      <div className="sf-tw__columns">
        <div className="sf-tw__thread" {...panel("thread")}>
          {thread}
        </div>
        <div className="sf-tw__aside" {...panel("plan")}>
          {aside}
        </div>
      </div>
    </div>
  );
}

export function LoadError({ text, onReload }: { text: string; onReload: () => void }) {
  return (
    <div className="sf-fx-note sf-s" data-s="fail" role="alert">
      <Icon name="warn" /> <span>{text}</span>
      <Button size="sm" variant="secondary" onClick={onReload}>
        Retry
      </Button>
    </div>
  );
}

export function StaleNote({ onReload }: { onReload: () => void }) {
  return (
    <div className="sf-fx-note sf-s" data-s="stale" role="status">
      <Icon name="warn" /> <span>{STALE_TEXT} Drafts are kept.</span>
      <Button size="sm" variant="secondary" onClick={onReload}>
        Reload
      </Button>
    </div>
  );
}
