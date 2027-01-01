// SPDX-License-Identifier: Apache-2.0
/**
 * The frame around every factory screen: where you are, what is running, what waits for you, and
 * the one way to start a task. The routed screen is its child.
 *
 * It owns no route, theme or data. It links to the app's existing screens and reports intents; the
 * owner decides. A task is created only through `onCreate`, with exactly the scope and provider
 * shown, and an answer that arrives after the person moved on never moves them back.
 */
import type {
  ApiError,
  HealthResponse,
  InboxItem,
  InboxResponse,
  MeResponse,
  RunActionRequest,
  RunActionResponse,
  RunId,
  RunSummary,
  RunsResponse,
  Sha256,
  WorkItemCreated,
  WorkItemCreateRequest,
  WorktreeResourceView,
} from "@agentrail/contracts";
import {
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { plural } from "../../lib/format.ts";
import { mayCreateWork, replicaText, viewerOf } from "../../model/access.ts";
import { RUN_STATE_LABEL, semanticOfRun } from "../../model/states.ts";
import { AgentRailLogo } from "../brand.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Kbd } from "../ui/kbd.tsx";
import { Select } from "../ui/select.tsx";
import { Loading, Skeleton } from "../ui/skeleton.tsx";
import { Switch } from "../ui/switch.tsx";
import { TextArea } from "../ui/text-area.tsx";
import { TextField } from "../ui/text-field.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import {
  choicesFor,
  createKeep,
  ExecutionPicker,
  hasMod,
  Icon,
  type IconName,
  isMac,
  type Keep,
  KeepDrafts,
  type KeyPress,
  keyOf,
  LoadError,
  modeLabel,
  pressOf,
  ShellGuardContext,
  type Source,
  SourceChips,
  StaleNote,
  Status,
  sourceRef,
  sourcesIn,
  useKept,
} from "./ThreadWorkspace.tsx";

export type Surface = "threads" | "needs" | "pulls" | "fleet" | "guardrails" | "setup";
export type Scope = { repo: string; worktree: WorktreeResourceView | null; runId: RunId | null };
export type Mode = "local-isolated" | "direct-local" | "cloud-microvm";
export type Choice = {
  repo: string;
  mode: Mode;
  providerId: string;
  label: string;
  unavailable: string | null;
};
export type Launch = {
  item: WorkItemCreateRequest;
  scope: Scope;
  choice: Choice;
  sources: string[];
};
export type ViewState = {
  loading: boolean;
  pending: boolean;
  error: string | null;
  stale: boolean;
};
export type Revision = { runId: RunId; hash: Sha256; baseSha: string; headSha: string };
export type Act = (id: RunId, request: RunActionRequest) => Promise<RunActionResponse>;
export interface Props {
  state: ViewState;
  health: HealthResponse | null;
  viewer: MeResponse | null;
  scope: Scope;
  scopes: readonly Scope[];
  choices: readonly Choice[];
  onResolveSources?: (
    repo: string,
    urls: string[],
  ) => Promise<readonly { url: string; title: string | null; error: string | null }[]>;
  current: Surface;
  runs: RunsResponse;
  inbox: InboxResponse;
  theme: "light" | "dark";
  children: ReactNode;
  onTheme: (value: Props["theme"]) => void;
  onNavigate: (surface: Surface, scope: Scope) => void;
  onCreate?: (draft: Launch) => Promise<WorkItemCreated | ApiError>;
  onReload: () => void;
}

/* ------------------------------------------------------------------ what the frame shows */

/** Where each destination is. A click and a link opened in a new tab both go here. */
export const DESTINATION_PATHS = {
  threads: "/threads",
  needs: "/inbox",
  pulls: "/prs",
  fleet: "/fleet",
  guardrails: "/guardrails",
  setup: "/setup",
} as const satisfies Record<Surface, string>;

/** The six destinations in their fixed order. */
export const DESTINATIONS: readonly {
  id: Surface;
  label: string;
  href: string;
  icon: IconName;
}[] = [
  { id: "threads", label: "Threads", href: DESTINATION_PATHS.threads, icon: "thread" },
  { id: "needs", label: "Needs you", href: DESTINATION_PATHS.needs, icon: "inbox" },
  { id: "pulls", label: "Pull requests", href: DESTINATION_PATHS.pulls, icon: "branch" },
  { id: "fleet", label: "Fleet & Schedules", href: DESTINATION_PATHS.fleet, icon: "fleet" },
  {
    id: "guardrails",
    label: "Guardrails & Evals",
    href: DESTINATION_PATHS.guardrails,
    icon: "shield",
  },
  { id: "setup", label: "Setup, Prompts & Usage", href: DESTINATION_PATHS.setup, icon: "gear" },
];

const LIVE = new Set<RunSummary["status"]>([
  "provisioning",
  "running",
  "verifying",
  "applying",
  "verifying_live",
  "rolling_back",
]);

const reposOf = (scopes: readonly Scope[]): string[] => [...new Set(scopes.map((s) => s.repo))];

/**
 * The repository a run belongs to, as recorded: its change's, or the scope that names the run. A
 * factory with one repository has only that one. Never guessed from a local path.
 */
export const repoOfRun = (run: RunSummary, scopes: readonly Scope[]): string | undefined =>
  placeRuns(scopes)(run);

/** `repoOfRun` for many runs: the scopes are read once. */
export function placeRuns(scopes: readonly Scope[]): (run: RunSummary) => string | undefined {
  const named = new Map<string, string>();
  for (const s of scopes)
    for (const id of [s.runId, s.worktree?.activeRunId])
      if (id && !named.has(id)) named.set(id, s.repo);
  const repos = reposOf(scopes);
  const only = repos.length === 1 ? repos[0] : undefined;
  return (run) => run.artifact?.git?.repo ?? named.get(run.id) ?? only;
}

