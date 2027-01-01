import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { PtyServerFrame } from "@agentrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  createPtyManager,
  createWorktreeManager,
  type PtyManager,
  type PtyManagerOptions,
} from "../src/index.ts";
import { resolveBubblewrapGitReadOnlyPaths } from "../src/os-sandbox.ts";
import { fakeSpawner, git, initRepo, pause, tempDirs, until } from "./support.ts";

const temps = tempDirs();
const managers: PtyManager[] = [];
afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.close()));
  temps.clean();
});

function setup(options: Partial<PtyManagerOptions> = {}) {
  const repoRoot = temps.make();
  const stateDir = temps.make();
  const manager = createPtyManager({ stateDir, enableLocalOsSandbox: true, ...options });
  managers.push(manager);
  const input = {
    mode: "sandbox" as const,
    origin: "owner",
    command: ["/bin/sh"],
    repoRoot,
    worktreePath: repoRoot,
  };
  function run(script: string, args: string[] = [], worktreePath = repoRoot) {
    const result = manager.create({
      ...input,
      command: ["/bin/sh", "-c", script, "test", ...args],
      worktreePath,
    });
    if (!result.ok) throw new Error(result.error);
    expect(result.value.trustTier).toBe("local_isolated_subscription");
    return result.value.id;
  }
  async function output(id: string) {
    await until("sandbox exit", () => manager.get(id)?.status === "exited");
    return manager.scrollback(id) ?? "";
  }
  return { manager, stateDir, input, repoRoot, run, output };
}

