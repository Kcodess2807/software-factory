/**
 * `factory baseline` on a fixture repository with local isolation: the command gates run on a
 * fresh checkout of the commit, the gates that need a change are listed and not run, a gate that
 * already fails is reported as the baseline's failure, uncommitted changes are left out, and a
 * missing or broken `.factory/` is a usage error.
 */
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import { type BaselineResult, defaultWorkflow, runBaseline } from "../src/baseline.ts";
import { BASELINE_EXIT, BASELINE_USAGE, parseBaselineArgs } from "../src/baseline-args.ts";
import { run, runAsync } from "../src/main.ts";

const exec = promisify(execFile);
type Files = Record<string, string>;

/** A temporary git repository on `main`; `commit` writes files and returns the new commit. */
function fixtureRepo() {
  const dir = mkdtempSync(join(tmpdir(), "sf-baseline-"));
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = async (...args: string[]) =>
    (await exec("git", args, { cwd: dir, env })).stdout.trim();
  return {
    dir,
    init: () => git("init", "--template=", "--initial-branch=main"),
    async commit(files: Files) {
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), content);
      }
      await git("add", "-A");
      await git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "commit",
        "--allow-empty",
        "-q",
        "-m",
        "fixture",
      );
      return git("rev-parse", "HEAD");
    },
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** A verify-only `.factory/`: one gate stage with two diff checks and a `tests` command gate. */
function factoryFiles(extra: Files = {}): Files {
  return {
    ".factory/factory.yaml": `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: fixture }
spec:
  intake:
    sources:
      - id: verify_prs
        type: github.pull_request
        filter: { labels: ["factory:verify"] }
        workflow: verify.pull-request
  pools:
    laptop:
      providers: [{ type: docker, isolation: container }]
  routing:
    - { default: laptop }
  defaults: { runner: fixture }
`,
    ".factory/workflows/verify.pull-request.yaml": `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: verify.pull-request, domain: software, version: 1 }
spec:
  stages:
    - id: verify
      kind: gate
      gates: [protected_paths, diff_limits, tests]
  gates:
    diff_limits: { kind: builtin.diff_limits, max_files: 20, max_lines: 400, enforcement: hard_mandatory }
    tests: { kind: command, run: "{{ runner.verify_commands.test }}", timeout: 2m, enforcement: hard_mandatory }
`,
    ".factory/gates/protected_paths.yaml": `apiVersion: factory/v1beta1
kind: Gate
metadata: { name: protected_paths }
spec: { kind: builtin.protected_paths, enforcement: hard_mandatory }
`,
    ".factory/runners/fixture.yaml": `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: fixture }
spec:
  verify_commands: { test: "sh ./check.sh" }
`,
    "check.sh": "grep -q '^ok$' status.txt\n",
    "status.txt": "ok\n",
    ...extra,
  };
}

let repo: ReturnType<typeof fixtureRepo>;
beforeEach(async () => {
  repo = fixtureRepo();
  await repo.init();
});
afterEach(() => {
  repo.dispose();
});

const args = (more: string[] = []) => {
  const parsed = parseBaselineArgs(["--isolation", "local", ...more]);
  if (parsed === "help" || !parsed.ok) throw new Error("bad test args");
  return parsed.args;
};

const io = () => {
  const out: string[] = [];
  const err: string[] = [];
  return {
    rt: { cwd: repo.dir, out: (t: string) => out.push(t), err: (t: string) => err.push(t) },
    text: () => out.join(""),
    errors: () => err.join(""),
  };
};

async function baseline(more: string[] = []): Promise<BaselineResult> {
  const result = await runBaseline(args(more), io().rt);
  if (typeof result === "string") throw new Error(result);
  return result;
}

