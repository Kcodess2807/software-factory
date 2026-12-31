/** Local owner terminals only. No provider token is read or transported by the daemon. */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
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
  if (!existsSync(dot) || lstatSync(dot).isDirectory()) return;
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
  return { dir, common: checkSandboxRoot(common) };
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
    read: git ? [git.common] : [],
    write: [cwd, scratch, ...(git ? [git.dir] : [])],
    command: [program, ...args],
    env: {
      HOME: scratch,
      TMPDIR: scratch,
      TMP: scratch,
      TEMP: scratch,
      PATH: BIN.join(":"),
      LANG: "en_US.UTF-8",
      TERM: "xterm-256color",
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

function seatbelt(policy: Access) {
  // Parameters, never Scheme interpolation, even for paths containing quotes or parentheses.
  const params: string[] = [];
  function path(value: string) {
    const key = `PATH_${params.length}`;
    params.push("-D", `${key}=${value}`);
    return `(param "${key}")`;
  }
  const subpaths = (paths: string[]) => paths.map((value) => `(subpath ${path(value)})`).join(" ");
  if (policy.auth) symlinkSync(policy.auth.source, policy.auth.target);
  const profile = `(version 1)
    (deny default)
    (import "system.sb")
    (allow process-exec process-fork sysctl-read)
    (allow file-read*
      (subpath "/bin") (subpath "/usr") (subpath "/sbin") (subpath "/dev")
      (subpath "/Library/Developer") (subpath "/opt/homebrew")
      (literal "/private/var/select/sh") (subpath "/private/etc/ssl")
      ${subpaths([...policy.read, ...policy.write])}
      ${policy.auth ? `(literal ${path(policy.auth.source)})` : ""})
    (allow file-write* (literal "/dev/null") (literal "/dev/tty") ${subpaths(policy.write)})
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
  return [SEATBELT, ...params, "-p", profile, "--", ...policy.command];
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
  if (policy.auth) args.push("--ro-bind", policy.auth.source, policy.auth.target);
  return [...args, "--remount-ro", "/", "--chdir", policy.cwd, "--", ...policy.command];
}

export function spawnOsSandboxBackend(): PtySpawner {
  const backend = spawnSubprocessBackend();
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
        const command = mac ? seatbelt(policy) : bubblewrap(policy);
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
