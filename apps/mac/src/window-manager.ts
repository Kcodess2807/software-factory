/**
 * The desktop's windows and the tabs in them (ADR-0030, section 2): one primary window plus any
 * number of popped-out ones. A tab is a view of daemon state, named by its route, so moving a tab
 * between windows moves no process.
 *
 * This is the state machine only. The shell passes in a `WindowHost` that owns the real windows,
 * and reports back what the user did to them (`moved`, `focused`, `closed`).
 */

export type WindowKind = "main" | "workspace" | "session" | "diff" | "preview";
export type TabKind = Exclude<WindowKind, "main">;
export type WindowBounds = { x: number; y: number; width: number; height: number };
export type Point = { x: number; y: number };

export type WindowTab = {
  id: string;
  kind: TabKind;
  title: string;
  /** A path in the web app. */
  route: string;
};

export type WindowRecord = {
  id: string;
  kind: WindowKind;
  route: string;
  bounds: WindowBounds;
  displayId?: number;
  tabs: WindowTab[];
  activeTabId?: string;
};

export type DisplayInfo = { id: number; workArea: WindowBounds; primary?: boolean };

export type WindowLayout = {
  v: 1;
  windows: WindowRecord[];
  focusedId?: string;
  lastMainRoute?: string;
};

export interface WindowHost {
  open(window: WindowRecord): void;
  /** The window's route, tabs or bounds changed. */
  update(window: WindowRecord): void;
  focus(id: string): void;
  close(id: string): void;
}

export type WindowResult = { ok: true; window: WindowRecord } | { ok: false; error: string };

export interface WindowManagerOptions {
  host: WindowHost;
  displays: () => readonly DisplayInfo[];
  /** Persists the layout after each change. */
  save?: (layout: WindowLayout) => void;
  /** What an earlier run saved. It is checked again: anyone running as this user can edit it. */
  saved?: unknown;
  newId?: () => string;
}

export const MAIN_WINDOW_ID = "main";
const MAX_WINDOWS = 24;
const MAX_TABS = 64;
const MIN_SIZE = { width: 480, height: 320 };
const DEFAULT_SIZE: Record<WindowKind, { width: number; height: number }> = {
  main: { width: 1280, height: 840 },
  workspace: { width: 1280, height: 840 },
  session: { width: 900, height: 620 },
  diff: { width: 1040, height: 760 },
  preview: { width: 1100, height: 780 },
};
/** Where the pointer sits in a torn-off window: on its title bar, near the traffic lights. */
const DROP_OFFSET = { x: 120, y: 14 };
const ID = /^[A-Za-z0-9_:.-]{1,160}$/;
const KINDS: ReadonlySet<unknown> = new Set(["main", "workspace", "session", "diff", "preview"]);

const copy = (w: WindowRecord): WindowRecord => ({
  ...w,
  bounds: { ...w.bounds },
  tabs: w.tabs.map((t) => ({ ...t })),
});

/**
 * A path inside the web app, or undefined. Never another origin, an API call or a sign-in link:
 * the route comes from a renderer or a file, and the shell loads whatever it says.
 */
export function safeRoute(route: unknown): string | undefined {
  if (typeof route !== "string" || route.length > 2048 || !/^\/(?![/\\])/.test(route)) return;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses.
  if (/[\u0000- \u007f\\]/.test(route) || !URL.canParse(route, "http://app.invalid")) return;
  const url = new URL(route, "http://app.invalid");
  if (url.origin !== "http://app.invalid" || url.pathname + url.search + url.hash !== route) return;
  return /^\/(?:api|login|logout)(?:\/|$)/.test(url.pathname) ? undefined : route;
}

/** A tab from outside this module (a renderer message or a saved layout). */
export function parseTab(value: unknown): WindowTab | undefined {
  if (typeof value !== "object" || value === null) return;
  const { id, kind, title, route } = value as Record<string, unknown>;
  const path = safeRoute(route);
  if (typeof id !== "string" || !ID.test(id) || kind === "main" || !KINDS.has(kind) || !path)
    return;
  if (typeof title !== "string") return;
  return { id, kind: kind as TabKind, title: title.slice(0, 200), route: path };
}

function parseTabs(value: unknown): WindowTab[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_TABS) return;
  const tabs = value.map(parseTab);
  if (tabs.some((t) => !t)) return;
  const found = tabs as WindowTab[];
  return new Set(found.map((t) => t.id)).size === found.length ? found : undefined;
}

