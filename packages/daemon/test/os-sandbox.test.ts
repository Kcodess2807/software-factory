import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { PtyServerFrame } from "@agentrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createPtyManager, type PtyManager, type PtyManagerOptions } from "../src/index.ts";
import { fakeSpawner, git, initRepo, tempDirs, until } from "./support.ts";

const temps = tempDirs();
const managers: PtyManager[] = [];
afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.close()));
  temps.clean();
});

function setup(options: Partial<PtyManagerOptions> = {}) {
  const repoRoot = temps.make();
  const stateDir = temps.make();
  const manager = createPtyManager({ stateDir, ...options });
  managers.push(manager);
  const input = {
    mode: "sandbox" as const,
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
    it("allows only the linked worktree's own Git metadata", async () => {
      const { run, output, repoRoot } = setup();
      initRepo(repoRoot);
      const worktree = join(temps.make(), "topic");
      git(repoRoot, "worktree", "add", "-q", "-b", "topic", worktree);
      const metadata = join(repoRoot, ".git/worktrees/topic");
      const log = await output(
        run(
          'echo yes > "$1/ok" && echo done; echo no > "$2/forbidden"',
          [metadata, join(repoRoot, ".git")],
          worktree,
        ),
      );
      expect(log).toContain("done");
      expect(existsSync(join(metadata, "ok"))).toBe(true);
      expect(existsSync(join(repoRoot, ".git/forbidden"))).toBe(false);
      writeFileSync(join(worktree, ".git"), `gitdir: ${temps.make()}\n`);
      expect(() => run("true", [], worktree)).toThrow("worktree metadata");
    });
    it("kills an active runaway and reuses its slot only after exit", async () => {
      const { run, output, manager, input } = setup({
        subscriptionLimits: { maxDurationMs: 1200, maxConcurrent: 1 },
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
    });
  });