export function scopedRuns(
  runs: readonly RunSummary[],
  repo: string,
  scopes: readonly Scope[],
): { runs: RunSummary[]; live: number; unplaced: number } {
  const place = placeRuns(scopes);
  const mine: RunSummary[] = [];
  let live = 0;
  let unplaced = 0;
  for (const r of runs) {
    const at = place(r);
    if (at === repo) mine.push(r);
    if (!LIVE.has(r.status)) continue;
    if (at === repo) live += 1;
    else if (at === undefined) unplaced += 1;
  }
  return { runs: mine.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), live, unplaced };
}

/** The rows that wait for this viewer and that they can act on. */
export const waitingForViewer = (inbox: readonly InboxItem[]): InboxItem[] =>
  inbox.filter((i) => i.mine && i.actions.some((a) => a.disabledReason === undefined));

/** Why this node takes no writes, or undefined when it does. */
export function readOnlyReason(health: HealthResponse | null): string | undefined {
  if (!health) return "The factory server hasn't answered.";
  const node = health.node;
  if (node?.role === "replica") return `${replicaText(node)}.`;
  if (node?.authority === "handing_off") return "This coordinator is handing over to another node.";
  if (node?.authority === "retired") return "This coordinator is retired.";
  if (node?.authority === "recovering") return "This coordinator is still recovering.";
  return undefined;
}

const UNREACHABLE = "The factory can't be reached, so nothing can be sent.";

/** Why no task can be created here at all, whatever the form says. */
export function createBlock(p: Pick<Props, "state" | "health" | "viewer" | "scopes" | "onCreate">) {
  if (p.state.loading) return "Still loading what you can do here.";
  if (p.state.error !== null) return UNREACHABLE;
  const closed = readOnlyReason(p.health);
  if (closed) return closed;
  if (!p.onCreate) return "This factory can't start tasks from here yet.";
  if (!p.viewer) return "Sign in to start a task.";
  if (!mayCreateWork(viewerOf(p.viewer), p.health?.node))
    return "Starting tasks needs the requester role.";
  if (p.state.stale) return "This view is out of date. Reload first.";
  if (p.scopes.length === 0) return "Add a repository in Setup first.";
  return undefined;
}

const NODE_ROLE = { solo: "Solo", coordinator: "Coordinator", replica: "Replica" } as const;
const VIA: Record<string, string> = {
  loopback: "This machine",
  owner_socket: "Owner socket on this machine",
};

/** What keeps a run apart from this machine, only as far as it was reported. */
export function trustFacts(
  health: HealthResponse | null,
  viewer: MeResponse | null,
  run: RunSummary | undefined,
): { role: string; readOnly: string | undefined; facts: { name: string; value: string }[] } {
  const role = !health ? "Unknown" : health.node ? NODE_ROLE[health.node.role] : "Solo";
  const isolation = run?.isolation;
  return {
    role,
    readOnly: readOnlyReason(health),
    facts: [
      { name: "Node", value: health?.node ? `${role} (${health.node.id})` : role },
      {
        name: "Connection",
        value: viewer?.via ? (VIA[viewer.via] ?? viewer.via.replaceAll("_", " ")) : "Not reported",
      },
      {
        name: "Isolation",
        value: !run
          ? "No run selected"
          : isolation === "direct"
            ? "None: runs directly on the machine"
            : (isolation?.replaceAll("_", " ") ?? "Unknown"),
      },
      { name: "Pool", value: run ? (run.pool ?? "Not reported") : "No run selected" },
    ],
  };
}

/** The shell's own keys. Letters are for reading, never for someone who is typing. */
export function shellKey(
  e: KeyPress,
  at: { mac: boolean; editing: boolean; terminal: boolean; dialog: boolean },
): "command" | "new" | undefined {
  if (e.isComposing || e.repeat || e.altKey || e.shiftKey || at.dialog || at.terminal)
    return undefined;
  if (hasMod(e, at.mac)) return e.key.toLowerCase() === "k" ? "command" : undefined;
  if (e.ctrlKey || e.metaKey || at.editing) return undefined;
  return e.key.toLowerCase() === "n" ? "new" : undefined;
}

/* ------------------------------------------------------------------ the new task draft */

export type Draft = {
  text: string;
  repo: string;
  /** Null: no particular worktree */
  worktree: string | null;
  mode: Mode;
  providerId: string | null;
  /** Links in the text that were taken off the task, by id */
  dropped: readonly string[];
};

export const emptyDraft = (scope: Scope): Draft => ({
  text: "",
  repo: scope.repo,
  worktree: scope.worktree?.path ?? null,
  mode: "local-isolated",
  providerId: null,
  dropped: [],
});

/** New text. A link that left it and comes back later is attached again. */
export const withText = (d: Draft, text: string): Draft => {
  const links = new Set(sourcesIn(text).map((r) => r.id));
  return { ...d, text, dropped: d.dropped.filter((id) => links.has(id)) };
};

const only = (choices: readonly Choice[], repo: string, mode: Mode): string | null => {
  const open = choicesFor(choices, repo, mode).filter((c) => c.unavailable === null);
  return open.length === 1 && open[0] ? open[0].providerId : null;
};

/** The provider the draft names, if the repository really offers it that way right now. */
export const draftChoice = (d: Draft, choices: readonly Choice[]): Choice | null => {
  const id = d.providerId ?? only(choices, d.repo, d.mode);
  return (
    choicesFor(choices, d.repo, d.mode).find(
      (c) => c.providerId === id && c.unavailable === null,
    ) ?? null
  );
};

