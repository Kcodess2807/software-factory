/**
 * The workspace's state as plain data: a binary tree of split panes with tabs, how a session is
 * shown and talked to, and the sidebar's groups. Pure and runtime-neutral; every change returns
 * a new layout.
 */
import type {
  DaemonPtySessionView,
  DaemonSessionMode,
  DaemonSessionStatus,
  DaemonTrustTier,
  WorktreeGitStatusView,
  WorktreeResourceView,
} from "@agentrail/contracts";
import { isFinal } from "../model/states.ts";
import type { RunSummary } from "../model/types.ts";

// ---- split panes ------------------------------------------------------------------------

/** How a session or an agent run is shown: its conversation, its terminal, or both. */
export type PaneMode = "chat" | "terminal" | "split";

export type PaneTab = {
  id: string;
  title: string;
  content:
    | { kind: "session"; sessionId: string; mode: PaneMode }
    | { kind: "chat"; runId: string }
    | { kind: "diff"; runId: string }
    | { kind: "compare"; left?: string; right?: string };
};

export type Pane = { type: "pane"; id: string; tabs: PaneTab[]; activeTabId?: string };
export type Split = {
  type: "split";
  id: string;
  /** `horizontal`: side by side. `vertical`: one above the other. */
  direction: "horizontal" | "vertical";
  /** The first child's share, MIN_RATIO to 1 - MIN_RATIO. */
  ratio: number;
  first: SplitNode;
  second: SplitNode;
};
export type SplitNode = Pane | Split;
/** There is always at least one pane, and the active one exists. `seq` names new nodes. */
export type Layout = { root: SplitNode; activePaneId: string; seq: number };

export const MIN_RATIO = 0.1;
const MAX_PANES = 12;
const MAX_DEPTH = 12;

export const emptyLayout = (): Layout => ({
  root: { type: "pane", id: "p1", tabs: [] },
  activePaneId: "p1",
  seq: 1,
});

export function panes(node: SplitNode): Pane[] {
  return node.type === "pane" ? [node] : [...panes(node.first), ...panes(node.second)];
}

export const paneOf = (layout: Layout, paneId: string): Pane | undefined =>
  panes(layout.root).find((p) => p.id === paneId);

export const activePane = (layout: Layout): Pane =>
  paneOf(layout, layout.activePaneId) ?? (panes(layout.root)[0] as Pane);

export const activeTab = (pane: Pane): PaneTab | undefined =>
  pane.tabs.find((t) => t.id === pane.activeTabId) ?? pane.tabs[0];

export function findTab(layout: Layout, tabId: string): { pane: Pane; tab: PaneTab } | undefined {
  for (const pane of panes(layout.root)) {
    const tab = pane.tabs.find((t) => t.id === tabId);
    if (tab) return { pane, tab };
  }
}

/** Rebuilds the tree with `change` applied to one node; untouched branches stay the same objects. */
function replace(node: SplitNode, id: string, change: (n: SplitNode) => SplitNode): SplitNode {
  if (node.id === id) return change(node);
  if (node.type === "pane") return node;
  const first = replace(node.first, id, change);
  const second = replace(node.second, id, change);
  return first === node.first && second === node.second ? node : { ...node, first, second };
}

const withPane = (layout: Layout, paneId: string, change: (pane: Pane) => Pane): Layout => ({
  ...layout,
  root: replace(layout.root, paneId, (n) => (n.type === "pane" ? change(n) : n)),
});

/** Splits a pane in two and moves to the new one, which starts empty or with `tab`. */
export function splitPane(
  layout: Layout,
  paneId: string,
  direction: Split["direction"],
  tab?: PaneTab,
): Layout {
  if (!paneOf(layout, paneId) || panes(layout.root).length >= MAX_PANES) return layout;
  const paneName = `p${layout.seq + 1}`;
  const added: Pane = {
    type: "pane",
    id: paneName,
    tabs: tab ? [tab] : [],
    ...(tab ? { activeTabId: tab.id } : {}),
  };
  const root = replace(layout.root, paneId, (first) => ({
    type: "split",
    id: `s${layout.seq + 2}`,
    direction,
    ratio: 0.5,
    first,
    second: added,
  }));
  return { root, activePaneId: paneName, seq: layout.seq + 2 };
}

