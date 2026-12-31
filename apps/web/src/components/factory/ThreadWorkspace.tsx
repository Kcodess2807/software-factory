// SPDX-License-Identifier: Apache-2.0
/**
 * One run as a conversation: where it runs, what was attached, what the agent said and asked, the
 * composer that steers it, and beside it the plan and how full the agent's context is.
 *
 * It renders what its props say and reports what a person asked for. It never fetches, never
 * guesses a missing fact, and offers an action only when the owner passed the callback for it.
 * Everything a person types survives a refusal, a refresh and a stale view.
 */
import type {
  ArtifactView,
  PlanComment,
  QuestionView,
  RunActionRequest,
  RunDetailResponse,
  RunId,
  SessionEvent,
  Sha256,
  StageInstance,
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

/** Set by the shell when what is on screen is out of date: every view under it stops acting. */
export const ReviewLock = createContext(false);

export const STALE_TEXT = "This view is out of date. Reload to act on the current version.";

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

/** The agent attempts running now. A finished attempt or an expired lease is not one. */
export function liveAttempts(detail: Pick<RunDetailResponse, "run" | "events">): Started[] {
  if (detail.run.status !== "running") return [];
  const live = new Map<string, Started>();
  for (const e of detail.events) {
    if (e.type === "stage.started") {
      if (e.payload.kind === "agent")
        live.set(`${e.payload.stage.id}|${e.payload.stage.branch ?? ""}`, e.payload);
    } else if (e.type === "stage.completed") {
      for (const [slot, p] of live)
        if (stageKey(p.stage) === stageKey(e.payload.stage)) live.delete(slot);
    } else if (e.type === "lease.expired") {
      for (const [slot, p] of live) if (p.leaseId === e.payload.leaseId) live.delete(slot);
    }
  }
  return [...live.values()];
}

/**
 * Folds the session stream into lines. Events are matched by run, attempt and lease, so a sequence
 * number that restarts on a new lease is never mistaken for a repeat. It keeps its place, so a
 * stream that only grew costs one step per new event.
 */
export function sessionFolder(): (messages: readonly SessionEvent[]) => SessionLog {
  let seen: readonly SessionEvent[] = [];
  let log = emptySessionLog();
  return (messages) => {
    const grew =
      messages.length >= seen.length &&
      messages[0] === seen[0] &&
      messages[seen.length - 1] === seen[seen.length - 1];
    if (!grew) log = emptySessionLog();
    for (const e of messages.slice(grew ? seen.length : 0))
      log = addSessionEvent(log, {
        ...e,
        leaseId: `${e.runId}|${stageKey(e.stage)}|${e.leaseId}`,
      });
    seen = messages;
    return log;
  };
}

/** Whether the newest message is still arriving, so it isn't announced word by word. */
export function isStreaming(messages: readonly SessionEvent[]): boolean {
  const open = new Set<string>();
  for (const { leaseId, event } of messages) {
    const id = `${leaseId}|${String(event.messageId)}`;
    if (event.type === "message.delta") open.add(id);
    else if (event.type === "message.completed") open.delete(id);
    else if (event.type === "turn.completed")
      for (const k of open) if (k.startsWith(`${leaseId}|`)) open.delete(k);
  }
  return open.size > 0;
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
          {/* Only the open view does work; drafts live in views that stay mounted */}
          {t.id === tab || t.id === "thread" ? panels[t.id] : null}
        </div>
      ))}
    </TabLinks.Provider>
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

type Outcome = { ok: boolean; text: string; unknown?: boolean };

/**
 * Sends one action at a time. The component that calls it is keyed by the run, so an answer that
 * arrives after the person moved to another run lands nowhere. A dropped connection is reported as
 * unknown, never as a failure that is safe to repeat.
 */
export function useSend(onAct: Act, runId: RunId) {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const sending = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const send = async (request: RunActionRequest, accepted: string): Promise<boolean> => {
    if (sending.current) return false;
    sending.current = true;
    setBusy(true);
    setOutcome(null);
    let next: Outcome;
    try {
      const r = await onAct(runId, request);
      next = r.ok
        ? { ok: true, text: accepted }
        : { ok: false, text: r.code ? refusalMessage(r.code, r.error) : r.error };
    } catch {
      next = {
        ok: false,
        unknown: true,
        text: "The connection dropped before the factory answered, so this may have arrived. Reload before you send it again.",
      };
    }
    sending.current = false;
    if (!mounted.current) return false;
    setBusy(false);
    setOutcome(next);
    return next.ok;
  };
  return { busy, outcome, send };
}