function parseBounds(value: unknown): WindowBounds | undefined {
  if (typeof value !== "object" || value === null) return;
  const { x, y, width, height } = value as Record<string, unknown>;
  const all = [x, y, width, height];
  if (!all.every((n) => typeof n === "number" && Number.isFinite(n) && Math.abs(n) < 1e5)) return;
  if ((width as number) <= 0 || (height as number) <= 0) return;
  return {
    x: Math.round(x as number),
    y: Math.round(y as number),
    width: Math.round(width as number),
    height: Math.round(height as number),
  };
}

/** Reads a saved layout. Windows that don't check out are left out; the rest still open. */
export function parseLayout(value: unknown): WindowLayout {
  const empty: WindowLayout = { v: 1, windows: [] };
  if (typeof value !== "object" || value === null) return empty;
  const raw = value as Record<string, unknown>;
  if (raw.v !== 1 || !Array.isArray(raw.windows)) return empty;
  const windows: WindowRecord[] = [];
  const tabIds = new Set<string>();
  for (const entry of raw.windows.slice(0, MAX_WINDOWS)) {
    if (typeof entry !== "object" || entry === null) continue;
    const w = entry as Record<string, unknown>;
    const bounds = parseBounds(w.bounds);
    const route = safeRoute(w.route);
    const tabs = parseTabs(w.tabs);
    if (typeof w.id !== "string" || !ID.test(w.id) || !KINDS.has(w.kind)) continue;
    if (!bounds || !route || !tabs) continue;
    if ((w.kind === "main") !== (w.id === MAIN_WINDOW_ID)) continue;
    if (windows.some((other) => other.id === w.id) || tabs.some((t) => tabIds.has(t.id))) continue;
    for (const t of tabs) tabIds.add(t.id);
    windows.push({
      id: w.id,
      kind: w.kind as WindowKind,
      route,
      bounds,
      tabs,
      ...(typeof w.displayId === "number" ? { displayId: w.displayId } : {}),
      ...(tabs.some((t) => t.id === w.activeTabId) ? { activeTabId: w.activeTabId as string } : {}),
    });
  }
  const focusedId = windows.find((w) => w.id === raw.focusedId)?.id;
  const lastMainRoute = safeRoute(raw.lastMainRoute);
  return {
    v: 1,
    windows,
    ...(focusedId ? { focusedId } : {}),
    ...(lastMainRoute ? { lastMainRoute } : {}),
  };
}

const contains = (a: WindowBounds, p: Point) =>
  p.x >= a.x && p.x < a.x + a.width && p.y >= a.y && p.y < a.y + a.height;

const overlap = (a: WindowBounds, b: WindowBounds) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

/** Moves and shrinks `bounds` so the window is wholly inside `area`. */
export function fitBounds(bounds: WindowBounds, area: WindowBounds): WindowBounds {
  const width = Math.min(Math.max(bounds.width, MIN_SIZE.width), area.width);
  const height = Math.min(Math.max(bounds.height, MIN_SIZE.height), area.height);
  return {
    x: Math.round(Math.min(Math.max(bounds.x, area.x), area.x + area.width - width)),
    y: Math.round(Math.min(Math.max(bounds.y, area.y), area.y + area.height - height)),
    width,
    height,
  };
}

