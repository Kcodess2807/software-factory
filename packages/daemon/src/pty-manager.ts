/**
 * Persistent terminal sessions. The manager owns each process, so clients come and go: every
 * client that attaches gets the scrollback, then live output. Metadata and scrollback are kept
 * in `stateDir`, so a restarted daemon still lists its past sessions, marked as ended.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  type DaemonPtySessionView,
  type DaemonSessionMode,
  type DaemonSessionStatus,
  isDaemonTrustTier,
  isId,
  isPlainClosedRecord,
  type PtyClientFrame,
  type PtyServerFrame,
  parsePtyClientFrame,
} from "@agentrail/contracts";
import { checkSandboxRoot, spawnOsSandboxBackend } from "./os-sandbox.ts";
import { ensurePrivateDir, readPrivateJson, writePrivateFile } from "./private-files.ts";
import { type PtyProcess, type PtySpawner, spawnSubprocessBackend } from "./pty-backend.ts";
import { createRingBuffer, DEFAULT_MAX_BYTES, type RingBuffer } from "./ring-buffer.ts";
import { detectPrompt } from "./text.ts";
import { stallWatchdog } from "./watchdog.ts";

/** Output kept by sequence number, so a client that reconnects soon gets only what it missed. */
const RECENT_CHARS = 256 * 1024;
const MAX_QUEUED_PROMPTS = 100;
const PERSIST_DELAY_MS = 200;

export type DaemonResult<T> = { ok: true; value: T } | { ok: false; error: string };

export type PtyCreateInput = {
  /** Program and arguments, not a shell string. */
  command: readonly string[];
  repoRoot: string;
  worktreePath: string;
  mode: DaemonSessionMode;
  /** Required for local subscriptions. Set by the trusted transport, never by a wire field. */
  origin?: string;
  title?: string;
  branch?: string;
  harness?: string;
  cols?: number;
  rows?: number;
  runId?: string;
  hostId?: string;
  /** Added to the manager's environment. */
  env?: Readonly<Record<string, string>>;
};

export type PtyManagerOptions = {
  stateDir: string;
  /** Hard limits per manager. A turn is a terminal submission, including queued input. */
  subscriptionLimits?: { maxDurationMs?: number; maxTurns?: number; maxConcurrent?: number };
  /** Opt in only on a surface that displays the authoritative trust tier. */
  enableLocalOsSandbox?: boolean;
  spawners?: Partial<Record<DaemonSessionMode, PtySpawner>>;
  maxLines?: number;
  maxBytes?: number;
  /** Silence before a session counts as idle. Default 5 s. */
  idleAfterMs?: number;
  /** Inactivity before reporting a stall. Default five minutes. */
  stallAfterMs?: number;
  /** Silence before the last line is read as a possible prompt. Default 250 ms. */
  settleMs?: number;
  /** Time a closed session gets to exit before it's killed. Default 2 s. */
  killGraceMs?: number;
  /** Default true. False keeps scrollback in memory only. */
  persistScrollback?: boolean;
  /** Base environment for sessions. Default: the daemon's own. */
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
};

export type PtyListener = (frame: PtyServerFrame) => void;

/** One client. It can attach to several sessions and sees each one's frames until it detaches. */
export interface PtyConnection {
  /** Validates and applies one frame from the client. Problems come back as `error` frames. */
  handle(frame: unknown): void;
  close(): void;
}

export interface PtyManager {
  create(input: PtyCreateInput): DaemonResult<DaemonPtySessionView>;
  list(): DaemonPtySessionView[];
  get(id: string): DaemonPtySessionView | undefined;
  scrollback(id: string): string | undefined;
  write(id: string, data: string): DaemonResult<null>;
  resize(id: string, cols: number, rows: number): DaemonResult<null>;
  /** Sends the prompt now if the session is ready for one, otherwise when it next is. */
  queuePrompt(id: string, text: string): DaemonResult<{ sent: boolean }>;
  /** Stops the foreground command, then sends the next queued prompt unless `flush` is false. */
  interrupt(id: string, options?: { flush?: boolean }): DaemonResult<null>;
  /** Attaches. Calls back at once with a `snapshot`, or with only what came after `sinceSeq`. */
  subscribe(
    id: string,
    listener: PtyListener,
    options?: { sinceSeq?: number },
  ): DaemonResult<() => void>;
  connect(listener: PtyListener, origin?: "owner"): PtyConnection;
  /** Called when a session goes idle, asks for input or exits: a good time to index it. */
  onSettled(listener: (session: DaemonPtySessionView) => void): () => void;
  /** Ends the process and keeps the session's history. Resolves once it has exited. */
  terminate(id: string): Promise<DaemonResult<null>>;
  /** Ends the process if it's running and deletes the session with its scrollback. */
  remove(id: string): Promise<DaemonResult<null>>;
  /** Ends every process and writes all state. */
  close(): Promise<void>;
}

