/**
 * Git worktrees for parallel work: create one per task with the caches and local files it needs,
 * read and change its Git state, and remove it without losing anything.
 *
 * Commands from `.factory/worktree.yaml` are code from the repository. They run only when the
 * caller passes `allowHooks`, and the file is read from the main checkout's HEAD commit, so the
 * branch being worked on can't change them (ADR-0030, condition 5).
 */
import {
  appendFileSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  isBoundedText,
  isRepositoryRelativePath,
  parseWorktreeCreateRequest,
  type ResourcesResponse,
  type WorktreeDiffView,
  type WorktreeDraftPrRequest,
  type WorktreeDraftPrResult,
  type WorktreeGitStatusView,
  type WorktreeHookConfig,
  type WorktreePushRequest,
  type WorktreePushResult,
  type WorktreeResourceView,
} from "@agentrail/contracts";
import {
  materializeSharedCaches,
  parseWorktreePorcelain,
  type SharedCacheEntryResult,
  scanWorktreesAndDisk,
} from "@agentrail/sandbox/shared-caches";
import { type CommandOutcome, runCommand } from "./exec.ts";
import type { DaemonResult } from "./pty-manager.ts";
import { hooksDigest, parseWorktreeConfig, WORKTREE_CONFIG_PATH } from "./worktree-config.ts";

const GIT_TIMEOUT_MS = 60_000;
const FETCH_TIMEOUT_MS = 30_000;
const HOOK_OUTPUT_CHARS = 16 * 1024;

export type WorktreeManagerOptions = {
  /** Where new worktrees go, each as `<worktreeBaseDir>/<slug>`. */
  worktreeBaseDir: string;
  /** Longest one hook command may run. Default 10 minutes. */
  hookTimeoutMs?: number;
  /** Replace the forge process in tests. Git operations always use the granted checkout. */
  runGh?: typeof runCommand;
};

export type HookConsent = {
  /**
   * Run the hooks in `.factory/worktree.yaml`, and let the repository's own Git hooks run.
   * Default false.
   */
  allowHooks?: boolean;
  /** The digest the person agreed to. If the commands have changed since, nothing runs. */
  hooksDigest?: string;
};

export type HookResult = {
  command: string;
  ok: boolean;
  exitCode?: number;
  timedOut: boolean;
  /** The end of what the command printed. */
  output: string;
};

export type WorktreeView = WorktreeResourceView & {
  /** Has uncommitted or untracked files. Absent when Git can't tell. */
  dirty?: boolean;
};

export type CreatedWorktree = {
  path: string;
  branch: string;
  head: string;
  caches: SharedCacheEntryResult[];
  envCopied: string[];
  hooks: HookResult[];
  /** Commands that did not run because `allowHooks` was off, for the person to review. */
  hooksSkipped?: { digest: string; postCreate: string[] };
  /** What went wrong without making the worktree unusable. */
  warnings: string[];
};

export interface WorktreeManager {
  readConfig(repoRoot: string): Promise<DaemonResult<WorktreeHookConfig>>;
  listWorktrees(
    repoRoot: string,
  ): Promise<DaemonResult<Omit<ResourcesResponse, "worktrees"> & { worktrees: WorktreeView[] }>>;
  /** The worktree at `path` if it belongs to this repository, by its real path. */
  findWorktree(
    repoRoot: string,
    path: string,
  ): Promise<{ path: string; main: boolean; branch?: string } | undefined>;
  createWorktree(
    /** A `WorktreeCreateRequest`, validated here. */
    request: unknown,
    options?: HookConsent & { /** Update from `origin` first. Default true. */ fetch?: boolean },
  ): Promise<DaemonResult<CreatedWorktree>>;
  getGitStatus(path: string): Promise<DaemonResult<WorktreeGitStatusView>>;
  diff(path: string, staged: boolean): Promise<DaemonResult<WorktreeDiffView>>;
  push(input: WorktreePushRequest): Promise<DaemonResult<WorktreePushResult>>;
  draftPr(input: WorktreeDraftPrRequest): Promise<DaemonResult<WorktreeDraftPrResult>>;
  stageFiles(path: string, files: readonly string[]): Promise<DaemonResult<null>>;
  unstageFiles(path: string, files: readonly string[]): Promise<DaemonResult<null>>;
  /** Commits what is staged, or everything with `all`. */
  commitWorktree(
    path: string,
    input: { message: string; all?: boolean; signoff?: boolean } & Pick<HookConsent, "allowHooks">,
  ): Promise<DaemonResult<{ commit: string }>>;
  /** Refuses the main checkout, and work that would be lost unless `force` is true. */
  removeWorktree(
    path: string,
    options?: HookConsent & { force?: boolean },
  ): Promise<DaemonResult<{ hooks: HookResult[] }>>;
}

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