export function createWindowManager(options: WindowManagerOptions) {
  const { host } = options;
  const windows = new Map<string, WindowRecord>();
  let focusedId: string | undefined;
  let sequence = 0;
  let lastMainRoute = "/";
  const newId = options.newId ?? (() => `w_${Date.now().toString(36)}_${++sequence}`);

  const layout = (): WindowLayout => ({
    v: 1,
    windows: [...windows.values()].map(copy),
    ...(!windows.has(MAIN_WINDOW_ID) ? { lastMainRoute } : {}),
    ...(focusedId ? { focusedId } : {}),
  });
  const changed = () => options.save?.(layout());

  const primary = (): DisplayInfo => {
    const all = options.displays();
    return (
      all.find((d) => d.primary) ??
      all[0] ?? { id: 0, workArea: { x: 0, y: 0, width: 1440, height: 900 } }
    );
  };

  /** The display to open `bounds` on: the one it was on, the one it overlaps, else the primary. */
  function place(bounds: WindowBounds, displayId?: number) {
    const all = options.displays();
    const best = [...all].sort(
      (a, b) => overlap(bounds, b.workArea) - overlap(bounds, a.workArea),
    )[0];
    const display =
      best && overlap(bounds, best.workArea) > 0
        ? best
        : (all.find((d) => d.id === displayId) ?? primary());
    return { bounds: fitBounds(bounds, display.workArea), displayId: display.id };
  }

  function defaultBounds(kind: WindowKind): WindowBounds {
    const area = primary().workArea;
    const size = DEFAULT_SIZE[kind];
    // Each further window is offset, so a new one never hides the last.
    const step = (windows.size % 8) * 28;
    return {
      ...size,
      x: area.x + (area.width - size.width) / 2 + step,
      y: area.y + (area.height - size.height) / 2 + step,
    };
  }

  function add(window: WindowRecord): WindowRecord {
    windows.set(window.id, window);
    focusedId = window.id;
    host.open(copy(window));
    changed();
    return window;
  }

  function show(window: WindowRecord, tabId?: string) {
    if (tabId) window.activeTabId = tabId;
    host.update(copy(window));
    host.focus(window.id);
    focusedId = window.id;
    changed();
  }

  const findTab = (tabId: string) => {
    for (const window of windows.values()) {
      const tab = window.tabs.find((t) => t.id === tabId);
      if (tab) return { window, tab };
    }
    return undefined;
  };

  /** Takes a tab out of its window and picks the neighbour as the new active one. */
  function removeTab(window: WindowRecord, tabId: string): WindowTab | undefined {
    const index = window.tabs.findIndex((t) => t.id === tabId);
    const [tab] = index < 0 ? [] : window.tabs.splice(index, 1);
    if (!tab) return undefined;
    if (window.activeTabId === tabId) {
      const next = window.tabs[Math.min(index, window.tabs.length - 1)];
      if (next) window.activeTabId = next.id;
      else delete window.activeTabId;
    }
    return tab;
  }

  function drop(id: string) {
    windows.delete(id);
    if (focusedId === id) focusedId = [...windows.keys()].at(-1);
  }

  const fail = (error: string): WindowResult => ({ ok: false, error });

  return {
    layout,
    get(id: string): WindowRecord | undefined {
      const window = windows.get(id);
      return window && copy(window);
    },
    list: (): WindowRecord[] => [...windows.values()].map(copy),
    get focusedId(): string | undefined {
      return focusedId;
    },

    /** Opens the saved windows, moved onto a display that exists, or just the primary window. */
    start() {
      const saved = parseLayout(options.saved);
      for (const window of saved.windows) {
        windows.set(window.id, { ...window, ...place(window.bounds, window.displayId) });
      }
      if (!windows.has(MAIN_WINDOW_ID)) {
        const at = place(defaultBounds("main"));
        windows.set(MAIN_WINDOW_ID, {
          id: MAIN_WINDOW_ID,
          kind: "main",
          route: saved.lastMainRoute ?? "/",
          ...at,
          tabs: [],
        });
      }
      focusedId = saved.focusedId ?? MAIN_WINDOW_ID;
      for (const window of windows.values()) host.open(copy(window));
      host.focus(focusedId);
      changed();
    },

    /** Shows `route` in the primary window, opening it when it was closed. */
    openMain(route?: string): WindowRecord {
      const main = windows.get(MAIN_WINDOW_ID);
      const path = route === undefined ? (main?.route ?? lastMainRoute) : (safeRoute(route) ?? "/");
      if (main) {
        main.route = path;
        show(main);
        return copy(main);
      }
      const at = place(defaultBounds("main"));
      return copy(add({ id: MAIN_WINDOW_ID, kind: "main", route: path, ...at, tabs: [] }));
    },

    /** Opens another window, or focuses the one that already shows the same tab. */
    open(input: { kind: TabKind; route: string; tabs?: WindowTab[] }): WindowResult {
      const route = safeRoute(input.route);
      if (!route) return fail("not a page of this app");
      for (const tab of input.tabs ?? []) {
        const existing = findTab(tab.id);
        if (existing) {
          show(existing.window, tab.id);
          return { ok: true, window: copy(existing.window) };
        }
      }
      if (windows.size >= MAX_WINDOWS) return fail("too many windows are open");
      const tabs = (input.tabs ?? []).map((t) => ({ ...t }));
      const window = add({
        id: newId(),
        kind: input.kind,
        route,
        ...place(defaultBounds(input.kind)),
        tabs,
        ...(tabs[0] ? { activeTabId: tabs[0].id } : {}),
      });
      return { ok: true, window: copy(window) };
    },

    /** The window's page reports which tabs it shows. Tabs another window owns are left out. */
    setTabs(windowId: string, tabs: unknown, activeTabId?: unknown): WindowResult {
      const window = windows.get(windowId);
      if (!window) return fail("no such window");
      const parsed = parseTabs(tabs);
      if (!parsed) return fail("invalid tabs");
      window.tabs = parsed.filter((t) => (findTab(t.id)?.window ?? window) === window);
      if (window.tabs.some((t) => t.id === activeTabId)) window.activeTabId = activeTabId as string;
      else if (window.tabs[0]) window.activeTabId = window.tabs[0].id;
      else delete window.activeTabId;
      changed();
      return { ok: true, window: copy(window) };
    },

    /** Navigation inside a window, so a relaunch reopens the same page. */
    navigated(windowId: string, route: string) {
      const window = windows.get(windowId);
      const path = safeRoute(route);
      if (!window || !path || window.route === path) return;
      window.route = path;
      changed();
    },

    /**
     * Drags a tab out into its own window at `dropPoint`. A popped-out window's only tab has
     * nowhere to be torn from, so its window just moves there.
     */
    tearOffTab(windowId: string, tabId: string, dropPoint: Point): WindowResult {
      const source = windows.get(windowId);
      const tab = source?.tabs.find((t) => t.id === tabId);
      if (!source || !tab) return fail("no such tab");
      if (!Number.isFinite(dropPoint.x) || !Number.isFinite(dropPoint.y))
        return fail("invalid drop point");
      const size =
        source.kind === tab.kind
          ? { width: source.bounds.width, height: source.bounds.height }
          : DEFAULT_SIZE[tab.kind];
      const display = options.displays().find((d) => contains(d.workArea, dropPoint)) ?? primary();
      const at = {
        bounds: fitBounds(
          { ...size, x: dropPoint.x - DROP_OFFSET.x, y: dropPoint.y - DROP_OFFSET.y },
          display.workArea,
        ),
        displayId: display.id,
      };
      if (source.kind !== "main" && source.tabs.length === 1) {
        Object.assign(source, at);
        show(source);
        return { ok: true, window: copy(source) };
      }
      if (windows.size >= MAX_WINDOWS) return fail("too many windows are open");
      removeTab(source, tabId);
      host.update(copy(source));
      const window = add({
        id: newId(),
        kind: tab.kind,
        route: tab.route,
        ...at,
        tabs: [tab],
        activeTabId: tab.id,
      });
      return { ok: true, window: copy(window) };
    },

    /** Puts a tab back into another window. A popped-out window left empty closes. */
    dockTab(
      sourceWindowId: string,
      tabId: string,
      targetWindowId: string,
      index?: number,
    ): WindowResult {
      const source = windows.get(sourceWindowId);
      const target = windows.get(targetWindowId);
      if (!source?.tabs.some((t) => t.id === tabId)) return fail("no such tab");
      if (!target) return fail("no such window");
      if (source === target) return fail("the tab is already in this window");
      if (target.tabs.length >= MAX_TABS) return fail("the window has too many tabs");
      const tab = removeTab(source, tabId) as WindowTab;
      const at = Math.min(Math.max(Math.trunc(index ?? target.tabs.length), 0), target.tabs.length);
      target.tabs.splice(at, 0, tab);
      if (source.kind !== "main" && source.tabs.length === 0) {
        drop(source.id);
        host.close(source.id);
      } else host.update(copy(source));
      show(target, tab.id);
      return { ok: true, window: copy(target) };
    },

    // What the user did to a real window.

    moved(windowId: string, bounds: WindowBounds, displayId?: number) {
      const window = windows.get(windowId);
      const next = parseBounds(bounds);
      if (!window || !next) return;
      window.bounds = next;
      if (displayId !== undefined) window.displayId = displayId;
      changed();
    },
    focused(windowId: string) {
      if (!windows.has(windowId) || focusedId === windowId) return;
      focusedId = windowId;
      changed();
    },
    /** The window is gone. Its tabs close with it; the sessions they showed keep running. */
    closed(windowId: string) {
      const window = windows.get(windowId);
      if (!window) return;
      if (windowId === MAIN_WINDOW_ID) lastMainRoute = window.route;
      drop(windowId);
      changed();
    },
  };
}

export type WindowManager = ReturnType<typeof createWindowManager>;
