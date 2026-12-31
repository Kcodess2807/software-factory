/**
 * The desktop app's main process (Electron, ADR-0030). Thin on purpose: the logic is in ../src
 * and tested there. This file connects it to windows, the menu bar, notifications, the Keychain
 * and the two background processes:
 *
 * - `factory up`, the engine. It ends with the app.
 * - `factoryd`, the workspace daemon with the terminals. Quitting or updating the app leaves it
 *   running, unless the person asks to stop it or `keepSessions` is false in settings.json.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { DaemonPtySessionView, InboxItem, NodeView } from "@agentrail/contracts";
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  Notification,
  nativeImage,
  safeStorage,
  session,
  shell,
  Tray,
} from "electron";
import { ownerLoginUrl, ownerTransport, type Transport } from "../src/auth.ts";
import { connectionConfig, engineLaunch, soloProject } from "../src/config.ts";
import {
  ACTION_LABEL,
  type BridgeResult,
  createMacDeviceId,
  createUpdater,
  createWindowManager,
  DESKTOP_API_VERSION,
  type DesktopRequest,
  type DesktopState,
  daemonClient,
  detachedSpawn,
  dispatchDeepLink,
  type EngineStatus,
  eventChannel,
  type HostedSession,
  hostChoices,
  hostedLogin,
  hostedLogout,
  hostedSessionStore,
  hostedTransport,
  hostedWebLogin,
  hostedWebLogout,
  hostedWindowPath,
  hostedWorkspaces,
  hotkeyRegistry,
  type InboxWatch,
  logFile,
  MAIN_WINDOW_ID,
  mayRequest,
  type Notice,
  nodeSpawn,
  noticeFor,
  notificationManager,
  type PostedNotification,
  pageKind,
  parseStreamRequest,
  parseTearOff,
  popoverModel,
  probeHostedServer,
  quickLaunchRequest,
  REQUESTS,
  type RepoView,
  reconcileLoginItem,
  requestChannel,
  runnerEnrollment,
  safeRoute,
  safeStorageStore,
  sessionNotice,
  sessionTracker,
  superviseDaemon,
  superviseDesktop,
  superviseEngine,
  URL_SCHEME,
  type WatchState,
  WINDOW_SHORTCUTS,
  type WindowCommand,
  watchInbox,
} from "../src/index.ts";
import { recentWorktrees, registerRepository } from "../src/repositories.ts";
import { replaceableEngine } from "../src/supervisor.ts";
import { desktopWindows, displays, guardPages, signInHidden } from "./desktop-windows.ts";
import { prepareInstall } from "./install-update.ts";
import { popoverPanel, repositoryPanel, signInPanel } from "./panels.ts";

const exec = promisify(execFile);
const MAC = process.platform === "darwin";

// ---- identity and files -----------------------------------------------------------------

// A development copy never shares state, links or a daemon with an installed one.
const DEV = !app.isPackaged;
const APP_ID = DEV ? "co.agentrail.factory.dev" : "co.agentrail.factory";
const APP_NAME = DEV ? "Agentrail Factory (dev)" : "Agentrail Factory";
const SCHEME = DEV ? `${URL_SCHEME}-dev` : URL_SCHEME;
const support =
  (DEV && process.env.AGENTRAIL_DESKTOP_SUPPORT) ||
  (MAC
    ? join(homedir(), "Library", "Application Support", APP_ID)
    : join(
        process.env.APPDATA ?? process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"),
        APP_ID,
      ));
const logs =
  MAC && !process.env.AGENTRAIL_DESKTOP_SUPPORT
    ? join(homedir(), "Library", "Logs", APP_NAME)
    : join(support, "logs");
mkdirSync(support, { recursive: true, mode: 0o700 });
app.name = APP_NAME;
app.setPath("userData", join(support, "shell"));
app.setPath("logs", logs);
app.enableSandbox();

const log = logFile(join(logs, "desktop.log"));
const page = (name: string) => join(app.getAppPath(), name);

function readJson<T>(name: string): T | undefined {
  try {
    return JSON.parse(readFileSync(join(support, name), "utf8")) as T;
  } catch {
    return undefined;
  }
}
function writeJson(name: string, value: unknown) {
  const path = join(support, name);
  try {
    writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
    return true;
  } catch (error) {
    log.write(`[app] could not save ${name}: ${(error as NodeJS.ErrnoException).code}`);
    return false;
  }
}

type Settings = {
  demo?: boolean;
  activeProject?: string;
  launchAtLogin?: boolean;
  /** Default true: terminals and agents go on after the app quits. */
  keepSessions?: boolean;
  hotkey?: string;
  connectionArgs?: string[];
  hostedUrl?: string;
  hostedWorkspaceId?: string;
  deviceId?: string;
};
const settings = (): Settings => readJson<Settings>("settings.json") ?? {};
const saveSettings = (next: Settings) => writeJson("settings.json", next);
const keepSessions = () => settings().keepSessions !== false;

// ---- connection -------------------------------------------------------------------------

function connectionArgs(s: Settings): string[] {
  if (process.env.AGENTRAIL_MAC_ARGS) return JSON.parse(process.env.AGENTRAIL_MAC_ARGS) as string[];
  if (s.connectionArgs?.length) return s.connectionArgs;
  if (!s.hostedUrl) return [];
  const workspace = s.hostedWorkspaceId ? ["--workspace", s.hostedWorkspaceId] : [];
  return ["--hosted-url", s.hostedUrl, ...workspace];
}

const stateDir = join(support, "state");
let config = connectionConfig(connectionArgs(settings()), stateDir, process.env.AGENTRAIL_MAC_CWD);
let ownerFetch: Transport | undefined;
let demo = false;

function applyConfig(next: typeof config) {
  config = next;
  ownerFetch = config.ownerSocket ? ownerTransport(config.ownerSocket) : undefined;
  demo =
    config.mode === "solo" &&
    (config.demo || process.env.AGENTRAIL_DEMO === "1" || settings().demo === true);
}
applyConfig(config);

// Set up once the app is ready: `safeStorage` has no key before that.
const keychain = safeStorageStore({
  safeStorage: {
    isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
    encryptString: (text) => safeStorage.encryptString(text),
    decryptString: (data) => safeStorage.decryptString(data),
    ...(process.platform === "linux"
      ? { getSelectedStorageBackend: () => safeStorage.getSelectedStorageBackend() }
      : {}),
  },
  dir: join(support, "secrets"),
});
const hostedStore = hostedSessionStore({
  store: keychain,
  legacyPath: join(support, "hosted-session.json"),
});
let hosted: HostedSession | null = null;