/** Closes a pane with its tabs; its sibling takes the room. The last pane only loses its tabs. */
export function closePane(layout: Layout, paneId: string): Layout {
  if (layout.root.type === "pane")
    return layout.root.id === paneId
      ? { ...layout, root: { type: "pane", id: paneId, tabs: [] } }
      : layout;
  let heir: SplitNode | undefined;
  const collapse = (node: SplitNode): SplitNode => {
    if (node.type === "pane") return node;
    if (node.first.id === paneId || node.second.id === paneId) {
      heir = node.first.id === paneId ? node.second : node.first;
      return heir;
    }
    const first = collapse(node.first);
    const second = collapse(node.second);
    return first === node.first && second === node.second ? node : { ...node, first, second };
  };
  if (!paneOf(layout, paneId)) return layout;
  const root = collapse(layout.root);
  const next = heir ? (panes(heir)[0] as Pane).id : layout.activePaneId;
  return {
    ...layout,
    root,
    activePaneId: layout.activePaneId === paneId ? next : layout.activePaneId,
  };
}

export function resizeSplit(layout: Layout, splitId: string, ratio: number): Layout {
  if (!Number.isFinite(ratio)) return layout;
  const clamped = Math.min(1 - MIN_RATIO, Math.max(MIN_RATIO, ratio));
  return {
    ...layout,
    root: replace(layout.root, splitId, (n) => (n.type === "split" ? { ...n, ratio: clamped } : n)),
  };
}

export const focusPane = (layout: Layout, paneId: string): Layout =>
  layout.activePaneId !== paneId && paneOf(layout, paneId)
    ? { ...layout, activePaneId: paneId }
    : layout;

/** The next pane in reading order, around the end. */
export function focusNext(layout: Layout, step: 1 | -1 = 1): Layout {
  const all = panes(layout.root);
  const at = all.findIndex((p) => p.id === layout.activePaneId);
  return focusPane(layout, (all[(at + step + all.length) % all.length] as Pane).id);
}

/** Shows a tab: where it already is, or else as a new tab of `paneId` (the active pane). */
export function openTab(layout: Layout, tab: PaneTab, paneId = layout.activePaneId): Layout {
  const found = findTab(layout, tab.id);
  if (found) return activateTab(layout, tab.id);
  if (!paneOf(layout, paneId)) return layout;
  const next = withPane(layout, paneId, (pane) => ({
    ...pane,
    tabs: [...pane.tabs, tab],
    activeTabId: tab.id,
  }));
  return focusPane(next, paneId);
}

export function activateTab(layout: Layout, tabId: string): Layout {
  const found = findTab(layout, tabId);
  if (!found) return layout;
  const next = withPane(layout, found.pane.id, (pane) => ({ ...pane, activeTabId: tabId }));
  return focusPane(next, found.pane.id);
}

/**
 * Takes a tab out, to close it, to move it, or to give it a window of its own. Its neighbor
 * becomes active, and a pane left empty closes.
 */
export function extractTab(layout: Layout, tabId: string): { layout: Layout; tab?: PaneTab } {
  const found = findTab(layout, tabId);
  if (!found) return { layout };
  const { pane, tab } = found;
  const at = pane.tabs.indexOf(tab);
  const tabs = pane.tabs.filter((t) => t !== tab);
  if (tabs.length === 0) return { layout: closePane(layout, pane.id), tab };
  const neighbor = (tabs[at] ?? tabs[at - 1]) as PaneTab;
  const activeTabId = activeTab(pane) === tab ? neighbor.id : pane.activeTabId;
  return {
    layout: withPane(layout, pane.id, (p) => ({
      ...p,
      tabs,
      ...(activeTabId ? { activeTabId } : {}),
    })),
    tab,
  };
}

export const closeTab = (layout: Layout, tabId: string): Layout => extractTab(layout, tabId).layout;

