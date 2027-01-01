/**
 * Desktop notifications and where a click on one leads.
 *
 * `notificationManager` is what the Electron shell uses: each notification has its own id, so
 * several can be on screen and each opens its own page. The ids and targets are saved, because
 * Notification Center keeps a notification after the app quits: a click relaunches the app with
 * only that id.
 *
 * A saved target is checked again on load (it is a file anyone running as this user can edit),
 * and it only ever navigates within the factory's web app.
 *
 * Runtime-neutral and free of the shell's APIs: the shell passes in how to show, clear, open and
 * save, so this is tested under Vitest and bun test.
 */
import type { DaemonPtySessionView } from "@agentrail/contracts";
import { parseDeepLink, URL_SCHEME } from "./deep-link.ts";
import type { Notice } from "./present.ts";

/** A web app path a click may open: "/" or a run page (optionally workspace-scoped). */
export function safePath(path: unknown): string | undefined {
  if (typeof path !== "string" || !path.startsWith("/")) return undefined;
  const normalized = path.startsWith("/web/workspaces/") ? path.slice("/web".length) : path;
  const link = parseDeepLink(`${URL_SCHEME}://${normalized.slice(1)}`);
  return link && link.kind !== "connect-runner" && link.path === path ? link.path : undefined;
}

export type NotificationAction = "open_diff" | "open_session" | "snooze_15m";

export const ACTION_LABEL: Record<NotificationAction, string> = {
  open_diff: "Open Diff",
  open_session: "Open Session",
  snooze_15m: "Snooze 15 Minutes",
};

export const SNOOZE_MS = 15 * 60_000;
const MAX_KEPT = 100;
/** Notification Center drops old notifications on its own; their targets go too. */
const KEEP_MS = 7 * 24 * 60 * 60_000;
const NOTIFICATION_ID = /^[A-Za-z0-9_:.-]{1,128}$/;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** What to do while one of our windows is in front. */
export type FrontmostPolicy =
  /** Post it like any other. */
  | "banner"
  /** Say it inside the window (`showInApp`). */
  | "in-app"
  | "quiet";

export type PostedNotification = {
  id: string;
  notice: Notice;
  actions: NotificationAction[];
  sessionId?: string;
  at: number;
  /** Hidden until then. */
  snoozedUntil?: number;
};

export interface NotificationManagerOptions {
  /** Posts it under its own id, replacing one with the same id. */
  show(notification: PostedNotification): void;
  /** Takes it off the screen and out of Notification Center. */
  remove(id: string): void;
  open(path: string): void;
  showInApp?(notification: PostedNotification): void;
  isFrontmost?(): boolean;
  frontmost?: FrontmostPolicy;
  save?(kept: PostedNotification[]): void;
  saved?: unknown;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => () => void;
}

/** A page a notification may open: what `safePath` allows, plus a terminal in the workspace. */
export function notificationPath(path: unknown): string | undefined {
  if (typeof path === "string" && path.startsWith("/workspace?session=")) {
    return SESSION_ID.test(path.slice("/workspace?session=".length)) ? path : undefined;
  }
  return safePath(path);
}

const isAction = (value: unknown): value is NotificationAction =>
  typeof value === "string" && Object.hasOwn(ACTION_LABEL, value);

function parsePosted(value: unknown): PostedNotification | undefined {
  if (typeof value !== "object" || value === null) return;
  const v = value as Record<string, unknown>;
  const raw = (typeof v.notice === "object" && v.notice !== null ? v.notice : {}) as Record<
    string,
    unknown
  >;
  const path = notificationPath(raw.path);
  if (typeof v.id !== "string" || !NOTIFICATION_ID.test(v.id) || !path) return;
  if (typeof v.at !== "number" || !Number.isFinite(v.at)) return;
  const line = (x: unknown) => (typeof x === "string" ? x.slice(0, 1000) : "");
  return {
    id: v.id,
    notice: { title: line(raw.title), subtitle: line(raw.subtitle), body: line(raw.body), path },
    actions: Array.isArray(v.actions) ? v.actions.filter(isAction) : [],
    at: v.at,
    ...(typeof v.sessionId === "string" && SESSION_ID.test(v.sessionId)
      ? { sessionId: v.sessionId }
      : {}),
    ...(typeof v.snoozedUntil === "number" && Number.isFinite(v.snoozedUntil)
      ? { snoozedUntil: v.snoozedUntil }
      : {}),
  };
}

