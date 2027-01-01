/**
 * `window.agentrailDesktop`: what the desktop app gives its own pages. The same shape as
 * `AgentrailDesktop` in apps/mac/src/bridge.ts, which web code can't import; keep them equal.
 * In a browser it is absent, and so are terminals.
 */
import type {
  DaemonRepoView,
  DaemonSessionMode,
  PtyClientFrame,
  PtyServerFrame,
  WorktreeCommitRequest,
  WorktreeCreateRequest,
  WorktreeDiffView,
  WorktreeDraftPrRequest,
  WorktreeDraftPrResult,
  WorktreeGateRunRequest,
  WorktreeGateRunResult,
  WorktreePushRequest,
  WorktreePushResult,
  WorktreeStageRequest,
  WorktreeStageResult,
} from "@agentrail/contracts";

export type BridgeResult<T = undefined> = { ok: true; value: T } | { ok: false; error: string };
export type RepoView = DaemonRepoView;
/** A tab as the desktop app's window manager knows it. */
export type WindowTab = {
  id: string;
  kind: "workspace" | "session" | "diff" | "preview";
  title: string;
  route: string;
};
export type StreamState = "connecting" | "live" | "reconnecting" | "ended";
export type LaunchProfile = "shell" | "claude-code" | "codex" | "opencode" | "gemini";

/** Everything a page may ask of the workspace daemon. No call names a command to run. */
export type DaemonCall =
  | { op: "sessions.list" }
  | {
      op: "sessions.create";
      profile: LaunchProfile;
      repoRoot: string;
      worktreePath?: string;
      mode: DaemonSessionMode;
      title?: string;
      hostId?: string;
    }
  | { op: "sessions.remove"; sessionId: string }
  | { op: "sessions.frame"; frame: PtyClientFrame }
  | { op: "worktrees.list"; repoRoot: string }
  | { op: "worktrees.status"; path: string }
  | { op: "worktrees.create"; request: WorktreeCreateRequest }
  | { op: "worktrees.remove"; path: string }
  | GitCall;
/** Reading and publishing one checkout. The daemon checks each again and never forces anything. */
export type GitCall =
  | { op: "repos.list" }
  | { op: "worktrees.diff"; path: string; staged?: boolean }
  | { op: "worktrees.stage" | "worktrees.unstage"; request: WorktreeStageRequest }
  /** `signoff` adds the checkout's own Git identity. A page can't name another one. */
  | { op: "worktrees.commit"; request: WorktreeCommitRequest }
  | { op: "worktrees.gates"; request: WorktreeGateRunRequest }
  | { op: "worktrees.push"; request: WorktreePushRequest }
  | { op: "worktrees.pr"; request: WorktreeDraftPrRequest };
/** What the daemon answers to each of them, in `DaemonReply.value`. */
export type GitAnswer = {
  "repos.list": RepoView[];
  "worktrees.diff": WorktreeDiffView;
  "worktrees.stage": WorktreeStageResult;
  "worktrees.unstage": WorktreeStageResult;
  "worktrees.commit": { commit: string };
  "worktrees.gates": WorktreeGateRunResult;
  "worktrees.push": WorktreePushResult;
  "worktrees.pr": WorktreeDraftPrResult;
};

/**
 * Asks the daemon for one Git operation. A failure without a status means nobody knows whether it
 * happened: look at the checkout before asking again.
 */
export async function askGit<C extends GitCall>(
  daemon: AgentrailDesktop["daemon"],
  call: C,
): Promise<
  { ok: true; value: GitAnswer[C["op"]] } | { ok: false; error: string; status?: number }
> {
  let reply: DaemonReply;
  try {
    reply = await daemon.call(call);
  } catch {
    return { ok: false, error: "The desktop app did not answer" };
  }
  if (!reply.ok) return reply;
  const listed = Array.isArray(reply.value);
  return listed === (call.op === "repos.list") && typeof reply.value === "object" && reply.value
    ? { ok: true, value: reply.value as GitAnswer[C["op"]] }
    : { ok: false, error: "The workspace daemon answered with something unexpected" };
}

export type DaemonReply =
  | { ok: true; value: unknown }
  | { ok: false; error: string; status?: number };

export type StreamListener = {
  onFrame(frame: PtyServerFrame): void;
  onState?(state: StreamState): void;
};

export type DesktopState = {
  platform: string;
  windowId: string;
  mode?: "solo" | "local" | "coordinator" | "replica" | "remote" | "hosted";
  daemon: { state: string };
  hosted: { signedIn: boolean; email?: string; workspaceId?: string };
  /** This window's tabs, as last reported. */
  tabs: WindowTab[];
  activeTabId?: string;
};

export interface AgentrailDesktop {
  state(): Promise<DesktopState>;
  onState(listener: (state: DesktopState) => void): () => void;
  onCommand(listener: (command: string) => void): () => void;
  reportTabs(tabs: WindowTab[], activeTabId?: string): Promise<BridgeResult>;
  tearOffTab(
    tab: WindowTab,
    at: { x: number; y: number },
  ): Promise<BridgeResult<{ windowId: string }>>;
  dockTab(tabId: string, targetWindowId?: string): Promise<BridgeResult>;
  onTabDocked(listener: (tab: WindowTab) => void): () => void;
  openWindow(route: string): Promise<BridgeResult<{ windowId: string }>>;
  daemon: {
    call(call: DaemonCall): Promise<DaemonReply>;
    stream(sessionId: string, listener: StreamListener, sinceSeq?: number): () => void;
  };
  repos: {
    list(): Promise<RepoView[]>;
    add(): Promise<BridgeResult<RepoView>>;
    /** Adds a folder by its path. Absent in desktop apps from before it. */
    addRepoPath?(path: string): Promise<BridgeResult<RepoView>>;
    allowDirectLocal(root: string): Promise<BridgeResult>;
  };
  hosted: {
    signIn(): Promise<BridgeResult>;
    signOut(): Promise<BridgeResult>;
    switchMode?(mode: "local" | "hosted"): Promise<BridgeResult>;
  };
}

declare global {
  interface Window {
    agentrailDesktop?: AgentrailDesktop;
  }
}

export const desktopBridge = (): AgentrailDesktop | undefined =>
  typeof window === "undefined" ? undefined : window.agentrailDesktop;