/** Moves a tab to a place in a pane, its own included. */
export function moveTab(layout: Layout, tabId: string, paneId: string, index?: number): Layout {
  const found = findTab(layout, tabId);
  const target = paneOf(layout, paneId);
  if (!found || !target) return layout;
  const place = (tabs: PaneTab[]) => tabs.toSpliced(index ?? tabs.length, 0, found.tab);
  if (found.pane.id === paneId) {
    const moved = withPane(layout, paneId, (pane) => ({
      ...pane,
      tabs: place(pane.tabs.filter((t) => t.id !== tabId)),
      activeTabId: tabId,
    }));
    return focusPane(moved, paneId);
  }
  // Put it down first: taking it out may close its old pane.
  const without = extractTab(layout, tabId).layout;
  const placed = withPane(without, paneId, (pane) => ({
    ...pane,
    tabs: place(pane.tabs),
    activeTabId: tabId,
  }));
  return focusPane(placed, paneId);
}

export function updateTab(
  layout: Layout,
  tabId: string,
  change: (tab: PaneTab) => PaneTab,
): Layout {
  const found = findTab(layout, tabId);
  if (!found) return layout;
  return withPane(layout, found.pane.id, (pane) => ({
    ...pane,
    tabs: pane.tabs.map((t) => (t.id === tabId ? change(t) : t)),
  }));
}

const MODES: ReadonlySet<unknown> = new Set(["chat", "terminal", "split"]);

export const setMode = (layout: Layout, tabId: string, mode: PaneMode): Layout =>
  updateTab(layout, tabId, (tab) =>
    tab.content.kind === "session" ? { ...tab, content: { ...tab.content, mode } } : tab,
  );

/** The shortcut flips between the two whole views; from the split view it goes to the terminal. */
export const toggledMode = (mode: PaneMode): PaneMode =>
  mode === "terminal" ? "chat" : "terminal";

// ---- tabs, their pages and what is saved --------------------------------------------------

export const sessionTab = (
  session: Pick<DaemonPtySessionView, "id" | "title" | "harness">,
  mode: PaneMode = session.harness ? "split" : "terminal",
): PaneTab => ({
  id: `session-${session.id}`,
  title: session.title || "Terminal",
  content: { kind: "session", sessionId: session.id, mode },
});
type RunRef = Pick<RunSummary, "id" | "title">;
export const chatTab = (run: RunRef): PaneTab => ({
  id: `chat-${run.id}`,
  title: run.title,
  content: { kind: "chat", runId: run.id },
});
export const diffTab = (run: RunRef): PaneTab => ({
  id: `diff-${run.id}`,
  title: run.title,
  content: { kind: "diff", runId: run.id },
});
export const compareTab = (left?: string, right?: string): PaneTab => ({
  id: "compare",
  title: "Compare attempts",
  content: { kind: "compare", ...(left ? { left } : {}), ...(right ? { right } : {}) },
});

/** What `/workspace` can be opened with: a torn-off tab, a notification, a link. */
export type WorkspaceSearch = {
  session?: string;
  run?: string;
  view?: "chat" | "diff";
  left?: string;
  right?: string;
  host?: string;
};

const REF = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const isRef = (value: unknown): value is string => typeof value === "string" && REF.test(value);

export function parseSearch(raw: Record<string, unknown>): WorkspaceSearch {
  const out: WorkspaceSearch = {};
  for (const key of ["session", "run", "left", "right", "host"] as const) {
    const value = raw[key];
    if (isRef(value)) out[key] = value;
  }
  if (out.run && (raw.view === "chat" || raw.view === "diff")) out.view = raw.view;
  return out;
}

export function tabRoute(tab: PaneTab): string {
  const { content } = tab;
  const search = new URLSearchParams();
  if (content.kind === "session") search.set("session", content.sessionId);
  else if (content.kind === "compare") {
    if (content.left) search.set("left", content.left);
    if (content.right) search.set("right", content.right);
  } else {
    search.set("run", content.runId);
    search.set("view", content.kind);
  }
  return `/workspace?${search}`;
}

