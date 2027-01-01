/**
 * How a session's process is started. The manager only needs `PtySpawner`, so tests pass a fake
 * and an app can pass one built on a native PTY module.
 *
 * The built-in spawner has no native dependency: it runs the command under `script(1)`, which
 * allocates a real terminal, and falls back to plain pipes where `script` is missing.
 */
import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { constants } from "node:os";
import { basename } from "node:path";
import { StringDecoder } from "node:string_decoder";

import type { DaemonTrustTier } from "@agentrail/contracts";

export type PtySpawnOptions = {
  /** Trusted checkout root for validating linked worktree metadata. */
  repoRoot?: string;
  /** Program and arguments. Never passed through a shell. */
  command: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  cols: number;
  rows: number;
};

export interface PtyProcess {
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: NodeJS.Signals): void;
  onData(listener: (data: string) => void): void;
  /** Called once. A command ended by a signal reports 128 plus its number, or BSD script's own code. */
  onExit(listener: (exitCode: number) => void): void;
  /** Stops the foreground command. Without it the manager types Ctrl-C. */
  interrupt?(): void;
}

export interface PtySpawner {
  /** Authority comes from the installed backend, never from a session request. */
  readonly trustTier?: DaemonTrustTier;
  /** Throws when the process can't be started. */
  spawn(options: PtySpawnOptions): PtyProcess;
}

const SCRIPT = "/usr/bin/script";