function setHosted(next: HostedSession | null) {
  hosted = next;
  if (!next) hostedStore.clear();
  else if (!hostedStore.write(next))
    log.write("[app] no Keychain: the hosted session lasts until the app quits");
  syncAppMenu();
  refresh();
}

const transport = (): Transport | undefined =>
  config.mode === "hosted"
    ? hostedTransport({
        getSession: () => hosted,
        onSessionChange: setHosted,
        onSessionExpired: () => {
          log.write("[app] hosted session expired; sign in again");
          setHosted(null);
        },
      })
    : ownerFetch;

const windowPath = (path: string) =>
  config.mode === "hosted" ? hostedWindowPath(path, hosted?.workspaceId) : path;

// ---- the two processes ------------------------------------------------------------------

/** The `factory` executable and web app: bundled in a packaged app, the checkout's otherwise. */
function locateFactory(): { command: string[]; webDir?: string } {
  const override = process.env.AGENTRAIL_FACTORY_CMD;
  if (DEV && override) {
    const webDir = process.env.AGENTRAIL_WEB_DIR;
    return { command: JSON.parse(override) as string[], ...(webDir ? { webDir } : {}) };
  }
  const suffix = process.platform === "win32" ? ".exe" : "";
  const bundled = join(process.resourcesPath, MAC ? "bin" : "engine", `factory${suffix}`);
  if (!DEV) return { command: [bundled], webDir: join(process.resourcesPath, "web") };
  for (let dir = app.getAppPath(); dir !== dirname(dir); dir = dirname(dir)) {
    const bin = join(dir, "packages", "cli", "src", "bin.ts");
    if (!existsSync(bin)) continue;
    const web = join(dir, "apps", "web", "dist");
    return { command: ["bun", bin], ...(existsSync(web) ? { webDir: web } : {}) };
  }
  return { command: ["factory"] };
}
const factory = locateFactory();

const childEnv = () => {
  const {
    AGENTRAIL_DEMO: _d,
    AGENTRAIL_MAC_ARGS: _a,
    ELECTRON_RUN_AS_NODE: _e,
    ...env
  } = process.env;
  return env;
};

// The daemon works only in repositories listed here, and reads the file on every request.
const repos = (): RepoView[] => {
  const raw = readJson<unknown>("repos.json");
  return Array.isArray(raw)
    ? raw
        .filter((r): r is RepoView => typeof r?.root === "string")
        .map(({ root, directLocal }) => ({ root, directLocal: directLocal === true }))
    : [];
};