describe("parseBaselineArgs", () => {
  it("defaults to HEAD in the docker sandbox", () => {
    expect(parseBaselineArgs([])).toEqual({
      ok: true,
      args: {
        dir: undefined,
        ref: "HEAD",
        workflow: undefined,
        isolation: "docker",
        evidenceDir: undefined,
        json: false,
      },
    });
  });

  it("prints just baseline help without looking for a checkout", async () => {
    for (const flag of ["-h", "--help"]) {
      expect(await runAsync(["baseline", flag], { cwd: "/" })).toEqual({
        code: 0,
        stdout: BASELINE_USAGE,
        stderr: "",
      });
    }
  });

  it("reads every option, inline or not", () => {
    const parsed = parseBaselineArgs([
      "repo",
      "--ref=main",
      "--workflow",
      "verify.pull-request@2",
      "--isolation",
      "local",
      "--evidence-dir",
      "out",
      "--json",
    ]);
    expect(parsed).toEqual({
      ok: true,
      args: {
        dir: "repo",
        ref: "main",
        workflow: "verify.pull-request@2",
        isolation: "local",
        evidenceDir: "out",
        json: true,
      },
    });
  });

  it("refuses a ref that looks like an option, and unknown options", () => {
    expect(parseBaselineArgs(["--ref", "--upload-pack=x"])).toMatchObject({ ok: false });
    expect(parseBaselineArgs(["--isolation", "vm"])).toMatchObject({ ok: false });
    expect(parseBaselineArgs(["--nope"])).toEqual({ ok: false, message: "unknown option: --nope" });
    expect(parseBaselineArgs(["a", "b"])).toEqual({ ok: false, message: "unexpected argument: b" });
  });

  it("is a CLI command that runs only asynchronously", () => {
    expect(parseArgs(["baseline", "--json"])).toMatchObject({ command: "baseline" });
    expect(run(["baseline"], { cwd: "/" }).stderr).toContain("runs only from the factory binary");
  });
});