/** The tab a link asks for. Titles are filled in once the session or the run has loaded. */
export function tabFromSearch(search: WorkspaceSearch): PaneTab | undefined {
  if (search.session) return sessionTab({ id: search.session, title: "Terminal" }, "split");
  if (search.run) {
    const run = { id: search.run, title: search.run };
    return search.view === "chat" ? chatTab(run) : diffTab(run);
  }
  if (search.left || search.right) return compareTab(search.left, search.right);
}

/** The same tabs in one pane, from the routes the desktop app keeps for a window. */
export function layoutFromRoutes(
  tabs: readonly { id: string; title: string; route: string }[],
  activeTabId?: string,
): Layout {
  let layout = emptyLayout();
  for (const { title, route } of tabs) {
    if (!route.startsWith("/workspace")) continue;
    const query = new URL(route, "http://workspace.invalid").searchParams;
    const tab = tabFromSearch(parseSearch(Object.fromEntries(query)));
    if (tab) layout = openTab(layout, { ...tab, title });
  }
  return activeTabId ? activateTab(layout, activeTabId) : layout;
}

function parseTab(value: unknown): PaneTab | undefined {
  const tab = value as Partial<PaneTab> | null;
  const content = tab?.content as Record<string, unknown> | undefined;
  if (typeof tab?.title !== "string" || !content) return;
  const title = tab.title.slice(0, 200);
  const { kind, sessionId, runId, left, right, mode } = content;
  if (kind === "session" && isRef(sessionId))
    return sessionTab({ id: sessionId, title }, MODES.has(mode) ? (mode as PaneMode) : "terminal");
  if (kind === "chat" && isRef(runId)) return chatTab({ id: runId, title });
  if (kind === "diff" && isRef(runId)) return diffTab({ id: runId, title });
  if (kind === "compare")
    return compareTab(isRef(left) ? left : undefined, isRef(right) ? right : undefined);
}

/** Reads a saved layout. Anything that doesn't check out gives an empty one, never half a tree. */
export function parseLayout(value: unknown): Layout {
  let seq = 0;
  let count = 0;
  const seen = new Set<string>();
  const ids = new Map<unknown, string>();
  const read = (raw: unknown, depth: number): SplitNode | undefined => {
    const node = raw as Record<string, unknown> | null;
    if (typeof node !== "object" || node === null || depth > MAX_DEPTH) return;
    if (node.type === "pane") {
      if (++count > MAX_PANES || !Array.isArray(node.tabs)) return;
      const tabs = node.tabs.map(parseTab).filter((t) => t !== undefined && !seen.has(t.id));
      for (const tab of tabs as PaneTab[]) seen.add(tab.id);
      const id = `p${++seq}`;
      ids.set(node.id, id);
      const active = (tabs as PaneTab[]).find((t) => t.id === node.activeTabId) ?? tabs[0];
      return {
        type: "pane",
        id,
        tabs: tabs as PaneTab[],
        ...(active ? { activeTabId: active.id } : {}),
      };
    }
    const first = read(node.first, depth + 1);
    const second = read(node.second, depth + 1);
    if (node.type !== "split" || !first || !second || typeof node.ratio !== "number") return;
    if (node.direction !== "horizontal" && node.direction !== "vertical") return;
    if (!(node.ratio >= MIN_RATIO && node.ratio <= 1 - MIN_RATIO)) return;
    const { direction, ratio } = node;
    return { type: "split", id: `s${++seq}`, direction, ratio, first, second };
  };
  const saved = value as Partial<Layout> | null;
  const root = read(saved?.root, 0);
  if (!root) return emptyLayout();
  const activePaneId = ids.get(saved?.activePaneId) ?? (panes(root)[0] as Pane).id;
  return { root, activePaneId, seq };
}

// ---- sessions ---------------------------------------------------------------------------

type Named = { label: string; detail: string };