export function OutcomeNote({
  outcome,
  onReload,
}: {
  outcome: Outcome | null;
  onReload: () => void;
}) {
  if (!outcome) return null;
  return (
    <p
      className="sf-fx-note sf-s"
      data-s={outcome.ok ? "pass" : "fail"}
      role={outcome.ok ? "status" : "alert"}
    >
      <Icon name={outcome.ok ? "check" : "warn"} /> {outcome.text}
      {outcome.unknown && (
        <Button size="sm" variant="secondary" onClick={onReload}>
          Reload
        </Button>
      )}
    </p>
  );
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
  canAnswer,
  locked,
  onAct,
  onReload,
  focusRef,
}: {
  question: QuestionView;
  runId: RunId;
  canAnswer: boolean;
  locked: boolean;
  onAct: Act;
  onReload: () => void;
  focusRef: RefObject<HTMLFieldSetElement | null>;
}) {
  const id = useId();
  const [answer, setAnswer] = useState("");
  const [sent, setSent] = useState(false);
  const { busy, outcome, send } = useSend(onAct, runId);
  const options = question.options ?? [];
  const off = !canAnswer || locked || busy || sent;
  const submit = async () => {
    if (off || !answer.trim()) return;
    if (
      await send(
        { kind: "answer", questionId: question.questionId, text: answer },
        "Answer sent. The agent picks it up when the run resumes.",
      )
    )
      setSent(true);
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
      <OutcomeNote outcome={outcome} onReload={onReload} />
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

function Composer({
  detail,
  canGuide,
  hold,
  sources,
  onAct,
  onAsk,
  onSources,
  onReload,
}: {
  detail: RunDetailResponse;
  canGuide: boolean;
  /** Why nothing may be sent right now */
  hold: string | null;
  sources: readonly Source[];
  onAct: Act;
  onAsk?: (text: string) => void;
  onSources?: (urls: string[]) => void;
  onReload: () => void;
}) {
  const [text, setText] = useState("");
  const [asking, setAsking] = useState(false);
  const { busy, outcome, send } = useSend(onAct, detail.run.id);
  // Two pastes can arrive before the owner has re-rendered, so remember what was asked for last
  const wanted = useRef<readonly string[]>([]);
  useEffect(() => {
    wanted.current = sources.map((s) => s.url);
  }, [sources]);

  const targets = liveAttempts(detail);
  const target = targets.map((t) => stageName(t.stage)).join(", ");
  const ask = asking && onAsk !== undefined;
  const mode: ComposerMode = ask ? "ask" : detail.run.status === "blocked" ? "blocked" : "live";
  const why =
    hold ??
    (ask
      ? null
      : !canGuide
        ? "Only the run's requester or a maintainer can guide it."
        : mode === "live" && targets.length === 0
          ? "No agent attempt is running, so there is nothing to guide."
          : null);
  const problem = ask
    ? text.trim()
      ? undefined
      : "Write a question first"
    : mode === "live"
      ? guidanceProblem(text)
      : text.trim()
        ? undefined
        : "Write the guidance first";
  const over = mode === "live" && text.length > GUIDANCE_MAX;

  const submit = async (intent: ComposerIntent | "resume") => {
    if (why !== null || problem !== undefined || busy) return;
    if (intent === "ask") {
      onAsk?.(text);
      setText("");
      return;
    }
    const request: RunActionRequest =
      intent === "resume"
        ? { kind: "guide", message: text }
        : { kind: "guide", message: text, live: intent };
    const accepted = {
      resume: "Guidance accepted. The run starts again with it.",
      next_turn: "Accepted. The agent gets it when its turn ends.",
      interrupt: "Accepted. The running turn is being stopped.",
    }[intent];
    if (await send(request, accepted)) setText((now) => (now === text ? "" : now));
  };

  return (
    <div className="sf-tw__composer">
      {onAsk && (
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
        aria-label={ask ? "Ask about this run" : "Guide the agent"}
        minRows={1}
        maxRows={8}
        value={text}
        placeholder={
          ask
            ? "Ask about this run. Nothing changes."
            : mode === "blocked"
              ? "Say what the agent should do differently"
              : "Guide the agent"
        }
        error={over ? problem : undefined}
        onChange={(e) => setText(e.target.value)}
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
          {why ??
            (ask
              ? "Read only"
              : mode === "blocked"
                ? "The run is blocked. Your guidance starts it again."
                : `Goes to ${target}`)}
        </p>
        {mode === "ask" && (
          <Button size="sm" disabled={why !== null || !text.trim()} onClick={() => submit("ask")}>
            Ask
          </Button>
        )}
        {mode === "blocked" && (
          <Button
            size="sm"
            loading={busy}
            disabled={why !== null || problem !== undefined}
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
              disabled={why !== null || problem !== undefined || busy}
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
              disabled={why !== null || problem !== undefined}
              aria-keyshortcuts="Enter"
              iconRight={<Kbd keys="enter" />}
              onClick={() => void submit("next_turn")}
            >
              Send after this turn
            </Button>
          </>
        )}
      </div>
      <OutcomeNote outcome={outcome} onReload={onReload} />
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

/** The steps being edited, with every step that started meanwhile as it now is. */
export function reconcile(edited: readonly Step[], live: readonly Step[]): Step[] {
  const now = new Map(live.map((s) => [s.id, s]));
  return edited.map((s) => {
    const l = now.get(s.id);
    return l && !isEditable(l) ? l : s;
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
  onCommit,
  onCancel,
}: {
  step: Step;
  onCommit: (label: string) => void;
  onCancel: () => void;
}) {
  const [label, setLabel] = useState(step.label);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  return (
    <TextField
      ref={input}
      size="sm"
      aria-label={`Rename ${step.label}`}
      value={label}
      onChange={(e) => setLabel(e.target.value)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Escape") {
          e.stopPropagation();
          onCancel();
        } else if (e.key === "Enter") {
          e.preventDefault();
          onCommit(label);
        }
      }}
    />
  );
}

type PlanDraft = { hash: Sha256; from: readonly Step[]; steps: readonly Step[] };

function PlanPanel({
  state,
  detail,
  plan,
  steps,
  locked,
  onSave,
  onReload,
}: {
  state: ViewState;
  detail: RunDetailResponse;
  plan: ArtifactView | null;
  steps: readonly Step[];
  locked: boolean;
  onSave: Props["onSavePlan"];
  onReload: () => void;
}) {
  const [draft, setDraft] = useState<PlanDraft | null>(null);
  const [comments, setComments] = useState<PlanComment[]>([]);
  const [sent, setSent] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [commenting, setCommenting] = useState<string | null>(null);
  const [remark, setRemark] = useState("");
  const [added, setAdded] = useState("");
  const [said, setSaid] = useState("");
  const dragging = useRef<string | null>(null);
  const count = useRef(0);

  const current =
    plan?.type === "text/spec" &&
    plan.supersededBy === undefined &&
    plan.availability?.state !== "tombstoned"
      ? plan
      : null;
  const shown = draft ? reconcile(draft.steps, steps) : steps;
  const replaced = draft !== null && draft.hash !== current?.hash;
  const landed =
    replaced &&
    sent &&
    shown.map((s) => s.label).join("\n") === steps.map((s) => s.label).join("\n");
  const started =
    draft !== null && steps.some((s) => !isEditable(s) && !shown.some((d) => d.id === s.id));
  useEffect(() => {
    if (!landed) return;
    setDraft(null);
    setComments([]);
    setSent(false);
  }, [landed]);

  const readOnly = !onSave
    ? "Plan edits can't be saved from here yet."
    : !current
      ? plan
        ? "This plan was replaced, so it can't be edited."
        : null
      : null;
  const editing = Boolean(onSave && current) && !locked && !replaced;
  const edit = (change: (steps: readonly Step[]) => readonly Step[], what: string) => {
    if (!editing || !current) return;
    setDraft((d) => {
      const base = d ?? { hash: current.hash, from: steps, steps };
      const next = change(reconcile(base.steps, steps));
      return { ...base, steps: next };
    });
    setSent(false);
    setSaid(what);
  };
  const move = (step: Step, to: number) => {
    if (moveStep(shown, step.id, to) === shown) return;
    edit((s) => moveStep(s, step.id, to), `${step.label} is now step ${to + 1}`);
  };
  const add = () => {
    const label = added.trim();
    if (!label) return;
    count.current += 1;
    const step: Step = {
      id: `new-${count.current}`,
      label,
      stage: null,
      locked: null,
      plannedMs: null,
      intervals: [],
    };
    edit((s) => [...s, step], `Added ${label}`);
    setAdded("");
  };
  const waiting = state.pending || (sent && state.error === null);
  const dirty = draft !== null || comments.length > 0;
  const rail = new Map(detail.run.stages.map((s) => [s.id, s]));
  const agents = new Map(
    detail.events.flatMap((e) =>
      e.type === "stage.started"
        ? [[stageKey(e.payload.stage), e.payload.profile ?? e.payload.harness] as const]
        : [],
    ),
  );
  const statusOf = (s: Step) =>
    s.stage === null ? "pending" : (rail.get(s.stage.id)?.state ?? "unknown");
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
                  <ol aria-label="The version you edited">
                    {draft.from.map((s) => (
                      <li key={s.id}>{s.label}</li>
                    ))}
                  </ol>
                  <ol aria-label="The current version">
                    {steps.map((s) => (
                      <li key={s.id}>{s.label}</li>
                    ))}
                  </ol>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setDraft(null);
                    setSent(false);
                  }}
                >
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
                        {free && renaming === s.id ? (
                          <RenameField
                            step={s}
                            onCancel={() => setRenaming(null)}
                            onCommit={(label) => {
                              setRenaming(null);
                              const next = label.trim();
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
                              disabled={moveStep(shown, s.id, i - 1) === shown}
                              onClick={() => move(s, i - 1)}
                            />
                            <IconButton
                              size="sm"
                              label={`Move ${s.label} down`}
                              icon={<Icon name="down" size={14} />}
                              disabled={moveStep(shown, s.id, i + 1) === shown}
                              onClick={() => move(s, i + 1)}
                            />
                            <IconButton
                              size="sm"
                              label={`Rename ${s.label}`}
                              icon={<Icon name="edit" size={14} />}
                              onClick={() => setRenaming(s.id)}
                            />
                            <IconButton
                              size="sm"
                              label={`Remove ${s.label}`}
                              icon={<Icon name="close" size={14} />}
                              onClick={() =>
                                edit(
                                  (all) => all.filter((x) => x.id !== s.id),
                                  `Removed ${s.label}`,
                                )
                              }
                            />
                          </>
                        )}
                        <IconButton
                          size="sm"
                          label={`Comment on ${s.label}`}
                          icon={<Icon name="note" size={14} />}
                          pressed={commenting === s.id}
                          onClick={() => {
                            setCommenting(commenting === s.id ? null : s.id);
                            setRemark("");
                          }}
                        />
                      </div>
                    )}
                    {editing && commenting === s.id && (
                      <div className="sf-tw__remark">
                        <TextArea
                          label={`Comment on ${s.label}`}
                          hint="A comment asks for a change. It doesn't edit the plan."
                          minRows={2}
                          value={remark}
                          onChange={(e) => setRemark(e.target.value)}
                        />
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={!remark.trim()}
                          onClick={() => {
                            setComments((c) => [...c, { text: remark.trim(), quote: s.label }]);
                            setCommenting(null);
                            setRemark("");
                            setSent(false);
                          }}
                        >
                          Add comment
                        </Button>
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
                  <IconButton
                    size="sm"
                    label={`Remove the comment on ${c.quote}`}
                    icon={<Icon name="close" size={12} />}
                    onClick={() => setComments((all) => all.filter((x) => x !== c))}
                  />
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
                value={added}
                onChange={(e) => setAdded(e.target.value)}
              />
              <Button type="submit" size="sm" variant="secondary" disabled={!added.trim()}>
                Add
              </Button>
            </form>
          )}
          {readOnly && <p className="sf-muted">{readOnly}</p>}
          {locked && <p className="sf-muted">{STALE_TEXT} Your edits are kept.</p>}
          {started && (
            <p className="sf-fx-note sf-s" data-s="fail" role="alert">
              <Icon name="warn" /> A step you removed has started. Discard your edits to continue.
            </p>
          )}
          {onSave && dirty && !replaced && (
            <div className="sf-tw__save">
              <p className="sf-muted" role="status">
                {waiting
                  ? "Sent. Waiting for the new version."
                  : "Not saved. Saving replaces the version you reviewed."}
              </p>
              <Button
                size="sm"
                variant="ghost"
                disabled={waiting}
                onClick={() => {
                  setDraft(null);
                  setComments([]);
                }}
              >
                Discard
              </Button>
              <Button
                size="sm"
                loading={state.pending}
                disabled={!editing || waiting || started || state.loading}
                onClick={() => {
                  if (!current) return;
                  setSent(true);
                  onSave(detail.run.id, draft?.hash ?? current.hash, [...shown], comments);
                }}
              >
                Save plan
              </Button>
            </div>
          )}
          {state.error !== null && sent && (
            <p className="sf-fx-note sf-s" data-s="fail" role="alert">
              <Icon name="warn" /> {state.error}
              <Button size="sm" variant="secondary" onClick={onReload}>
                Reload
              </Button>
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
  started,
}: {
  meter: ContextMeter | null;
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
      <CardHeader title="Context Window" titleAs="h2" description={stageName(meter.stage)} />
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
  const { state, scope, detail, messages, choices, choice, sources, plan, steps, context } = props;
  const { onChoice, onSources, onNewTask, onReload } = props;
  const id = useId();
  const shellStale = useContext(ReviewLock);
  const locked = shellStale || state.stale;
  const narrow = useMedia("(max-width: 1180px)");
  const [tab, setTab] = useState<"thread" | "plan">("thread");
  const [mode, setMode] = useState<Mode>(choice?.mode ?? "local-isolated");
  const [changing, setChanging] = useState(false);
  const [other, setOther] = useState<Choice | null>(null);
  const [fold] = useState(sessionFolder);
  const log = useMemo(() => fold(messages), [fold, messages]);
  const entries = useMemo(() => conversation(detail, log.lines), [detail, log]);
  const streaming = useMemo(() => isStreaming(messages), [messages]);
  const openGates = useTabLink("gates");
  const pendingCard = useRef<HTMLFieldSetElement>(null);
  const scrolled = useRef({ thread: 0, plan: 0 });
  const restore = useRef(false);
  const question = detail?.question;
  const offscreen = useOffscreen(pendingCard, question?.questionId);
  const ready = sources.filter((s) => s.status === "ready");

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
    if (state.loading)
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
            <Button size="sm" onClick={() => onNewTask(choice, ready)}>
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
  const hold = locked
    ? STALE_TEXT
    : state.loading
      ? "Refreshing. Sending is back in a moment."
      : state.pending
        ? "Waiting for the last request to finish."
        : null;
  const open = (detail.approvals ?? []).filter((a) => a.status === "open");
  const latest = detail.events.findLast((e) => e.type === "stage.started");
  const choose = (next: Mode) => {
    setMode(next);
    const offered = choicesFor(choices, scope.repo, next).filter((c) => c.unavailable === null);
    if (offered.length === 1 && offered[0]) onChoice(offered[0]);
  };
  const urls = sources.map((s) => s.url);
  const runKey = [scope.repo, scope.worktree?.path ?? "", run.id].join("|");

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
                    disabled={other?.mode !== mode}
                    onClick={() => {
                      setChanging(false);
                      onNewTask(other, ready);
                    }}
                  >
                    Start a new task with this
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setChanging(false)}>
                    Keep the current run
                  </Button>
                </>
              ) : (
                <Button size="sm" variant="secondary" onClick={() => onNewTask(choice, ready)}>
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
          streaming={streaming}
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
              <Button size="sm" disabled={locked} onClick={() => props.onReview(a.approvalId)}>
                Review
              </Button>
            }
          />
          <CardContent>
            {a.bindsTo.map((b) => (
              <p key={`${b.name}:${b.hash}`} className="sf-muted">
                {b.name}{" "}
                <code className={locked ? "sf-struck" : undefined} title={b.hash}>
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
            canGuide={props.canGuide}
            hold={hold}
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
        detail={detail}
        plan={plan}
        steps={steps}
        locked={locked}
        onSave={props.onSavePlan}
        onReload={onReload}
      />
      <ContextWindow
        meter={context}
        started={latest?.type === "stage.started" ? latest.payload : undefined}
      />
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
      {state.stale && !shellStale && <StaleNote onReload={onReload} />}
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
