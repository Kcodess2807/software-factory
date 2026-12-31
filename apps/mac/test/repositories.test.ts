import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RepoView } from "../src/bridge.ts";
import { connectionConfig, engineLaunch, soloProject } from "../src/config.ts";
import { recentWorktrees, registerRepository, repositoryRoot } from "../src/repositories.ts";

describe("repository selection", () => {
  let root: string;
  let tree: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "mac-repos-")));
    tree = join(root, ".t3", "worktrees", "example", "linked tree");
    mkdirSync(join(root, ".git"));
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, ".git"), "gitdir: /example/worktrees/tree\n");
  });
  afterEach(() => rmSync(root, { force: true, recursive: true }));

  it("accepts ordinary and hidden linked worktrees and canonicalizes aliases before granting", async () => {
    const alias = join(root, "alias");
    symlinkSync(tree, alias, "dir");
    let known: RepoView[] = [];
    const add = (path: unknown) =>
      registerRepository(path, known, (next) => {
        known = next;
        return true;
      });
    expect(await recentWorktrees(join(root, ".t3/worktrees"))).toEqual([tree]);
    expect(add(root)).toEqual({ ok: true, value: { root, directLocal: false } });
    expect(add(alias)).toEqual({ ok: true, value: { root: tree, directLocal: false } });
    known[1] = { root: tree, directLocal: true };
    expect(add(tree)).toEqual({ ok: true, value: { root: tree, directLocal: true } });
    expect(known).toHaveLength(2);
  });

  it("rejects unreadable paths, non-repos, relative and malformed inputs and failed saves", () => {
    for (const input of [
      null,
      1,
      ".",
      "",
      "  ",
      `${root}\0`,
      join(root, ".t3"),
      join(root, "missing"),
    ])
      expect(repositoryRoot(input).ok).toBe(false);
    expect(registerRepository(root, [], () => false).ok).toBe(false);
  });

  it("rejects arbitrary .git files in pasted paths and recent worktrees", async () => {
    for (const marker of [
      "",
      "not a git link",
      "gitdir:",
      "gitdir: ",
      "gitdir: \n",
      "prefix gitdir: /tmp",
    ]) {
      writeFileSync(join(tree, ".git"), marker);
      expect(repositoryRoot(tree).ok).toBe(false);
    }
    expect(await recentWorktrees(join(root, ".t3/worktrees"))).toEqual([]);
  });

  it("resolves the on-disk case on case-insensitive filesystems", () => {
    const alias = join(root, ".t3/worktrees/example/LINKED TREE");
    if (existsSync(alias)) {
      expect(repositoryRoot(alias)).toEqual({ ok: true, value: tree });
      const repo = { root: tree, directLocal: true };
      expect(registerRepository(alias, [repo], () => false)).toEqual({ ok: true, value: repo });
    } else expect(repositoryRoot(alias).ok).toBe(false);
  });

  it("prioritizes an explicit project and retains existing Solo history when enabling agents", () => {
    const known = [{ root: tree }, { root }];
    expect(soloProject(undefined, known)).toBeUndefined();
    const init = (path: string) => {
      mkdirSync(join(path, ".factory"));
      writeFileSync(join(path, ".factory/factory.yaml"), "");
    };
    init(root);
    expect(soloProject(tree, known)).toBeUndefined();
    init(tree);
    expect(soloProject(undefined, known)).toBe(tree);
    expect(soloProject(root, known)).toBe(root);
    const config = connectionConfig([], join(root, "state"));
    const launch = engineLaunch(config, false, root, tree);
    expect(launch?.cwd).toBe(tree);
    expect(launch?.args.slice(0, 3)).toEqual(["--agents", "--local", "--state-dir"]);
    expect(launch.args.at(-1)).toBe(join(root, "state"));
    const explicit = connectionConfig(["--state-dir", root], root);
    expect(engineLaunch(explicit, false, root, tree)?.args.at(-1)).toBe(root);
    expect(engineLaunch(explicit, false, tree, undefined)).toEqual({
      args: ["--state-dir", root],
      cwd: tree,
    });
    expect(engineLaunch(config, false, root, undefined).args).toEqual([
      "--state-dir",
      join(root, "state"),
    ]);
  });

  it("leaves demo, team and attached connections out of local agent startup", () => {
    const launch = (...args: string[]) => {
      const config = connectionConfig(args, root);
      return engineLaunch(config, config.demo, root, tree);
    };
    expect(launch("--demo")?.args).toEqual(["--demo"]);
    expect(launch("--mode", "coordinator")?.args).toEqual([
      "--state-dir",
      root,
      "--agents",
      "--serve-workers",
    ]);
    for (const args of [
      ["--replica"],
      ["--coordinator-url", "https://example.com"],
      ["--hosted-url", "https://example.com"],
    ]) {
      expect(launch(...args)?.attachUrl).toBeTruthy();
      expect(launch(...args)?.args).toEqual([]);
    }
  });
});