/** Another repository: its own worktrees, and the provider only if it is offered there as well. */
export function withRepo(d: Draft, repo: string, choices: readonly Choice[]): Draft {
  if (repo === d.repo) return d;
  const next = { ...d, repo, worktree: null };
  return draftChoice(next, choices) ? next : { ...next, providerId: null };
}

/** The first line that says something is the title; the rest is the body. */
export function taskText(text: string): { title: string; body?: string } {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.trim() !== "");
  if (at < 0) return { title: "" };
  const body = lines
    .slice(at + 1)
    .join("\n")
    .trim();
  return { title: (lines[at] ?? "").trim(), ...(body ? { body } : {}) };
}

/** The exact request the form stands for, or what is still missing from it. */
export function launchOf(
  d: Draft,
  p: Pick<Props, "scopes" | "choices">,
  sources: readonly Source[],
): { ok: true; launch: Launch } | { ok: false; why: string } {
  const { title, body } = taskText(d.text);
  if (!title) return { ok: false, why: "Say what you want done." };
  if (title.length > 200)
    return { ok: false, why: "Keep the first line under 200 characters. Put the rest below it." };
  if (!d.repo) return { ok: false, why: "Choose a repository." };
  const row = p.scopes.find(
    (s) => s.repo === d.repo && (d.worktree === null || s.worktree?.path === d.worktree),
  );
  if (!row) return { ok: false, why: "That worktree is gone. Choose another." };
  const choice = draftChoice(d, p.choices);
  if (!choice) return { ok: false, why: "Choose a provider that can run this." };
  if (sources.some((s) => s.status === "resolving"))
    return { ok: false, why: "Still looking up the attached links." };
  return {
    ok: true,
    launch: {
      item: { title, repo: d.repo, ...(body ? { body } : {}) },
      scope: {
        repo: d.repo,
        worktree: d.worktree === null ? null : row.worktree,
        runId: null,
      },
      choice,
      sources: sources.filter((s) => s.status === "ready").map((s) => s.url),
    },
  };
}

export const scopeKey = (s: Scope): string => [s.repo, s.worktree?.path ?? ""].join("|");

/* ------------------------------------------------------------------ a searchable list */

type Row = { id: string; label: string; detail?: string; group: string; tag?: ReactNode };