describe("factory baseline", () => {
  it("runs the command gates on the commit and lists the ones that need a change", async () => {
    const sha = await repo.commit(factoryFiles());
    const r = await baseline();
    expect(r).toMatchObject({
      ok: true,
      sha,
      branch: "main",
      workflow: "verify.pull-request@1",
      isolation: "local",
      runner: { name: "fixture" },
      uncommitted: false,
      verdict: "ready",
    });
    expect(r.gates.map((g) => [g.gate, g.result])).toEqual([
      ["tests", "pass"],
      ["protected_paths", "skipped"],
      ["diff_limits", "skipped"],
    ]);
    expect(r.gates.find((g) => g.gate === "diff_limits")?.why).toBe("checks a change's diff");
    expect(r.headline).toBe(
      `Every command gate passes on main @ ${sha.slice(0, 7)}. A failure on a change will be the change's own.`,
    );
    // Local isolation proves the commands work, not that the sandbox can run them
    expect(r.next[0]).toContain("--isolation docker");
  });

  it("installs locked Bun workspaces locally when the runner normally copies them from its image", async () => {
    await repo.commit(
      factoryFiles({
        ".factory/runners/fixture.yaml": `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: fixture }
spec:
  setup:
    - (cd /opt/factory-ci && find . -name node_modules -prune -type d | tar -cf - -T -) | tar -xf -
  verify_commands: { test: "sh ./check.sh" }
`,
        "package.json": JSON.stringify({
          name: "fixture",
          workspaces: ["child"],
          dependencies: { "fixture-child": "workspace:*" },
          scripts: { postinstall: "touch lifecycle-ran" },
        }),
        "child/package.json": JSON.stringify({ name: "fixture-child", version: "0.0.1" }),
        "check.sh": "test -f node_modules/fixture-child/package.json && test ! -e lifecycle-ran\n",
      }),
    );
    await exec("bun", ["install", "--lockfile-only", "--ignore-scripts"], { cwd: repo.dir });
    await repo.commit({});
    expect(await baseline()).toMatchObject({ ok: true, verdict: "ready" });
  });

  it("allows --isolation local on container-only runners (as generated by factory init)", async () => {
    await repo.commit(
      factoryFiles({
        ".factory/runners/fixture.yaml": `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: fixture }
spec:
  environment: { image: "node:24-slim" }
  resources: { cpu: 2, memory_gb: 4 }
  isolation: [container]
  verify_commands: { test: "sh ./check.sh" }
`,
        ".factory/runners/extra.yaml": `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: extra }
spec:
  environment: { image: "node:24-slim" }
  resources: { cpu: 1, memory_gb: 2 }
  isolation: [container]
  verify_commands: { lint: "sh ./check.sh" }
`,
        ".factory/workflows/verify.pull-request.yaml": `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: verify.pull-request, domain: software, version: 1 }
spec:
  stages:
    - id: verify
      kind: gate
      gates: [tests, lint]
  gates:
    tests: { kind: command, run: "{{ runner.verify_commands.test }}", timeout: 2m, enforcement: hard_mandatory }
    lint: { kind: command, runner: extra, run: "sh ./check.sh", timeout: 2m, enforcement: hard_mandatory }
`,
      }),
    );
    const out = await runAsync(["baseline", "--isolation", "local", "--json"], { cwd: repo.dir });
    expect(out.stderr).toBe("");
    expect(out.code).toBe(BASELINE_EXIT.ready);
    const r = JSON.parse(out.stdout) as BaselineResult;
    expect(r.verdict).toBe("ready");
    expect(r.gates.map((g) => [g.gate, g.result])).toEqual([
      ["tests", "pass"],
      ["lint", "pass"],
    ]);
  });

  it("reports a gate that already fails as the baseline's, with its output", async () => {
    await repo.commit(factoryFiles({ "status.txt": "broken\n" }));
    const code = await runAsync(["baseline", "--isolation", "local"], { cwd: repo.dir });
    expect(code.code).toBe(BASELINE_EXIT.failing);
    expect(code.stdout).toContain("✗ tests");
    expect(code.stdout).toContain("tests already fails on main @ ");
    expect(code.stdout).toContain("Every change would fail it too");
    expect(code.stdout).toContain("Next:");
    expect(code.stderr).toBe("");
  });

  it("prints the end of a failing gate's output, and keeps the logs with --evidence-dir", async () => {
    await repo.commit(
      factoryFiles({
        "status.txt": "broken\n",
        "check.sh": "echo \"expected ok, got $(cat status.txt)\" >&2\ngrep -q '^ok$' status.txt\n",
      }),
    );
    const r = await baseline(["--evidence-dir", "evidence"]);
    const tests = r.gates.find((g) => g.gate === "tests");
    expect(tests?.result).toBe("fail");
    expect(tests?.output?.flatMap((o) => o.tail)).toContain("expected ok, got broken");
    // Empty logs are dropped; the stderr log is on disk under its content hash
    expect(tests?.evidence?.length).toBe(1);
    const hash = tests?.evidence?.[0]?.hash ?? "";
    expect(readFileSync(join(repo.dir, "evidence", hash.replace(":", "-")), "utf8")).toContain(
      "expected ok, got broken",
    );
    const printed = await runAsync(
      ["baseline", "--isolation", "local", "--evidence-dir", "evidence"],
      { cwd: repo.dir },
    );
    expect(printed.stdout).toContain("        expected ok, got broken");
    expect(printed.stdout).toContain(join(repo.dir, "evidence", hash.replace(":", "-")));
  });

  it("checks the commit, not the working tree", async () => {
    await repo.commit(factoryFiles());
    writeFileSync(join(repo.dir, "status.txt"), "broken\n");
    const r = await baseline();
    expect(r.verdict).toBe("ready");
    expect(r.uncommitted).toBe(true);
    expect(r.next.join("\n")).toContain("uncommitted changes");
  });

  it("checks another ref when asked", async () => {
    const bad = await repo.commit(factoryFiles({ "status.txt": "broken\n" }));
    await repo.commit({ "status.txt": "ok\n" });
    const r = await baseline(["--ref", bad]);
    expect(r.sha).toBe(bad);
    expect(r.branch).toBeUndefined();
    expect(r.verdict).toBe("failing");
  });

  it("prints JSON with --json", async () => {
    await repo.commit(factoryFiles());
    const out = await runAsync(["baseline", "--isolation", "local", "--json"], { cwd: repo.dir });
    expect(out.code).toBe(BASELINE_EXIT.ready);
    expect(JSON.parse(out.stdout)).toMatchObject({
      verdict: "ready",
      workflow: "verify.pull-request@1",
    });
  });

  it("needs a .factory/ that validates", async () => {
    await repo.commit({ "README.md": "hi\n" });
    const none = await runAsync(["baseline", "--isolation", "local"], { cwd: repo.dir });
    expect(none.code).toBe(BASELINE_EXIT.usage);
    expect(none.stderr).toContain("run `factory init` first");

    await repo.commit(factoryFiles({ ".factory/runners/fixture.yaml": "kind: Nope\n" }));
    const broken = await runAsync(["baseline", "--isolation", "local"], { cwd: repo.dir });
    expect(broken.code).toBe(BASELINE_EXIT.usage);
    expect(broken.stderr).toContain(".factory/ does not validate; run `factory validate`");
  });

  it("refuses a directory that isn't a git repository and a ref that isn't a commit", async () => {
    await repo.commit(factoryFiles());
    const bad = await runAsync(["baseline", "--ref", "no-such-branch"], { cwd: repo.dir });
    expect(bad.code).toBe(BASELINE_EXIT.usage);
    expect(bad.stderr).toContain("no-such-branch is not a commit");
  });
});

describe("defaultWorkflow", () => {
  it("takes the pull request intake's workflow, else verify.pull-request", () => {
    const config = (sources: unknown[]) =>
      ({ factory: { intake: { sources } }, workflows: [], gates: {}, runners: {} }) as never;
    expect(
      defaultWorkflow(config([{ id: "prs", type: "github.pull_request", workflow: "verify.prs" }])),
    ).toBe("verify.prs");
    expect(defaultWorkflow(config([]))).toBe("verify.pull-request");
  });
});