type Session = {
  view: DaemonPtySessionView;
  watchdog?: ReturnType<typeof stallWatchdog>;
  seq: number;
  /** Absent for an ended session whose scrollback is on disk. */
  ring?: RingBuffer;
  process?: PtyProcess;
  listeners: Set<PtyListener>;
  recent: { seq: number; data: string }[];
  recentChars: number;
  queue: string[];
  /** The program asks something only a person should answer, so queued prompts wait. */
  question: boolean;
  bracketedPaste: boolean;
  deadline?: ReturnType<typeof setTimeout>;
  turns: number;
  enterPrefix?: string;
  capped?: boolean;
  settleTimer?: ReturnType<typeof setTimeout>;
  idleTimer?: ReturnType<typeof setTimeout>;
  logPending: string;
  logBytes: number;
  exited: Promise<void>;
  markExited: () => void;
};

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });
const done: { ok: true; value: null } = { ok: true, value: null };

const MODES: ReadonlySet<unknown> = new Set(["sandbox", "local_byos", "ssh"]);
const OPTIONAL_TEXT = ["branch", "harness", "runId", "hostId"] as const;

/** Reads one stored session back as ended, or undefined when the entry isn't usable. */
function restoreView(value: unknown): DaemonPtySessionView | undefined {
  if (!value || typeof value !== "object") return;
  const raw = value as Partial<DaemonPtySessionView>;
  // The id names the scrollback file.
  if (!isId(raw.id) || !MODES.has(raw.mode)) return;
  for (const key of ["title", "repoRoot", "worktreePath", "createdAt", "lastActivityAt"] as const) {
    if (typeof raw[key] !== "string") return;
  }
  const count = (n: unknown, fallback: number) =>
    typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : fallback;
  const view: DaemonPtySessionView = {
    id: raw.id,
    title: raw.title as string,
    repoRoot: raw.repoRoot as string,
    worktreePath: raw.worktreePath as string,
    mode: raw.mode as DaemonSessionMode,
    status: "exited",
    unreadCount: count(raw.unreadCount, 0),
    cols: count(raw.cols, 80),
    rows: count(raw.rows, 24),
    createdAt: raw.createdAt as string,
    lastActivityAt: raw.lastActivityAt as string,
    queuedPrompts: 0,
  };
  for (const key of OPTIONAL_TEXT) {
    const text = raw[key];
    if (typeof text === "string") view[key] = text;
  }
  if (isDaemonTrustTier(raw.trustTier)) view.trustTier = raw.trustTier;
  if (typeof raw.exitCode === "number") view.exitCode = raw.exitCode;
  return view;
}

/** Control characters in a prompt could end a bracketed paste early or drive the terminal. */
function promptText(text: string): string {
  return (
    text
      .replaceAll("\r\n", "\n")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it removes.
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
      .trimEnd()
  );
}

