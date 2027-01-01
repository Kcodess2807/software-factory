/**
 * The part of Electron's API this shell uses, so it type-checks without installing Electron (a
 * 250 MB download that no test needs). Electron 45.4.1's own types are the reference: see
 * "Check against Electron's types" in ../README.md.
 */
declare module "electron" {
  import type { EventEmitter } from "node:events";

  type Rectangle = { x: number; y: number; width: number; height: number };
  type Event = { preventDefault(): void; readonly defaultPrevented: boolean };

  interface WebFrameMain {
    readonly url: string;
  }
  interface IpcMainInvokeEvent {
    readonly sender: WebContents;
    readonly senderFrame: WebFrameMain | null;
  }
  interface WebContents extends EventEmitter {
    readonly id: number;
    readonly mainFrame: WebFrameMain;
    send(channel: string, ...args: unknown[]): void;
    getURL(): string;
    isDestroyed(): boolean;
    setWindowOpenHandler(
      handler: (details: { url: string }) => { action: "deny" } | { action: "allow" },
    ): void;
    on(
      event: "will-navigate" | "will-redirect",
      listener: (event: Event, url: string) => void,
    ): this;
    on(event: "will-attach-webview", listener: (event: Event) => void): this;
    on(
      event: "did-navigate-in-page",
      listener: (event: Event, url: string, isMainFrame: boolean) => void,
    ): this;
    on(event: "did-navigate", listener: (event: Event, url: string) => void): this;
    on(event: "destroyed", listener: () => void): this;
  }

  interface WebPreferences {
    preload?: string;
    contextIsolation?: boolean;
    sandbox?: boolean;
    nodeIntegration?: boolean;
    webviewTag?: boolean;
    spellcheck?: boolean;
  }
  interface BrowserWindowConstructorOptions extends Partial<Rectangle> {
    title?: string;
    show?: boolean;
    frame?: boolean;
    resizable?: boolean;
    minimizable?: boolean;
    maximizable?: boolean;
    fullscreenable?: boolean;
    skipTaskbar?: boolean;
    alwaysOnTop?: boolean;
    transparent?: boolean;
    backgroundColor?: string;
    hasShadow?: boolean;
    minWidth?: number;
    minHeight?: number;
    parent?: BrowserWindow;
    modal?: boolean;
    type?: string;
    vibrancy?: "popover";
    visualEffectState?: "active";
    webPreferences?: WebPreferences;
  }
  class BrowserWindow extends EventEmitter {
    static getAllWindows(): BrowserWindow[];
    static getFocusedWindow(): BrowserWindow | null;
    constructor(options?: BrowserWindowConstructorOptions);
    readonly webContents: WebContents;
    loadURL(url: string): Promise<void>;
    loadFile(path: string): Promise<void>;
    show(): void;
    hide(): void;
    focus(): void;
    close(): void;
    destroy(): void;
    restore(): void;
    isMinimized(): boolean;
    isVisible(): boolean;
    isDestroyed(): boolean;
    getBounds(): Rectangle;
    getNormalBounds(): Rectangle;
    setBounds(bounds: Partial<Rectangle>): void;
  }

  interface NativeImage {
    setTemplateImage(option: boolean): void;
  }
  const nativeImage: {
    createEmpty(): NativeImage;
    createFromPath(path: string): NativeImage;
  };

  class Tray extends EventEmitter {
    constructor(image: NativeImage | string);
    setTitle(title: string): void;
    setToolTip(text: string): void;
    getBounds(): Rectangle;
    popUpContextMenu(menu?: Menu): void;
    destroy(): void;
  }

  interface MenuItemConstructorOptions {
    label?: string;
    type?: "normal" | "separator" | "submenu" | "checkbox";
    role?:
      | "about"
      | "hide"
      | "hideOthers"
      | "unhide"
      | "quit"
      | "undo"
      | "redo"
      | "cut"
      | "copy"
      | "paste"
      | "selectAll"
      | "minimize"
      | "zoom"
      | "front"
      | "togglefullscreen"
      | "services";
    accelerator?: string;
    enabled?: boolean;
    checked?: boolean;
    click?: () => void;
    submenu?: MenuItemConstructorOptions[];
  }
  type Menu = object;
  const Menu: {
    buildFromTemplate(template: MenuItemConstructorOptions[]): Menu;
    setApplicationMenu(menu: Menu | null): void;
  };

