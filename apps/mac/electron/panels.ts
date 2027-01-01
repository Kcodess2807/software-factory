/** Bundled desktop panels for the menu bar, sign-in and repository selection. */
import { pathToFileURL } from "node:url";
import { BrowserWindow, type IpcMainInvokeEvent, screen, type Tray } from "electron";
import { type BridgeResult, eventChannel, type RepoView } from "../src/bridge.ts";
import { type PopoverModel, popoverBounds } from "../src/tray-popover.ts";
import { pagePreferences } from "./desktop-windows.ts";

const SIZE = { width: 380, height: 560 };
const MAC = process.platform === "darwin";

export function popoverPanel(options: { page: string; preload: string; tray: () => Tray }) {
  let window: BrowserWindow | undefined;
  let hiddenAt = 0;

  function ensure(): BrowserWindow {
    if (window && !window.isDestroyed()) return window;
    const created = new BrowserWindow({
      ...SIZE,
      show: false,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      // A panel takes the keyboard without bringing the app's other windows forward.
      ...(MAC
        ? {
            type: "panel",
            transparent: true,
            vibrancy: "popover" as const,
            visualEffectState: "active" as const,
          }
        : { backgroundColor: "#0a0a0a" }),
      webPreferences: pagePreferences(options.preload),
    });
    created.on("blur", () => hide());
    created.on("closed", () => {
      window = undefined;
    });
    void created.loadFile(options.page);
    window = created;
    return created;
  }

  function hide() {
    if (!window?.isVisible()) return;
    hiddenAt = Date.now();
    window.hide();
  }

  return {
    url: pathToFileURL(options.page).href,
    ensure,
    hide,
    toggle() {
      if (window?.isVisible()) {
        hide();
        return;
      }
      // Clicking the menu bar item blurs the popover first; that click means "close".
      if (Date.now() - hiddenAt < 200) return;
      const panel = ensure();
      const item = options.tray().getBounds();
      const { workArea } = screen.getDisplayMatching(item);
      panel.setBounds(popoverBounds(item, workArea, SIZE));
      panel.show();
      panel.focus();
    },
    send(model: PopoverModel) {
      if (window && !window.isDestroyed())
        window.webContents.send(eventChannel("popover.model"), model);
    },
  };
}

/** A sheet on `parent` (on macOS it slides out of its title bar). */
export function signInPanel(options: { page: string; preload: string }) {
  let window: BrowserWindow | undefined;
  return {
    url: pathToFileURL(options.page).href,
    open(parent: BrowserWindow | undefined) {
      if (window) {
        window.focus();
        return;
      }
      window = new BrowserWindow({
        width: 420,
        height: 350,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        title: "Connect to a hosted factory",
        ...(parent ? { parent, modal: true } : {}),
        webPreferences: pagePreferences(options.preload),
      });
      window.on("closed", () => {
        window = undefined;
      });
      void window.loadFile(options.page);
    },
    close: () => window?.close(),
  };
}

/** A web page may suggest a path, but only this bundled sheet can add it. */
export function repositoryPanel(page: string, preload: string) {
  let window: BrowserWindow | undefined;
  type Result = BridgeResult<RepoView>;
  let finish: ((result: Result) => void) | undefined;
  const url = pathToFileURL(page).href;
  return {
    owns(event: IpcMainInvokeEvent) {
      return (
        window?.webContents === event.sender &&
        event.senderFrame === event.sender.mainFrame &&
        event.senderFrame.url.split("?")[0] === url
      );
    },
    added(result: Result) {
      if (!result.ok) return;
      finish?.(result);
      window?.close();
    },
    open(parent?: BrowserWindow, path?: string): Promise<Result> {
      if (window) {
        window.focus();
        return Promise.resolve({ ok: false, error: "The repository picker is already open" });
      }
      const sheet = new BrowserWindow({
        width: 560,
        height: 360,
        title: "Add Repository",
        resizable: false,
        ...(parent ? { parent, modal: true } : {}),
        webPreferences: pagePreferences(preload),
      });
      window = sheet;
      const answer = new Promise<Result>((resolve) => {
        finish = resolve;
      });
      sheet.on("closed", () => {
        finish?.({ ok: false, error: "No folder was chosen" });
        finish = undefined;
        window = undefined;
      });
      void sheet.loadURL(path ? `${url}?path=${encodeURIComponent(path)}` : url).catch(() => {
        if (!sheet.isDestroyed()) sheet.close();
      });
      return answer;
    },
  };
}
