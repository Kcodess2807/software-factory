/** Real windows for the window manager (../src/window-manager.ts), and the rules all pages obey. */
import { app, BrowserWindow, screen, session, shell, type WebContents } from "electron";
import { navigationPolicy } from "../src/bridge.ts";
import {
  type DisplayInfo,
  safeRoute,
  type WindowHost,
  type WindowManager,
} from "../src/window-manager.ts";

/** No Node, no shared objects, an OS sandbox: a page has the preload's functions at most. */
export const pagePreferences = (preload: string) => ({
  preload,
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  webviewTag: false,
  spellcheck: false,
});

const LOADING = (name: string, text: string) =>
  `data:text/html;charset=utf-8,${encodeURIComponent(
    `<!doctype html><meta charset="utf-8"><title>${name}</title><style>:root{color-scheme:light dark}body{font:15px system-ui;display:grid;place-items:center;height:100vh;margin:0;background:light-dark(#f4f6f8,#000);color:light-dark(#52606d,#a1a1a1)}</style><p role="status">${text}</p>`,
  )}`;

/** Expected same-origin redirects for hidden owner sign-in windows, scoped by webContents id. */
const hiddenLoginOrigins = new Map<number, string>();

/** Applies to every page the app ever opens, whoever opens it. */
export function guardPages(
  appOrigin: () => string | undefined,
  workspaceOrigin: () => string | undefined,
) {
  const originFor = (contents: WebContents) => {
    const current = contents.getURL();
    const local = workspaceOrigin();
    return local && URL.canParse(current) && new URL(current).origin === local
      ? local
      : appOrigin();
  };
  app.on("web-contents-created", (_event: unknown, contents: WebContents) => {
    const follow = (event: { preventDefault(): void }, url: string) => {
      const origin = hiddenLoginOrigins.get(contents.id) ?? originFor(contents);
      const policy = navigationPolicy(url, origin);
      if (policy === "allow") return;
      event.preventDefault();
      if (!hiddenLoginOrigins.has(contents.id) && policy === "browser") {
        void shell.openExternal(url);
      }
    };
    contents.on("will-navigate", follow);
    contents.on("will-redirect", follow);
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.setWindowOpenHandler(({ url }) => {
      if (hiddenLoginOrigins.has(contents.id)) return { action: "deny" };
      const policy = navigationPolicy(url, originFor(contents));
      if (policy === "browser") void shell.openExternal(url);
      // Our own pages open in the window manager's windows, through the bridge.
      return { action: "deny" };
    });
  });
  // Copying is all a page needs. No camera, microphone, location or notifications of its own.
  const allowed = (permission: string, url: string) =>
    permission === "clipboard-sanitized-write" &&
    URL.canParse(url) &&
    [appOrigin(), workspaceOrigin()].includes(new URL(url).origin);
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback) =>
    callback(allowed(permission, contents.getURL())),
  );
  session.defaultSession.setPermissionCheckHandler((_contents, permission, origin) =>
    allowed(permission, origin),
  );
}

export const displays = (): DisplayInfo[] => {
  const primary = screen.getPrimaryDisplay().id;
  return screen
    .getAllDisplays()
    .map(({ id, workArea }) => ({ id, workArea, primary: id === primary }));
};

export function desktopWindows(options: {
  name: string;
  preload: string;
  /** The factory's address once its pages can be loaded. */
  origin: (route: string) => string | undefined;
  manager: () => WindowManager;
  /** A page went away: end what it was following. */
  onPageGone: (contentsId: number) => void;
}) {
  const open = new Map<string, BrowserWindow>();
  /** The route each window was last told to show. */
  const told = new Map<string, string>();

  function load(id: string, route: string, waiting = "Starting the factory…") {
    const window = open.get(id);
    if (!window || window.isDestroyed()) return;
    told.set(id, route);
    const origin = options.origin(route);
    // A failed load shows Chromium's own error page; a navigation that replaced this one is fine.
    void window.loadURL(origin ? origin + route : LOADING(options.name, waiting)).catch(() => {});
  }

  function routeOf(url: string): string | undefined {
    if (!URL.canParse(url)) return undefined;
    const u = new URL(url);
    if (u.origin !== options.origin("/") && u.origin !== options.origin("/workspace")) return;
    return safeRoute(u.pathname + u.search + u.hash);
  }

  const host: WindowHost = {
    open(record) {
      const window = new BrowserWindow({
        ...record.bounds,
        title: options.name,
        minWidth: 480,
        minHeight: 320,
        backgroundColor: "#000000",
        webPreferences: pagePreferences(options.preload),
      });
      open.set(record.id, window);
      const { webContents } = window;
      const contentsId = webContents.id;
      const place = () => {
        if (window.isDestroyed() || window.isMinimized()) return;
        const bounds = window.getNormalBounds();
        options.manager().moved(record.id, bounds, screen.getDisplayMatching(bounds).id);
      };
      window.on("resized", place);
      window.on("moved", place);
      window.on("focus", () => options.manager().focused(record.id));
      const navigated = (url: string) => {
        const route = routeOf(url);
        if (!route) return;
        told.set(record.id, route);
        options.manager().navigated(record.id, route);
        // SPA navigations do not emit will-navigate. Swap origins before granting local IPC.
        if (new URL(url).origin !== options.origin(route)) load(record.id, route);
      };
      webContents.on("did-navigate", (_event, url) => {
        options.onPageGone(contentsId);
        navigated(url);
      });
      webContents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
        if (isMainFrame) navigated(url);
      });
      webContents.on("destroyed", () => options.onPageGone(contentsId));
      window.on("closed", () => {
        open.delete(record.id);
        told.delete(record.id);
        options.manager().closed(record.id);
      });
      load(record.id, record.route);
    },
    update(record) {
      const window = open.get(record.id);
      if (!window) return;
      const now = window.getNormalBounds();
      const { x, y, width, height } = record.bounds;
      if (now.x !== x || now.y !== y || now.width !== width || now.height !== height)
        window.setBounds(record.bounds);
      if (told.get(record.id) !== record.route) load(record.id, record.route);
    },
    focus(id) {
      const window = open.get(id);
      if (!window) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      app.focus({ steal: true });
    },
    close: (id) => open.get(id)?.close(),
  };

  return {
    host,
    get: (id: string) => open.get(id),
    idOf(contents: WebContents): string | undefined {
      for (const [id, window] of open) if (window.webContents === contents) return id;
      return undefined;
    },
    /** Loads every window again: the factory started, moved to another address, or let us in. */
    reload(waiting?: string, include: (route: string) => boolean = () => true) {
      for (const id of open.keys()) {
        const route = options.manager().get(id)?.route ?? told.get(id) ?? "/";
        if (include(route)) load(id, route, waiting);
      }
    },
    send(id: string, channel: string, payload: unknown) {
      const window = open.get(id);
      if (window && !window.isDestroyed()) window.webContents.send(channel, payload);
    },
    broadcast(channel: string, payload: unknown) {
      for (const id of open.keys()) this.send(id, channel, payload);
    },
  };
}

export type DesktopWindows = ReturnType<typeof desktopWindows>;

/**
 * Spends a one-time owner login link in a window nobody sees. The session cookie it sets is
 * shared by every window of the app.
 */
export async function signInHidden(loginUrl: string): Promise<void> {
  const window = new BrowserWindow({
    show: false,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  const contentsId = window.webContents.id;
  hiddenLoginOrigins.set(contentsId, new URL(loginUrl).origin);
  try {
    await window.loadURL(loginUrl);
  } finally {
    hiddenLoginOrigins.delete(contentsId);
    window.destroy();
  }
}