export function notificationManager(options: NotificationManagerOptions) {
  const now = options.now ?? Date.now;
  const setTimer =
    options.setTimer ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    });
  const kept = new Map<string, PostedNotification>();
  const timers = new Map<string, () => void>();
  let sequence = 0;

  function save() {
    for (const [id, n] of kept) {
      const old = now() - (n.snoozedUntil ?? n.at) > KEEP_MS;
      if (old || kept.size > MAX_KEPT) forget(id);
    }
    options.save?.([...kept.values()]);
  }

  function forget(id: string) {
    kept.delete(id);
    timers.get(id)?.();
    timers.delete(id);
  }

  function display(n: PostedNotification) {
    const policy = options.isFrontmost?.() ? (options.frontmost ?? "banner") : "banner";
    if (policy === "banner") options.show(n);
    else if (policy === "in-app") options.showInApp?.(n);
  }

  function snooze(n: PostedNotification, until: number) {
    n.snoozedUntil = until;
    timers.get(n.id)?.();
    timers.set(
      n.id,
      setTimer(
        () => {
          timers.delete(n.id);
          delete n.snoozedUntil;
          n.at = now();
          display(n);
          save();
        },
        Math.max(0, until - now()),
      ),
    );
  }

  for (const entry of Array.isArray(options.saved) ? options.saved.slice(-MAX_KEPT) : []) {
    const n = parsePosted(entry);
    if (!n || now() - (n.snoozedUntil ?? n.at) > KEEP_MS) continue;
    kept.set(n.id, n);
    // One that came due while the app was closed appears now.
    if (n.snoozedUntil !== undefined) snooze(n, Math.min(n.snoozedUntil, now() + SNOOZE_MS));
  }

  const manager = {
    get kept(): PostedNotification[] {
      return [...kept.values()].map((n) => ({ ...n, notice: { ...n.notice } }));
    },
    /**
     * Posts a notification and returns its id. Posting again under the same `id` (an item that
     * changed) replaces the earlier one.
     */
    post(
      notice: Notice,
      about: { id?: string; sessionId?: string; actions?: readonly NotificationAction[] } = {},
    ): string {
      const path = notificationPath(notice.path) ?? "/";
      const id =
        about.id && NOTIFICATION_ID.test(about.id)
          ? about.id
          : `n_${now().toString(36)}_${++sequence}`;
      const sessionId =
        about.sessionId && SESSION_ID.test(about.sessionId) ? about.sessionId : undefined;
      const actions: NotificationAction[] = about.actions
        ? about.actions.filter((a) => a !== "open_session" || sessionId)
        : [
            ...(path.includes("/runs/") ? (["open_diff"] as const) : []),
            ...(sessionId ? (["open_session"] as const) : []),
            "snooze_15m",
          ];
      forget(id);
      const n: PostedNotification = {
        id,
        notice: { ...notice, path },
        actions,
        at: now(),
        ...(sessionId ? { sessionId } : {}),
      };
      kept.set(id, n);
      save();
      display(n);
      return id;
    },
    /** A click on the notification itself. Returns the page it opened. */
    clicked(id: string): string {
      const path = kept.get(id)?.notice.path ?? "/";
      forget(id);
      save();
      options.open(path);
      return path;
    },
    /** A click on one of its buttons. Returns the page it opened, if it opens one. */
    action(id: string, action: unknown): string | undefined {
      const n = kept.get(id);
      if (!n || !isAction(action) || !n.actions.includes(action)) return manager.clicked(id);
      if (action === "snooze_15m") {
        options.remove(id);
        snooze(n, now() + SNOOZE_MS);
        save();
        return undefined;
      }
      let path = n.notice.path;
      if (action === "open_session") path = `/workspace?session=${n.sessionId}`;
      else if (path.includes("/runs/")) path = `${path.split("?")[0]}?tab=artifact`;
      options.remove(id);
      forget(id);
      save();
      options.open(path);
      return path;
    },
    /** What it was about is settled, so it must not linger in Notification Center. */
    dismiss(id: string) {
      if (!kept.has(id)) return;
      options.remove(id);
      forget(id);
      save();
    },
    stop() {
      for (const cancel of timers.values()) cancel();
      timers.clear();
    },
  };
  return manager;
}

export type NotificationManager = ReturnType<typeof notificationManager>;

/**
 * Finds the terminals that started waiting for the person since the last look. The first look
 * only sets the baseline, like the inbox's (inbox.ts).
 */
export function sessionTracker() {
  let before: Map<string, DaemonPtySessionView["status"]> | undefined;
  return {
    update(sessions: readonly DaemonPtySessionView[]): {
      waiting: DaemonPtySessionView[];
      settled: string[];
    } {
      const last = before;
      before = new Map(sessions.map((s) => [s.id, s.status]));
      if (!last) return { waiting: [], settled: [] };
      const waiting = sessions.filter(
        (s) => s.status === "waiting_input" && last.get(s.id) !== "waiting_input",
      );
      const settled = [...last]
        .filter(([id, status]) => status === "waiting_input" && before?.get(id) !== status)
        .map(([id]) => id);
      return { waiting, settled };
    },
  };
}

export function sessionNotice(session: DaemonPtySessionView): Notice {
  return {
    title: "A session is waiting for you",
    subtitle: session.title,
    body: session.branch ?? session.worktreePath,
    path: `/workspace?session=${session.id}`,
  };
}