describe("subscription admission and caps", () => {
  it("requires operator opt-in and explicit owner provenance", () => {
    const { manager, input } = setup({ enableLocalOsSandbox: false });
    expect(manager.create(input).ok).toBe(false);
    const { origin, ...unmarked } = input;
    expect(setup().manager.create(unmarked).ok).toBe(false);
  });
  it("preserves the SSH adapter environment", () => {
    const fake = fakeSpawner();
    const env = { HOME: "/owner", PATH: "/bin", SSH_AUTH_SOCK: "/agent" };
    const { manager, input } = setup({ env, spawners: { ssh: fake } });
    expect(manager.create({ ...input, mode: "ssh" }).ok).toBe(true);
    expect(fake.last().options.env).toMatchObject(env);
  });
  it("counts extended Enter across frame boundaries", () => {
    const fake = fakeSpawner();
    const { manager, input } = setup({
      spawners: { sandbox: { ...fake, trustTier: "local_isolated_subscription" } },
      subscriptionLimits: { maxTurns: 1 },
    });
    const session = manager.create(input);
    if (!session.ok) throw new Error(session.error);
    const id = session.value.id;
    expect(manager.write(id, "\x1b[1").ok).toBe(true);
    expect(manager.write(id, "3;2u").ok).toBe(true);
    expect(manager.write(id, "\x1b[27;2;13~").ok).toBe(false);
  });
  it("refuses unknown source fields, automation and remote launch before spawning", () => {
    const { manager, input } = setup();
    for (const metadata of [
      { origin: "issue" },
      { origin: "deep-link" },
      { origin: "webhook" },
      { source: "workflow" },
      { untrusted: true },
      { runId: "r_1" },
      { hostId: "vm" },
      { trustTier: "governed" },
      { env: { PATH: "." } },
    ]) {
      expect(manager.create({ ...input, ...metadata })).toMatchObject({
        ok: false,
        error: expect.stringContaining("owner"),
      });
    }
    expect(manager.list()).toEqual([]);
  });
  it("reserves turns at enqueue time and counts multiple submissions per raw write", () => {
    const fake = fakeSpawner();
    const { manager, input } = setup({
      spawners: { sandbox: { ...fake, trustTier: "local_isolated_subscription" } },
      subscriptionLimits: { maxTurns: 3 },
    });
    const launch = manager.create({ ...input, origin: "owner" });
    if (!launch.ok) throw new Error(launch.error);
    const sessionId = launch.value.id;
    const frames: PtyServerFrame[] = [];
    const remote = manager.connect((frame) => frames.push(frame));
    remote.handle({ kind: "input", sessionId, data: "no\r" });
    remote.handle({ kind: "queue_prompt", sessionId, prompt: "no" });
    expect(frames.map((f) => f.kind)).toEqual(["error", "error"]);
    const owner = manager.connect((frame) => frames.push(frame), "owner");
    owner.handle({ kind: "input", sessionId, data: "a\rb\n" });
    expect(manager.queuePrompt(sessionId, "one")).toEqual({ ok: true, value: { sent: false } });
    expect(manager.queuePrompt(sessionId, "two").ok).toBe(false);
    expect(fake.last().written).toEqual(["a\rb\n"]);
    expect(fake.last().signals).toEqual(["SIGKILL"]);
    expect(manager.get(sessionId)).toMatchObject({ queuedPrompts: 0, status: "exited" });
  });
  it("does not pass daemon or caller login variables to a governed or cloud backend", () => {
    for (const trustTier of ["governed", "cloud_microvm"] as const) {
      const fake = fakeSpawner();
      const env = {
        HOME: homedir(),
        CODEX_HOME: join(homedir(), ".codex"),
        CLAUDE_CONFIG_DIR: join(homedir(), ".claude"),
        OPENAI_API_KEY: "test-token-fake",
      };
      const { manager, input } = setup({ env, spawners: { sandbox: { ...fake, trustTier } } });
      expect(manager.create({ ...input, env, origin: "issue" })).toMatchObject({
        ok: true,
        value: { trustTier },
      });
      expect(fake.last().options.env).toEqual({ TERM: "xterm-256color" });
      for (const worktreePath of [homedir(), env.CODEX_HOME, env.CLAUDE_CONFIG_DIR]) {
        expect(manager.create({ ...input, worktreePath }).ok).toBe(false);
      }
      const alias = join(input.repoRoot, "alias");
      symlinkSync(homedir(), alias);
      expect(manager.create({ ...input, worktreePath: alias }).ok).toBe(false);
      expect(fake.processes).toHaveLength(1);
    }
  });
  it("refuses unsafe timing and concurrency budgets", () => {
    for (const value of [0, -1, Infinity, NaN, 1.5, 2 ** 31]) {
      expect(() => setup({ subscriptionLimits: { maxDurationMs: value } })).toThrow(
        "invalid subscription limit",
      );
    }
  });
  it("refuses symlinked .git entries, escaping .gitmodules paths and FIFO .gitmodules for Linux binds", () => {
    const base = temps.make();
    const checkout = join(base, "repo");
    const outside = join(base, "outside");
    mkdirSync(checkout);
    mkdirSync(outside);
    initRepo(checkout);

    // Symlinked nested .git pointing outside the checkout must fail closed.
    const sub = join(checkout, "sub");
    mkdirSync(sub);
    symlinkSync("../..", join(sub, ".git"));
    expect(() => resolveBubblewrapGitReadOnlyPaths(checkout)).toThrow("symlinked .git");
    rmSync(join(sub, ".git"));

    // Symlinked directory referenced by .gitmodules must fail closed.
    symlinkSync("..", join(checkout, "up"));
    writeFileSync(join(checkout, ".gitmodules"), '[submodule "x"]\n\tpath = up/outside\n');
    expect(() => resolveBubblewrapGitReadOnlyPaths(checkout)).toThrow("outside checkout");
    rmSync(join(checkout, "up"));

    // Quoted, comment-suffixed, case-variant and same-line submodule paths are collected cleanly.
    const quotedDir = join(checkout, "libs", "sub dir");
    const commentDir = join(checkout, "comment-sub");
    const inlineDir = join(checkout, "inline-sub");
    mkdirSync(quotedDir, { recursive: true });
    mkdirSync(commentDir, { recursive: true });
    mkdirSync(inlineDir, { recursive: true });
    writeFileSync(
      join(checkout, ".gitmodules"),
      `${[
        '[submodule "q"]',
        '\tpath = "libs/sub dir"',
        '[submodule "c"]',
        "\tPath = comment-sub # trailing comment",
        '[submodule "i"] path = inline-sub',
      ].join("\n")}\n`,
    );
    const collected = resolveBubblewrapGitReadOnlyPaths(checkout);
    const realCheckout = realpathSync(checkout);
    expect(collected).toContain(join(realCheckout, ".git"));
    expect(collected).toContain(join(realCheckout, "libs", "sub dir"));
    expect(collected).toContain(join(realCheckout, "comment-sub"));
    expect(collected).toContain(join(realCheckout, "inline-sub"));

    // A FIFO at .gitmodules must be refused immediately without blocking.
    rmSync(join(checkout, ".gitmodules"));
    execFileSync("/usr/bin/mkfifo", [join(checkout, ".gitmodules")]);
    expect(() => resolveBubblewrapGitReadOnlyPaths(checkout)).toThrow("unsafe .gitmodules");
  });
});