export function createPtyManager(options: PtyManagerOptions): PtyManager {
  const limits = {
    maxDurationMs: options.subscriptionLimits?.maxDurationMs ?? 30 * 60_000,
    maxTurns: options.subscriptionLimits?.maxTurns ?? 50,
    maxConcurrent: options.subscriptionLimits?.maxConcurrent ?? 2,
  };
  for (const value of Object.values(limits)) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
      throw new Error("invalid subscription limit");
    }
  }
  let activeSubscriptions = 0;
  const idleAfterMs = options.idleAfterMs ?? 5_000;
  const stallAfterMs = options.stallAfterMs ?? 5 * 60_000;
  if (!Number.isSafeInteger(stallAfterMs) || stallAfterMs < 1 || stallAfterMs > 2_147_483_647)
    throw new Error("invalid stall timeout");
  const settleMs = options.settleMs ?? 250;
  const killGraceMs = options.killGraceMs ?? 2_000;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const persistScrollback = options.persistScrollback !== false;
  const now = options.now ?? Date.now;
  const spawners: Partial<Record<DaemonSessionMode, PtySpawner>> = {
    local_byos: spawnSubprocessBackend(),
    ...(options.enableLocalOsSandbox ? { sandbox: spawnOsSandboxBackend() } : {}),
    ...options.spawners,
  };
  const newRing = () =>
    createRingBuffer({
      maxBytes,
      ...(options.maxLines === undefined ? {} : { maxLines: options.maxLines }),
    });

  const indexPath = join(options.stateDir, "sessions.json");
  const logDir = join(options.stateDir, "scrollback");
  const logPath = (id: string) => join(logDir, `${id}.log`);
  ensurePrivateDir(options.stateDir);
  ensurePrivateDir(logDir);

  const sessions = new Map<string, Session>();
  const settledListeners = new Set<(session: DaemonPtySessionView) => void>();
  let closed = false;

  function newSession(view: DaemonPtySessionView): Session {
    let markExited = () => {};
    const exited = new Promise<void>((resolve) => {
      markExited = resolve;
    });
    return {
      view,
      seq: 0,
      turns: 0,
      listeners: new Set(),
      recent: [],
      recentChars: 0,
      queue: [],
      question: false,
      bracketedPaste: false,
      logPending: "",
      logBytes: 0,
      exited,
      markExited,
    };
  }

  const stored = readPrivateJson(indexPath) as { sessions?: unknown } | null | undefined;
  for (const entry of Array.isArray(stored?.sessions) ? stored.sessions : []) {
    const view = restoreView(entry);
    if (view) sessions.set(view.id, newSession(view));
  }

  // Persistence. A full disk must not take the terminals down with it, so failed writes are
  // dropped and the next one tries again.

  let saveTimer: ReturnType<typeof setTimeout> | undefined;

  function saveNow() {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    try {
      const views = [...sessions.values()].map((session) => session.view);
      writePrivateFile(indexPath, `${JSON.stringify({ v: 1, sessions: views }, null, 2)}\n`);
    } catch {}
    for (const session of sessions.values()) flushLog(session);
  }

  function saveSoon() {
    saveTimer ??= setTimeout(saveNow, PERSIST_DELAY_MS);
  }

  function flushLog(session: Session) {
    const { ring, logPending } = session;
    if (!ring || !logPending) return;
    session.logPending = "";
    const path = logPath(session.view.id);
    try {
      session.logBytes += Buffer.byteLength(logPending);
      if (session.logBytes > maxBytes * 2) {
        writePrivateFile(path, ring.snapshot());
        session.logBytes = ring.byteLength;
      } else {
        appendFileSync(path, logPending, { mode: 0o600 });
      }
    } catch {}
  }

  function scrollbackOf(session: Session): string {
    if (session.ring) return session.ring.snapshot();
    const ring = newRing();
    try {
      ring.append(readFileSync(logPath(session.view.id)));
    } catch {
      // No scrollback was kept.
    }
    return ring.snapshot();
  }

  // Frames

  function send(listeners: Set<PtyListener>, listener: PtyListener, frame: PtyServerFrame) {
    try {
      listener(frame);
    } catch {
      // One broken client must not stop the others, or the process that is writing.
      listeners.delete(listener);
    }
  }

  function emit(session: Session, frame: PtyServerFrame) {
    for (const listener of [...session.listeners]) send(session.listeners, listener, frame);
  }

  function settled(session: Session) {
    for (const listener of settledListeners) {
      try {
        listener({ ...session.view });
      } catch {}
    }
  }

  function setStatus(session: Session, status: DaemonSessionStatus) {
    if (session.view.status === status) return;
    session.view.status = status;
    emit(session, { kind: "status", sessionId: session.view.id, status });
    saveSoon();
  }

  // Activity

  function clearTimers(session: Session) {
    clearTimeout(session.settleTimer);
    clearTimeout(session.idleTimer);
  }

  function touch(session: Session) {
    session.view.lastActivityAt = new Date(now()).toISOString();
    clearTimers(session);
    session.watchdog?.touch();
    session.settleTimer = setTimeout(() => settle(session), settleMs);
    session.idleTimer = setTimeout(() => goIdle(session), idleAfterMs);
    session.question = false;
  }

  /** Output has paused: is the program asking for something? Returns whether it is. */
  function settle(session: Session): boolean {
    const prompt = detectPrompt(session.ring?.tail(8) ?? "");
    if (!prompt) return false;
    session.watchdog?.stop();
    session.question = prompt === "question";
    if (session.view.status !== "waiting_input") {
      setStatus(session, "waiting_input");
      settled(session);
    }
    if (!session.question) flushPrompt(session);
    return true;
  }

  function goIdle(session: Session) {
    // An unanswered question stays one, even after input that the program didn't echo.
    if (session.view.status === "waiting_input" || settle(session)) return;
    setStatus(session, "idle");
    emit(session, { kind: "idle", sessionId: session.view.id });
    settled(session);
    flushPrompt(session);
  }

  function stopAtLimit(session: Session) {
    session.capped = true;
    session.queue = [];
    session.view.queuedPrompts = 0;
    clearTimers(session);
    session.process?.kill("SIGKILL");
  }

  // Reserve before enqueueing. A paste can send several commands in a single frame.
  function reserve(session: Session, text: string, extra = 0) {
    if (session.view.trustTier !== "local_isolated_subscription") return true;
    session.turns += extra;
    for (const char of text) {
      if (char === "\r" || char === "\n" || char === "\u0004") session.turns++;
    }
    // Kitty CSI-u and xterm modifyOtherKeys can encode Enter without CR or LF.
    // Retain only the incomplete control sequence, never the typed prompt.
    if (!extra) {
      const bytes = (session.enterPrefix ?? "") + text;
      // biome-ignore lint/suspicious/noControlCharactersInRegex: CSI starts with Escape.
      const enter = /\x1b\[(?:(?:13|57414)(?:[;:][0-9:;]*)?u|27;\d+;13~)/g;
      session.turns += bytes.match(enter)?.length ?? 0;
      // biome-ignore lint/suspicious/noControlCharactersInRegex: an incomplete CSI starts with Escape.
      session.enterPrefix = /\x1b(?:\[[0-9:;]{0,60})?$/.exec(bytes)?.[0] ?? "";
    }
    if (session.turns <= limits.maxTurns) return true;
    stopAtLimit(session);
    return false;
  }

  function submit(session: Session, text: string) {
    const body = session.bracketedPaste
      ? `\u001b[200~${text}\u001b[201~`
      : text.replaceAll("\n", "\r");
    session.process?.write(`${body}\r`);
    setStatus(session, "running");
    touch(session);
  }

  function flushPrompt(session: Session) {
    const next = session.queue.shift();
    if (next === undefined) return;
    session.view.queuedPrompts = session.queue.length;
    submit(session, next);
  }

  function onData(session: Session, data: string) {
    if (!session.process || session.capped) return;
    session.seq++;
    session.ring?.append(data);
    session.recent.push({ seq: session.seq, data });
    session.recentChars += data.length;
    while (session.recentChars > RECENT_CHARS) {
      session.recentChars -= session.recent.shift()?.data.length ?? session.recentChars;
    }
    const on = data.lastIndexOf("\u001b[?2004h");
    const off = data.lastIndexOf("\u001b[?2004l");
    if (on !== off) session.bracketedPaste = on > off;
    if (session.listeners.size === 0) session.view.unreadCount++;
    if (persistScrollback) session.logPending += data;
    setStatus(session, "running");
    touch(session);
    emit(session, { kind: "output", sessionId: session.view.id, seq: session.seq, data });
    saveSoon();
  }

  function onExit(session: Session, exitCode: number) {
    if (!session.process) return;
    session.watchdog?.stop();
    delete session.watchdog;
    clearTimeout(session.deadline);
    if (session.view.trustTier === "local_isolated_subscription") activeSubscriptions--;
    clearTimers(session);
    session.queue = [];
    session.view.queuedPrompts = 0;
    session.view.exitCode = exitCode;
    session.view.lastActivityAt = new Date(now()).toISOString();
    delete session.process;
    setStatus(session, "exited");
    emit(session, { kind: "exit", sessionId: session.view.id, exitCode });
    saveNow();
    settled(session);
    if (persistScrollback && session.ring) {
      try {
        writePrivateFile(logPath(session.view.id), session.ring.snapshot());
        delete session.ring;
      } catch {
        // Not on disk, so it stays in memory.
      }
    }
    session.markExited();
  }

  const live = (id: string): DaemonResult<{ session: Session; process: PtyProcess }> => {
    const session = sessions.get(id);
    if (!session) return fail("no such session");
    if (!session.process) return fail("the session has ended");
    if (session.capped) return fail("subscription limit reached");
    return { ok: true, value: { session, process: session.process } };
  };

  async function terminate(id: string): Promise<DaemonResult<null>> {
    const session = sessions.get(id);
    if (!session) return fail("no such session");
    const { process } = session;
    if (!process) return done;
    process.kill("SIGHUP");
    const force = setTimeout(() => process.kill("SIGKILL"), killGraceMs);
    await session.exited;
    clearTimeout(force);
    return done;
  }

  const manager: PtyManager = {
    create(input) {
      if (closed) return fail("the daemon is shutting down");
      const spawner = spawners[input.mode];
      if (!spawner) return fail(`this daemon can't start ${input.mode} sessions`);
      if (
        input.mode === "local_byos" &&
        spawner.trustTier &&
        spawner.trustTier !== "direct_local"
      ) {
        return fail("incorrect backend for Direct Local");
      }
      const tier = input.mode === "local_byos" ? "direct_local" : spawner.trustTier;
      const subscription = tier === "local_isolated_subscription";
      if (subscription) {
        if (
          input.mode !== "sandbox" ||
          !isPlainClosedRecord(
            input,
            ["mode", "command", "repoRoot", "worktreePath"],
            ["title", "branch", "harness", "cols", "rows", "origin"],
          ) ||
          !Object.hasOwn(input, "origin") ||
          input.origin !== "owner"
        )
          return fail("local subscription sessions require owner input");
        if (!options.enableLocalOsSandbox) return fail("local OS sandbox is disabled");
        if (activeSubscriptions >= limits.maxConcurrent)
          return fail("subscription concurrency limit reached");
      }
      const [program] = input.command;
      if (!program) return fail("the command is empty");
      const cols = input.cols ?? 80;
      const rows = input.rows ?? 24;
      const hostEnv = input.mode === "local_byos" || (input.mode === "ssh" && tier === undefined);
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries({
        ...(hostEnv ? (options.env ?? process.env) : {}),
        TERM: "xterm-256color",
        ...(hostEnv ? input.env : {}),
      })) {
        if (value !== undefined) env[key] = value;
      }
      let proc: PtyProcess;
      try {
        proc = spawner.spawn({
          command: input.command,
          cwd:
            tier === "governed" || tier === "cloud_microvm"
              ? checkSandboxRoot(input.worktreePath)
              : input.worktreePath,
          ...(subscription ? { repoRoot: input.repoRoot } : {}),
          env,
          cols,
          rows,
        });
      } catch (error) {
        return fail(`could not start ${program}: ${(error as Error).message}`);
      }
      const at = new Date(now()).toISOString();
      const view: DaemonPtySessionView = {
        id: `s_${randomUUID().replaceAll("-", "")}`,
        title: input.title ?? program,
        repoRoot: input.repoRoot,
        worktreePath: input.worktreePath,
        mode: input.mode,
        ...(tier ? { trustTier: tier } : {}),
        status: "starting",
        unreadCount: 0,
        cols,
        rows,
        createdAt: at,
        lastActivityAt: at,
        queuedPrompts: 0,
      };
      for (const key of OPTIONAL_TEXT) {
        const text = input[key];
        if (text !== undefined) view[key] = text;
      }
      const session = newSession(view);
      session.ring = newRing();
      session.watchdog = stallWatchdog(view, () => session.ring?.tail(8) ?? "", stallAfterMs);
      session.process = proc;
      if (subscription) {
        activeSubscriptions++;
        session.deadline = setTimeout(() => stopAtLimit(session), limits.maxDurationMs);
      }
      sessions.set(view.id, session);
      touch(session);
      proc.onData((data) => onData(session, data));
      proc.onExit((exitCode) => onExit(session, exitCode));
      saveNow();
      return { ok: true, value: { ...view } };
    },

    list: () => [...sessions.values()].map((session) => ({ ...session.view })),

    get(id) {
      const session = sessions.get(id);
      return session && { ...session.view };
    },

    scrollback(id) {
      const session = sessions.get(id);
      return session && scrollbackOf(session);
    },

    write(id, data) {
      const found = live(id);
      if (!found.ok) return found;
      if (!reserve(found.value.session, data)) return fail("subscription turn limit reached");
      found.value.process.write(data);
      setStatus(found.value.session, "running");
      touch(found.value.session);
      return done;
    },

    resize(id, cols, rows) {
      const found = live(id);
      if (!found.ok) return found;
      const { session, process } = found.value;
      if (session.view.cols === cols && session.view.rows === rows) return done;
      session.view.cols = cols;
      session.view.rows = rows;
      process.resize(cols, rows);
      saveSoon();
      return done;
    },

    queuePrompt(id, raw) {
      const found = live(id);
      if (!found.ok) return found;
      const { session } = found.value;
      const text = promptText(raw);
      if (!text) return fail("the prompt is empty");
      const { status } = session.view;
      const ready = status === "idle" || (status === "waiting_input" && !session.question);
      if (session.queue.length >= MAX_QUEUED_PROMPTS) return fail("the prompt queue is full");
      if (!reserve(session, text, 1)) return fail("subscription turn limit reached");
      if (ready && session.queue.length === 0) {
        submit(session, text);
        return { ok: true, value: { sent: true } };
      }
      session.queue.push(text);
      session.view.queuedPrompts = session.queue.length;
      return { ok: true, value: { sent: false } };
    },

    interrupt(id, { flush = true } = {}) {
      const found = live(id);
      if (!found.ok) return found;
      const { session, process } = found.value;
      if (process.interrupt) process.interrupt();
      else process.write("\u0003");
      setStatus(session, "running");
      touch(session);
      if (flush) flushPrompt(session);
      return done;
    },

    subscribe(id, listener, { sinceSeq = 0 } = {}) {
      const session = sessions.get(id);
      if (!session) return fail("no such session");
      const { view, seq, recent, listeners } = session;
      view.unreadCount = 0;
      listeners.add(listener);
      const first = recent[0]?.seq ?? seq + 1;
      if (sinceSeq > 0 && sinceSeq <= seq && first <= sinceSeq + 1) {
        for (const item of recent) {
          if (item.seq > sinceSeq) {
            send(listeners, listener, { kind: "output", sessionId: id, ...item });
          }
        }
        send(listeners, listener, { kind: "status", sessionId: id, status: view.status });
      } else {
        const data = scrollbackOf(session);
        send(listeners, listener, { kind: "snapshot", session: { ...view }, seq, data });
      }
      if (view.status === "exited" && view.exitCode !== undefined) {
        send(listeners, listener, { kind: "exit", sessionId: id, exitCode: view.exitCode });
      }
      saveSoon();
      return { ok: true, value: () => void listeners.delete(listener) };
    },

    connect(listener, origin) {
      const attached = new Map<string, () => void>();
      const detach = (id: string) => {
        attached.get(id)?.();
        attached.delete(id);
      };
      const apply = (frame: PtyClientFrame): DaemonResult<unknown> => {
        // Remote pairing uses the same protocol. Only a trusted local transport can opt in.
        if (
          origin !== "owner" &&
          (frame.kind === "input" || frame.kind === "queue_prompt" || frame.kind === "interrupt") &&
          sessions.get(frame.sessionId)?.view.trustTier === "local_isolated_subscription"
        ) {
          return fail("local subscription sessions require owner input");
        }
        switch (frame.kind) {
          case "ping":
            listener({ kind: "pong" });
            return done;
          case "input":
            return manager.write(frame.sessionId, frame.data);
          case "resize":
            return manager.resize(frame.sessionId, frame.cols, frame.rows);
          case "queue_prompt":
            return manager.queuePrompt(frame.sessionId, frame.prompt);
          case "interrupt":
            return manager.interrupt(frame.sessionId);
          case "detach":
            detach(frame.sessionId);
            return done;
          case "attach": {
            detach(frame.sessionId);
            const result = manager.subscribe(
              frame.sessionId,
              // Its own function, so two connections that share a listener stay apart.
              (event) => listener(event),
              frame.sinceSeq === undefined ? {} : { sinceSeq: frame.sinceSeq },
            );
            if (result.ok) attached.set(frame.sessionId, result.value);
            return result;
          }
        }
      };
      return {
        handle(raw) {
          const frame = parsePtyClientFrame(raw);
          if (!frame) return listener({ kind: "error", message: "invalid frame" });
          const result = apply(frame);
          if (result.ok) return;
          const sessionId = "sessionId" in frame ? { sessionId: frame.sessionId } : {};
          listener({ kind: "error", ...sessionId, message: result.error });
        },
        close() {
          for (const id of [...attached.keys()]) detach(id);
        },
      };
    },

    onSettled(listener) {
      settledListeners.add(listener);
      return () => void settledListeners.delete(listener);
    },

    terminate,

    async remove(id) {
      const ended = await terminate(id);
      if (!ended.ok) return ended;
      sessions.delete(id);
      rmSync(logPath(id), { force: true });
      saveNow();
      return done;
    },

    async close() {
      closed = true;
      await Promise.all([...sessions.keys()].map(terminate));
      saveNow();
    },
  };

  return manager;
}