  class Notification extends EventEmitter {
    static isSupported(): boolean;
    static getHistory(): Promise<Notification[]>;
    static remove(id: string): void;
    constructor(options?: {
      id?: string;
      title?: string;
      subtitle?: string;
      body?: string;
      actions?: { type: "button"; text: string }[];
    });
    readonly id: string;
    show(): void;
    close(): void;
    on(event: "click" | "show", listener: () => void): this;
    on(event: "close" | "failed", listener: (event: Event) => void): this;
    on(event: "action", listener: (details: Event & { actionIndex: number }) => void): this;
  }

  interface Display {
    id: number;
    workArea: Rectangle;
  }
  const screen: EventEmitter & {
    getAllDisplays(): Display[];
    getPrimaryDisplay(): Display;
    getDisplayMatching(bounds: Rectangle): Display;
  };

  const dialog: {
    showMessageBox(
      window: BrowserWindow,
      options: MessageBoxOptions,
    ): Promise<{ response: number }>;
    showMessageBox(options: MessageBoxOptions): Promise<{ response: number }>;
    showOpenDialog(options: {
      title?: string;
      message?: string;
      buttonLabel?: string;
      properties?: ("openDirectory" | "showHiddenFiles")[];
    }): Promise<{ canceled: boolean; filePaths: string[] }>;
  };
  interface MessageBoxOptions {
    type?: "none" | "info" | "error" | "question" | "warning";
    message: string;
    detail?: string;
    buttons?: string[];
    defaultId?: number;
    cancelId?: number;
  }

  const globalShortcut: {
    register(accelerator: string, callback: () => void): boolean;
    unregister(accelerator: string): void;
    unregisterAll(): void;
  };
  const safeStorage: {
    isEncryptionAvailable(): boolean;
    encryptString(text: string): Buffer;
    decryptString(encrypted: Buffer): string;
    getSelectedStorageBackend(): string;
  };
  const shell: {
    openExternal(url: string): Promise<void>;
    openPath(path: string): Promise<string>;
  };
  const session: {
    defaultSession: {
      fetch(input: string | Request, init?: RequestInit): Promise<Response>;
      cookies: {
        get(filter: { url?: string }): Promise<Array<{ name: string }>>;
        remove(url: string, name: string): Promise<void>;
      };
      setPermissionRequestHandler(
        handler: (
          contents: WebContents,
          permission: string,
          callback: (granted: boolean) => void,
        ) => void,
      ): void;
      setPermissionCheckHandler(
        handler: (contents: WebContents | null, permission: string, origin: string) => boolean,
      ): void;
    };
  };
  const ipcMain: {
    handle(
      channel: string,
      listener: (event: IpcMainInvokeEvent, payload: unknown) => unknown,
    ): void;
  };
  const autoUpdater: EventEmitter & {
    setFeedURL(options: {
      url: string;
      headers?: Record<string, string>;
      serverType?: "json" | "default";
    }): void;
    checkForUpdates(): void;
    quitAndInstall(): void;
  };

  type LoginItemStatus = "not-registered" | "enabled" | "requires-approval" | "not-found";
  const app: EventEmitter & {
    readonly isPackaged: boolean;
    readonly dock?: { show(): Promise<void>; hide(): void };
    name: string;
    getVersion(): string;
    getAppPath(): string;
    setPath(name: "userData" | "logs", path: string): void;
    enableSandbox(): void;
    requestSingleInstanceLock(): boolean;
    setAsDefaultProtocolClient(protocol: string): boolean;
    isInApplicationsFolder(): boolean;
    getLoginItemSettings(options?: { type?: "mainAppService" }): {
      status: LoginItemStatus;
      wasOpenedAtLogin: boolean;
    };
    setLoginItemSettings(settings: { openAtLogin?: boolean; type?: "mainAppService" }): void;
    whenReady(): Promise<void>;
    quit(): void;
    exit(code?: number): void;
    focus(options?: { steal: boolean }): void;
  };

  const webUtils: { getPathForFile(file: File): string };
  const contextBridge: { exposeInMainWorld(key: string, api: unknown): void };
  const ipcRenderer: {
    invoke(channel: string, payload?: unknown): Promise<unknown>;
    on(channel: string, listener: (event: unknown, payload: unknown) => void): void;
    removeListener(channel: string, listener: (event: unknown, payload: unknown) => void): void;
  };
}

declare namespace NodeJS {
  interface Process {
    /** Electron's: the packaged app's Resources folder. */
    readonly resourcesPath: string;
  }
}
