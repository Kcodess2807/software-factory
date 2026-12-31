import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DaemonResult } from "../src/pty-manager.ts";
import { hooksDigest, parseWorktreeConfig } from "../src/worktree-config.ts";
import { createWorktreeManager, parseGitStatus, worktreeSlug } from "../src/worktree-manager.ts";
import { git, initRepo, tempDirs } from "./support.ts";

const temps = tempDirs();
afterEach(() => temps.clean());

function value<T>(result: DaemonResult<T>): T {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function setup(config?: string) {
  const root = temps.make();
  const repo = join(root, "repo");
  mkdirSync(repo);
  initRepo(repo, { ".gitignore": "node_modules/\n.env*\n" });
  if (config !== undefined) {
    mkdirSync(join(repo, ".factory"));
    writeFileSync(join(repo, ".factory", "worktree.yaml"), config);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "config");
  }
  const base = join(root, "worktrees");
  return { root, repo, base, manager: createWorktreeManager({ worktreeBaseDir: base }) };
}

describe("worktree.yaml", () => {
  it("reads the YAML people write for it, and JSON", () => {
    const yaml = [
      "# Setup for every worktree",
      "---",
      "postCreate:",
      "  - bun install --frozen-lockfile  # fast with the cache",
      `  - "echo \\"a: b\\" # kept"`,
      "  - 'echo it''s'",
      "  - echo a#b",
      "envCopy: [.env, 'apps/web/.env, local']",
      "sharedCaches:",
      "  - node_modules",
      "  - path: .cache",
      "    strategy: symlink",
      "preRemove:",
      "- docker compose down",
      "",
    ].join("\r\n");
    const expected = {
      postCreate: ["bun install --frozen-lockfile", 'echo "a: b" # kept', "echo it's", "echo a#b"],
      envCopy: [".env", "apps/web/.env, local"],
      sharedCaches: [{ path: "node_modules" }, { path: ".cache", strategy: "symlink" }],
      preRemove: ["docker compose down"],
    };
    expect(parseWorktreeConfig(yaml)).toEqual({ ok: true, value: expected });
    expect(parseWorktreeConfig(JSON.stringify(expected))).toEqual({ ok: true, value: expected });
    expect(parseWorktreeConfig("")).toEqual({ ok: true, value: {} });
  });

  it("refuses unsafe paths, unknown keys and YAML it doesn't support", () => {
    const bad = [
      "envCopy: [../secrets]",
      "envCopy: [/etc/passwd]",
      "envCopy: [a/../../b]",
      "envCopy: [.git/hooks/pre-commit]",
      "sharedCaches: [../x]",
      "sharedCaches:\n  - path: x\n    strategy: hardlink",
      "sharedCaches:\n  - path: x\n    mode: cow",
      "postcreate: [x]",
      "postCreate: echo hi",
      "postCreate:\n  - |\n    echo hi",
      "postCreate:\n  - *anchor",
      'postCreate:\n  - "open',
      "postCreate:\n  - echo: hi",
      'postCreate: ["a" b]',
      "  - orphan",
      "postCreate: [a]\npostCreate: [b]",
      "{ not json",
      '{"postCreate":"x"}',
    ];
    for (const text of bad) expect([text, parseWorktreeConfig(text).ok]).toEqual([text, false]);
  });

  it("gives the hooks a digest that changes only with the commands", () => {
    const digest = hooksDigest({ postCreate: ["a"], envCopy: [".env"] });
    expect(digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(hooksDigest({ postCreate: ["a"] })).toBe(digest);
    expect(hooksDigest({ preRemove: ["a"] })).not.toBe(digest);
    expect(hooksDigest({ envCopy: [".env"] })).toBeUndefined();
  });
});

describe("worktree manager", () => {
  it("creates an isolated branch with caches and local files, and lists it", async () => {
    const { repo, base, manager } = setup(
      "sharedCaches: [node_modules, missing]\nenvCopy: [.env, .env.absent]\n",
    );
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "1\n");
    writeFileSync(join(repo, ".env"), "TOKEN=test-token\n");

    const request = { repoRoot: repo, branch: "fix/login", taskTitle: "Fix: Login page!" };
    const created = value(await manager.createWorktree(request));
    expect(created).toMatchObject({
      path: join(base, "fix-login-page"),
      branch: "fix/login",
      head: git(repo, "rev-parse", "HEAD"),
      envCopied: [".env"],
      hooks: [],
      warnings: ["envCopy .env.absent: not found"],
    });
    expect(created.caches.map((cache) => cache.strategyUsed === "skipped")).toEqual([false, true]);
    const copy = join(created.path, "node_modules", "pkg", "index.js");
    writeFileSync(copy, "2\n");
    expect(readFileSync(join(repo, "node_modules", "pkg", "index.js"), "utf8")).toBe("1\n");
    expect(readFileSync(join(created.path, ".env"), "utf8")).toContain("test-token");

    // The same title again gets its own directory; the same branch is refused.
    const second = value(
      await manager.createWorktree({ ...request, branch: "fix/login-2", copyCaches: false }),
    );
    expect(second.path).toBe(join(base, "fix-login-page-2"));
    expect(existsSync(join(second.path, "node_modules"))).toBe(false);
    expect(await manager.createWorktree(request)).toEqual({
      ok: false,
      error: "branch fix/login already exists",
    });

    writeFileSync(join(second.path, "new.txt"), "x");
    const listed = value(await manager.listWorktrees(repo)).worktrees;
    expect(listed.map(({ path, branch, main, dirty }) => [path, branch, main, dirty])).toEqual([
      [repo, "main", true, false],
      [created.path, "fix/login", false, false],
      [second.path, "fix/login-2", false, true],
    ]);
  });

  it("refuses requests that aren't valid or don't name a repository", async () => {
    const { root, repo, manager } = setup();
    mkdirSync(join(repo, "sub"));
    const cases: [unknown, string][] = [
      [{ repoRoot: repo, branch: "--force" }, "invalid worktree request"],
      [{ repoRoot: "relative", branch: "x" }, "invalid worktree request"],
      [{ repoRoot: repo, branch: "x", extra: 1 }, "invalid worktree request"],
      [{ repoRoot: root, branch: "x" }, "repoRoot is not the root of a Git checkout"],
      [{ repoRoot: join(repo, "sub"), branch: "x" }, "repoRoot is not the root of a Git checkout"],
      [{ repoRoot: repo, branch: "x", baseRef: "nope" }, "no such base: nope"],
    ];
    for (const [request, error] of cases) {
      expect(await manager.createWorktree(request)).toEqual({ ok: false, error });
    }
    expect((await manager.listWorktrees(root)).ok).toBe(false);
  });

  it("starts from a base ref and can limit the checkout", async () => {
    const { repo, manager } = setup();
    for (const path of ["src", "docs"]) {
      mkdirSync(join(repo, path));
      writeFileSync(join(repo, path, "file.txt"), "x");
    }
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "dirs");
    const request = { repoRoot: repo, branch: "narrow", baseRef: "main", sparsePaths: ["src"] };
    const { path } = value(await manager.createWorktree(request));
    expect(existsSync(join(path, "src", "file.txt"))).toBe(true);
    expect(existsSync(join(path, "docs"))).toBe(false);
    expect(value(await manager.getGitStatus(path))).toMatchObject({ branch: "narrow", staged: 0 });
    expect(existsSync(join(repo, "docs", "file.txt"))).toBe(true);
  });

  it("still creates the worktree when origin can't be reached", async () => {
    const { root, repo, manager } = setup();
    git(repo, "remote", "add", "origin", join(root, "gone"));
    const created = value(await manager.createWorktree({ repoRoot: repo, branch: "offline" }));
    expect(created.warnings).toHaveLength(1);
    expect(created.warnings[0]).toContain("could not fetch origin");
  });

  it("creates nothing when envCopy would leave the repository", async () => {
    for (const path of ["../outside", "/etc/hosts"]) {
      const { repo, base, manager } = setup(`envCopy: ["${path}"]\n`);
      const result = await manager.createWorktree({ repoRoot: repo, branch: "x" });
      expect(result).toEqual({
        ok: false,
        error: `.factory/worktree.yaml: envCopy: unsafe path "${path}"`,
      });
      expect(existsSync(base)).toBe(false);
    }
  });

  it("doesn't follow links out of the repository for envCopy", async () => {
    const { root, repo, manager } = setup("envCopy: [.env.link, out/file]\n");
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "secret"), "test-token");
    symlinkSync(join(outside, "secret"), join(repo, ".env.link"));
    // Tracked as a link to a directory outside, with a real directory in the main checkout.
    symlinkSync(outside, join(repo, "out"));
    git(repo, "add", "out");
    git(repo, "commit", "-q", "-m", "link");
    rmSync(join(repo, "out"));
    mkdirSync(join(repo, "out"));
    writeFileSync(join(repo, "out", "file"), "data");

    const created = value(await manager.createWorktree({ repoRoot: repo, branch: "links" }));
    expect(created.envCopied).toEqual([]);
    expect(created.warnings).toEqual([
      "envCopy .env.link: leads outside the repository",
      "envCopy out/file: leads outside the repository",
    ]);
    expect(lstatSync(join(created.path, "out")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(outside, "file"))).toBe(false);
  });

  it("runs hooks only with consent, from the committed file", async () => {
    const { repo, manager } = setup(
      'postCreate:\n  - echo "$FACTORY_REPO_ROOT" > made.txt\n  - exit 3\n  - touch never\n',
    );
    const committed = value(await manager.readConfig(repo));
    // An uncommitted edit doesn't change what runs.
    writeFileSync(join(repo, ".factory", "worktree.yaml"), "postCreate: [touch injected]\n");

    const without = value(await manager.createWorktree({ repoRoot: repo, branch: "a" }));
    expect(without.hooks).toEqual([]);
    expect(without.hooksSkipped).toEqual({
      digest: hooksDigest(committed) as string,
      postCreate: committed.postCreate as string[],
    });
    expect(existsSync(join(without.path, "made.txt"))).toBe(false);

    const stale = { allowHooks: true, hooksDigest: "sha256:other" };
    expect((await manager.createWorktree({ repoRoot: repo, branch: "b" }, stale)).ok).toBe(false);

    const agreed = { allowHooks: true, hooksDigest: hooksDigest(committed) as string };
    const ran = value(await manager.createWorktree({ repoRoot: repo, branch: "b" }, agreed));
    expect(ran.hooks.map((hook) => [hook.ok, hook.exitCode])).toEqual([
      [true, 0],
      [false, 3],
    ]);
    expect(ran.warnings).toEqual(["postCreate failed: exit 3"]);
    expect(readFileSync(join(ran.path, "made.txt"), "utf8")).toBe(`${repo}\n`);
    expect(existsSync(join(ran.path, "never"))).toBe(false);
    expect(existsSync(join(ran.path, "injected"))).toBe(false);
  });

  it("stops a hook that runs too long, with what it started", async () => {
    const { repo, base } = setup("postCreate:\n  - echo started; (sleep 1; touch late) & wait\n");
    const manager = createWorktreeManager({ worktreeBaseDir: base, hookTimeoutMs: 300 });
    const created = value(
      await manager.createWorktree({ repoRoot: repo, branch: "slow" }, { allowHooks: true }),
    );
    expect(created.hooks[0]).toMatchObject({ ok: false, timedOut: true, output: "started\n" });
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(existsSync(join(created.path, "late"))).toBe(false);
  });

  it("doesn't run the repository's own Git hooks without consent", async () => {
    const { repo, manager } = setup();
    mkdirSync(join(repo, "hooks"));
    for (const name of ["post-checkout", "pre-commit"]) {
      writeFileSync(join(repo, "hooks", name), `#!/bin/sh\ntouch ${name}.ran\n`, { mode: 0o755 });
    }
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "hooks");
    git(repo, "config", "core.hooksPath", "hooks");
    const { path } = value(await manager.createWorktree({ repoRoot: repo, branch: "quiet" }));
    writeFileSync(join(path, "a.txt"), "a");
    value(await manager.commitWorktree(path, { message: "quiet", all: true }));
    expect(git(path, "status", "--porcelain")).toBe("");

    writeFileSync(join(path, "b.txt"), "b");
    value(await manager.commitWorktree(path, { message: "hooked", all: true, allowHooks: true }));
    expect(existsSync(join(path, "pre-commit.ran"))).toBe(true);
  });

  it("counts Git state, stages, unstages and commits", async () => {
    const { repo, manager } = setup();
    const { path } = value(await manager.createWorktree({ repoRoot: repo, branch: "work" }));
    git(path, "branch", "--set-upstream-to=main");
    writeFileSync(join(path, "README.md"), "changed\n");
    writeFileSync(join(path, "a.txt"), "a");
    writeFileSync(join(path, "b*.txt"), "b");
    writeFileSync(join(path, "bb.txt"), "b");
    const status = async () => value(await manager.getGitStatus(path));
    expect(await status()).toEqual({
      branch: "work",
      ahead: 0,
      behind: 0,
      staged: 0,
      unstaged: 1,
      untracked: 3,
      conflicted: 0,
    });

    expect(await manager.commitWorktree(path, { message: "x" })).toEqual({
      ok: false,
      error: "nothing is staged",
    });
    // `b*.txt` is a file name here, not a pattern.
    value(await manager.stageFiles(path, ["README.md", "a.txt", "b*.txt"]));
    expect(await status()).toMatchObject({ staged: 3, unstaged: 0, untracked: 1 });
    value(await manager.unstageFiles(path, ["a.txt"]));
    expect(await status()).toMatchObject({ staged: 2, untracked: 2 });
    for (const files of [[], ["../x"], ["/etc/passwd"]]) {
      expect((await manager.stageFiles(path, files)).ok).toBe(false);
    }

    const message = "Change things\n\nWith a body; $(and) `nothing` expanded.";
    const { commit } = value(await manager.commitWorktree(path, { message }));
    expect(git(path, "rev-parse", "HEAD")).toBe(commit);
    expect(git(path, "log", "-1", "--format=%B")).toBe(message);
    expect(await status()).toMatchObject({ ahead: 1, staged: 0, untracked: 2 });
    expect((await manager.commitWorktree(path, { message: "  ", all: true })).ok).toBe(false);
  });

  it("counts conflicts and renames", () => {
    const output = [
      "# branch.oid abc",
      "# branch.head feat/x",
      "# branch.upstream origin/feat/x",
      "# branch.ab +2 -13",
      "1 MM N... 100644 100644 100644 a b both.txt",
      "2 R. N... 100644 100644 100644 a b R100 new.txt\told.txt",
      "u UU N... 100644 100644 100644 100644 a b c clash.txt",
      "? new file.txt",
      "",
    ].join("\n");
    expect(parseGitStatus(output)).toEqual({
      branch: "feat/x",
      ahead: 2,
      behind: 13,
      staged: 2,
      unstaged: 1,
      untracked: 1,
      conflicted: 1,
    });
  });

  it("refuses to remove unsaved work or the main checkout unless forced", async () => {
    const { repo, manager } = setup('preRemove:\n  - touch "$FACTORY_REPO_ROOT/../removed"\n');
    const create = async (branch: string) =>
      value(await manager.createWorktree({ repoRoot: repo, branch })).path;
    expect(await manager.removeWorktree(repo, { force: true })).toEqual({
      ok: false,
      error: "the main checkout can't be removed",
    });

    const dirty = await create("dirty");
    writeFileSync(join(dirty, "notes.txt"), "draft");
    expect(await manager.removeWorktree(dirty)).toEqual({
      ok: false,
      error: "worktree has uncommitted changes",
    });
    expect(existsSync(join(dirty, "notes.txt"))).toBe(true);
    value(await manager.removeWorktree(dirty, { force: true }));
    expect(existsSync(dirty)).toBe(false);
    expect(existsSync(join(repo, "..", "removed"))).toBe(false);

    const detached = await create("detached");
    git(detached, "checkout", "-q", "--detach");
    git(detached, "commit", "-q", "--allow-empty", "-m", "only here");
    expect(await manager.removeWorktree(detached)).toEqual({
      ok: false,
      error: "worktree has commits that are on no branch",
    });

    const clean = await create("clean");
    const removed = value(await manager.removeWorktree(clean, { allowHooks: true }));
    expect(removed.hooks).toHaveLength(1);
    expect(existsSync(join(repo, "..", "removed"))).toBe(true);
    expect(existsSync(clean)).toBe(false);
    expect(git(repo, "branch", "--list", "clean")).toContain("clean");
    expect(await manager.removeWorktree(join(repo, "..")).then((r) => r.ok)).toBe(false);
  });

  it("finds a worktree only in its own repository", async () => {
    const one = setup();
    const two = setup();
    const { path } = value(
      await one.manager.createWorktree({ repoRoot: one.repo, branch: "mine" }),
    );
    expect(await one.manager.findWorktree(one.repo, path)).toEqual({
      path,
      main: false,
      branch: "mine",
    });
    expect(await two.manager.findWorktree(two.repo, path)).toBeUndefined();
    expect(await one.manager.findWorktree(one.repo, join(path, ".."))).toBeUndefined();
    // Registration in the original repo alone is insufficient after a checkout is replaced.
    writeFileSync(join(path, ".git"), `gitdir: ${join(two.repo, ".git")}\n`);
    expect(await one.manager.findWorktree(one.repo, path)).toBeUndefined();
  });

  it("makes short, safe directory names", () => {
    expect(worktreeSlug("Fix: Café ../../ login")).toBe("fix-cafe-login");
    expect(worktreeSlug("日本語")).toBe("worktree");
    expect(worktreeSlug("x".repeat(200))).toHaveLength(60);
  });
});