/** ADR-0033: what the host recorded about a session. The names are the ADR's, in full. */
export const TRUST_TEXT: Record<DaemonTrustTier, Named> = {
  governed: {
    label: "Governed Sandbox",
    detail: "Runs in an isolated sandbox with the limits of its run.",
  },
  local_isolated_subscription: {
    label: "Local isolated subscription · outside Rule of Two",
    detail:
      "Runs on this computer with limited access to its files, and can see your CLI login. Not governed.",
  },
  direct_local: {
    label: "Direct local",
    detail: "Runs on this computer as you, with your files, logins and network. Not a sandbox.",
  },
  cloud_microvm: {
    label: "Cloud MicroVM",
    detail: "Runs on a remote machine of its own, without your files or logins.",
  },
};

/**
 * ADR-0030: how a session was started. It proves nothing about trust, so a sandbox whose tier
 * nobody recorded says exactly that. A worktree keeps files apart; it is not a sandbox.
 */
export const MODE_TEXT: Record<DaemonSessionMode, Named> = {
  sandbox: {
    label: "Sandbox · trust tier not recorded",
    detail: "Started in a sandbox by an older version, which didn't record what kind.",
  },
  local_byos: {
    label: "Direct Local",
    detail: "Runs on this computer as you, with your files, logins and network. Not a sandbox.",
  },
  ssh: { label: "SSH host", detail: "Runs on another computer, with your account there." },
};

/** The badge of a session: its recorded tier, and only without one how it was started. */
export const sessionTrust = (session: Pick<DaemonPtySessionView, "mode" | "trustTier">): Named =>
  (session.trustTier && TRUST_TEXT[session.trustTier]) ?? MODE_TEXT[session.mode];

export const STATUS_TEXT: Record<DaemonSessionStatus, string> = {
  starting: "Starting",
  running: "Working",
  waiting_input: "Needs input",
  idle: "Idle",
  exited: "Ended",
};

export const unreadLabel = (count: number): string | undefined =>
  count > 0 ? (count > 99 ? "99+" : String(count)) : undefined;

/** What the prompt box does now. A busy agent keeps a queue and takes the next when it's ready. */
export function composer(
  session: Pick<DaemonPtySessionView, "status" | "queuedPrompts" | "harness">,
): { action: "send" | "queue" | "none"; button: string; hint: string } {
  const { status, queuedPrompts: n } = session;
  const queued = n > 0 ? `${n} queued. ` : "";
  if (status === "exited")
    return { action: "none", button: "Send", hint: "This session has ended." };
  if (status === "idle" && n === 0)
    return {
      action: "send",
      button: "Send",
      hint: session.harness ? "The agent is idle." : "Runs in the shell.",
    };
  if (status === "waiting_input")
    return {
      action: n === 0 ? "send" : "queue",
      button: n === 0 ? "Send" : "Queue",
      hint: `${queued}If it asked a question, answer in the terminal: prompts wait until then.`,
    };
  return { action: "queue", button: "Queue", hint: `${queued}Sent when it finishes.` };
}

// ---- sidebar ----------------------------------------------------------------------------

export type Worktree = WorktreeResourceView & { dirty?: boolean };
export type WorktreeRow = {
  worktree: Worktree;
  name: string;
  status?: WorktreeGitStatusView;
  changes: number;
  dirty: boolean;
  /** What runs in it now: a governed run, or a session by its recorded tier. */
  trust?: Pick<DaemonPtySessionView, "mode" | "trustTier">;
  sessions: DaemonPtySessionView[];
  run?: RunSummary;
  /** Why this worktree can't be removed; absent when it can. */
  keep?: string;
};
export type RepoGroup = {
  key: string;
  name: string;
  /** The checkout on this computer; absent for a repository only the factory's runs are in. */
  root?: string;
  directLocal: boolean;
  /** How a new session starts here; see `launchMode`. */
  launch: "sandbox" | "local_byos";
  worktrees: WorktreeRow[];
  /** Active runs that have no worktree here. */
  runs: RunSummary[];
};

const baseName = (path: string) => path.split(/[\\/]/).findLast((part) => part) ?? path;