/** Rows whose words all appear somewhere in the row, in their given order. */
export function matching<T extends Row>(rows: readonly T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((r) => {
    const text = `${r.group} ${r.label} ${r.detail ?? ""}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/** The rows as they are drawn: group by group, each where its first row stood. */
export function byGroup<T extends Row>(rows: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const r of rows) {
    const group = groups.get(r.group);
    if (group) group.push(r);
    else groups.set(r.group, [r]);
  }
  return groups;
}

/** The focus stays in the field; the arrows move the marked row and Enter takes it. */
function Picker({
  label,
  placeholder,
  rows,
  onPick,
}: {
  label: string;
  placeholder: string;
  rows: readonly Row[];
  onPick: (id: string) => void;
}) {
  const id = useId();
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const groups = byGroup(matching(rows, query));
  const found = [...groups.values()].flat();
  const marked = Math.min(at, found.length - 1);
  const row = found[marked];
  const places = new Map(found.map((r, i) => [r.id, i]));
  const optionId = (r: Row) => `${id}-${places.get(r.id)}`;
  const active = row ? optionId(row) : undefined;
  useEffect(() => {
    if (active) document.getElementById(active)?.scrollIntoView({ block: "nearest" });
  }, [active]);
  return (
    <div className="sf-fsh__picker">
      <TextField
        data-autofocus=""
        role="combobox"
        aria-label={label}
        aria-expanded={found.length > 0}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={active}
        autoComplete="off"
        placeholder={placeholder}
        prefix={<Icon name="search" />}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setAt(0);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
          if (step && found.length > 0) {
            e.preventDefault();
            setAt((marked + step + found.length) % found.length);
          } else if (e.key === "Enter" && row) {
            e.preventDefault();
            onPick(row.id);
          }
        }}
      />
      <div id={`${id}-list`} role="listbox" aria-label={label} className="sf-fsh__list">
        {[...groups].map(([g, members]) => (
          // biome-ignore lint/a11y/useSemanticElements: a listbox groups its options with role=group
          <div key={g} role="group" aria-label={g}>
            <p className="sf-fsh__group" aria-hidden="true">
              {g}
            </p>
            {members.map((r) => (
              // biome-ignore lint/a11y/useFocusableInteractive: as above
              // biome-ignore lint/a11y/useKeyWithClickEvents: Enter in the field takes the marked row
              <div
                key={r.id}
                id={optionId(r)}
                role="option"
                aria-selected={r === row}
                className="sf-fsh__row"
                onPointerMove={() => r !== row && setAt(places.get(r.id) ?? 0)}
                onClick={() => onPick(r.id)}
              >
                <span>
                  {r.label}
                  {r.detail && <span className="sf-muted">{r.detail}</span>}
                </span>
                {r.tag}
              </div>
            ))}
          </div>
        ))}
      </div>
      {found.length === 0 && (
        <p className="sf-muted" role="status">
          Nothing matches.
        </p>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ new task */

type Creating =
  | { at: "idle" }
  | { at: "sending" }
  | { at: "refused"; text: string }
  /** Nobody knows whether the task exists. `checked`: the person has reloaded since. */
  | { at: "unknown"; text: string; checked: boolean; draft: Draft };
const NOT_CREATING: Creating = { at: "idle" };

function NewTask({
  shell,
  draft,
  blocked,
  creating,
  onDraft,
  onCreate,
  onReload,
  onExists,
  onClose,
}: {
  shell: Pick<Props, "scopes" | "choices" | "onResolveSources" | "state">;
  draft: Draft;
  blocked: string | undefined;
  creating: Creating;
  onDraft: (change: (d: Draft) => Draft) => void;
  onCreate: (launch: Launch) => void;
  onReload: () => void;
  onExists: () => void;
  onClose: () => void;
}) {
  const { scopes, choices, onResolveSources } = shell;
  const [attempt, setAttempt] = useState(0);
  const [found, setFound] = useState<
    Record<string, { title: string | null; error: string | null }>
  >({});
  const [shown, setShown] = useState(false);
  const task = useRef<HTMLTextAreaElement>(null);
  const refs = sourcesIn(draft.text).filter((r) => !draft.dropped.includes(r.id));
  const at = (url: string) => `${draft.repo} ${url}`;
  const wanted = refs.map((r) => r.url).join(" ");
  const resolve = useRef(onResolveSources);
  const have = useRef(found);
  useLayoutEffect(() => {
    resolve.current = onResolveSources;
    have.current = found;
  });
  const canResolve = onResolveSources !== undefined;

  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry asks again for the same links
  useEffect(() => {
    const repo = draft.repo;
    const urls = wanted.split(" ").filter((u) => u && !have.current[`${repo} ${u}`]);
    if (!repo || urls.length === 0 || !canResolve) return;
    let current = true;
    const keep = (rows: readonly { url: string; title: string | null; error: string | null }[]) => {
      // A link that was removed, or a repository that changed, has no use for a late answer
      if (!current) return;
      const byUrl = new Map(rows.map((r) => [sourceRef(r.url)?.id ?? r.url, r]));
      setFound((all) => {
        const next = { ...all };
        for (const u of urls) {
          const row = byUrl.get(sourceRef(u)?.id ?? u);
          next[`${repo} ${u}`] = {
            title: row?.title ?? null,
            error: row ? row.error : "The factory didn't answer for this link.",
          };
        }
        return next;
      });
    };
    // Typing a link shouldn't look up every prefix of it
    const timer = setTimeout(() => {
      resolve.current?.(repo, urls).then(keep, () => {
        keep(urls.map((url) => ({ url, title: null, error: "The lookup didn't finish." })));
      });
    }, 250);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [draft.repo, wanted, attempt, canResolve]);

  const sources: Source[] = refs.map((r) => {
    const row = found[at(r.url)];
    return {
      service: r.service,
      url: r.url,
      title: row?.title ?? null,
      status: !row ? "resolving" : row.error === null ? "ready" : "failed",
    };
  });
  const attached = onResolveSources ? sources : [];
  const result = launchOf(draft, { scopes, choices }, attached);
  const sending = creating.at === "sending" || shell.state.pending;
  const mustCheck =
    creating.at === "unknown" &&
    (!creating.checked || shell.state.loading || shell.state.error !== null);
  const why = blocked ?? (result.ok ? undefined : result.why);
  const submit = () => {
    setShown(true);
    if (sending || mustCheck || blocked || !result.ok) return;
    onCreate(result.launch);
  };
  const worktrees = scopes.flatMap((s) =>
    s.repo === draft.repo && s.worktree ? [s.worktree] : [],
  );
  const choice = draftChoice(draft, choices);

  return (
    <Dialog
      open
      className="sf-fsh__dialog"
      width={620}
      title="New task"
      initialFocus={task}
      onOpenChange={(open) => !open && onClose()}
      onKeyDown={(e) => {
        const press = pressOf(e);
        // An open list takes Enter for itself, and what it chose isn't in this draft yet
        if (e.defaultPrevented) return;
        if (press.key !== "Enter" || !hasMod(press, isMac()) || press.repeat || press.isComposing)
          return;
        e.preventDefault();
        submit();
      }}
      footer={
        <>
          <Button size="sm" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            size="sm"
            loading={sending}
            disabled={mustCheck || blocked !== undefined || !result.ok}
            aria-keyshortcuts="Meta+Enter Control+Enter"
            iconRight={<Kbd keys={["mod", "enter"]} />}
            onClick={submit}
          >
            {creating.at === "unknown" ? "Create again" : "Create"}
          </Button>
        </>
      }
    >
      <div className="sf-fsh__form">
        <TextArea
          ref={task}
          label="What should be done?"
          hint="The first line is the title."
          minRows={3}
          value={draft.text}
          onChange={(e) => {
            const text = e.target.value;
            onDraft((d) => withText(d, text));
          }}
        />
        <div className="sf-fsh__pair">
          <Select
            label="Repository"
            value={draft.repo || null}
            options={reposOf(scopes).map((r) => ({ value: r, label: r }))}
            onChange={(repo) => onDraft((d) => withRepo(d, repo, choices))}
          />
          <Select
            label="Worktree"
            value={draft.worktree ?? ""}
            options={[
              { value: "", label: "Not tied to one" },
              ...worktrees.map((w) => ({
                value: w.path,
                label: w.branch ?? w.path,
                ...(w.stale ? { description: "Stale" } : {}),
              })),
            ]}
            onChange={(path) => onDraft((d) => ({ ...d, worktree: path || null }))}
          />
        </div>
        <ExecutionPicker
          choices={choices}
          repo={draft.repo}
          mode={draft.mode}
          choice={choice}
          onMode={(mode) => onDraft((d) => ({ ...d, mode, providerId: null }))}
          onChoice={(c) => onDraft((d) => ({ ...d, providerId: c.providerId }))}
        />
        <SourceChips
          sources={attached}
          errors={Object.fromEntries(refs.map((r) => [r.url, found[at(r.url)]?.error ?? ""]))}
          onRetry={(url) => {
            setFound(({ [at(url)]: _, ...rest }) => rest);
            setAttempt((n) => n + 1);
          }}
          onRemove={(url) => {
            const id = sourceRef(url)?.id;
            if (id) onDraft((d) => ({ ...d, dropped: [...d.dropped, id] }));
          }}
        />
        {!onResolveSources && refs.length > 0 && (
          <p className="sf-muted">
            {plural(refs.length, "link")} in the text can't be looked up here. The agent sees the
            address only.
          </p>
        )}
        <p className="sf-fsh__summary" role="status">
          {choice
            ? `Runs in ${draft.repo}${draft.worktree ? `, ${worktrees.find((w) => w.path === draft.worktree)?.branch ?? draft.worktree}` : ""} with ${choice.label}, ${modeLabel(choice.mode)}.`
            : "No provider chosen yet."}
        </p>
        {why && (blocked || shown || draft.text.trim() !== "") && (
          <p className="sf-fx-note sf-s" data-s="waiting">
            <Icon name="warn" /> {why}
          </p>
        )}
        {creating.at === "refused" && (
          <p className="sf-fx-note sf-s" data-s="fail" role="alert">
            <Icon name="warn" /> {creating.text} Your text is kept.
          </p>
        )}
        {creating.at === "unknown" && (
          <div className="sf-fx-note sf-s" data-s="fail" role="alert">
            <Icon name="warn" />
            <span>
              {creating.text} The task may already exist.{" "}
              {creating.checked
                ? "Look under recent threads before you create it again."
                : "Reload to see whether it does."}
            </span>
            <Button size="sm" variant="secondary" onClick={onReload}>
              Reload
            </Button>
            {creating.checked && (
              <Button size="sm" variant="ghost" disabled={mustCheck} onClick={onExists}>
                It exists
              </Button>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ the frame */

type Open = "command" | "switch" | "task" | "trust" | null;
type Notice = { text: string; open?: Scope };

const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), select, textarea, [tabindex]:not([tabindex="-1"])';

/** Whose drafts are kept. While nobody is known, they are out of sight, not gone. */
export type Owner = {
  id: string | undefined;
  turn: number;
  away: boolean;
  keep: Keep;
  lobby: Keep;
};
export const firstOwner = (viewer: string | undefined): Owner => ({
  id: viewer,
  turn: 0,
  away: viewer === undefined,
  keep: createKeep(),
  lobby: createKeep(),
});
export function ownerFor(now: Owner, viewer: string | undefined): Owner {
  if (viewer === undefined) return now.away ? now : { ...now, away: true, lobby: createKeep() };
  if (now.id === viewer) return now.away ? { ...now, away: false } : now;
  // Nothing passes from one person to another, nor from nobody to the first who signs in
  return { ...now, id: viewer, turn: now.turn + 1, away: false, keep: createKeep() };
}

/** Another viewer starts clean: nobody finds, or sends, what the last one left unsent. */
export function FactoryShell(props: Props) {
  const viewer = props.viewer?.id;
  const [last, setLast] = useState(() => firstOwner(viewer));
  const owner = ownerFor(last, viewer);
  if (owner !== last) setLast(owner);
  return (
    <KeepDrafts
      key={owner.away ? "away" : `viewer ${owner.turn}`}
      keep={owner.away ? owner.lobby : owner.keep}
    >
      <Frame {...props} />
    </KeepDrafts>
  );
}

const NOWHERE: Scope = { repo: "", worktree: null, runId: null };
const NO_SCOPES: readonly Scope[] = [];

function Frame(props: Props) {
  const { state, health, viewer, current, onNavigate, onReload } = props;
  // What a person may see depends on who it is, so nothing is shown until that is known. The
  // names of repositories, branches and runs are part of it.
  const known = viewer !== null;
  const scope = known ? props.scope : NOWHERE;
  const scopes = known ? props.scopes : NO_SCOPES;
  const id = useId();
  const [open, setOpen] = useState<Open>(null);
  const [drawer, setDrawer] = useState(false);
  // Kept with the viewer's other drafts, so an answer finds them even if this frame is gone by then
  const [written, write] = useKept<Draft | null>(keyOf("task"), null);
  const [creating, setCreating] = useKept<Creating>(keyOf("creating"), NOT_CREATING);
  const [notice, setNotice] = useKept<Notice | null>(keyOf("notice"), null);
  const untouched = useMemo(() => emptyDraft(scope), [scope]);
  const draft = written ?? untouched;
  const [leaving, setLeaving] = useState<Scope | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const menu = useRef<HTMLButtonElement>(null);
  const rail = useRef<HTMLElement>(null);
  const switched = useRef(false);
  const key = scopeKey(scope);
  useEffect(() => {
    if (switched.current && key) heading.current?.focus();
    switched.current = false;
  }, [key]);
  // Moves on whenever the form closes or opens, the person goes anywhere, or this frame goes away
  const visit = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each of these ends a visit
  useLayoutEffect(
    () => () => {
      visit.current += 1;
    },
    [key, scope.runId, current, open],
  );

  const { runs, live, unplaced } = useMemo(
    () => scopedRuns(viewer ? props.runs : [], scope.repo, scopes),
    [viewer, props.runs, scope.repo, scopes],
  );
  const waiting = known ? waitingForViewer(props.inbox) : [];
  const run = known ? props.runs.find((r) => r.id === scope.runId) : undefined;
  const trust = trustFacts(health, viewer, run);
  const blocked = createBlock(props);
  const reason =
    readOnlyReason(health) ??
    (viewer ? null : "Sign in to act on this.") ??
    (state.error !== null ? UNREACHABLE : null);
  const guard = useMemo(() => ({ stale: state.stale, reason }), [state.stale, reason]);
  const dirty = draft.text.trim() !== "";
  const place = DESTINATIONS.find((d) => d.id === current);
  const branch = scope.worktree?.branch ?? (scope.worktree ? "detached" : null);

  const go = (surface: Surface, to: Scope) => {
    setDrawer(false);
    setOpen(null);
    onNavigate(surface, to);
  };
  const follow = (e: ReactMouseEvent, surface: Surface, to: Scope) => {
    // A modified click opens the link itself, in a new tab or window
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    go(surface, to);
  };
  const newTask = () => {
    if (!known) return;
    // An untouched form follows the scope; one with text in it keeps what it was written for
    if (!dirty) write(() => null);
    setOpen("task");
  };
  const enter = (to: Scope) => {
    switched.current = scopeKey(to) !== key;
    setLeaving(null);
    go(current, { ...to, runId: null });
  };
  const create = async (launch: Launch, submitted: Draft) => {
    if (!props.onCreate) return;
    let free = false;
    setCreating((now) => {
      free = now.at !== "sending";
      return free ? { at: "sending" } : now;
    });
    if (!free) return;
    const from = visit.current;
    setNotice(() => null);
    const unsure = (text: string) =>
      setCreating(() => ({ at: "unknown", text, checked: false, draft: submitted }));
    let made: WorkItemCreated | ApiError;
    try {
      made = await props.onCreate(launch);
    } catch {
      return unsure("The connection dropped before the factory answered.");
    }
    // Only a refusal with a code is known to have created nothing
    if (!made.ok && !made.code) return unsure(`${made.error}.`);
    setCreating(() => NOT_CREATING);
    /** The form that sent it is still open, in the same place, for the same viewer */
    const here = visit.current === from;
    // Only the draft that was sent goes. One that changed since is the next task.
    let unchanged = false;
    const sent = made.ok;
    write((d) => {
      unchanged = d === submitted;
      return unchanged && sent ? null : d;
    });
    if (!made.ok) {
      const { error } = made;
      if (here && unchanged) setCreating(() => ({ at: "refused", text: error }));
      else setNotice(() => ({ text: `“${launch.item.title}” wasn't created: ${error}` }));
      return;
    }
    const to = { ...launch.scope, runId: made.runId };
    const text = made.duplicate
      ? "An open task with this title already has a run, so no second one was started."
      : `“${launch.item.title}” was created.`;
    if (here && unchanged) {
      setNotice(() => (made.duplicate ? { text } : null));
      setOpen(null);
      setDrawer(false);
      onNavigate("threads", to);
    } else setNotice(() => ({ text: `${text} It is in ${to.repo}.`, open: to }));
  };

  const onShellKey = (e: KeyboardEvent) => {
    const el = e.target instanceof Element ? e.target : null;
    const what = shellKey(e, {
      mac: isMac(),
      editing: Boolean(
        el?.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])"),
      ),
      terminal: Boolean(el?.closest(".xterm, [data-terminal]")),
      dialog: document.querySelector("dialog[open]") !== null,
    });
    if (!what || e.defaultPrevented) return;
    e.preventDefault();
    if (what === "new") newTask();
    else setOpen("command");
  };
  const keys = useRef(onShellKey);
  useLayoutEffect(() => {
    keys.current = onShellKey;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    if (!drawer) return;
    rail.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    const wide = window.matchMedia("(min-width: 901px)");
    const close = () => wide.matches && setDrawer(false);
    wide.addEventListener("change", close);
    return () => wide.removeEventListener("change", close);
  }, [drawer]);
  const cancelDrawer = () => {
    setDrawer(false);
    // The page behind is inert until the drawer has closed
    requestAnimationFrame(() => menu.current?.focus());
  };

  const commands: (Row & { run: () => void })[] = [
    ...(known ? [{ id: "new", group: "Actions", label: "New task", run: newTask }] : []),
    ...(scopes.length > 0
      ? [
          {
            id: "switch",
            group: "Actions",
            label: "Switch repository or worktree",
            run: () => setOpen("switch"),
          },
        ]
      : []),
    ...DESTINATIONS.map((d) => ({
      id: d.id,
      group: "Go to",
      label: d.label,
      detail: scope.repo,
      run: () => go(d.id, { ...scope, runId: null }),
    })),
    ...waiting.map((i) => ({
      id: `wait:${i.id}`,
      group: "Waiting for you",
      label: i.title,
      detail: i.why,
      run: () => {
        const of = props.runs.find((r) => r.id === i.run.id);
        const repo = of && repoOfRun(of, scopes);
        go("needs", {
          repo: repo ?? scope.repo,
          worktree: repo === undefined || repo === scope.repo ? scope.worktree : null,
          runId: i.run.id,
        });
      },
    })),
  ];
  const places: (Row & { to: Scope })[] = scopes.map((s, i) => ({
    id: String(i),
    group: s.repo,
    label: s.worktree ? (s.worktree.branch ?? "Detached worktree") : "Whole repository",
    detail: [
      s.worktree?.main && "main checkout",
      s.worktree?.activeRunId && `run ${s.worktree.activeRunId}`,
    ]
      .filter(Boolean)
      .join(" · "),
    tag: s.worktree?.stale ? <Status tone="stale">Stale</Status> : undefined,
    to: s,
  }));

  const emptyShell = scopes.length === 0 && !state.loading && state.error === null;
  const noRuns =
    current === "threads" &&
    scope.runId === null &&
    runs.length === 0 &&
    unplaced === 0 &&
    !state.loading &&
    state.error === null;

  return (
    <div className="sf-fsh" data-stale={state.stale || undefined}>
      <a className="sf-fsh__skip" href={`#${id}-main`} inert={drawer}>
        Skip to content
      </a>
      {drawer && (
        // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes the drawer from the keyboard
        // biome-ignore lint/a11y/noStaticElementInteractions: as above
        <div className="sf-fsh__scrim" onClick={cancelDrawer} />
      )}
      <aside
        ref={rail}
        id={`${id}-rail`}
        className="sf-fsh__rail"
        data-open={drawer || undefined}
        aria-label="Factory navigation"
        {...(drawer ? { role: "dialog", "aria-modal": true } : {})}
        onKeyDown={(e) => {
          if (!drawer) return;
          if (e.key === "Escape") {
            e.stopPropagation();
            cancelDrawer();
          }
          if (e.key !== "Tab") return;
          const all = [...(rail.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
          const edge = e.shiftKey ? all[0] : all[all.length - 1];
          if (document.activeElement !== edge) return;
          e.preventDefault();
          (e.shiftKey ? all[all.length - 1] : all[0])?.focus();
        }}
      >
        <nav aria-label="Factory">
          <div className="sf-fsh__brand">
            <AgentRailLogo height={18} />
            <span className="sf-sr">AgentRail factory</span>
            {drawer && (
              <IconButton
                size="sm"
                label="Close menu"
                icon={<Icon name="close" />}
                onClick={cancelDrawer}
              />
            )}
          </div>
          <button
            type="button"
            className="sf-fsh__scope"
            aria-haspopup="dialog"
            disabled={scopes.length === 0}
            onClick={() => setOpen("switch")}
          >
            <span>
              <strong>{scope.repo || (known ? "No repository" : "Not signed in")}</strong>
              {known && <span className="sf-muted">{branch ?? "Whole repository"}</span>}
            </span>
            <Icon name="down" size={12} />
          </button>
          <Button
            size="sm"
            variant="secondary"
            icon={<Icon name="search" />}
            iconRight={<Kbd keys={["mod", "K"]} />}
            aria-keyshortcuts="Meta+K Control+K"
            onClick={() => setOpen("command")}
          >
            Search
          </Button>
          <Button
            size="sm"
            icon={<Icon name="plus" />}
            iconRight={<Kbd keys="N" />}
            aria-keyshortcuts="N"
            disabled={!known}
            onClick={newTask}
          >
            New task
          </Button>
          <ul className="sf-fsh__links">
            {DESTINATIONS.map((d) => (
              <li key={d.id}>
                <a
                  href={d.href}
                  aria-current={d.id === current ? "page" : undefined}
                  onClick={(e) => follow(e, d.id, { ...scope, runId: null })}
                >
                  <Icon name={d.icon} />
                  <span>{d.label}</span>
                  {d.id === "needs" &&
                    (state.loading ? (
                      <span className="sf-fsh__count" title="Not known yet">
                        –<span className="sf-sr">count not known yet</span>
                      </span>
                    ) : (
                      waiting.length > 0 && (
                        <span className="sf-fsh__count">
                          {waiting.length}
                          <span className="sf-sr"> waiting for you</span>
                        </span>
                      )
                    ))}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <section className="sf-fsh__recent" aria-label="Recent threads" aria-busy={state.loading}>
          <h2>Recent threads</h2>
          {state.loading && runs.length === 0 ? (
            <>
              <Skeleton height={14} />
              <Skeleton height={14} width="80%" />
              <Skeleton height={14} width="60%" />
            </>
          ) : (
            <ul>
              {runs.slice(0, 8).map((r) => (
                <li key={r.id}>
                  <a
                    href={`/runs/${encodeURIComponent(r.id)}`}
                    aria-current={r.id === scope.runId ? "true" : undefined}
                    onClick={(e) => follow(e, "threads", { ...scope, runId: r.id })}
                  >
                    <span>{r.workItem.title}</span>
                    <Status tone={semanticOfRun(r.status)}>{RUN_STATE_LABEL[r.status]}</Status>
                  </a>
                </li>
              ))}
              {runs.length === 0 && (
                <li className="sf-muted">{known ? "None yet" : "Sign in to see them"}</li>
              )}
            </ul>
          )}
        </section>
        <footer className="sf-fsh__foot">
          <Status tone={health ? "pass" : "fail"}>
            {health ? `Connected · ${health.version}` : "Not connected"}
          </Status>
          <span>{viewer ? (viewer.displayName ?? viewer.id) : "Not signed in"}</span>
        </footer>
      </aside>

      <div className="sf-fsh__body" inert={drawer}>
        <header className="sf-fsh__head">
          <IconButton
            ref={menu}
            className="sf-fsh__menu"
            label="Menu"
            icon={<Icon name="menu" />}
            aria-expanded={drawer}
            aria-controls={`${id}-rail`}
            onClick={() => setDrawer(true)}
          />
          <div className="sf-fsh__title">
            <h1 ref={heading} tabIndex={-1}>
              {place?.label}
            </h1>
            <p className="sf-muted" title={[scope.repo, branch].filter(Boolean).join(" · ")}>
              <span>{scope.repo || (known ? "No repository" : "Not signed in")}</span>
              {branch && <span>{branch}</span>}
            </p>
          </div>
          <div className="sf-fsh__find">
            <IconButton
              label="Search and commands"
              icon={<Icon name="search" />}
              aria-keyshortcuts="Meta+K Control+K"
              onClick={() => setOpen("command")}
            />
          </div>
          <div className="sf-fsh__status">
            <Tooltip
              content={
                unplaced > 0
                  ? `${plural(unplaced, "more live run")} without a recorded repository`
                  : "Open the threads of this repository"
              }
            >
              <button
                type="button"
                className="sf-fsh__pill"
                data-live={live > 0 || undefined}
                onClick={() => go("threads", { ...scope, runId: null })}
              >
                <Icon name="play" size={12} />
                {state.loading ? "– live" : `${live} live`}
              </button>
            </Tooltip>
            <button
              type="button"
              className="sf-fsh__pill"
              aria-haspopup="dialog"
              onClick={() => setOpen("trust")}
            >
              <Icon name="shield" size={14} /> Trust Boundary
              <Badge tone={trust.readOnly ? "warning" : "neutral"}>
                {trust.readOnly ? `${trust.role}, read only` : trust.role}
              </Badge>
            </button>
            <Switch
              size="sm"
              label="Dark"
              checked={props.theme === "dark"}
              aria-checked={props.theme === "dark"}
              onChange={(e) => props.onTheme(e.target.checked ? "dark" : "light")}
            />
          </div>
        </header>
        <main id={`${id}-main`} tabIndex={-1} className="sf-fsh__main" aria-busy={state.loading}>
          {state.error !== null && <LoadError text={state.error} onReload={onReload} />}
          {state.stale && <StaleNote onReload={onReload} />}
          {notice && (
            <div className="sf-fx-note sf-s" data-s="running" role="status">
              <Icon name="note" /> <span>{notice.text}</span>
              {notice.open && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    const to = notice.open;
                    setNotice(() => null);
                    if (to) go("threads", to);
                  }}
                >
                  Open it
                </Button>
              )}
              <IconButton
                size="sm"
                label="Dismiss"
                icon={<Icon name="close" size={12} />}
                onClick={() => setNotice(() => null)}
              />
            </div>
          )}
          <ShellGuardContext.Provider value={guard}>
            {!known ? (
              state.loading ? (
                <Loading label="Finding out who you are">
                  <Skeleton height={22} width="40%" />
                </Loading>
              ) : (
                <EmptyState
                  title="You aren't signed in"
                  text="Sign in to see this factory's work."
                />
              )
            ) : emptyShell && current === "threads" ? (
              <EmptyState
                title="No repositories yet"
                text="Add one in Setup, then start a task in it."
                action={
                  <Button size="sm" onClick={() => go("setup", scope)}>
                    Open Setup
                  </Button>
                }
              />
            ) : noRuns ? (
              <EmptyState
                title={`No threads in ${scope.repo} yet`}
                text={blocked ?? "Describe something small and the factory takes it from there."}
                action={
                  blocked === undefined && (
                    <Button size="sm" onClick={newTask}>
                      New task
                    </Button>
                  )
                }
              />
            ) : (
              props.children
            )}
          </ShellGuardContext.Provider>
        </main>
      </div>

      {open === "command" && (
        <Dialog
          open
          className="sf-fsh__dialog"
          width={620}
          title="Go to or do"
          onOpenChange={() => setOpen(null)}
        >
          <Picker
            label="Commands"
            placeholder="Search commands and waiting decisions"
            rows={commands}
            onPick={(picked) => commands.find((c) => c.id === picked)?.run()}
          />
        </Dialog>
      )}
      {open === "switch" && (
        <Dialog
          open
          className="sf-fsh__dialog"
          width={470}
          title="Switch repository or worktree"
          onOpenChange={() => {
            setLeaving(null);
            setOpen(null);
          }}
        >
          {leaving ? (
            <div className="sf-fsh__form">
              <p>
                You have an unsent task for {draft.repo}. It stays as you wrote it, and it is still
                for {draft.repo}.
              </p>
              <div className="sf-fx-row">
                <Button size="sm" onClick={() => enter(leaving)}>
                  Switch to {leaving.repo}
                </Button>
                <Button size="sm" variant="secondary" onClick={() => setLeaving(null)}>
                  Stay here
                </Button>
              </div>
            </div>
          ) : (
            <Picker
              label="Repositories and worktrees"
              placeholder="Search repositories and branches"
              rows={places}
              onPick={(picked) => {
                const to = places.find((p) => p.id === picked)?.to;
                if (!to) return;
                if (dirty && scopeKey(to) !== key) setLeaving(to);
                else enter(to);
              }}
            />
          )}
        </Dialog>
      )}
      {open === "trust" && (
        <Dialog
          open
          className="sf-fsh__dialog"
          width={470}
          title="Trust Boundary"
          description={run ? `For ${run.workItem.title}` : "Select a run to see how it is isolated"}
          onOpenChange={() => setOpen(null)}
        >
          <dl className="sf-tw__facts">
            {trust.facts.map((f) => (
              <div key={f.name}>
                <dt>{f.name}</dt>
                <dd>{f.value}</dd>
              </div>
            ))}
          </dl>
          {trust.readOnly && (
            <p className="sf-fx-note sf-s" data-s="waiting">
              <Icon name="lock" /> Read only. {trust.readOnly}
            </p>
          )}
        </Dialog>
      )}
      {open === "task" && (
        <NewTask
          shell={props}
          draft={draft}
          blocked={blocked}
          creating={creating}
          onDraft={(change) => {
            write((d) => change(d ?? untouched));
            setCreating((c) => (c.at === "refused" ? NOT_CREATING : c));
          }}
          onCreate={(launch) => void create(launch, draft)}
          onReload={() => {
            setCreating((c) => (c.at === "unknown" ? { ...c, checked: true } : c));
            onReload();
          }}
          onExists={() => {
            if (creating.at !== "unknown") return;
            const { draft: sent } = creating;
            write((d) => (d === sent ? null : d));
            setCreating(() => NOT_CREATING);
            setOpen(null);
          }}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  );
}