function shellQuote(arg: string): string {
  return `'${arg.replaceAll("'", `'\\''`)}'`;
}

/** Sets the size from inside the new terminal, then becomes the command. */
const SIZED = 'stty cols "$1" rows "$2" 2>/dev/null; shift 2; exec "$@"';

/** The `script(1)` command line for this platform, or undefined to use pipes. */
export function scriptCommand(
  options: Pick<PtySpawnOptions, "command" | "cols" | "rows">,
  platform: NodeJS.Platform = process.platform,
): string[] | undefined {
  const inner = [
    "/bin/sh",
    "-c",
    SIZED,
    "sh",
    String(options.cols),
    String(options.rows),
    ...options.command,
  ];
  if (platform === "linux") {
    // Without `exec`, the shell that script starts stays in the foreground and dies on Ctrl-C.
    return [SCRIPT, "-qefc", `exec ${inner.map(shellQuote).join(" ")}`, "/dev/null"];
  }
  if (platform === "darwin") {
    // BSD script refuses a socket as stdin, and Node's stdio pipes are sockets. `cat` turns ours
    // into a pipe. `exec` keeps script as the process we hold, so its exit code is the command's.
    const bridge = `exec 3<&0; exec ${SCRIPT} -q /dev/null "$@" < <(exec cat <&3 2>/dev/null) 3<&-`;
    return ["/bin/bash", "-c", bridge, "bash", ...inner];
  }
  return undefined;
}

/** A process's terminal as `ps` names it: "pts/3" on Linux, "ttys003" on macOS, "?" for none. */
const TERMINAL = /^(?:pts\/|tty)\w+$/;

type Row = { pid: number; ppid: number; tty: string; pgid: number; foreground: number };

/** `root` and every process below it, root first. */
function processTree(root: number, done: (rows: Row[]) => void): void {
  execFile("ps", ["-axo", "pid=,ppid=,tty=,pgid=,tpgid="], { timeout: 5_000 }, (_error, stdout) => {
    const rows = String(stdout ?? "")
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter((cells) => cells.length >= 3)
      .map(
        (cells): Row => ({
          pid: Number(cells[0]),
          ppid: Number(cells[1]),
          tty: cells[2] ?? "",
          pgid: Number(cells[3]),
          foreground: Number(cells[4]),
        }),
      );
    const tree = rows.filter((row) => row.pid === root);
    const children = new Map<number, Row[]>();
    for (const row of rows) {
      const siblings = children.get(row.ppid);
      if (siblings) siblings.push(row);
      else children.set(row.ppid, [row]);
    }
    for (let i = 0; i < tree.length; i++) {
      const row = tree[i];
      if (row) tree.push(...(children.get(row.pid) ?? []));
    }
    done(tree);
  });
}

function signalAll(pids: readonly number[], signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

export function spawnSubprocessBackend(
  settings: {
    /** The session command before any sandbox wrapper was added. */
    sessionCommand?: readonly string[];
    /** Kill the wrapper group as well as the PTY process tree on forced shutdown. */
    isolated?: boolean;
    /** Hold exit notification until the isolation backend has reaped detached children. */
    beforeExit?: (done: () => void) => void;
    /** Default true. False uses pipes: no echo, no window size, no line editing. */ pty?: boolean;
  } = {},
): PtySpawner {
  return {
    spawn(options) {
      const wrapped =
        settings.pty !== false && existsSync(SCRIPT) ? scriptCommand(options) : undefined;
      const [file, ...args] = wrapped ?? options.command;
      if (!file) throw new Error("the command is empty");
      const child: ChildProcessWithoutNullStreams = spawn(file, args, {
        cwd: options.cwd,
        env: { ...options.env },
        // Its own process group, so signals reach children of the command too.
        detached: process.platform !== "win32",
        windowsHide: true,
      });
      let exited = false;

      const dataListeners: ((data: string) => void)[] = [];
      const exitListeners: ((exitCode: number) => void)[] = [];
      const emit = (data: string) => {
        if (data) for (const listener of dataListeners) listener(data);
      };
      for (const stream of [child.stdout, child.stderr]) {
        const decoder = new StringDecoder("utf8");
        stream.on("data", (bytes: Buffer) => emit(decoder.write(bytes)));
        stream.on("end", () => emit(decoder.end()));
        stream.on("error", () => {});
      }
      // Writing to a command that has just exited is not an error worth crashing for.
      child.stdin.on("error", () => {});

      let reported = false;
      const report = (exitCode: number) => {
        if (reported) return;
        reported = true;
        const finish = () => {
          for (const listener of exitListeners) listener(exitCode);
        };
        if (settings.beforeExit) settings.beforeExit(finish);
        else finish();
      };
      child.on("error", (error) => {
        exited = true;
        emit(`${error.message}\r\n`);
        report(127);
      });
      child.on("exit", (code, signal) => {
        exited = true;
        child.stdin.end();
        const exitCode = code ?? 128 + (signal ? constants.signals[signal] : 0);
        child.once("close", () => report(exitCode));
        // A background process can hold the output open long after the command has ended.
        setTimeout(() => report(exitCode), 500).unref();
      });

      const pid = child.pid ?? 0;
      let size: { cols: number; rows: number } | undefined;
      let resizing = false;
      const applySize = () => {
        if (!size || resizing || exited) return;
        const { cols, rows } = size;
        size = undefined;
        resizing = true;
        processTree(pid, (tree) => {
          const tty = tree.find((row) => TERMINAL.test(row.tty))?.tty;
          const finish = () => {
            resizing = false;
            applySize();
          };
          if (!tty || exited) return finish();
          const flag = process.platform === "darwin" ? "-f" : "-F";
          const sized = ["cols", String(cols), "rows", String(rows)];
          execFile("stty", [flag, `/dev/${tty}`, ...sized], { timeout: 5_000 }, finish);
        });
      };

      // Preserve exact FIFO order between writes and interrupts while querying the process tree.
      type PendingOp = { kind: "write"; data: string } | { kind: "interrupt" };
      let busyInterrupt = false;
      const pendingOps: PendingOp[] = [];
      let lastInterrupt: { at: number; targets: Map<number, Row> } | undefined;
      const writeNow = (input: string) => {
        if (exited || !child.stdin.writable) return;
        if (input.includes("\r") || input.includes("\n")) lastInterrupt = undefined;
        child.stdin.write(input);
      };
      const command = settings.sessionCommand ?? options.command;
      const isInteractiveShell =
        /^(?:sh|bash|zsh|dash|ksh|fish|csh|tcsh)$/.test(basename(command[0] ?? "")) &&
        !command.includes("-c");
      const foreground = (tree: Row[]) => {
        if (!wrapped)
          return tree.filter((row) => row.pgid === pid && (!isInteractiveShell || row.pid !== pid));
        const leader = tree.find((row) => TERMINAL.test(row.tty));
        return tree.filter(
          (row) =>
            row.tty === leader?.tty &&
            row.pgid === row.foreground &&
            (!isInteractiveShell || row.pid !== leader.pid),
        );
      };
      const drainOps = () => {
        while (pendingOps.length > 0 && !exited) {
          const op = pendingOps.shift();
          if (!op) break;
          if (op.kind === "write") {
            writeNow(op.data);
          } else {
            runInterrupt();
            return;
          }
        }
        busyInterrupt = false;
      };
      const runInterrupt = () => {
        busyInterrupt = true;
        processTree(pid, (tree) => {
          if (exited) {
            busyInterrupt = false;
            pendingOps.length = 0;
            return;
          }
          const current = foreground(tree);
          const now = Date.now();
          const prior =
            lastInterrupt && now - lastInterrupt.at <= 3_000 ? lastInterrupt : undefined;
          const remaining = prior
            ? current.filter((row) => {
                const target = prior.targets.get(row.pid);
                return target?.pgid === row.pgid && target.tty === row.tty;
              })
            : [];
          if (wrapped) child.stdin.write("\x03");
          else signalAll([-pid], "SIGINT");
          if (remaining.length > 0) {
            lastInterrupt = undefined;
            signalAll(remaining.map((row) => row.pid).reverse(), "SIGTERM");
          } else {
            lastInterrupt = current.length
              ? { at: now, targets: new Map(current.map((row) => [row.pid, row])) }
              : undefined;
          }
          drainOps();
        });
      };
      return {
        pid,
        write(data) {
          if (exited || !child.stdin.writable) return;
          // A terminal turns Enter's carriage return into a newline; a pipe doesn't.
          const input = wrapped ? data : data.replaceAll("\r", "\n");
          if (busyInterrupt) pendingOps.push({ kind: "write", data: input });
          else writeNow(input);
        },
        resize(cols, rows) {
          if (!wrapped) return;
          size = { cols, rows };
          applySize();
        },
        kill(signal = "SIGTERM") {
          if (exited || !pid) return;
          if (process.platform === "win32") {
            child.kill(signal);
            return;
          }
          processTree(pid, (tree) => {
            if (exited) return;
            // script(1) dies first if signalled, and would leave behind a command that takes its
            // time or ignores the signal. It exits by itself once the command does.
            const cmdRows = wrapped ? tree.filter((row) => TERMINAL.test(row.tty)) : tree;
            const rows = signal === "SIGKILL" || cmdRows.length === 0 ? tree : cmdRows;
            signalAll(rows.length > 0 ? rows.map((row) => row.pid).reverse() : [pid], signal);
            if (settings.isolated && signal === "SIGKILL") signalAll([-pid], signal);
          });
        },
        onData(listener) {
          dataListeners.push(listener);
        },
        onExit(listener) {
          exitListeners.push(listener);
        },
        interrupt() {
          if (exited || !pid) return;
          if (process.platform === "win32") return void child.stdin.write("\x03");
          if (busyInterrupt) pendingOps.push({ kind: "interrupt" });
          else runInterrupt();
        },
      };
    },
  };
}
