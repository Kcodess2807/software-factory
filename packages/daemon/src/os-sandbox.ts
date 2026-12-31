/** Local owner terminals only. No provider token is read or transported by the daemon. */
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { type PtySpawner, type PtySpawnOptions, spawnSubprocessBackend } from "./pty-backend.ts";

const SEATBELT = "/usr/bin/sandbox-exec";
const BWRAP = "/usr/bin/bwrap";
const BIN = ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin"];

function inside(path: string, root: string) {
  return path === root || path.startsWith(`${root}/`);
}

/** Reject checkout grants that would expose an owner credential directory, including aliases. */
export function checkSandboxRoot(root: string): string {
  const cwd = realpathSync(root);
  const home = realpathSync(homedir());
  for (const name of [
    ".ssh",
    ".aws",
    ".kube",
    ".gnupg",
    ".docker",
    ".claude",
    ".codex",
    "Library/Keychains",
  ]) {
    const path = join(home, name);
    const sensitive = existsSync(path) ? realpathSync(path) : path;
    if (cwd === "/" || inside(cwd, sensitive) || inside(sensitive, cwd)) {
      throw new Error("unsafe sandbox checkout");
    }
  }
  return cwd;
}

function pointer(path: string) {
  const stat = lstatSync(path);
  if (stat.isFile() && stat.size <= 8192) return readFileSync(path, "utf8").trimEnd();
  throw new Error("invalid worktree pointer");
}

/** A checkout-controlled .git file alone cannot confer write access to another directory. */
function linkedGit(cwd: string, repoRoot: string | undefined) {
  const dot = join(cwd, ".git");
  const stat = lstatSync(dot, { throwIfNoEntry: false });
  if (!stat || stat.isDirectory()) return;
  const target = /^gitdir: (.+)$/.exec(pointer(dot))?.[1];
  if (!target) throw new Error("invalid worktree metadata");
  const dir = realpathSync(resolve(cwd, target));
  const common = dirname(dirname(dir));
  if (
    basename(common) !== ".git" ||
    basename(dirname(dir)) !== "worktrees" ||
    (repoRoot && common !== join(realpathSync(repoRoot), ".git")) ||
    realpathSync(resolve(dir, pointer(join(dir, "gitdir")))) !== dot
  )
    throw new Error("worktree metadata does not belong to this checkout");
  return checkSandboxRoot(common);
}

type Access = {
  cwd: string;
  read: string[];
  write: string[];
  env: Record<string, string>;
  command: string[];
  cli?: string;
  auth?: { source: string; target: string };
};

