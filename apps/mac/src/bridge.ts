/**
 * The contract between the desktop's main process and its pages: `window.agentrailDesktop`.
 *
 * Every page is untrusted (ADR-0030, section 2). The preload script exposes only the functions
 * below, and the main process checks each message here before acting on it: where it came from
 * first, then what it says.
 *
 * apps/web declares the same shape in `src/workspace/desktop.ts`; change both together.
 */
import type { DaemonRepoView, PtyServerFrame } from "@agentrail/contracts";
import type { Mode } from "./config.ts";
import type { DaemonReply, StreamState } from "./daemon-client.ts";
import type { DaemonStatus } from "./daemon-supervisor.ts";
import type { PopoverModel } from "./tray-popover.ts";
import type { UpdaterState } from "./updater.ts";
import { type Point, parseTab, type WindowTab } from "./window-manager.ts";

export const DESKTOP_API_VERSION = 1;

/** Requests from a page, answered by the main process. */
export const REQUESTS = [
  "state",
  "tabs.report",
  "tabs.tearOff",
  "tabs.dock",
  "window.open",
  "daemon.call",
  "daemon.stream",
  "daemon.unstream",
  "repos.list",
  "repos.add",
  "repos.addRepoPath",
  "repos.allowDirectLocal",
  "hosted.signIn",
  "hosted.signOut",
  "hosted.switchMode",
  "updates.check",
  "updates.restart",
  "hotkey.set",
  "popover.model",
  "popover.launch",
  "popover.open",
  "popover.switchHost",
  "popover.signIn",
  "popover.quit",
] as const;
export type DesktopRequest = (typeof REQUESTS)[number];

/** Messages from the main process to a page. */
export const EVENTS = [
  "state",
  "command",
  "tab.docked",
  "daemon.frame",
  "daemon.streamState",
  "notification",
  "popover.model",
] as const;
export type DesktopEvent = (typeof EVENTS)[number];

export const requestChannel = (name: DesktopRequest) => `agentrail:request:${name}`;
export const eventChannel = (name: DesktopEvent) => `agentrail:event:${name}`;

/** What any of our pages may know about the app. No address, token or account secret. */
export type DesktopState = {
  apiVersion: typeof DESKTOP_API_VERSION;
  appVersion: string;
  platform: string;
  windowId: string;
  /** The window's tabs as it last reported them, to open them again after a restart. */
  tabs: WindowTab[];
  activeTabId?: string;
  /** Remote coordinator windows and the local workspace can coexist. */
  mode: Mode | "local";
  daemon: Omit<DaemonStatus, "url" | "pid">;
  hosted: { signedIn: boolean; email?: string; workspaceId?: string };
  updates: UpdaterState;
  hotkey: { accelerator?: string; error?: string };
  /** Whether credentials are encrypted at rest on this machine. */
  keychain: { available: boolean; kind: string };
};

export type RepoView = DaemonRepoView;

export type BridgeResult<T = undefined> = { ok: true; value: T } | { ok: false; error: string };

export type StreamEvent =
  | { streamId: string; frame: PtyServerFrame }
  | { streamId: string; state: StreamState };

/** `window.agentrailDesktop` in the web app. */
export interface AgentrailDesktop {
  readonly apiVersion: typeof DESKTOP_API_VERSION;
  state(): Promise<DesktopState>;
  onState(listener: (state: DesktopState) => void): () => void;
  /** A menu item or a shortcut asked for this (shortcuts.ts). */
  onCommand(listener: (command: string) => void): () => void;
  onNotification(listener: (n: { title: string; body: string; path: string }) => void): () => void;

  /** Says which tabs this window shows, so the layout can be restored. */
  reportTabs(tabs: WindowTab[], activeTabId?: string): Promise<BridgeResult>;
  /** Moves a tab into its own window at a screen position. */
  tearOffTab(tab: WindowTab, at: Point): Promise<BridgeResult<{ windowId: string }>>;
  /** Moves a tab back into the window it came from, or the primary one. */
  dockTab(tabId: string, targetWindowId?: string): Promise<BridgeResult>;
  onTabDocked(listener: (tab: WindowTab) => void): () => void;
  openWindow(route: string): Promise<BridgeResult<{ windowId: string }>>;