let activeProject: string | undefined;
let workspaceOrigin: string | undefined;
const workspaceRoute = (route: string) => /^\/workspace(?:[?#]|$)/.test(route);
const localWorkspace = (route: string) => config.mode === "remote" && workspaceRoute(route);

// A remote coordinator serves untrusted JavaScript. Use our own bundled web app and an
// independent, empty store for the local workspace. Only factoryd owns its repositories.
const workspaceLaunch = { args: ["--state-dir", join(support, "workspace")], cwd: support };
function supervisor(
  launch: typeof workspaceLaunch & { attachUrl?: string },
  onStatus: (status: EngineStatus) => void,
  project?: string,
) {
  const webArgs = factory.webDir ? ["--web-dir", factory.webDir] : [];
  return superviseEngine({
    ...launch,
    command: factory.command,
    args: [...launch.args, ...webArgs],
    ...(project
      ? {
          startupFallback: {
            args: ["--state-dir", config.stateDir, ...webArgs],
            cwd: support,
            onFailure: (reason: string) => {
              activeProject = undefined;
              const message = "Solo agents could not start";
              const detail = [
                project,
                reason || "Check for a commit at HEAD and valid .factory/factory.yaml.",
                "The workspace remains available. Fix the project and choose Restart Engine in the tray. See Show Log for details.",
              ].join("\n\n");
              if (openedAtLogin)
                new Notification({
                  title: message,
                  body: "Check the project and choose Show Log in the tray.",
                }).show();
              else void dialog.showMessageBox({ type: "error", message, detail });
            },
          },
        }
      : {}),
    env: childEnv(),
    spawn: nodeSpawn,
    log: (line) => log.write(line),
    onStatus,
  });
}

function makeEngine() {
  const known = repos();
  const selected = settings().activeProject;
  const saved = known.find((r) => r.root === selected);
  activeProject =
    config.mode === "solo" && !demo
      ? soloProject(config.projectDir, saved ? [saved, ...known] : known)
      : undefined;
  if (activeProject && config.projectDir)
    registerRepository(activeProject, known, (next) => writeJson("repos.json", next));
  const launch = engineLaunch(config, demo, support, activeProject);
  const primary = supervisor(launch, onEngine, activeProject);
  const workspace =
    config.mode === "remote"
      ? supervisor(workspaceLaunch, (status) => {
          workspaceOrigin = status.state === "running" ? status.url : undefined;
          if (!quitting) windows.reload(undefined, localWorkspace);
        })
      : undefined;
  return {
    start() {
      primary.start();
      workspace?.start();
    },
    async stop() {
      await Promise.all([primary.stop(), workspace?.stop()]);
    },
  };
}
let engineStatus: EngineStatus = { state: "idle", restarts: 0 };
const engine = replaceableEngine(makeEngine);

const DAEMON_ACCOUNT = "factoryd";
const daemon = superviseDaemon({
  command: factory.command,
  args: ["--state-dir", join(support, "daemon"), "--repos-file", join(support, "repos.json")],
  env: childEnv(),
  cwd: homedir(),
  spawn: detachedSpawn({ logPath: join(logs, "factoryd.log") }),
  memory: {
    get: () => keychain.get(DAEMON_ACCOUNT),
    set: (value) => keychain.set(DAEMON_ACCOUNT, value),
    clear: () => keychain.delete(DAEMON_ACCOUNT),
  },
  log: (line) => log.write(line),
  onStatus: () => {
    void pollSessions();
    refresh();
  },
});
const client = daemonClient({ connection: () => daemon.connection, env: process.env });
const processes = superviseDesktop({ engine, daemon });

// ---- windows ----------------------------------------------------------------------------

/** The factory's address while its pages can be shown: it runs, and it knows us. */
let pagesOrigin: string | undefined;
let opening = 0;
let quitting = false;
let openedAtLogin = false;

let saveLayout: ReturnType<typeof setTimeout> | undefined;
const windows = desktopWindows({
  name: APP_NAME,
  preload: page("preload.cjs"),
  origin: (route) => (localWorkspace(route) ? workspaceOrigin : pagesOrigin),
  manager: () => manager,
  onPageGone: endStreams,
});
const savedLayout = readJson("windows.json");
const manager = createWindowManager({
  host: windows.host,
  displays,
  save: (layout) => {
    // Closing for a quit must not be remembered as closing each window.
    if (quitting) return;
    clearTimeout(saveLayout);
    saveLayout = setTimeout(() => writeJson("windows.json", layout), 400);
  },
  saved: savedLayout,
});

/** Shows the factory in every window once it can be reached, signing in as its owner first. */
async function showPages(origin: string) {
  const attempt = ++opening;
  if (ownerFetch) {
    try {
      await signInHidden(await ownerLoginUrl(origin, ownerFetch));
    } catch {
      if (attempt !== opening) return;
      log.write("[app] owner sign-in failed");
      windows.reload("Owner sign-in failed. Check the state directory and the factory's address.");
      return;
    }
  }
  if (attempt !== opening) return;
  pagesOrigin = origin;
  windows.reload(undefined, (route) => !localWorkspace(route));
}

function reopen() {
  popover.hide();
  manager.openMain();
}

const openPath = (path: string) => {
  popover.hide();
  manager.openMain(windowPath(path));
};

/** Opens a page in the window that fits it: the workspace in its own, the rest in the main one. */
function openRoute(route: string) {
  if (!workspaceRoute(route)) {
    openPath(route);
    return;
  }
  popover.hide();
  const id = new URL(route, "http://app.invalid").searchParams.get("session");
  manager.open({
    kind: "workspace",
    route,
    ...(id ? { tabs: [{ id, kind: "session", title: "Terminal", route }] } : {}),
  });
}

// ---- what needs the person --------------------------------------------------------------

let count: number | undefined;
let mine: InboxItem[] = [];
let watch: InboxWatch | undefined;
let watchState: WatchState = "connecting";
let node: NodeView | undefined;
let sessions: DaemonPtySessionView[] = [];
let sshHosts: { alias: string; status?: string }[] = [];
const waiting = sessionTracker();

function startWatch(origin: string) {
  watch?.stop();
  let refused = false;
  const send = transport();
  if (config.mode === "hosted" && hosted && send) {
    void hostedWorkspaces(origin, send).then((workspaces) => {
      if (!workspaces || hosted?.origin !== origin) return;
      const { workspaceId: current, ...rest } = hosted;
      const workspaceId = workspaces.find((w) => w.id === current)?.id ?? workspaces[0]?.id;
      setHosted({ ...rest, workspaces, ...(workspaceId ? { workspaceId } : {}) });
    });
  }
  watch = watchInbox({
    baseUrl: origin,
    ...(send ? { transport: send } : {}),
    onHealth: (next) => {
      node = next;
    },
    onUpdate: (update) => {
      const before = mine;
      count = update.count;
      mine = update.mine;
      // Settled items leave Notification Center; new ones each get their own notification.
      for (const item of before)
        if (!mine.some((m) => m.id === item.id)) notifications.dismiss(`inbox:${item.id}`);
      if (update.added.length > 3) post(noticeFor(update.added));
      else for (const item of update.added) post(noticeFor([item]), `inbox:${item.id}`);
      refresh();
    },
    onState: (state) => {
      if (state === "stopped") return;
      if (["copying", "auth-required", "forbidden", "no-workspace"].includes(state)) refused = true;
      if (state === "live" && refused) {
        refused = false;
        void showPages(origin);
      }
      watchState = state;
      if (state !== "live") {
        count = undefined;
        mine = [];
      }
      refresh();
    },
  });
}

let watched: string | undefined;
function onEngine(next: EngineStatus) {
  engineStatus = next;
  if (next.state === "running" && next.url) {
    if (next.url !== watched) {
      watched = next.url;
      startWatch(next.url);
      void showPages(next.url);
    }
  } else {
    watch?.stop();
    watch = undefined;
    watched = undefined;
    opening++;
    node = undefined;
    watchState = "connecting";
    count = undefined;
    mine = [];
    if (pagesOrigin && !quitting) {
      pagesOrigin = undefined;
      windows.reload("The factory stopped. Restarting it…");
    }
  }
  refresh();
}

async function reconnect() {
  watch?.stop();
  watch = undefined;
  watched = undefined;
  pagesOrigin = undefined;
  workspaceOrigin = undefined;
  windows.reload("Connecting to the factory…");
  opening++;
  count = undefined;
  mine = [];
  await engine.reconnect();
}

/** The daemon has a stream per terminal but none for the list, so the list is read on a timer. */
async function pollSessions() {
  sessions = daemon.connection ? await client.sessions() : [];
  const { waiting: started, settled } = waiting.update(sessions);
  for (const session of started) post(sessionNotice(session), `session:${session.id}`, session.id);
  for (const id of settled) notifications.dismiss(`session:${id}`);
  refresh();
}

async function readSshHosts() {
  const reply = await client.call({ op: "hosts.list" });
  const found = reply.ok ? (reply.value as { hosts?: typeof sshHosts }).hosts : undefined;
  sshHosts = Array.isArray(found) ? found : [];
}

// ---- notifications ----------------------------------------------------------------------

/** Kept referenced, or Electron drops their handlers with them. */
const shown = new Map<string, Notification>();

function attach(notification: Notification, posted: PostedNotification) {
  const { id, actions } = posted;
  shown.set(id, notification);
  notification.on("click", () => notifications.clicked(id));
  notification.on("action", ({ actionIndex }) => notifications.action(id, actions[actionIndex]));
  notification.on("close", () => shown.delete(id));
}

const notifications = notificationManager({
  show(posted) {
    const { id, notice, actions } = posted;
    const notification = new Notification({
      id,
      title: notice.title,
      body: notice.body,
      ...(notice.subtitle ? { subtitle: notice.subtitle } : {}),
      actions: actions.map((a) => ({ type: "button", text: ACTION_LABEL[a] })),
    });
    attach(notification, posted);
    notification.on("failed", () => log.write(`[app] notification ${id} was refused`));
    notification.show();
  },
  remove(id) {
    shown.get(id)?.close();
    shown.delete(id);
    if (process.platform !== "linux") Notification.remove(id);
  },
  open: (path) => openRoute(path),
  isFrontmost: () => BrowserWindow.getFocusedWindow() !== null,
  frontmost: "banner",
  save: (kept) => writeJson("notifications.json", kept),
  saved: readJson("notifications.json"),
});

function post(notice: Notice | undefined, id?: string, sessionId?: string) {
  if (!notice) return;
  notifications.post(
    { ...notice, path: windowPath(notice.path) },
    { ...(id ? { id } : {}), ...(sessionId ? { sessionId } : {}) },
  );
  log.write(`[app] notification: ${notice.title}`);
}

/** Notifications an earlier run left behind answer clicks again. */
async function recoverNotifications(launchedBy: unknown) {
  // Started by a click on one, macOS hands over its id. A button's identifier isn't documented,
  // so a button that starts the app opens the notification's own page.
  const { identifier } = (launchedBy ?? {}) as { identifier?: unknown };
  if (typeof identifier === "string") notifications.clicked(identifier);
  if (!MAC) return;
  const kept = new Map(notifications.kept.map((n) => [n.id, n]));
  for (const notification of await Notification.getHistory()) {
    const posted = kept.get(notification.id);
    if (posted && !shown.has(posted.id)) attach(notification, posted);
  }
}

// ---- menu bar and popover ---------------------------------------------------------------

let tray: Tray | undefined;
const popover = popoverPanel({
  page: page("popover.html"),
  preload: page("preload.cjs"),
  tray: () => tray as Tray,
});
const picker = repositoryPanel(page("repository.html"), page("preload.cjs"));
const signIn = signInPanel({ page: page("sign-in.html"), preload: page("preload.cjs") });

const currentModel = () =>
  popoverModel({
    engine: engineStatus,
    watch: watchState,
    daemon: daemon.status,
    count,
    mine,
    sessions,
    hosts: hostChoices({
      mode: config.mode,
      origin: config.origin ?? engineStatus.url,
      hosted,
      ssh: sshHosts,
    }),
    hosted,
    keepSessions: keepSessions(),
    windowPath,
  });

/** What a page may know. The daemon's address stays here: pages reach it through requests. */
const pageDaemon = (): DesktopState["daemon"] => {
  const { url: _url, pid: _pid, ...rest } = daemon.status;
  return rest;
};

const windowTabs = (windowId: string): Pick<DesktopState, "tabs" | "activeTabId"> => {
  const window = manager.get(windowId);
  return {
    tabs: window?.tabs ?? [],
    ...(window?.activeTabId ? { activeTabId: window.activeTabId } : {}),
  };
};

const desktopState = (windowId: string): DesktopState => ({
  apiVersion: DESKTOP_API_VERSION,
  appVersion: app.getVersion(),
  platform: process.platform,
  windowId,
  ...windowTabs(windowId),
  mode: localWorkspace(manager.get(windowId)?.route ?? "") ? "local" : config.mode,
  daemon: pageDaemon(),
  hosted: {
    signedIn: hosted !== null,
    ...(hosted ? { email: hosted.user.email } : {}),
    ...(hosted?.workspaceId ? { workspaceId: hosted.workspaceId } : {}),
  },
  updates: updater.state,
  hotkey: hotkeyState,
  keychain: { available: keychain.available(), kind: keychain.kind },
});

let refreshing = false;
/** Brings the menu bar, the popover and the pages up to date, once per turn. */
function refresh() {
  if (refreshing || quitting) return;
  refreshing = true;
  setImmediate(() => {
    refreshing = false;
    if (!tray || quitting) return;
    const model = currentModel();
    tray.setTitle(model.title);
    tray.setToolTip(`${APP_NAME}: ${model.health.engine.text}`);
    popover.send(model);
    for (const { id } of manager.list()) windows.send(id, eventChannel("state"), desktopState(id));
    writeJson("status.json", {
      pid: process.pid,
      mode: config.mode,
      demo,
      engine: engineStatus,
      daemon: daemon.status,
      connection: watchState,
      node: node?.role ?? null,
      menuBarTitle: model.title,
      needsYou: count ?? null,
      windows: manager.list().map(({ id, kind, route }) => ({ id, kind, route })),
    });
  });
}

const trayMenu = () =>
  Menu.buildFromTemplate([
    { label: "Open Factory", click: reopen },
    { label: "Open Workspace", click: () => openRoute("/workspace") },
    { type: "separator" },
    {
      label: "Use Demo Data",
      type: "checkbox",
      checked: demo,
      enabled: config.mode === "solo",
      click: () => {
        saveSettings({ ...settings(), demo: !demo });
        applyConfig({ ...config, demo: false });
        void reconnect();
      },
    },
    {
      label: config.origin ? "Reconnect" : "Restart Engine",
      click: () => void reconnect(),
    },
    {
      label: "Keep Sessions Running After Quit",
      type: "checkbox",
      checked: keepSessions(),
      click: () => {
        saveSettings({ ...settings(), keepSessions: !keepSessions() });
        refresh();
      },
    },
    ...(config.mode === "hosted"
      ? [{ label: "Switch to Local Solo", click: () => void switchHost("local") }]
      : []),
    ...(hosted
      ? [{ label: "Sign Out of Hosted", click: () => void signOut() }]
      : [{ label: "Sign In to Hosted…", click: () => openSignIn() }]),
    { label: "Show Log", click: () => void shell.openPath(log.path) },
    { type: "separator" },
    { label: `Quit ${APP_NAME}`, click: () => app.quit() },
    { label: "Stop AgentRail and All Sessions…", click: () => void stopEverything() },
  ]);

function command(name: WindowCommand) {
  const focused = manager.focusedId;
  if (name === "new-window") openRoute("/workspace");
  else if (name === "close-pane" && !onWorkspace(focused))
    BrowserWindow.getFocusedWindow()?.close();
  else if (focused) windows.send(focused, eventChannel("command"), name);
}

const onWorkspace = (id: string | undefined) =>
  id !== undefined && manager.get(id)?.route.startsWith("/workspace") === true;

function hostedMenuItems() {
  if (!hosted) {
    return [{ label: "Sign In to Hosted…", click: () => openSignIn() }];
  }
  return [
    { label: `Signed in as ${hosted.user.email}`, enabled: false },
    config.mode === "hosted"
      ? { label: "Switch to Local Solo", click: () => void switchHost("local") }
      : { label: "Open Hosted Workspace", click: () => void switchHostedMode("hosted") },
    { label: "Sign Out of Hosted", click: () => void signOut() },
  ];
}

function syncAppMenu() {
  if (tray && !quitting) Menu.setApplicationMenu(applicationMenu());
}

function applicationMenu() {
  const shortcuts = (...names: WindowCommand[]) =>
    WINDOW_SHORTCUTS.filter((s) => names.includes(s.command)).map((s) => ({
      label: s.label,
      accelerator: s.accelerator,
      click: () => command(s.command),
    }));
  return Menu.buildFromTemplate([
    ...(MAC
      ? [
          {
            label: APP_NAME,
            submenu: [
              { role: "about" as const },
              { label: "Check for Updates…", click: () => void checkForUpdates(true) },
              { type: "separator" as const },
              ...hostedMenuItems(),
              { type: "separator" as const },
              { role: "hide" as const },
              { role: "hideOthers" as const },
              { role: "unhide" as const },
              { type: "separator" as const },
              { role: "quit" as const },
            ],
          },
        ]
      : []),
    {
      label: "File",
      submenu: [
        {
          label: "Add Repository…",
          enabled: config.mode !== "hosted",
          click: () =>
            void picker.open(windows.get(MAIN_WINDOW_ID)).then((result) => {
              if (result.ok) openRoute("/workspace");
            }),
        },
        ...shortcuts("new-window", "new-tab", "find-file", "close-pane"),
        ...(!MAC ? [{ type: "separator" as const }, ...hostedMenuItems()] : []),
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        ...shortcuts("split-right", "split-down", "toggle-chat-terminal", "command-palette"),
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { label: "Window", submenu: [{ role: "minimize" }, { role: "zoom" }, { role: "front" }] },
  ]);
}

// ---- hosted ------------------------------------------------------------------------------

let hostedAuthGen = 0;

function openSignIn() {
  popover.hide();
  if (!windows.get(MAIN_WINDOW_ID)) manager.openMain();
  signIn.open(windows.get(MAIN_WINDOW_ID));
}

async function clearHostedCookies(origin: string) {
  try {
    const cookies = await session.defaultSession.cookies.get({ url: origin });
    await Promise.all(
      cookies.map((c) => session.defaultSession.cookies.remove(origin, c.name).catch(() => {})),
    );
  } catch {
    // Ignore if Chromium cookies API is unavailable during shutdown.
  }
}

async function submitSignIn(form: unknown): Promise<BridgeResult> {
  const { origin, email, password } = (form ?? {}) as Record<string, unknown>;
  if (typeof origin !== "string" || typeof email !== "string" || typeof password !== "string")
    return { ok: false, error: "Fill in every field" };
  const probe = await probeHostedServer(origin);
  if (!probe.ok) return probe;
  let { deviceId } = settings();
  if (!deviceId) {
    deviceId = createMacDeviceId();
    saveSettings({ ...settings(), deviceId });
  }
  const result = await hostedLogin({
    origin: probe.origin,
    email,
    password,
    deviceId,
    deviceName: hostname() || "AgentRail desktop",
    ...(config.workspaceId ? { workspaceId: config.workspaceId } : {}),
  });
  if (!result.ok) return result;
  // Also establish the hosted web session cookie in Chromium's defaultSession so the window
  // opens directly into the workspace without asking the person to sign in a second time.
  const webResult = await hostedWebLogin({ origin: probe.origin, email, password }, (url, init) =>
    session.defaultSession.fetch(String(url), init),
  );
  if (!webResult.ok) {
    await hostedLogout(result.session);
    log.write(`[app] hosted browser sign-in failed for ${probe.origin}: ${webResult.error}`);
    return webResult;
  }
  hostedAuthGen += 1;
  const { connectionArgs: _c, demo: _d, hostedWorkspaceId: _w, ...rest } = settings();
  const { workspaceId } = result.session;
  const next = {
    ...rest,
    hostedUrl: probe.origin,
    ...(workspaceId ? { hostedWorkspaceId: workspaceId } : {}),
  };
  saveSettings(next);
  applyConfig(connectionConfig(connectionArgs(next), stateDir));
  setHosted(result.session);
  log.write(`[app] connected to hosted server ${probe.origin}`);
  signIn.close();
  await reconnect();
  return { ok: true, value: undefined };
}

async function signOut() {
  const current = hosted;
  const gen = ++hostedAuthGen;
  setHosted(null);
  if (current) {
    await hostedLogout(current);
    const webOut = await hostedWebLogout(current.origin, (url, init) =>
      session.defaultSession.fetch(String(url), init),
    );
    if (!webOut.ok) {
      log.write(`[app] hosted browser sign-out failed (${webOut.error}); clearing local cookies`);
      await clearHostedCookies(current.origin);
    }
  }
  if (gen === hostedAuthGen && hosted === null && config.mode === "hosted") {
    const { hostedUrl: _u, hostedWorkspaceId: _w, connectionArgs: _c, ...rest } = settings();
    saveSettings(rest);
    applyConfig(connectionConfig([], stateDir));
    syncAppMenu();
    await reconnect();
  }
}

async function switchHostedMode(mode: unknown): Promise<BridgeResult> {
  if (mode === "local") return switchHost("local");
  if (mode === "hosted") {
    if (!hosted) {
      openSignIn();
      return { ok: true, value: undefined };
    }
    const workspaceId = hosted.workspaceId ?? hosted.workspaces[0]?.id;
    if (workspaceId) return switchHost(`hosted:${workspaceId}`);
    const { connectionArgs: _c, demo: _d, hostedWorkspaceId: _w, ...rest } = settings();
    const next = { ...rest, hostedUrl: hosted.origin };
    saveSettings(next);
    applyConfig(connectionConfig(connectionArgs(next), stateDir));
    syncAppMenu();
    await reconnect();
    return { ok: true, value: undefined };
  }
  return { ok: false, error: "Invalid mode" };
}

async function switchHost(id: unknown): Promise<BridgeResult> {
  if (id === "connect:hosted") {
    openSignIn();
    return { ok: true, value: undefined };
  }
  const choice = currentModel().hosts.find((h) => h.id === id);
  if (!choice) return { ok: false, error: "That host is not available any more" };
  if (choice.id.startsWith("ssh:")) {
    openRoute(`/workspace?host=${encodeURIComponent(choice.label)}`);
  } else if (!choice.active && choice.id === "local") {
    const { hostedUrl: _u, hostedWorkspaceId: _w, connectionArgs: _c, ...rest } = settings();
    saveSettings(rest);
    applyConfig(connectionConfig([], stateDir));
    syncAppMenu();
    await reconnect();
  } else if (!choice.active && choice.id.startsWith("hosted:") && hosted) {
    const workspaceId = choice.id.slice("hosted:".length);
    const next = { ...settings(), hostedUrl: hosted.origin, hostedWorkspaceId: workspaceId };
    saveSettings(next);
    setHosted({ ...hosted, workspaceId });
    applyConfig(connectionConfig(connectionArgs(next), stateDir));
    syncAppMenu();
    await reconnect();
  }
  return { ok: true, value: undefined };
}

async function launchTask(text: unknown): Promise<BridgeResult<{ runId: string }>> {
  const body = quickLaunchRequest(text);
  const origin = engineStatus.url;
  if (!body) return { ok: false, error: "Describe the task first" };
  if (!origin || count === undefined) return { ok: false, error: "Not connected to a factory" };
  try {
    const res = await (transport() ?? fetch)(new URL("/api/v0/work-items", origin), {
      method: "POST",
      headers: { "content-type": "application/json", origin, "idempotency-key": randomUUID() },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
      redirect: "error",
    });
    const answer = (await res.json()) as { runId?: unknown; error?: unknown };
    if (res.ok && typeof answer.runId === "string")
      return { ok: true, value: { runId: answer.runId } };
    const error = typeof answer.error === "string" ? answer.error : `HTTP ${res.status}`;
    return { ok: false, error };
  } catch {
    return { ok: false, error: "The factory did not answer" };
  }
}

// ---- repositories -----------------------------------------------------------------------

async function browseRepo() {
  const picked = await dialog.showOpenDialog({
    message: "Choose a Git repository",
    buttonLabel: "Choose Folder",
    properties: ["openDirectory", "showHiddenFiles"],
  });
  return picked.canceled ? undefined : picked.filePaths[0];
}

function addRepoPath(path: unknown) {
  const result = registerRepository(path, repos(), (next) => writeJson("repos.json", next));
  if (
    result.ok &&
    config.mode === "solo" &&
    !demo &&
    !activeProject &&
    soloProject(result.value.root, [])
  ) {
    if (!saveSettings({ ...settings(), activeProject: result.value.root }))
      return { ok: false as const, error: "Could not save the active project" };
    // Later additions grant workspace access only. Never interrupt another project's runs.
    activeProject = result.value.root;
    if (config.projectDir) config.projectDir = activeProject;
    void reconnect();
  }
  return result;
}

/** ADR-0030, section 3: an explicit choice for each repository, in words that don't soften it. */
async function allowDirectLocal(root: unknown): Promise<BridgeResult> {
  const known = repos();
  const repo = known.find((r) => r.root === root);
  if (!repo) return { ok: false, error: "That repository has not been added" };
  if (repo.directLocal) return { ok: true, value: undefined };
  const { response } = await dialog.showMessageBox({
    type: "warning",
    message: `Allow Direct Local in ${repo.root}?`,
    detail:
      "Agents and commands started in Direct Local run on this computer as you. They can read every file and login your account can, and use the network. A worktree separates files; it is not a sandbox.",
    buttons: ["Cancel", "Allow Direct Local"],
    defaultId: 0,
    cancelId: 0,
  });
  if (response !== 1) return { ok: false, error: "Direct Local was not allowed" };
  if (
    !writeJson(
      "repos.json",
      repos().map((r) => (r.root === repo.root ? { ...r, directLocal: true } : r)),
    )
  )
    return { ok: false, error: "Could not save Direct Local consent" };
  return { ok: true, value: undefined };
}

// ---- updates ----------------------------------------------------------------------------

/** Written into the app by the release build. Without it there is no key and no updater. */
const release = (() => {
  try {
    return JSON.parse(readFileSync(join(process.resourcesPath, "release.json"), "utf8")) as {
      manifestUrl?: string;
      publicKey?: string;
    };
  } catch {
    return {};
  }
})();
let restartIntoUpdate: (() => void) | undefined;
const updater = createUpdater({
  currentVersion: app.getVersion(),
  manifestUrl: release.manifestUrl ?? "",
  publicKey: MAC && !DEV ? release.publicKey : undefined,
  async stage() {
    const baseDir = join(support, "updates");
    const stageDir = join(baseDir, "staging", randomUUID());
    const currentDir = join(baseDir, "current");
    mkdirSync(stageDir, { recursive: true, mode: 0o700 });
    const partialPath = join(stageDir, "update.zip.partial");
    const file = createWriteStream(partialPath, { mode: 0o600 });
    const failed = new Promise<never>((_, reject) => file.once("error", reject));
    failed.catch(() => {});
    const finished = () =>
      Promise.race([failed, new Promise<void>((resolve) => file.end(() => resolve()))]);
    return {
      write: (chunk) =>
        Promise.race([
          failed,
          new Promise<void>((resolve, reject) =>
            file.write(chunk, (error) => (error ? reject(error) : resolve())),
          ),
        ]),
      async commit() {
        await finished();
        mkdirSync(currentDir, { recursive: true, mode: 0o700 });
        const committedName = `${randomUUID()}.zip`;
        const committedPath = join(currentDir, committedName);
        renameSync(partialPath, committedPath);
        rmSync(stageDir, { recursive: true, force: true });
        for (const entry of readdirSync(currentDir)) {
          if (entry !== committedName) rmSync(join(currentDir, entry), { force: true });
        }
        return committedPath;
      },
      async discard() {
        file.destroy();
        rmSync(stageDir, { recursive: true, force: true });
      },
    };
  },
  activeSessions: () => daemon.status.activeSessions ?? 0,
  daemonPersists: keepSessions,
  async install(path) {
    const { restart } = await prepareInstall(path);
    restartIntoUpdate = restart;
    app.quit();
  },
  onState: () => refresh(),
});

async function restartForUpdate(): Promise<BridgeResult> {
  let result = await updater.restart();
  if (!result.ok && result.needsConfirmation) {
    const { activeSessions: n, sessionsSurvive } = result;
    const { response } = await dialog.showMessageBox({
      type: "question",
      message: "Restart to update?",
      detail: `${n} ${n === 1 ? "session is" : "sessions are"} running. ${
        sessionsSurvive ? "They keep running while the app restarts." : "Restarting ends them."
      }`,
      buttons: ["Later", "Restart"],
      defaultId: sessionsSurvive ? 1 : 0,
      cancelId: 0,
    });
    if (response !== 1) return { ok: false, error: "The update waits until you restart" };
    result = await updater.restart({ confirmed: true });
  }
  if (result.ok) return { ok: true, value: undefined };
  return { ok: false, error: "error" in result ? result.error : "The update could not start" };
}

async function checkForUpdates(asked: boolean) {
  const state = await updater.check();
  if (!asked) return;
  if (state.state === "ready") void restartForUpdate();
  else
    void dialog.showMessageBox({
      message:
        state.state === "up-to-date" ? "AgentRail is up to date" : "Could not check for updates",
      ...(state.state === "disabled" ? { detail: state.reason } : {}),
      ...(state.state === "error" ? { detail: state.error } : {}),
    });
}

// ---- the global hotkey -------------------------------------------------------------------

let hotkeyState: DesktopState["hotkey"] = {};
const hotkey = hotkeyRegistry({
  register: (accelerator, onPress) => {
    try {
      return globalShortcut.register(accelerator, onPress);
    } catch {
      return false;
    }
  },
  unregister: (accelerator) => globalShortcut.unregister(accelerator),
  onPress: () => popover.toggle(),
});
function useHotkey(result: ReturnType<typeof hotkey.set>): BridgeResult {
  hotkeyState = result.ok
    ? { accelerator: result.accelerator }
    : { ...(hotkey.current ? { accelerator: hotkey.current } : {}), error: result.error };
  refresh();
  return result.ok ? { ok: true, value: undefined } : result;
}

// ---- requests from pages -----------------------------------------------------------------

const streams = new Map<string, () => void>();
const MAX_STREAMS = 32;
function endStreams(contentsId: number) {
  for (const [key, stop] of streams) {
    if (!key.startsWith(`${contentsId}:`)) continue;
    stop();
    streams.delete(key);
  }
}

type Handler = (payload: Record<string, unknown>, from: IpcMainInvokeEvent) => unknown;
const done = { ok: true, value: undefined } as const;
const refuse = (error: string) => ({ ok: false, error }) as const;

const handlers: Record<DesktopRequest, Handler> = {
  state: (_p, from) => desktopState(windows.idOf(from.sender) ?? ""),
  "tabs.report": ({ tabs, activeTabId }, from) => {
    const result = manager.setTabs(windows.idOf(from.sender) ?? "", tabs, activeTabId);
    return result.ok ? done : result;
  },
  "tabs.tearOff": (payload, from) => {
    const id = windows.idOf(from.sender);
    const parsed = parseTearOff(payload);
    const window = id && manager.get(id);
    if (!window || !parsed) return refuse("invalid tab");
    // The page may be a moment ahead of its last report.
    if (!window.tabs.some((t) => t.id === parsed.tab.id))
      manager.setTabs(id, [...window.tabs, parsed.tab], window.activeTabId);
    const result = manager.tearOffTab(id, parsed.tab.id, parsed.at);
    return result.ok ? { ok: true, value: { windowId: result.window.id } } : result;
  },
  "tabs.dock": ({ tabId, targetWindowId }, from) => {
    const id = windows.idOf(from.sender) ?? "";
    const target = typeof targetWindowId === "string" ? targetWindowId : MAIN_WINDOW_ID;
    const tab = manager.get(id)?.tabs.find((t) => t.id === tabId);
    if (!tab) return refuse("no such tab");
    if (!manager.get(target)) manager.openMain(tab.route);
    const ready = onWorkspace(target);
    const result = manager.dockTab(id, tab.id, target);
    if (!result.ok) return result;
    if (ready) windows.send(target, eventChannel("tab.docked"), tab);
    else if (target === MAIN_WINDOW_ID) manager.openMain(tab.route);
    return done;
  },
  "window.open": ({ route }) => {
    const path = safeRoute(route);
    if (!path) return refuse("not a page of this app");
    const result = manager.open({ kind: "workspace", route: path });
    return result.ok ? { ok: true, value: { windowId: result.window.id } } : result;
  },
  "daemon.call": (payload) => client.call(payload),
  "daemon.stream": (payload, from) => {
    const request = parseStreamRequest(payload);
    const { sender } = from;
    const key = `${sender.id}:${request?.streamId}`;
    if (!request || streams.has(key)) return refuse("invalid stream");
    if ([...streams.keys()].filter((k) => k.startsWith(`${sender.id}:`)).length >= MAX_STREAMS)
      return refuse("too many terminals are open in this window");
    const { streamId, sessionId, sinceSeq } = request;
    const send = (name: "daemon.frame" | "daemon.streamState", event: object) => {
      if (!sender.isDestroyed()) sender.send(eventChannel(name), { streamId, ...event });
    };
    streams.set(
      key,
      client.stream(
        sessionId,
        {
          onFrame: (frame) => send("daemon.frame", { frame }),
          onState: (state) => send("daemon.streamState", { state }),
        },
        sinceSeq,
      ),
    );
    return done;
  },
  "daemon.unstream": ({ streamId }, from) => {
    const key = `${from.sender.id}:${String(streamId)}`;
    streams.get(key)?.();
    streams.delete(key);
    return done;
  },
  "repos.list": () => repos(),
  "repos.add": (_p, from) => picker.open(windows.get(windows.idOf(from.sender) ?? "")),
  "repos.addRepoPath": ({ path }, from) => {
    if (typeof path !== "string" || !path || path.length > 4096 || path.includes("\0"))
      return refuse("Invalid repository path");
    if (!picker.owns(from)) return picker.open(windows.get(windows.idOf(from.sender) ?? ""), path);
    const result = addRepoPath(path);
    picker.added(result);
    return result;
  },
  "repos.allowDirectLocal": ({ root }) => allowDirectLocal(root),
  "hosted.signIn": () => {
    openSignIn();
    return done;
  },
  "hosted.signOut": async () => {
    await signOut();
    return done;
  },
  "hosted.switchMode": ({ mode }) => switchHostedMode(mode),
  "updates.check": () => updater.check(),
  "updates.restart": () => restartForUpdate(),
  "hotkey.set": ({ accelerator }) => {
    const result = useHotkey(hotkey.set(String(accelerator)));
    if (result.ok && hotkey.current) saveSettings({ ...settings(), hotkey: hotkey.current });
    return result;
  },
  "popover.model": () => currentModel(),
  "popover.open": ({ route }) => {
    if (route === undefined) {
      reopen();
      return done;
    }
    const path = safeRoute(route);
    if (!path) return refuse("not a page of this app");
    openRoute(path);
    return done;
  },
  "popover.launch": async ({ text }) => {
    const result = await launchTask(text);
    if (result.ok) openPath(`/runs/${result.value.runId}`);
    return result;
  },
  "popover.switchHost": ({ id }) => switchHost(id),
  "popover.signIn": () => {
    openSignIn();
    return done;
  },
  "popover.quit": () => {
    app.quit();
    return done;
  },
};

function kindOf({ sender, senderFrame }: IpcMainInvokeEvent) {
  return pageKind(
    { url: senderFrame?.url ?? "", topFrame: senderFrame === sender.mainFrame },
    { appOrigin: pagesOrigin, workspaceOrigin, popoverUrl: popover.url, signInUrl: signIn.url },
  );
}

function listen() {
  ipcMain.handle("agentrail:picker:recent", (event) =>
    picker.owns(event) ? recentWorktrees() : [],
  );
  ipcMain.handle("agentrail:picker:browse", (event) =>
    picker.owns(event) ? browseRepo() : undefined,
  );
  for (const name of REQUESTS)
    ipcMain.handle(requestChannel(name), (event, payload) => {
      const fromPicker =
        name === "repos.addRepoPath" && picker.owns(event) && config.mode !== "hosted";
      if (!fromPicker && !mayRequest(kindOf(event), name, config.mode)) {
        log.write(`[app] refused ${name} from ${event.sender.getURL().split(/[?#]/)[0]}`);
        return refuse("not allowed from this page");
      }
      const fields = typeof payload === "object" && payload !== null ? payload : {};
      return handlers[name](fields as Record<string, unknown>, event);
    });
  ipcMain.handle("agentrail:sign-in:submit", (event, form) =>
    kindOf(event) === "sign-in" ? submitSignIn(form) : refuse("not allowed from this page"),
  );
  ipcMain.handle("agentrail:sign-in:defaults", (event) =>
    kindOf(event) === "sign-in"
      ? {
          origin: settings().hostedUrl ?? "https://factory.agentrail.co",
          email: hosted?.user.email ?? "",
        }
      : refuse("not allowed from this page"),
  );
}

// ---- links, lifecycle --------------------------------------------------------------------

const enroll = runnerEnrollment(factory.command, async (file, args) => {
  await exec(file, args, { shell: false });
});
let connecting = false;

function openLink(url: string) {
  void dispatchDeepLink(url, SCHEME, {
    openPath,
    async confirmRunner(origin) {
      if (connecting) return false;
      connecting = true;
      const { response } = await dialog.showMessageBox({
        type: "question",
        message: "Connect a runner?",
        detail: `It will work for ${origin} and start as a background service.`,
        buttons: ["Cancel", "Connect"],
        defaultId: 1,
        cancelId: 0,
      });
      connecting = response === 1;
      return connecting;
    },
    async enrollRunner(origin, token) {
      try {
        await enroll(origin, token);
        post({ title: "Runner connected", subtitle: "", body: origin, path: "/" });
      } catch {
        // The error can hold the enrollment token.
        log.write("[app] runner setup failed");
        post({
          title: "Runner setup failed",
          subtitle: "",
          body: "Check the runner's status in your workspace.",
          path: "/",
        });
      } finally {
        connecting = false;
      }
    },
  }).catch(() => log.write("[app] a link could not be opened"));
}

/** Set when this quit should end the daemon too, whatever the setting says. */
let stopDaemon = false;
let stopped = false;

async function stopEverything() {
  const n = daemon.status.activeSessions ?? 0;
  if (n > 0) {
    const { response } = await dialog.showMessageBox({
      type: "warning",
      message: `Stop ${n} running ${n === 1 ? "session" : "sessions"}?`,
      detail: "Their programs end now. What they printed so far is kept.",
      buttons: ["Cancel", "Stop and Quit"],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1) return;
  }
  stopDaemon = true;
  app.quit();
}

async function shutDown() {
  clearTimeout(saveLayout);
  writeJson("windows.json", manager.layout());
  quitting = true;
  watch?.stop();
  notifications.stop();
  hotkey.stop();
  for (const stop of streams.values()) stop();
  const { daemonKept } = await processes.quit({ keepSessions: keepSessions() && !stopDaemon });
  log.write(`[app] engine stopped; sessions ${daemonKept ? "keep running" : "ended"}`);
  stopped = true;
  if (restartIntoUpdate) restartIntoUpdate();
  else app.quit();
}

function loginItem() {
  const { launchAtLogin } = settings();
  // Only a signed, installed app can register, and only when the person chose either way.
  if (launchAtLogin === undefined || DEV || !MAC || !app.isInApplicationsFolder()) return;
  const type = "mainAppService" as const;
  const set = (openAtLogin: boolean) => {
    app.setLoginItemSettings({ openAtLogin, type });
    return undefined;
  };
  const outcome = reconcileLoginItem(launchAtLogin, {
    status: () => app.getLoginItemSettings({ type }).status,
    register: () => set(true),
    unregister: () => set(false),
  });
  log.write(`[app] launch at login: ${JSON.stringify(outcome)}`);
}

async function main() {
  let ready = false;
  let early: string | undefined;
  let launchedBy: unknown;
  app.on("ready", (_event: unknown, info: unknown) => {
    launchedBy = info;
  });
  app.on("open-url", (event: { preventDefault(): void }, url: string) => {
    event.preventDefault();
    // The link that started the app comes before there is a window to show it in.
    if (ready) openLink(url);
    else early = url;
  });
  app.on("second-instance", (_event: unknown, argv: string[]) => {
    const url = argv.find((arg) => arg.startsWith(`${SCHEME}://`));
    if (url) openLink(url);
    else reopen();
  });
  app.on("activate", () => {
    if (ready && !windows.get(MAIN_WINDOW_ID)) manager.openMain();
  });
  // The app lives in the menu bar after its last window closes.
  app.on("window-all-closed", () => {});
  app.on("before-quit", (event: { preventDefault(): void }) => {
    if (stopped) return;
    event.preventDefault();
    if (!quitting) void shutDown();
  });

  await app.whenReady();
  openedAtLogin = MAC && app.getLoginItemSettings().wasOpenedAtLogin;
  log.write(`[app] ${APP_NAME} ${app.getVersion()} (pid ${process.pid})`);
  // A build tree or mounted DMG must not take links from the installed copy.
  if (!DEV && (!MAC || app.isInApplicationsFolder())) app.setAsDefaultProtocolClient(SCHEME);
  log.write(`[app] hosted session import: ${hostedStore.migrate()}`);
  if (config.mode === "hosted") {
    hosted = hostedStore.read(config.origin);
    if (hosted && config.workspaceId && hosted.workspaces.some((w) => w.id === config.workspaceId))
      hosted = { ...hosted, workspaceId: config.workspaceId };
  }

  guardPages(
    () => pagesOrigin,
    () => workspaceOrigin,
  );
  listen();
  Menu.setApplicationMenu(applicationMenu());
  tray = new Tray(MAC ? nativeImage.createEmpty() : page("tray.png"));
  tray.on("click", () => popover.toggle());
  tray.on("right-click", () => tray?.popUpContextMenu(trayMenu()));
  popover.ensure();
  manager.start();
  if (config.mode === "solo" && !demo && !activeProject && !openedAtLogin && !savedLayout) {
    if (!existsSync(join(config.stateDir, "factory.sqlite"))) manager.openMain("/workspace");
    void picker.open(windows.get(MAIN_WINDOW_ID), config.projectDir);
  }
  useHotkey(hotkey.start(settings().hotkey));
  loginItem();
  ready = true;
  await processes.start();
  await recoverNotifications(launchedBy);
  const link = early ?? process.argv.find((arg) => arg.startsWith(`${SCHEME}://`));
  if (link) openLink(link);

  setInterval(() => void pollSessions(), 3000);
  void readSshHosts();
  setInterval(() => void readSshHosts(), 60_000);
  void checkForUpdates(false);
  setInterval(() => void checkForUpdates(false), 6 * 60 * 60_000);
  refresh();
}

// A second copy would fight over the state directory; it hands its link to the first instead.
if (app.requestSingleInstanceLock()) void main();
else app.exit(0);
