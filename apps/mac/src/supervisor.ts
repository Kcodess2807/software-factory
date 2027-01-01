/**
 * Runs `factory up` as a child process and keeps it running: start on a free 127.0.0.1 port,
 * learn the URL from its ready line, restart it with backoff when it exits, stop it on quit,
 * and pass every output line to a log.
 *
 * The engine is started with `--ready-json` (one JSON line on stdout once it listens) and
 * `--parent-pid <this process>` (it exits by itself if the app dies without stopping it). A
 * `factory` older than those flags rejects them ("unknown option"); the supervisor then starts
 * it again at once without them, reads its `factory up: serving <url>` line instead, and keeps
 * doing so for later restarts.
 *
 * The engine is a sidecar, not in-process (ADR-0010): a crash or a leak in the engine can't
 * take the window and the menu bar with it, the app can restart it, and the app ships the same
 * `factory` the CLI does. Runtime-neutral: the process API is injected (`nodeSpawn` below works
 * on Bun and Node).
 */
import { spawn as spawnChild } from "node:child_process";

export interface ChildLike {
  readonly pid?: number | undefined;
  onStdout(listener: (text: string) => void): void;
  onStderr(listener: (text: string) => void): void;
  onExit(listener: (code: number | null, signal: string | null) => void): void;
  kill(signal: "SIGTERM" | "SIGKILL"): void;
}

export type Spawn = (
  command: string,
  args: string[],
  options: { env?: Record<string, string | undefined> | undefined; cwd?: string | undefined },
) => ChildLike;

/** "ready-json": `--ready-json --parent-pid`; "legacy": an older `factory` without them. */
export type EngineProtocol = "ready-json" | "legacy";

export type EngineState = "idle" | "starting" | "running" | "restarting" | "stopping" | "stopped";

export interface EngineStatus {
  state: EngineState;
  /** The engine's origin while running. */
  url?: string;
  pid?: number;
  /** The engine's version, from its ready line (an older engine doesn't say). */
  version?: string;
  /** How the running engine was started: with the new flags, or the old way. */
  protocol?: EngineProtocol;
  /** Restarts since `start()`. */
  restarts: number;
  lastExit?: { code: number | null; signal: string | null; at: number };
  /** When restarting: how long until the next start. */
  retryInMs?: number;
}

export interface SupervisorOptions {
  /** The engine, such as ["/Applications/…/factory"] or ["bun", "packages/cli/src/bin.ts"]. */
  command: string[];
  /** A remote coordinator or externally managed replica. Never spawn or signal its process. */
  attachUrl?: string;
  /** Arguments after `up --port <n>`, such as ["--demo", "--web-dir", dir]. */
  args?: string[];
  /** After a failed Solo initialization, serve the workspace without agents until reconnect. */
  startupFallback?: { args: string[]; cwd: string; onFailure: (reason: string) => void };
  env?: Record<string, string | undefined>;
  cwd?: string;
  spawn?: Spawn;
  /** Gets every output line, prefixed with where it came from. */
  log?: (line: string) => void;
  onStatus?: (status: EngineStatus) => void;
  /** The pid the engine watches with `--parent-pid` (default: this process). */
  parentPid?: number;
  /** Start in the old way, without the new flags (default: try them first). */
  legacy?: boolean;
  /** Backoff between restarts (default 1 s, doubling to 30 s). */
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /** A run at least this long resets the backoff (default 60 s). */
  stableMs?: number;
  /** No "serving" line within this long counts as a failed start (default 120 s). */
  startTimeoutMs?: number;
  /** After SIGTERM, wait this long before SIGKILL (default 5 s). */
  killTimeoutMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => () => void;
}

// A cold CLI launch loads the workflow toolchain, then probes providers before listening.
export const ENGINE_START_TIMEOUT_MS = 120_000;

const SERVING = /^factory up: serving (http:\/\/127\.0\.0\.1:(\d+))\s*$/;
const PORT_TAKEN = /already in use/;
/** How an older `factory` refuses the new flags. */
const NEW_FLAG_UNKNOWN = /unknown option: --(ready-json|parent-pid)\b/;

export interface Ready {
  url: string;
  port: number;
  version?: string;
}

/**
 * The engine's ready line: `{"event":"ready","url":…,"port":…,"version":…}` (`--ready-json`),
 * or `factory up: serving <url>` from an older engine. Anything else, including a JSON line for
 * another event or a URL that isn't 127.0.0.1, is not ready.
 */