/** The caller's environment without the `GIT_*` variables that would point Git elsewhere. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|PREFIX|OBJECT_DIRECTORY)$/.test(key)) {
      env[key] = value;
    }
  }
  return { ...env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
}

function git(
  cwd: string,
  args: readonly string[],
  options: { allowHooks?: boolean; timeoutMs?: number; stdin?: string } = {},
): Promise<CommandOutcome> {
  // A repository can point core.hooksPath at files in its own tree.
  const hooks = options.allowHooks ? [] : ["-c", "core.hooksPath=/dev/null"];
  return runCommand(
    ["git", "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false", ...hooks, ...args],
    {
      cwd,
      env: gitEnv(),
      timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    },
  );
}

/** Whether a worktree has uncommitted or untracked changes without inspecting submodule worktrees. */
async function isWorktreeDirtySafe(path: string): Promise<boolean> {
  const outcome = await git(path, [
    "--no-optional-locks",
    "--git-dir=.git",
    "status",
    "--porcelain",
    "--untracked-files=normal",
    "--ignore-submodules=dirty",
  ]);
  if (!outcome.ok) throw new Error(problem("could not read the status", outcome).error);
  return outcome.stdout.trim() !== "";
}

function problem(what: string, outcome: CommandOutcome): { ok: false; error: string } {
  const detail = outcome.timedOut ? "timed out" : outcome.stderr.trim() || outcome.stdout.trim();
  return fail(`${what}: ${detail.slice(0, 1_000) || `exit ${outcome.code}`}`);
}

function realPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && rel !== path;
}

export function worktreeSlug(text: string): string {
  const slug = text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 60)
    .replace(/^-+|-+$/g, "");
  return slug || "worktree";
}

/** Reads `git status --porcelain=v2 --branch`. */
export function parseGitStatus(output: string): WorktreeGitStatusView {
  const view: WorktreeGitStatusView = {
    branch: "",
    ahead: 0,
    behind: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
  };
  for (const line of output.split("\n")) {
    if (line.startsWith("# branch.head ")) view.branch = line.slice("# branch.head ".length);
    else if (line.startsWith("# branch.ab ")) {
      const counts = /\+(\d+) -(\d+)/.exec(line);
      view.ahead = Number(counts?.[1] ?? 0);
      view.behind = Number(counts?.[2] ?? 0);
    } else if (line.startsWith("1 ") || line.startsWith("2 ")) {
      if (line[2] !== ".") view.staged++;
      if (line[3] !== ".") view.unstaged++;
    } else if (line.startsWith("u ")) view.conflicted++;
    else if (line.startsWith("? ")) view.untracked++;
  }
  return view;
}