const mac = process.platform === "darwin";
const supported = mac || (process.platform === "linux" && existsSync("/usr/bin/bwrap"));
if (supported)
  describe("real OS sandbox", () => {
    it("limits writes to the checkout and its private temp, denying siblings and links", async () => {
      const { run, output, repoRoot, stateDir, manager } = setup();
      const worktree = join(repoRoot, 'quote " (test)');
      mkdirSync(worktree);
      const sibling = join(repoRoot, "sibling");
      writeFileSync(sibling, "unchanged");
      symlinkSync(sibling, join(worktree, "escape"));
      const id = run(
        `echo yes > inside || exit 1
      echo temp > "$TMPDIR/ok" || exit 2
      echo "temp=$TMPDIR"
      echo no > ../sibling
      echo no > escape
      echo no > "$1"
      cat ../sibling >/dev/null
      echo done`,
        [join("/tmp", `outside-${basename(repoRoot)}`)],
        worktree,
      );
      const log = await output(id);
      expect(log).toContain("done");
      expect(readFileSync(join(worktree, "inside"), "utf8")).toBe("yes\n");
      expect(readFileSync(sibling, "utf8")).toBe("unchanged");
      if (mac) expect(log.match(/Operation not permitted/g)).toHaveLength(4);
      const scratch = /temp=([^\r\n]+)/.exec(log)?.[1];
      expect(scratch).toBeTruthy();
      expect(existsSync(scratch ?? "")).toBe(false);
      await manager.close();
      expect(setup({ stateDir }).manager.get(id)?.trustTier).toBe("local_isolated_subscription");
    });
    it("denies the actual user's sensitive directories without printing any contents", async () => {
      const { run, output } = setup();
      const paths = [
        ".ssh",
        ".aws",
        ".gnupg",
        ".kube",
        ".docker/config.json",
        "Library/Keychains",
        ".codex",
        ".claude",
      ].map((p) => join(homedir(), p));
      const log = await output(
        run('for p do /bin/ls "$p" >/dev/null && echo exposed; done; echo checked', paths),
      );
      expect(log).toContain("checked");
      expect(log).not.toContain("exposed");
      if (mac) {
        for (const path of paths.filter((path) => existsSync(path))) {
          expect(log).toContain(`${path}: Operation not permitted`);
        }
      }
    });
    it("keeps the main checkout Git config, hooks and metadata read-only", async () => {
      const { run, output, repoRoot } = setup();
      initRepo(repoRoot);
      const log = await output(
        run(`git config --local sandbox.probe true && echo wrote
        echo nope > .git/hooks/test && echo wrote
        mv .git .alternate && echo moved
        echo checked`),
      );
      expect(log).toContain("checked");
      expect(log).not.toMatch(/wrote|moved/);
      expect(existsSync(join(repoRoot, ".git/hooks/test"))).toBe(false);
      expect(git(repoRoot, "config", "--local", "--list")).not.toContain("sandbox.probe");
    });
    it("protects nested .git pointers and keeps host status out of submodules", async () => {
      const { run, output, repoRoot } = setup();
      initRepo(repoRoot);
      const subDir = join(repoRoot, "sub");
      mkdirSync(subDir);
      const subGit = join(subDir, ".git");
      writeFileSync(subGit, "gitdir: ../.git/modules/sub\n");
      const log = await output(
        run(`echo bad > sub/.git && echo wrote-sub
        mkdir -p nested && echo bad > nested/.git && echo wrote-nested
        mkdir -p "$TMPDIR/staged/.git" && echo wrote-scratch
        mv sub/.git sub/.git-moved && echo moved-sub
        echo checked`),
      );
      expect(log).toContain("checked");
      expect(log).not.toMatch(/wrote-sub|moved-sub/);
      expect(readFileSync(subGit, "utf8")).toBe("gitdir: ../.git/modules/sub\n");
      if (mac) {
        // Seatbelt blocks creating new .git entries via path regex; unprivileged Linux bwrap
        // can only ro-bind existing .git paths, so host-side --ignore-submodules=dirty below
        // is the defense against newly created nested directories on Linux.
        expect(log).not.toMatch(/wrote-nested|wrote-scratch/);
        expect(existsSync(join(repoRoot, "nested/.git"))).toBe(false);
      }

      // Control + regression: a committed submodule with a clean filter fires under
      // --ignore-submodules=none, does not fire under daemon getGitStatus, and staged submodule
      // pointer updates are still reported as staged changes.
      const marker = join(temps.make(), "host-marker");
      const upstreamSub = temps.make();
      initRepo(upstreamSub);
      writeFileSync(join(upstreamSub, "data.txt"), "aaaa\n");
      git(upstreamSub, "add", "data.txt");
      git(upstreamSub, "commit", "-q", "-m", "sub initial");
      git(
        repoRoot,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        upstreamSub,
        "vendor-sub",
      );
      git(repoRoot, "commit", "-q", "-m", "add submodule");

      const subCheckout = join(repoRoot, "vendor-sub");
      git(subCheckout, "config", "filter.probe.clean", `touch "${marker}" && cat`);
      writeFileSync(join(subCheckout, ".gitattributes"), "data.txt filter=probe\n");
      writeFileSync(join(subCheckout, "data.txt"), "bbbb\n");

      // Control proves the filter executes when submodule working trees are inspected.
      git(repoRoot, "status", "--porcelain", "--ignore-submodules=none");
      expect(existsSync(marker)).toBe(true);
      rmSync(marker);

      // Daemon getGitStatus ignores submodule working-tree dirtiness so the filter does not run.
      const worktrees = createWorktreeManager({ worktreeBaseDir: temps.make() });
      const status = await worktrees.getGitStatus(repoRoot);
      expect(status.ok).toBe(true);
      expect(existsSync(marker)).toBe(false);

      // A staged submodule commit change still shows up in getGitStatus.
      writeFileSync(join(upstreamSub, "data.txt"), "cccc\n");
      git(upstreamSub, "add", "data.txt");
      git(upstreamSub, "commit", "-q", "-m", "sub second");
      git(subCheckout, "fetch", "-q", "origin");
      git(subCheckout, "checkout", "-q", "--force", "origin/HEAD");
      git(repoRoot, "add", "vendor-sub");
      const stagedStatus = await worktrees.getGitStatus(repoRoot);
      expect(stagedStatus.ok).toBe(true);
      if (stagedStatus.ok) expect(stagedStatus.value.staged).toBeGreaterThan(0);
    }, 20000);
    it("allows linked Git status and diff but no changes to metadata or pointers", async () => {
      const { run, output, repoRoot } = setup();
      initRepo(repoRoot);
      const worktree = join(temps.make(), "topic");
      git(repoRoot, "worktree", "add", "-q", "-b", "topic", worktree);
      const metadata = join(repoRoot, ".git/worktrees/topic");
      const log = await output(
        run(
          `echo edited >> README.md
        git status --porcelain && git --no-pager diff --no-color && echo readable
        git config --local sandbox.probe true && echo wrote
        for p in .git "$1/commondir" "$1/gitdir" "$1/config.worktree"; do
          echo no > "$p" && echo wrote
        done
        mv .git .alternate && echo moved
        echo checked`,
          [metadata],
          worktree,
        ),
      );
      expect(log).toContain("checked");
      expect(log).not.toMatch(/wrote|moved/);
      expect(log).toContain("readable");
      expect(log).toContain("+edited");
      expect(git(worktree, "status", "--porcelain")).toContain("M README.md");
      writeFileSync(join(worktree, ".git"), `gitdir: ${temps.make()}\n`);
      expect(() => run("true", [], worktree)).toThrow("worktree metadata");
    });
    it("does not allow removing or replacing the checkout root", async () => {
      const { run, output, repoRoot } = setup();
      const log = await output(
        run(
          'cd /; rmdir "$1" && echo removed; mv "$1" "$TMPDIR/replaced" && echo moved; echo checked',
          [repoRoot],
        ),
      );
      expect(log).toContain("checked");
      expect(log).not.toMatch(/removed|moved/);
      expect(lstatSync(repoRoot).isDirectory()).toBe(true);
    });
    if (mac) {
      it("allows Node and terminal raw mode on this session", async () => {
        const { run, output } = setup();
        const log = await output(
          run(`tty && stty raw && stty sane && stty size
        node -e 'process.stdin.setRawMode(true);process.stdin.setRawMode(false);process.kill(process.pid,0);console.log("node-ok")'`),
        );
        expect(log).toMatch(/\/dev\/(?:ttys|pts\/)\d+/);
        expect(log).toContain("24 80");
        expect(log).toContain("node-ok");
      });
      for (const cli of ["codex", "claude"]) {
        const installed = [
          "/opt/homebrew/bin",
          "/usr/local/bin",
          join(homedir(), ".local/bin"),
        ].some((dir) => existsSync(join(dir, cli)));
        (installed ? it : it.skip)(
          `starts the installed ${cli} version command`,
          async () => {
            const { manager, input, output } = setup();
            const session = manager.create({ ...input, command: [cli, "--version"] });
            if (!session.ok) throw new Error(session.error);
            const log = await output(session.value.id);
            expect(log).toMatch(/\d+\.\d+\.\d+/);
            expect(manager.get(session.value.id)?.exitCode).toBe(0);
          },
          20000,
        );
      }
      it("refuses to open another active session's slave tty", async () => {
        const { run, manager, output } = setup();
        const first = run('tty; read answer; echo "peer=$answer"');
        const terminal = () => manager.scrollback(first)?.match(/\/dev\/ttys\d+/)?.[0];
        await until("first terminal", () => !!terminal());
        const log = await output(run('if exec 7<"$1"; then echo exposed; fi', [terminal() ?? ""]));
        expect(log).toContain("Operation not permitted");
        expect(log).not.toContain("exposed");
        expect(manager.write(first, "alive\r").ok).toBe(true);
        expect(await output(first)).toContain("peer=alive");
      }, 20000);
      it("reaps a reparented writer in its own session before releasing the slot", async () => {
        const { run, manager, output, repoRoot } = setup({
          subscriptionLimits: { maxDurationMs: 4000, maxConcurrent: 1 },
        });
        const writer =
          'const fs=require("fs");fs.writeFileSync("pid",String(process.pid));setInterval(()=>fs.appendFileSync("ticks","."),50);setTimeout(()=>process.exit(0),10000)';
        const launcher =
          'require("child_process").spawn(process.execPath,["-e",process.argv[1]],{detached:true,stdio:"ignore"}).unref()';
        const id = run('node -e "$1" "$2"; echo detached; sleep 20', [launcher, writer]);
        await until(
          "orphan writer",
          () =>
            existsSync(join(repoRoot, "ticks")) && !!manager.scrollback(id)?.includes("detached"),
        );
        const pid = Number(readFileSync(join(repoRoot, "pid"), "utf8"));
        await output(id);
        expect(await output(run("echo next"))).toContain("next");
        const ticks = readFileSync(join(repoRoot, "ticks"), "utf8");
        await pause(200);
        expect(readFileSync(join(repoRoot, "ticks"), "utf8")).toBe(ticks);
        expect(() => process.kill(pid, 0)).toThrow();
      }, 20000);
    }
    it("kills an active runaway and reuses its slot only after exit", async () => {
      const { run, output, manager, input } = setup({
        subscriptionLimits: { maxDurationMs: 4000, maxConcurrent: 1 },
      });
      const id = run("trap '' HUP TERM; echo pid=$$; while :; do echo active; sleep 0.1; done");
      expect(manager.create(input)).toMatchObject({
        ok: false,
        error: expect.stringContaining("concurrency"),
      });
      const log = await output(id);
      expect(log).toContain("active");
      const pid = Number(/pid=(\d+)/.exec(log)?.[1]);
      if (mac) expect(() => process.kill(pid, 0)).toThrow();
      expect(await output(run("echo next"))).toContain("next");
    }, 20000);
  });