export function parseReady(line: string): Ready | undefined {
  const trimmed = line.trim();
  if (trimmed.startsWith("{")) {
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
    if (typeof value !== "object" || value === null) return undefined;
    const v = value as Record<string, unknown>;
    if (v.event !== "ready" || typeof v.url !== "string" || typeof v.port !== "number")
      return undefined;
    const m = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(v.url);
    if (!m || Number(m[1]) !== v.port) return undefined;
    return {
      url: v.url,
      port: v.port,
      ...(typeof v.version === "string" ? { version: v.version } : {}),
    };
  }
  const m = SERVING.exec(line);
  return m ? { url: m[1] as string, port: Number(m[2]) } : undefined;
}

function lines(onLine: (line: string) => void) {
  let rest = "";
  return {
    push(text: string) {
      rest += text;
      const parts = rest.split(/\r?\n/);
      rest = parts.pop() ?? "";
      for (const part of parts) onLine(part);
    },
    flush() {
      if (rest) onLine(rest);
      rest = "";
    },
  };
}

export function superviseEngine(options: SupervisorOptions) {
  const spawn = options.spawn ?? nodeSpawn;
  const log = options.log ?? (() => {});
  const now = options.now ?? Date.now;
  const setTimer =
    options.setTimer ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    });
  const minBackoff = options.minBackoffMs ?? 1000;
  const maxBackoff = options.maxBackoffMs ?? 30_000;
  const stableMs = options.stableMs ?? 60_000;
  const startTimeoutMs = options.startTimeoutMs ?? ENGINE_START_TIMEOUT_MS;
  const killTimeoutMs = options.killTimeoutMs ?? 5000;

  let status: EngineStatus = { state: "idle", restarts: 0 };
  let restarts = 0;
  let lastExit: EngineStatus["lastExit"];
  let child: ChildLike | undefined;
  let startedAt = 0;
  /** The port to ask for: 0 until the first start picks one, then the same one again. */
  let port = 0;
  let failures = 0;
  let cancelTimer: (() => void) | undefined;
  let portTaken = false;
  let exited: Promise<void> = Promise.resolve();
  let protocol: EngineProtocol = options.legacy ? "legacy" : "ready-json";
  const parentPid = options.parentPid ?? process.pid;
  let launchOptions: Pick<SupervisorOptions, "args" | "cwd"> = options;
  let fallback = options.startupFallback;

  function failedStart(reason: string) {
    if (!fallback) return scheduleRestart();
    const next = fallback;
    fallback = undefined;
    launchOptions = next;
    log("[supervisor] Solo initialization failed. Starting the workspace without agents.");
    launch();
    next.onFailure(reason);
  }

  const emit = (
    state: EngineState,
    extra: { url?: string; pid?: number | undefined; retryInMs?: number; version?: string } = {},
  ) => {
    status = { state, restarts };
    if (extra.url !== undefined) status.url = extra.url;
    if (extra.version !== undefined) status.version = extra.version;
    if (state === "running" && !options.attachUrl) status.protocol = protocol;
    if (extra.pid !== undefined) status.pid = extra.pid;
    if (extra.retryInMs !== undefined) status.retryInMs = extra.retryInMs;
    if (lastExit) status.lastExit = lastExit;
    options.onStatus?.({ ...status });
  };

  function launch() {
    cancelTimer?.();
    cancelTimer = undefined;
    if (options.attachUrl) {
      emit("running", { url: options.attachUrl });
      return;
    }
    portTaken = false;
    let flagRefused = false;
    let reason = "";
    const startedWith = protocol;
    const args = [
      ...options.command.slice(1),
      "up",
      "--port",
      String(port),
      ...(startedWith === "ready-json" ? ["--ready-json", "--parent-pid", String(parentPid)] : []),
      ...(launchOptions.args ?? []),
    ];
    log(`[supervisor] starting: ${options.command[0]} ${args.join(" ")}`);
    startedAt = now();
    let ready = false;
    let current: ChildLike;
    try {
      current = spawn(options.command[0] as string, args, {
        env: options.env,
        cwd: launchOptions.cwd,
      });
    } catch (error) {
      log(`[supervisor] spawn failed: ${String(error)}`);
      lastExit = { code: null, signal: null, at: now() };
      failedStart(String(error));
      return;
    }
    child = current;
    emit("starting", { pid: current.pid });
    let resolveExit: () => void = () => {};
    exited = new Promise((resolve) => {
      resolveExit = resolve;
    });
    const cancelStartTimeout = setTimer(() => {
      if (ready || child !== current) return;
      reason = "The engine took too long to start.";
      log(`[supervisor] no ready line after ${startTimeoutMs} ms; stopping it`);
      current.kill("SIGKILL");
    }, startTimeoutMs);
    const out = lines((line) => {
      log(`[engine] ${line}`);
      if (ready) return;
      const r = parseReady(line);
      if (!r) return;
      ready = true;
      // Only initial setup can fall back. A crash must restart the same agent engine.
      fallback = undefined;
      cancelStartTimeout();
      port = r.port;
      emit("running", {
        url: r.url,
        pid: current.pid,
        ...(r.version !== undefined ? { version: r.version } : {}),
      });
    });
    const err = lines((line) => {
      log(`[engine:err] ${line}`);
      // Keep the final CLI diagnostic, not a YAML excerpt or caret printed below it.
      const message = line.trim();
      if (!ready && (!reason || message.startsWith("factory up:"))) reason = message;
      if (PORT_TAKEN.test(line)) portTaken = true;
      if (!ready && startedWith === "ready-json" && NEW_FLAG_UNKNOWN.test(line)) flagRefused = true;
    });
    current.onStdout((t) => out.push(t));
    current.onStderr((t) => err.push(t));
    current.onExit((code, signal) => {
      out.flush();
      err.flush();
      cancelStartTimeout();
      resolveExit();
      if (child !== current) return;
      child = undefined;
      lastExit = { code, signal, at: now() };
      log(`[supervisor] engine exited (code ${code}, signal ${signal})`);
      if (status.state === "stopping") {
        emit("stopped");
        return;
      }
      // An older `factory`: start it again now, the old way, and remember.
      if (flagRefused) {
        protocol = "legacy";
        log("[supervisor] this factory has no --ready-json/--parent-pid; starting it without them");
        launch();
        return;
      }
      // Its port went to someone else: take any free one.
      if (portTaken) port = 0;
      if (!ready && !portTaken) return failedStart(reason);
      if (ready && now() - startedAt >= stableMs) failures = 0;
      scheduleRestart();
    });
  }

  function scheduleRestart() {
    const wait = Math.min(maxBackoff, minBackoff * 2 ** failures);
    failures++;
    restarts++;
    log(`[supervisor] restarting in ${wait} ms`);
    emit("restarting", { retryInMs: wait });
    cancelTimer = setTimer(launch, wait);
  }

  return {
    get status(): EngineStatus {
      return { ...status };
    },
    start() {
      if (status.state !== "idle" && status.state !== "stopped") return;
      restarts = 0;
      failures = 0;
      launch();
    },
    /** Stops the engine and stays stopped. Resolves once it has exited. */
    async stop(): Promise<void> {
      cancelTimer?.();
      cancelTimer = undefined;
      const current = child;
      if (!current) {
        if (status.state !== "stopped" && status.state !== "idle") emit("stopped");
        return;
      }
      emit("stopping", { pid: current.pid });
      current.kill("SIGTERM");
      const cancelKill = setTimer(() => {
        log(`[supervisor] still running ${killTimeoutMs} ms after SIGTERM; sending SIGKILL`);
        current.kill("SIGKILL");
      }, killTimeoutMs);
      await exited;
      cancelKill();
    },
    /** Stops it and starts it again now, without backoff. */
    async restart(): Promise<void> {
      await this.stop();
      restarts = 0;
      failures = 0;
      launch();
    },
  };
}

