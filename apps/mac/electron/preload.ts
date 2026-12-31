/**
 * Runs before each page of the app, isolated from it. It exposes typed functions and nothing
 * else: no channel names, no Node, no Electron object. The main process checks every message
 * again (../src/bridge.ts), so a page that gets past this still reaches only those functions.
 */
import type { PtyServerFrame } from "@agentrail/contracts";
import { contextBridge, ipcRenderer, webUtils } from "electron";
import {
  type AgentrailDesktop,
  type AgentrailPopover,
  DESKTOP_API_VERSION,
  type DesktopEvent,
  type DesktopRequest,
  eventChannel,
  requestChannel,
} from "../src/bridge.ts";
import type { StreamState } from "../src/daemon-client.ts";

const request = <T>(name: DesktopRequest, payload?: unknown): Promise<T> =>
  ipcRenderer.invoke(requestChannel(name), payload) as Promise<T>;

function on<T>(name: DesktopEvent, listener: (payload: T) => void): () => void {
  const channel = eventChannel(name);
  const handler = (_event: unknown, payload: unknown) => listener(payload as T);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

let streams = 0;

const desktop: AgentrailDesktop = {
  apiVersion: DESKTOP_API_VERSION,
  state: () => request("state"),
  onState: (listener) => on("state", listener),
  onCommand: (listener) => on("command", listener),
  onNotification: (listener) => on("notification", listener),
  reportTabs: (tabs, activeTabId) => request("tabs.report", { tabs, activeTabId }),
  tearOffTab: (tab, at) => request("tabs.tearOff", { tab, at }),
  dockTab: (tabId, targetWindowId) => request("tabs.dock", { tabId, targetWindowId }),
  onTabDocked: (listener) => on("tab.docked", listener),
  openWindow: (route) => request("window.open", { route }),
  daemon: {
    call: (call) => request("daemon.call", call),
    stream(sessionId, listener, sinceSeq) {
      const streamId = `st_${++streams}`;
      const stops = [
        on<{ streamId: string; frame: PtyServerFrame }>("daemon.frame", (e) => {
          if (e.streamId === streamId) listener.onFrame(e.frame);
        }),
        on<{ streamId: string; state: StreamState }>("daemon.streamState", (e) => {
          if (e.streamId === streamId) listener.onState?.(e.state);
        }),
      ];
      void request("daemon.stream", { streamId, sessionId, sinceSeq });
      return () => {
        for (const stop of stops) stop();
        void request("daemon.unstream", { streamId });
      };
    },
  },
  repos: {
    list: () => request("repos.list"),
    add: () => request("repos.add"),
    addRepoPath: (path) => request("repos.addRepoPath", { path }),
    allowDirectLocal: (root) => request("repos.allowDirectLocal", { root }),
  },
  hosted: {
    signIn: () => request("hosted.signIn"),
    signOut: () => request("hosted.signOut"),
    switchMode: (mode) => request("hosted.switchMode", { mode }),
  },
  updates: {
    check: () => request("updates.check"),
    restart: () => request("updates.restart"),
  },
  setHotkey: (accelerator) => request("hotkey.set", { accelerator }),
};

const popover: AgentrailPopover = {
  model: () => request("popover.model"),
  onModel: (listener) => on("popover.model", listener),
  open: (route) => request("popover.open", { route }),
  launch: (text) => request("popover.launch", { text }),
  switchHost: (id) => request("popover.switchHost", { id }),
  signIn: () => request("popover.signIn"),
  quit: () => request("popover.quit"),
};

// The main process names the page's kind from its URL; this only decides which name it sees.
const page = location.protocol === "file:" ? location.pathname.split("/").at(-1) : "";
if (page === "popover.html") contextBridge.exposeInMainWorld("agentrailPopover", popover);
else if (page === "repository.html")
  contextBridge.exposeInMainWorld("agentrailPicker", {
    recent: () => ipcRenderer.invoke("agentrail:picker:recent"),
    browse: () => ipcRenderer.invoke("agentrail:picker:browse"),
    addRepoPath: desktop.repos.addRepoPath,
    pathForFile: (file: File) => webUtils.getPathForFile(file),
  });
else if (page === "sign-in.html")
  contextBridge.exposeInMainWorld("agentrailSignIn", {
    submit: (form: unknown) => ipcRenderer.invoke("agentrail:sign-in:submit", form),
    defaults: () => ipcRenderer.invoke("agentrail:sign-in:defaults"),
  });
else if (location.protocol.startsWith("http"))
  contextBridge.exposeInMainWorld("agentrailDesktop", desktop);