export function createWorktreeManager(options: WorktreeManagerOptions): WorktreeManager {
  const baseDir = resolve(options.worktreeBaseDir);
  const hookTimeoutMs = options.hookTimeoutMs ?? 10 * 60_000;

  async function readConfig(repoRoot: string): Promise<DaemonResult<WorktreeHookConfig>> {
    const listed = await git(repoRoot, ["ls-tree", "HEAD", "--", WORKTREE_CONFIG_PATH]);
    // No such file, or no commit yet.
    if (!listed.ok || !listed.stdout.trim()) return { ok: true, value: {} };
    const shown = await git(repoRoot, ["cat-file", "blob", `HEAD:${WORKTREE_CONFIG_PATH}`]);
    if (!shown.ok) return problem(`could not read ${WORKTREE_CONFIG_PATH}`, shown);
    return parseWorktreeConfig(shown.stdout);
  }

  /** Runs commands in order and stops at the first that fails. */
  async function runHooks(
    commands: readonly string[],
    path: string,
    repoRoot: string,
  ): Promise<HookResult[]> {
    const results: HookResult[] = [];
    for (const command of commands) {
      const outcome = await runCommand(["/bin/sh", "-c", command], {
        cwd: path,
        env: { ...gitEnv(), FACTORY_WORKTREE_PATH: path, FACTORY_REPO_ROOT: repoRoot },
        timeoutMs: hookTimeoutMs,
      });
      results.push({
        command,
        ok: outcome.ok,
        ...(outcome.code === undefined ? {} : { exitCode: outcome.code }),
        timedOut: outcome.timedOut,
        output: (outcome.stdout + outcome.stderr).slice(-HOOK_OUTPUT_CHARS),
      });
      if (!outcome.ok) break;
    }
    return results;
  }

  function checkConsent(consent: HookConsent, config: WorktreeHookConfig) {
    if (!consent.allowHooks || consent.hooksDigest === undefined) return undefined;
    if (consent.hooksDigest === hooksDigest(config)) return undefined;
    return fail(`the commands in ${WORKTREE_CONFIG_PATH} have changed; review them again`);
  }

  /** Copies local files such as `.env`. Links must not lead the copy out of either tree. */
  function copyEnv(repoRoot: string, path: string, files: readonly string[]) {
    const copied: string[] = [];
    const warnings: string[] = [];
    for (const file of files) {
      const source = realPath(join(repoRoot, file));
      const target = join(path, file);
      let parent = dirname(target);
      while (!existsSync(parent)) parent = dirname(parent);
      const reason = !source
        ? "not found"
        : !isInside(repoRoot, source) || !isInside(path, realPath(parent) ?? "/")
          ? "leads outside the repository"
          : !statSync(source).isFile()
            ? "not a file"
            : existsSync(target)
              ? "already in the worktree"
              : undefined;
      if (reason || !source) {
        warnings.push(`envCopy ${file}: ${reason}`);
        continue;
      }
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source, target, constants.COPYFILE_EXCL);
      copied.push(file);
    }
    return { copied, warnings };
  }

  function freePath(slug: string): string | undefined {
    for (let i = 1; i <= 100; i++) {
      const path = join(baseDir, i === 1 ? slug : `${slug}-${i}`);
      if (!existsSync(path) || readdirSync(path).length === 0) return path;
    }
    return undefined;
  }

  async function worktreesOf(cwd: string) {
    const listed = await git(cwd, ["worktree", "list", "--porcelain"]);
    if (!listed.ok) return [];
    return parseWorktreePorcelain(listed.stdout).map((entry, index) => ({
      path: realPath(entry.path) ?? resolve(entry.path),
      main: index === 0,
      ...(entry.branch ? { branch: entry.branch } : {}),
    }));
  }

  function checkFiles(files: readonly string[]) {
    const valid = files.length > 0 && files.length <= 10_000;
    return valid && files.every(isRepositoryRelativePath)
      ? undefined
      : fail("files must be paths inside the worktree");
  }

  async function topicBranch(path: string) {
    const ref = await git(path, ["symbolic-ref", "--quiet", "HEAD"]);
    const branch = ref.stdout.trim().replace(/^refs\/heads\//, "");
    if (
      !ref.ok ||
      !ref.stdout.startsWith("refs/heads/") ||
      /^(main|master)$/i.test(branch) ||
      !parseWorktreeCreateRequest({ repoRoot: path, branch })
    )
      return;
    const head = await git(path, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]);
    if (head.ok) return { branch, headSha: head.stdout.trim() };
  }

  const manager: WorktreeManager = {
    readConfig,

    async listWorktrees(repoRoot) {
      const root = realPath(repoRoot);
      if (!root || (await worktreesOf(root)).length === 0) return fail("not a Git repository");
      const config = await readConfig(root);
      const scan = await scanWorktreesAndDisk({
        repoRoot: root,
        sharedCaches: config.ok ? (config.value.sharedCaches ?? []) : [],
      });
      const worktrees = await Promise.all(
        scan.worktrees.map(async (worktree): Promise<WorktreeView> => {
          try {
            return { ...worktree, dirty: await isWorktreeDirtySafe(worktree.path) };
          } catch {
            return worktree;
          }
        }),
      );
      return { ok: true, value: { ...scan, worktrees } };
    },

    async findWorktree(repoRoot, path) {
      const real = realPath(path);
      if (!real) return;
      const entry = (await worktreesOf(repoRoot)).find((worktree) => worktree.path === real);
      if (!entry || real === realPath(repoRoot)) return entry;
      // A stale registration survives replacing a linked checkout with a different repo.
      // Confirm both still use the same Git metadata. Never search the candidate's parents.
      const args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
      const [granted, candidate] = await Promise.all([
        git(repoRoot, args),
        git(real, ["--git-dir=.git", ...args]),
      ]);
      const common = granted.ok && realPath(granted.stdout.trimEnd());
      return common && candidate.ok && common === realPath(candidate.stdout.trimEnd())
        ? entry
        : undefined;
    },

    async createWorktree(raw, consent = {}) {
      const request = parseWorktreeCreateRequest(raw);
      if (!request) return fail("invalid worktree request");
      const { branch } = request;
      const repoRoot = realPath(request.repoRoot);
      const top = repoRoot ? await git(repoRoot, ["rev-parse", "--show-toplevel"]) : undefined;
      if (!repoRoot || !top?.ok || realPath(top.stdout.trim()) !== repoRoot) {
        return fail("repoRoot is not the root of a Git checkout");
      }

      // Everything that can be refused is refused before anything is created.
      const config = await readConfig(repoRoot);
      if (!config.ok) return config;
      const changed = checkConsent(consent, config.value);
      if (changed) return changed;

      const warnings: string[] = [];
      if (consent.fetch !== false) {
        const remotes = await git(repoRoot, ["remote"]);
        if (remotes.stdout.split("\n").includes("origin")) {
          const fetched = await git(repoRoot, ["fetch", "--quiet", "origin"], {
            timeoutMs: FETCH_TIMEOUT_MS,
          });
          if (!fetched.ok) warnings.push(problem("could not fetch origin", fetched).error);
        }
      }

      const baseRef = request.baseRef ?? "HEAD";
      const base = await git(repoRoot, [
        "rev-parse",
        "--verify",
        "--quiet",
        "--end-of-options",
        `${baseRef}^{commit}`,
      ]);
      if (!base.ok) return fail(`no such base: ${baseRef}`);
      const head = base.stdout.trim();
      const ref = `refs/heads/${branch}`;
      if ((await git(repoRoot, ["show-ref", "--verify", "--quiet", ref])).ok) {
        return fail(`branch ${branch} already exists`);
      }
      const path = freePath(worktreeSlug(request.taskTitle ?? branch));
      if (!path) return fail("too many worktrees with this name");
      mkdirSync(baseDir, { recursive: true });

      const { allowHooks = false } = consent;
      const sparse = request.sparsePaths ?? [];
      const add = ["worktree", "add", "--quiet", "--no-track", "-b", branch];
      const added = await git(
        repoRoot,
        [...add, ...(sparse.length > 0 ? ["--no-checkout"] : []), path, head],
        { allowHooks, timeoutMs: 10 * GIT_TIMEOUT_MS },
      );
      if (!added.ok) return problem("could not create the worktree", added);
      const undo = async () => {
        await git(repoRoot, ["worktree", "remove", "--force", path]);
        await git(repoRoot, ["branch", "-D", "--", branch]);
      };

      if (sparse.length > 0) {
        // Anchored, with the characters a pattern would treat specially escaped.
        const patterns = sparse.map((item) => `/${item.replace(/[\\*?[\]]/g, "\\$&")}`);
        const steps = [
          ["sparse-checkout", "set", "--no-cone", ...patterns],
          ["checkout", "--quiet", branch, "--"],
        ];
        for (const step of steps) {
          const outcome = await git(path, step, { allowHooks });
          if (!outcome.ok) {
            await undo();
            return problem("could not limit the checkout", outcome);
          }
        }
      }

      const { sharedCaches = [], envCopy = [], postCreate = [] } = config.value;
      const result: CreatedWorktree = {
        path: realPath(path) ?? path,
        branch,
        head,
        caches: [],
        envCopied: [],
        hooks: [],
        warnings,
      };
      try {
        if (request.copyCaches !== false && sharedCaches.length > 0) {
          result.caches = await materializeSharedCaches({
            sourceRoot: repoRoot,
            targetRoot: result.path,
            caches: sharedCaches,
          });
          const linked = result.caches
            .filter((entry) => entry.strategyUsed === "symlink")
            .map((entry) => entry.path.replaceAll("\\", "/").replace(/^\/+/, ""));
          if (linked.length > 0) {
            const exclude = await git(result.path, ["rev-parse", "--git-path", "info/exclude"]);
            if (exclude.ok) {
              const excludePath = resolve(result.path, exclude.stdout.trim());
              mkdirSync(dirname(excludePath), { recursive: true });
              const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
              const lines = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
              const missing = linked.filter((p) => !lines.has(p) && !lines.has(`/${p}`));
              if (missing.length > 0) {
                const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
                appendFileSync(excludePath, `${prefix}${missing.map((p) => `/${p}`).join("\n")}\n`);
              }
            }
          }
        }
        const env = copyEnv(repoRoot, result.path, envCopy);
        result.envCopied = env.copied;
        warnings.push(...env.warnings);
      } catch (error) {
        await undo();
        return fail(`could not prepare the worktree: ${(error as Error).message}`);
      }

      const digest = hooksDigest(config.value);
      if (postCreate.length > 0 && !allowHooks && digest) {
        result.hooksSkipped = { digest, postCreate };
      } else if (allowHooks) {
        result.hooks = await runHooks(postCreate, result.path, repoRoot);
        const failed = result.hooks.find((hook) => !hook.ok);
        if (failed) warnings.push(`postCreate failed: ${failed.command}`);
      }
      return { ok: true, value: result };
    },

    async getGitStatus(path) {
      const outcome = await git(path, [
        "--no-optional-locks",
        "status",
        "--porcelain=v2",
        "--branch",
        "--untracked-files=all",
        "--ignore-submodules=dirty",
      ]);
      if (!outcome.ok) return problem("could not read the status", outcome);
      return { ok: true, value: parseGitStatus(outcome.stdout) };
    },

    async diff(path, staged) {
      const head = await git(path, ["rev-parse", "--verify", "--quiet", "HEAD"]);
      const headSha = head.ok ? head.stdout.trim() : null;
      const result = await git(path, [
        "--no-optional-locks",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--ignore-submodules=dirty",
        ...(staged ? ["--cached", ...(headSha ? [headSha] : [])] : []),
        "--",
      ]);
      if (!result.ok) return problem("could not read diff", result);
      // exec.ts stops capturing after this many characters (including the last chunk).
      const captureLimit = 16 * 1024 * 1024;
      return {
        ok: true,
        value: {
          path,
          staged,
          headSha,
          unifiedDiff: result.stdout,
          truncated: result.stdout.length >= captureLimit,
        },
      };
    },

    async push({ path, remote = "origin", setUpstream = false }) {
      const topic = await topicBranch(path);
      if (!topic) return fail("push requires a topic branch with a commit");
      if (
        !/^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(remote) ||
        !(await git(path, ["remote", "get-url", "--push", "--", remote])).ok
      )
        return fail("unknown Git remote");
      const ref = `refs/heads/${topic.branch}`;
      const result = await git(path, [
        "-c",
        "push.followTags=false",
        "-c",
        `remote.${remote}.mirror=false`,
        "push",
        "--no-force",
        "--no-recurse-submodules",
        ...(setUpstream ? ["--set-upstream"] : []),
        "--",
        remote,
        `${ref}:${ref}`,
      ]);
      if (!result.ok) return fail("could not push the branch");
      const current = await topicBranch(path);
      if (current?.branch !== topic.branch || current.headSha !== topic.headSha)
        return fail("branch changed during push");
      return { ok: true, value: { path, remote, ...topic } };
    },

    async draftPr({ path, title, body = "", baseRef }) {
      const topic = await topicBranch(path);
      if (!topic) return fail("draft PR requires a topic branch with a commit");
      const [upstream, originRef] = await Promise.all([
        git(path, ["rev-parse", "--verify", "--quiet", "@{u}"]),
        git(path, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${topic.branch}`]),
      ]);
      const pushed =
        (upstream.ok && upstream.stdout.trim() === topic.headSha) ||
        (originRef.ok && originRef.stdout.trim() === topic.headSha);
      if (!pushed) {
        return fail("push the current commit before opening a draft PR");
      }
      const result = await (options.runGh ?? runCommand)(
        [
          "gh",
          "pr",
          "create",
          "--draft",
          "--head",
          topic.branch,
          "--title",
          title,
          "--body-file",
          "-",
          ...(baseRef ? ["--base", baseRef] : []),
        ],
        {
          cwd: path,
          env: { ...gitEnv(), GH_PROMPT_DISABLED: "1" },
          timeoutMs: GIT_TIMEOUT_MS,
          stdin: body,
        },
      );
      const url = result.stdout.trim();
      const number = Number(
        /^https:\/\/[^\s/@]+\/[^\s/]+\/[^\s/]+\/pull\/([1-9]\d*)$/.exec(url)?.[1],
      );
      if (!result.ok || !Number.isSafeInteger(number))
        return fail("could not confirm draft pull request");
      return { ok: true, value: { path, number, url, headSha: topic.headSha } };
    },

    async stageFiles(path, files) {
      const invalid = checkFiles(files);
      if (invalid) return invalid;
      const outcome = await git(path, ["--literal-pathspecs", "add", "--all", "--", ...files]);
      return outcome.ok ? { ok: true, value: null } : problem("could not stage", outcome);
    },

    async unstageFiles(path, files) {
      const invalid = checkFiles(files);
      if (invalid) return invalid;
      const outcome = await git(path, ["--literal-pathspecs", "reset", "--quiet", "--", ...files]);
      return outcome.ok ? { ok: true, value: null } : problem("could not unstage", outcome);
    },

    async commitWorktree(path, { message, all = false, signoff = false, allowHooks = false }) {
      if (!isBoundedText(message, 65_536)) return fail("the commit message is empty or too long");
      if (all) {
        const staged = await git(path, ["add", "--all"]);
        if (!staged.ok) return problem("could not stage", staged);
      }
      if ((await git(path, ["diff", "--cached", "--quiet"])).ok) return fail("nothing is staged");
      const committed = await git(
        path,
        ["commit", "--quiet", ...(signoff ? ["-s"] : []), "--file=-"],
        {
          allowHooks,
          stdin: message,
        },
      );
      if (!committed.ok) return problem("could not commit", committed);
      const head = await git(path, ["rev-parse", "HEAD"]);
      if (!head.ok) return problem("could not read the new commit", head);
      return { ok: true, value: { commit: head.stdout.trim() } };
    },

    async removeWorktree(path, { force = false, ...consent } = {}) {
      const real = realPath(path);
      const worktrees = real ? await worktreesOf(real) : [];
      const target = worktrees.find((worktree) => worktree.path === real);
      const main = worktrees[0];
      if (!target || !main) return fail("not a Git worktree");
      if (target.main) return fail("the main checkout can't be removed");

      if (!force) {
        try {
          if (await isWorktreeDirtySafe(target.path))
            return fail("worktree has uncommitted changes");
        } catch (error) {
          return fail(`could not check for uncommitted changes: ${(error as Error).message}`);
        }
        // Removing a worktree keeps its branch, but a detached HEAD's commits belong to none.
        const all = ["--branches", "--remotes", "--tags"];
        const only = await git(target.path, ["rev-list", "-n", "1", "HEAD", "--not", ...all]);
        if (!only.ok) return problem("could not check for unsaved commits", only);
        if (only.stdout.trim()) return fail("worktree has commits that are on no branch");
      }

      let hooks: HookResult[] = [];
      if (consent.allowHooks) {
        const config = await readConfig(main.path);
        if (!config.ok && !force) return config;
        if (config.ok) {
          const changed = checkConsent(consent, config.value);
          if (changed) return changed;
          hooks = await runHooks(config.value.preRemove ?? [], target.path, main.path);
          const failed = hooks.find((hook) => !hook.ok);
          if (failed && !force) return fail(`preRemove failed: ${failed.command}`);
        }
      }
      // Without --force Git checks again, which covers a file written since the check above.
      const flags = force ? ["--force"] : [];
      const removed = await git(main.path, ["worktree", "remove", ...flags, "--", target.path]);
      if (!removed.ok) return problem("could not remove the worktree", removed);
      return { ok: true, value: { hooks } };
    },
  };
  return manager;
}