export type EngineSupervisor = ReturnType<typeof superviseEngine>;

/** A reconnect reads the latest connection settings once the previous engine has exited. */
export function replaceableEngine(create: () => Pick<EngineSupervisor, "start" | "stop">) {
  let current = create();
  let restarting: Promise<void> | undefined;
  let quitting = false;
  async function replace() {
    try {
      await current.stop();
      if (quitting) return;
      current = create();
      current.start();
    } finally {
      restarting = undefined;
    }
  }
  return {
    start: () => current.start(),
    reconnect() {
      if (quitting) return Promise.resolve();
      restarting ??= replace();
      return restarting;
    },
    stop() {
      quitting = true;
      return restarting ?? current.stop();
    },
  };
}

/** `Spawn` over node:child_process (Bun implements it too). */
export const nodeSpawn: Spawn = (command, args, options) => {
  const child = spawnChild(command, args, {
    cwd: options.cwd,
    env: options.env as NodeJS.ProcessEnv | undefined,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    pid: child.pid,
    onStdout: (listener) => child.stdout?.on("data", (d: Buffer) => listener(d.toString("utf8"))),
    onStderr: (listener) => child.stderr?.on("data", (d: Buffer) => listener(d.toString("utf8"))),
    onExit: (listener) => {
      let done = false;
      const finish = (code: number | null, signal: string | null) => {
        if (done) return;
        done = true;
        listener(code, signal);
      };
      child.once("exit", (code, signal) => finish(code, signal));
      // A command that can't start emits "error" and maybe never "exit".
      child.once("error", () => finish(null, null));
    },
    kill: (signal) => {
      try {
        child.kill(signal);
      } catch {}
    },
  };
};