function access(options: PtySpawnOptions, cwd: string, scratch: string): Access {
  const home = realpathSync(homedir());
  const git = linkedGit(cwd, options.repoRoot);
  const [program, ...args] = options.command;
  if (!program || program.startsWith("-")) throw new Error("invalid sandbox program");
  const policy: Access = {
    cwd,
    read: git ? [git] : [],
    write: [cwd, scratch],
    command: [program, ...args],
    env: {
      HOME: scratch,
      TMPDIR: scratch,
      TMP: scratch,
      TEMP: scratch,
      PATH: BIN.join(":"),
      LANG: "en_US.UTF-8",
      TERM: "xterm-256color",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  };

  // A repo-local executable named "codex", a shell wrapper or a harness label gets no login.
  const cli = basename(program);
  if (cli !== "claude" && cli !== "codex") return policy;
  const installed = [...BIN, join(home, ".local/bin")]
    .map((dir) => join(dir, cli))
    .find((path) => (program === cli || path === program) && existsSync(path));
  if (!installed) throw new Error("subscription CLI must be installed in a trusted bin directory");
  const binary = realpathSync(installed);
  if (
    inside(binary, cwd) ||
    !["/usr", "/opt/homebrew", join(home, ".local/share", cli)].some((root) => inside(binary, root))
  ) {
    throw new Error("untrusted subscription CLI location");
  }
  policy.cli = cli;
  policy.command = [binary, ...args];
  if (!inside(binary, "/usr") && !inside(binary, "/opt/homebrew")) policy.read.push(binary);
  const config = join(scratch, `.${cli}`);
  mkdirSync(config, { mode: 0o700 });
  policy.env[cli === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"] = config;
  const name = cli === "codex" ? "auth.json" : ".credentials.json";
  const source = join(home, `.${cli}`, name);
  if (existsSync(source)) {
    if (realpathSync(source) !== source || !lstatSync(source).isFile())
      throw new Error("unsafe login file");
    policy.auth = { source, target: join(config, name) };
  }
  return policy;
}

function seatbelt(policy: Access, tag: string) {
  // Parameters, never Scheme interpolation, even for paths containing quotes or parentheses.
  const params: string[] = [];
  function path(value: string) {
    const key = `PATH_${params.length}`;
    params.push("-D", `${key}=${value}`);
    return `(param "${key}")`;
  }
  const subpaths = (paths: string[]) => paths.map((value) => `(subpath ${path(value)})`).join(" ");
  if (policy.auth) symlinkSync(policy.auth.source, policy.auth.target);
  const ancestors = new Set<string>(["/", "/opt", "/private", "/var", "/tmp", "/Library"]);
  for (const root of [
    ...policy.read,
    ...policy.write,
    ...(policy.auth ? [policy.auth.source] : []),
  ]) {
    for (let parent = dirname(root); parent !== "/"; parent = dirname(parent))
      ancestors.add(parent);
  }
  const tty = '(literal (param "PTY"))';
  const profile = `(version 1)
    (deny default)
    (import "system.sb")
    (allow process-exec process-fork sysctl-read)
    (allow signal (target same-sandbox))
    (allow mach-lookup (global-name "${tag}"))
    (deny mach-lookup (global-name "${tag}.control"))
    (allow file-read-metadata ${[...ancestors].map((dir) => `(literal ${path(dir)})`).join(" ")})
    (deny file-read* file-write* file-ioctl (subpath "/dev"))
    ; ttyname enumerates the directory. This literal does not grant access to its entries.
    (allow file-read-data file-read-metadata (literal "/dev"))
    (allow file-read* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random")
      (literal "/dev/urandom") (literal "/dev/tty") (literal "/dev/ptmx") (subpath "/dev/fd") ${tty})
    (allow file-ioctl (literal "/dev/tty") ${tty})
    (allow file-read*
      (subpath "/bin") (subpath "/usr") (subpath "/sbin")
      (subpath "/Library/Developer") (subpath "/opt/homebrew")
      (literal "/private/var/select/sh") (subpath "/private/etc/ssl")
      ${subpaths([...policy.read, ...policy.write])}
      ${policy.auth ? `(literal ${path(policy.auth.source)})` : ""})
    (allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") ${tty} ${subpaths(policy.write)})
    (deny file-write* (subpath ${path(join(policy.cwd, ".git"))}))
    (deny file-write* (regex #"/\\.[Gg][Ii][Tt](/|$)"))
    (deny file-write-unlink ${policy.write.map((dir) => `(literal ${path(dir)})`).join(" ")})
    (deny file-read* file-write* (subpath "/Library/Keychains"))
    (deny network*)
    ${
      policy.cli
        ? `(allow network-outbound (remote tcp "*:443") (literal "/private/var/run/mDNSResponder"))
      (allow mach-lookup (global-name "com.apple.mDNSResponder") (global-name "com.apple.trustd.agent"))
      (allow file-read* (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf") (subpath "/System/Library/Keychains"))`
        : ""
    }
    ${policy.cli === "claude" ? '(allow mach-lookup (global-name "com.apple.securityd"))' : ""}`;
  // script(1) has allocated the slave at this point. No user string is evaluated by the shell.
  const launch = 'pty=$(/usr/bin/tty) || exit 1; exec /usr/bin/sandbox-exec -D "PTY=$pty" "$@"';
  return ["/bin/sh", "-c", launch, "sh", ...params, "-p", profile, "--", ...policy.command];
}

function parseGitmodulesPaths(gitmodulesPath: string): string[] {
  const stat = lstatSync(gitmodulesPath, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isFile() || stat.size > 65_536) {
    throw new Error("unsafe .gitmodules file in checkout");
  }
  let output: string;
  try {
    output = execFileSync(
      "git",
      [
        "config",
        "--no-includes",
        "-f",
        gitmodulesPath,
        "-z",
        "--get-regexp",
        "^submodule\\..*\\.path$",
      ],
      {
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
        env: {
          PATH: BIN.join(":"),
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
        timeout: 5_000,
      },
    );
  } catch (error) {
    if ((error as { status?: number }).status === 1) return [];
    throw new Error("unsafe .gitmodules file in checkout");
  }
  const paths: string[] = [];
  for (const record of output.split("\0")) {
    if (!record) continue;
    const nl = record.indexOf("\n");
    if (nl === -1) continue;
    const value = record.slice(nl + 1);
    if (value) paths.push(value);
  }
  return paths;
}

/**
 * Collects existing `.git` paths and uninitialized submodule mount points inside `root`
 * for Linux bubblewrap `--ro-bind`. Rejects symlinks or escaping paths before launch.
 */
export function resolveBubblewrapGitReadOnlyPaths(root: string): string[] {
  const cwd = realpathSync(root);
  const protectedPaths = new Set<string>();
  const top = join(cwd, ".git");
  const topStat = lstatSync(top, { throwIfNoEntry: false });
  if (topStat) {
    if (topStat.isSymbolicLink()) throw new Error("unsafe symlinked .git entry in checkout");
    protectedPaths.add(top);
  }

  const stack = [cwd];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) continue;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const name = String(entry.name);
      const full = join(dir, name);
      if (/^\.git$/i.test(name)) {
        if (entry.isSymbolicLink()) throw new Error("unsafe symlinked .git entry in checkout");
        if (realpathSync(full) !== full || !inside(full, cwd)) {
          throw new Error("unsafe .git path outside checkout");
        }
        protectedPaths.add(full);
        continue;
      }
      if (entry.isDirectory() && !entry.isSymbolicLink() && name !== "node_modules") {
        stack.push(full);
      }
    }
  }

  for (const raw of parseGitmodulesPaths(join(cwd, ".gitmodules"))) {
    const candidate = resolve(cwd, raw);
    if (!inside(candidate, cwd)) throw new Error("unsafe .gitmodules path outside checkout");
    const stat = lstatSync(candidate, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink()) throw new Error("unsafe symlinked submodule path in checkout");
    const real = realpathSync(candidate);
    if (real !== candidate || !inside(real, cwd)) {
      throw new Error("unsafe .gitmodules path resolves outside checkout");
    }
    if (stat.isDirectory() && !existsSync(join(real, ".git"))) {
      protectedPaths.add(real);
    }
  }
  return [...protectedPaths];
}

function bubblewrap(policy: Access) {
  const args = [BWRAP, "--die-with-parent", "--new-session", "--unshare-all"];
  if (policy.cli) args.push("--share-net");
  // Start from an empty filesystem. Never bind /, /home, /run, or the host's temporary tree.
  for (const path of [
    "/usr",
    "/bin",
    "/sbin",
    "/lib",
    "/lib64",
    "/etc/ssl",
    "/etc/ld.so.cache",
    "/etc/resolv.conf",
    "/etc/hosts",
    "/etc/nsswitch.conf",
    "/etc/passwd",
    "/etc/group",
    ...policy.read,
  ]) {
    if (existsSync(path)) args.push("--ro-bind", path, path);
  }
  args.push("--proc", "/proc", "--dev", "/dev");
  for (const path of policy.write) args.push("--bind", path, path);
  for (const dot of resolveBubblewrapGitReadOnlyPaths(policy.cwd)) {
    args.push("--ro-bind", dot, dot);
  }
  if (policy.auth) args.push("--ro-bind", policy.auth.source, policy.auth.target);
  return [...args, "--remount-ro", "/", "--chdir", policy.cwd, "--", ...policy.command];
}

// A process that calls setsid and is reparented loses both the PTY group and its original
// parent. Its Seatbelt policy is inherited across fork, exec and setsid. Identify that policy
// with a unique pair of unused Mach names, one allowed and one denied. No service is created.
// Node and Bun have no sandbox_check binding. The system Python bridge loads no user modules,
// reads no arguments/environments from other processes, and operates only on this uid.
const MAC_SWEEP = `
import ctypes as c, os, signal, sys, time
check = c.CDLL("/usr/lib/libsandbox.dylib").sandbox_check
check.argtypes = [c.c_int, c.c_char_p, c.c_int]
listpids = c.CDLL("/usr/lib/libproc.dylib").proc_listpids
tag = sys.argv[1].encode()
def belongs(pid):
    # SANDBOX_FILTER_GLOBAL_NAME | SANDBOX_CHECK_NO_REPORT
    def lookup(name):
        return check(pid, b"mach-lookup", 2 | 0x40000000, name)
    return lookup(tag + b".control") == 1 and lookup(tag) == 0 and lookup(tag + b".control") == 1
def owned():
    size = 1024
    while True:
        ids = (c.c_int * size)()
        n = listpids(4, os.getuid(), ids, c.sizeof(ids)) # PROC_UID_ONLY
        if n >= c.sizeof(ids):
            size *= 2
            continue
        if n <= 0 or os.getpid() not in ids:
            raise RuntimeError("cannot enumerate owned processes")
        return ids[:n // c.sizeof(c.c_int)]
if len(sys.argv) == 3:
    sys.exit(0 if belongs(os.getpid()) and os.getpid() in owned() else 1)
if belongs(os.getpid()):
    raise RuntimeError("invalid Seatbelt marker")
empty = 0
while empty < 2:
    found = False
    for pid in owned():
        if pid > 1 and belongs(pid):
            found = True
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
    empty = 0 if found else empty + 1
    time.sleep(0.025)
`;

const python = "/usr/bin/python3";
const sweepOptions = { cwd: "/", env: { PATH: "/usr/bin:/bin" }, timeout: 10000 };
let probed = false;
function macCleanup(tag: string) {
  const args = ["-I", "-S", "-c", MAC_SWEEP, tag];
  if (!probed) {
    // Fail before launch if this OS lacks the bridge or treats the two filters identically.
    const profile = `(version 1)(allow default)(deny mach-lookup (global-name "${tag}.control"))`;
    try {
      execFileSync(SEATBELT, ["-p", profile, "--", python, ...args, "probe"], {
        ...sweepOptions,
        stdio: "ignore",
      });
    } catch {
      throw new Error(
        "macOS sandbox cleanup requires system Python 3 and working Seatbelt process checks",
      );
    }
    probed = true;
  }
  return (done: () => void) => {
    function sweep() {
      execFile(python, args, sweepOptions, (error) => {
        // Never announce exit or recycle the slot on an inconclusive sweep.
        if (error) setTimeout(sweep, 1000);
        else done();
      });
    }
    sweep();
  };
}

export function spawnOsSandboxBackend(): PtySpawner {
  return {
    trustTier: "local_isolated_subscription",
    spawn(options) {
      const mac = process.platform === "darwin";
      if ((!mac && process.platform !== "linux") || !existsSync(mac ? SEATBELT : BWRAP)) {
        throw new Error("OS sandbox unavailable (requires macOS sandbox-exec or Linux bubblewrap)");
      }
      const cwd = checkSandboxRoot(options.cwd);
      const scratch = mkdtempSync(join(realpathSync(tmpdir()), "sf-pty-"));
      const clean = () => {
        try {
          rmSync(scratch, { recursive: true, force: true });
        } catch {
          /* Best effort on exit. */
        }
      };
      try {
        const policy = access(options, cwd, scratch);
        const tag = `org.agentrail.pty.${randomUUID()}`;
        const command = mac ? seatbelt(policy, tag) : bubblewrap(policy);
        const backend = spawnSubprocessBackend({
          sessionCommand: options.command,
          isolated: true,
          ...(mac ? { beforeExit: macCleanup(tag) } : {}),
        });
        const child = backend.spawn({ ...options, cwd, env: policy.env, command });
        child.onExit(clean);
        return child;
      } catch (error) {
        clean();
        throw error;
      }
    },
  };
}