  daemon: {
    call(call: unknown): Promise<DaemonReply>;
    stream(
      sessionId: string,
      listener: { onFrame(frame: PtyServerFrame): void; onState?(state: StreamState): void },
      sinceSeq?: number,
    ): () => void;
  };
  repos: {
    list(): Promise<RepoView[]>;
    /** Asks the person to choose a folder. */
    add(): Promise<BridgeResult<RepoView>>;
    addRepoPath(path: string): Promise<BridgeResult<RepoView>>;
    /** Asks the person to allow agents to run in this repository without a sandbox. */
    allowDirectLocal(root: string): Promise<BridgeResult>;
  };
  hosted: {
    /** Opens the app's own sign-in window. The page never sees the password. */
    signIn(): Promise<BridgeResult>;
    signOut(): Promise<BridgeResult>;
    /** Switches between the local solo factory and the signed-in hosted workspace. */
    switchMode(mode: "local" | "hosted"): Promise<BridgeResult>;
  };
  updates: {
    check(): Promise<UpdaterState>;
    restart(): Promise<BridgeResult>;
  };
  setHotkey(accelerator: string): Promise<BridgeResult>;
}

/** The popover's own page gets this instead. */
export interface AgentrailPopover {
  model(): Promise<PopoverModel>;
  onModel(listener: (model: PopoverModel) => void): () => void;
  open(route?: string): Promise<BridgeResult>;
  launch(text: string): Promise<BridgeResult<{ runId: string }>>;
  switchHost(id: string): Promise<BridgeResult>;
  signIn(): Promise<BridgeResult>;
  quit(): Promise<BridgeResult>;
}

export type PageKind = "workspace" | "app" | "popover" | "sign-in" | "none";

/**
 * Which of our pages a message came from. Only the top frame counts, and only on the exact
 * origin the app loaded: a page that navigated elsewhere, or an embedded one, gets nothing.
 */
export function pageKind(
  sender: { url: string; topFrame: boolean },
  ours: {
    appOrigin?: string | undefined;
    workspaceOrigin?: string | undefined;
    popoverUrl: string;
    signInUrl: string;
  },
): PageKind {
  if (!sender.topFrame || !URL.canParse(sender.url)) return "none";
  const url = new URL(sender.url);
  const bare = url.href.split(/[?#]/)[0];
  if (bare === ours.popoverUrl) return "popover";
  if (bare === ours.signInUrl) return "sign-in";
  if (ours.appOrigin && url.origin === ours.appOrigin) return "app";
  if (ours.workspaceOrigin && url.origin === ours.workspaceOrigin && url.pathname === "/workspace")
    return "workspace";
  return "none";
}

/**
 * Whether a page may make a request. Terminals, worktrees and repositories belong to this Mac,
 * so a page served by another machine (hosted, or a remote coordinator) can't reach them.
 */
export function mayRequest(page: PageKind, request: DesktopRequest, mode: Mode): boolean {
  if (page === "popover") return request.startsWith("popover.");
  if (request.startsWith("popover.")) return false;
  if (page === "workspace") return mode === "remote";
  if (page !== "app") return false;
  const local = mode === "solo" || mode === "coordinator" || mode === "replica";
  return local || !/^(?:daemon|repos)\./.test(request);
}

const fields = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

export function parseTearOff(value: unknown): { tab: WindowTab; at: Point } | undefined {
  const { tab, at } = fields(value);
  const parsed = parseTab(tab);
  const { x, y } = fields(at);
  const isPoint = (n: unknown): n is number =>
    typeof n === "number" && Number.isFinite(n) && Math.abs(n) < 1e5;
  return parsed && isPoint(x) && isPoint(y) ? { tab: parsed, at: { x, y } } : undefined;
}

export function parseStreamRequest(
  value: unknown,
): { streamId: string; sessionId: string; sinceSeq: number } | undefined {
  const { streamId, sessionId, sinceSeq } = fields(value);
  const id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
  if (!id(streamId) || !id(sessionId)) return;
  const seq = sinceSeq ?? 0;
  return Number.isSafeInteger(seq) && (seq as number) >= 0
    ? { streamId, sessionId, sinceSeq: seq as number }
    : undefined;
}

/**
 * What a window does with a link: stay on our own origin, hand web links to the browser, and
 * refuse the rest (`file:`, other schemes).
 */
export function navigationPolicy(
  target: string,
  appOrigin: string | undefined,
): "allow" | "browser" | "deny" {
  if (!URL.canParse(target)) return "deny";
  const url = new URL(target);
  if (appOrigin && url.origin === appOrigin) return "allow";
  return url.protocol === "https:" || url.protocol === "http:" ? "browser" : "deny";
}