function worktreeRow(
  worktree: Worktree,
  sessions: readonly DaemonPtySessionView[],
  runs: readonly RunSummary[],
  status: WorktreeGitStatusView | undefined,
): WorktreeRow {
  const here = sessions.filter((s) => s.worktreePath === worktree.path);
  const live = here.filter((s) => s.status !== "exited");
  const run = runs.find((r) => r.id === worktree.activeRunId);
  const changes = status
    ? status.staged + status.unstaged + status.untracked + status.conflicted
    : 0;
  const dirty = changes > 0 || worktree.dirty === true;
  const [session] = live;
  const trust: WorktreeRow["trust"] = worktree.activeRunId
    ? { mode: "sandbox", trustTier: "governed" }
    : session && {
        mode: session.mode,
        ...(session.trustTier ? { trustTier: session.trustTier } : {}),
      };
  const keep = worktree.main
    ? "This is the main checkout"
    : worktree.activeRunId
      ? "A run is using it"
      : live.length > 0
        ? "A session is running in it"
        : dirty
          ? "It has uncommitted changes"
          : (status?.ahead ?? 0) > 0
            ? "It has commits that are not pushed"
            : undefined;
  return {
    worktree,
    name: worktree.branch ?? worktree.head?.slice(0, 8) ?? baseName(worktree.path),
    ...(status ? { status } : {}),
    changes,
    dirty,
    ...(trust ? { trust } : {}),
    sessions: here,
    ...(run ? { run } : {}),
    ...(keep ? { keep } : {}),
  };
}

/**
 * How a session starts in a repository. Isolated wherever the host is known to offer it or the
 * owner hasn't allowed anything else; without isolation only where they did. The host may still
 * refuse an isolated start, and that refusal is never answered with a Direct Local one (ADR-0033).
 */
export function launchMode(
  repo: { directLocal: boolean },
  sessions: readonly Pick<DaemonPtySessionView, "mode" | "trustTier">[],
): "sandbox" | "local_byos" {
  const isolates = sessions.some((s) => s.trustTier === "local_isolated_subscription");
  return isolates || !repo.directLocal ? "sandbox" : "local_byos";
}

/**
 * Repositories with their worktrees and active runs. A run belongs to a checkout only when one
 * of its worktrees names it: two repositories can share a folder name.
 */
export function repoGroups(input: {
  repos: readonly { root: string; directLocal: boolean }[];
  worktrees: ReadonlyMap<string, readonly Worktree[]>;
  statuses: ReadonlyMap<string, WorktreeGitStatusView>;
  sessions: readonly DaemonPtySessionView[];
  runs: readonly RunSummary[];
}): RepoGroup[] {
  const active = input.runs.filter((run) => !isFinal(run.state));
  const placed = new Set<string>();
  const groups = input.repos.map(({ root, directLocal }): RepoGroup => {
    const worktrees = (input.worktrees.get(root) ?? [])
      .map((w) => worktreeRow(w, input.sessions, active, input.statuses.get(w.path)))
      .sort((a, b) => Number(b.worktree.main) - Number(a.worktree.main));
    for (const { run } of worktrees) if (run) placed.add(run.id);
    return {
      key: root,
      name: baseName(root),
      root,
      directLocal,
      launch: launchMode({ directLocal }, input.sessions),
      worktrees,
      runs: [],
    };
  });
  for (const run of active) {
    if (placed.has(run.id)) continue;
    const repo = run.workItem.repo ?? "Other runs";
    let group = groups.find(
      (g) => g.key === repo || g.worktrees.some((w) => w.run?.workItem.repo === repo),
    );
    if (!group) {
      group = {
        key: repo,
        name: repo,
        directLocal: false,
        launch: "sandbox",
        worktrees: [],
        runs: [],
      };
      groups.push(group);
    }
    group.runs.push(run);
  }
  return groups;
}

/** Ahead and behind in the usual arrows; empty when the branch is level with its upstream. */
export const syncText = (status: WorktreeGitStatusView | undefined): string =>
  [
    status && status.ahead > 0 ? `↑${status.ahead}` : "",
    status && status.behind > 0 ? `↓${status.behind}` : "",
  ]
    .filter(Boolean)
    .join(" ");

export * from "./diff-model.ts";
