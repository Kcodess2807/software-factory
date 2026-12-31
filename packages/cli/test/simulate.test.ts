/**
 * `factory simulate` on a repository after `factory init`: the stage path and the events, with
 * and without a scenario, and `--json`. Nothing runs and nothing is written.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import { runAsync } from "../src/main.ts";
import { parseScenario, type SimulateOutput } from "../src/simulate.ts";
import { BUN_REPO, EMPTY_REPO, type Files, type TempRepo, tempRepo } from "./repos.ts";

const repos: TempRepo[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

async function initialized(files: Files = BUN_REPO, ...flags: string[]): Promise<TempRepo> {
  const repo = tempRepo(files);
  repos.push(repo);
  const out = await runAsync(["init", "--no-editor", ...flags], {
    cwd: repo.dir,
    remoteUrl: () => undefined,
  });
  if (out.code !== 0) throw new Error(out.stdout + out.stderr);
  return repo;
}

function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const abs = join(d, name);
      if (statSync(abs).isDirectory()) walk(abs);
      else out.push(relative(dir, abs));
    }
  };
  walk(dir);
  return out;
}

const simulate = (repo: TempRepo, ...args: string[]) =>
  runAsync(["simulate", ...args], { cwd: repo.dir });

async function simulateJson(repo: TempRepo, ...args: string[]): Promise<SimulateOutput> {
  const out = await simulate(repo, ...args, "--json");
  if (out.code !== 0) throw new Error(out.stderr);
  return JSON.parse(out.stdout) as SimulateOutput;
}

const path = (o: SimulateOutput) =>
  o.path.map((s) => (s.skipped ? `(${s.stage})` : `${s.stage}#${s.attempt}`));

describe("factory simulate", () => {
  it("walks the low-risk path with no scenario, and prints the stages and the events", async () => {
    const repo = await initialized();
    const before = tree(repo.dir);
    const out = await simulate(repo, "--title", "Fix the typo in the README");
    expect(out.stderr).toBe("");
    expect(out.code).toBe(0);
    expect(tree(repo.dir)).toEqual(before);
    expect(out.stdout).toContain(
      "factory simulate: dev.issue-to-pr@2 (.factory/workflows/dev.issue-to-pr.yaml). Nothing runs and nothing is written.",
    );
    expect(out.stdout).toContain('work item: "Fix the typo in the README" in acme/app');
    expect(out.stdout).toMatch(/ 1\. triage#1 +agent\n/);
    expect(out.stdout).toMatch(/ 2\. \(plan\) +skipped: when_false\n/);
    expect(out.stdout).toContain("Result: succeeded");
    expect(out.stdout).toMatch(/gate\.result_recorded +lint: pass/);
    // The real approval policy (R2c SYS-16): with no CODEOWNERS, review falls back to the owner.
    expect(out.stdout).toMatch(/approval\.decided +approve by owner/);
    expect(out.stdout).toContain("replay: folding the log again gives the same run.");
  });

  it("--json: the workflow, the work item, the path, the people and the catalog events", async () => {
    const repo = await initialized();
    const o = await simulateJson(
      repo,
      "--title=Add a flag",
      "--body",
      "A --verbose flag.",
      "--labels",
      "enhancement,cli",
      "--repo",
      "acme/web",
    );
    expect(o.workflow).toMatchObject({
      name: "dev.issue-to-pr",
      version: 2,
      file: ".factory/workflows/dev.issue-to-pr.yaml",
    });
    expect(o.workItem).toEqual({
      title: "Add a flag",
      body: "A --verbose flag.",
      labels: ["enhancement", "cli"],
      repo: "acme/web",
    });
    expect(o.status).toBe("succeeded");
    expect(path(o)).toEqual([
      "triage#1",
      "(plan)",
      "(plan_review)",
      "implement#1",
      "open_pr#1",
      "review#1",
      "mark_ready#1",
      "merge#1",
      "verify_live#1",
    ]);
    expect(o.actions).toEqual([{ kind: "approve", stage: "review" }]);
    expect(o.events[0]?.type).toBe("work_item.created");
    // The run ends succeeded; the change's 14-day revert watch starts after it.
    expect(o.events.at(-2)).toMatchObject({
      type: "run.status_changed",
      payload: { to: "succeeded" },
    });
    expect(o.events.at(-1)).toMatchObject({
      type: "timer.set",
      payload: { purpose: "revert_watch" },
    });
    expect(o.replayMatches).toBe(true);
    // The gates are this repository's: the overlay's list, with lint and typecheck.
    const gates = o.events.flatMap((e) =>
      e.type === "gate.result_recorded" ? [e.payload.gate] : [],
    );
    expect(gates).toEqual([
      "protected_paths",
      "diff_limits",
      "secret_scan",
      "tests",
      "typecheck",
      "lint",
      "fail_to_pass",
      "post_merge_ci",
    ]);
  });

  it("medium risk: a plan the requester approves, then a gate that fails once", async () => {
    const repo = await initialized();
    writeFileSync(
      join(repo.dir, "scenario.yaml"),
      `triage: { risk: medium, class: feature, summary: "Adds a flag." }
gates:
  - { outcome: failed, gate: tests, fingerprint: test-a }
  - satisfied
approvals:
  plan_review: [approve]
`,
    );
    const o = await simulateJson(repo, "--title", "Add a flag", "--scenario", "scenario.yaml");
    expect(o.scenario).toBe("scenario.yaml");
    expect(o.status).toBe("succeeded");
    expect(path(o)).toEqual([
      "triage#1",
      "plan#1",
      "plan_review#1",
      "implement#1",
      "implement#2",
      "open_pr#1",
      "review#1",
      "mark_ready#1",
      "merge#1",
      "verify_live#1",
    ]);
    expect(o.actions.map((a) => `${a.kind}:${a.stage}`)).toEqual([
      "approve:plan_review",
      "approve:review",
    ]);
    const retry = o.events.find((e) => e.type === "stage.retry_scheduled");
    expect(retry?.payload).toMatchObject({ cause: "gate_failed", gate: "tests" });
    expect(o.events.find((e) => e.type === "run.risk_classified")?.payload).toMatchObject({
      tier: "medium",
    });
  });

  it("retries retryable effects through backoff timers and finishes verify_live", async () => {
    const repo = await initialized();
    writeFileSync(
      join(repo.dir, "retry-merge.yaml"),
      "effects:\n  github.merge_pull_request: [retryable, ok]\n",
    );
    const o = await simulateJson(repo, "--title", "Retry merge", "--scenario", "retry-merge.yaml");
    expect(o.status).toBe("succeeded");
    expect(path(o)).toContain("merge#1");
    expect(path(o)).toContain("verify_live#1");
    const mergeEvents = o.events.filter(
      (e) =>
        (e.type === "effect.failed" || e.type === "effect.succeeded") &&
        e.payload.effect === "github.merge_pull_request",
    );
    expect(mergeEvents.map((e) => e.type)).toEqual(["effect.failed", "effect.succeeded"]);
    expect(o.replayMatches).toBe(true);
  });

  it("stops where the scenario does: the same failure twice blocks, a rejection ends it", async () => {
    const repo = await initialized();
    writeFileSync(
      join(repo.dir, "blocked.yaml"),
      "gates:\n  - { outcome: failed, gate: tests, fingerprint: same }\n  - { outcome: failed, gate: tests, fingerprint: same }\n",
    );
    const blocked = await simulateJson(repo, "--title", "x", "--scenario", "blocked.yaml");
    expect([blocked.status, blocked.reason]).toEqual(["blocked", "gate_failed"]);

    writeFileSync(join(repo.dir, "rejected.yaml"), "approvals:\n  review: [reject]\n");
    const rejected = await simulateJson(repo, "--title", "x", "--scenario", "rejected.yaml");
    expect(rejected.status).toBe("rejected");
  });

  it("the factory:high-risk label raises the risk, so the plan is approved first", async () => {
    const repo = await initialized();
    const o = await simulateJson(repo, "--title", "Rotate keys", "--labels", "factory:high-risk");
    expect(path(o).slice(0, 3)).toEqual(["triage#1", "plan#1", "plan_review#1"]);
    // init's overlay is for one person: high risk needs one reviewer (the template's two, on a team).
    expect(o.actions.filter((a) => a.stage === "review")).toHaveLength(1);
    expect(o.status).toBe("succeeded");
  });

  it("works on an empty repository's factory, with only the static gates", async () => {
    const repo = await initialized(EMPTY_REPO);
    const o = await simulateJson(repo, "--title", "Write a README");
    expect(o.status).toBe("succeeded");
    const gates = o.events.flatMap((e) =>
      e.type === "gate.result_recorded" ? [e.payload.gate] : [],
    );
    expect(gates).toEqual(["protected_paths", "diff_limits", "secret_scan", "post_merge_ci"]);
  });

  it("simulates another workflow by name: verify.pull-request in a verify-only factory", async () => {
    const repo = await initialized(BUN_REPO, "--verify-only");
    const o = await simulateJson(
      repo,
      "--title",
      "A pull request",
      "--workflow",
      "verify.pull-request",
    );
    expect(o.workflow.name).toBe("verify.pull-request");
    expect(path(o)).toEqual(["verify#1"]);
  });

  it("takes the default repository from an issue source for the selected workflow and version", async () => {
    const repo = await initialized();
    const file = join(repo.dir, ".factory/factory.yaml");
    const source = (id: string, type: string, repoName: string, workflow: string) =>
      `      - id: ${id}\n        type: ${type}\n        filter:\n          repos: ["${repoName}"]\n          label: factory\n        workflow: ${workflow}\n`;
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(
        "    sources:\n",
        `    sources:\n${[
          // A pull-request source for the same workflow name, listed first: not an issue's intake.
          source("prs", "github.pull_request", "acme/prs", "dev.issue-to-pr"),
          source("issues_v2", "github.issue_labeled", "acme/issues", "dev.issue-to-pr@2"),
          source("issues_v1", "github.issue_labeled", "acme/old", "dev.issue-to-pr@1"),
        ].join("")}`,
      ),
    );
    // Also provide a v1 copy of dev.issue-to-pr so version-pinned source matching is exercised.
    const v2Path = join(repo.dir, ".factory", "workflows", "dev.issue-to-pr.yaml");
    writeFileSync(
      join(repo.dir, ".factory", "workflows", "dev.issue-to-pr-v1.yaml"),
      readFileSync(v2Path, "utf8").replace("version: 2", "version: 1"),
    );
    const o = await simulateJson(repo, "--title", "x");
    expect(o.workflow).toMatchObject({ name: "dev.issue-to-pr", version: 2 });
    expect(o.workItem.repo).toBe("acme/issues");
    // Version 1: only the source pinned to it matches.
    const v1 = await simulateJson(repo, "--title", "x", "--workflow", "dev.issue-to-pr@1");
    expect(v1.workflow).toMatchObject({ name: "dev.issue-to-pr", version: 1 });
    expect(v1.workItem.repo).toBe("acme/old");
  });

  it("refuses a bad scenario, an unknown workflow and a factory that doesn't compile", async () => {
    const repo = await initialized();
    writeFileSync(join(repo.dir, "bad.yaml"), "gates: [nope]\nreviews: {}\n");
    const bad = await simulate(repo, "--title", "x", "--scenario", "bad.yaml");
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("bad.yaml: reviews: not a scenario field");
    expect(bad.stderr).toContain("bad.yaml: gates[0]: must be one of");
    expect((await simulate(repo, "--title", "x", "--scenario", "missing.yaml")).code).toBe(2);

    writeFileSync(
      join(repo.dir, "unknown.yaml"),
      "approvals: { reveiw: [reject] }\ngates: [{ outcome: failed, gate: no_such_gate }]\n",
    );
    const unknownNames = await simulate(repo, "--title", "x", "--scenario", "unknown.yaml");
    expect(unknownNames.code).toBe(2);
    expect(unknownNames.stderr).toContain(
      "unknown.yaml: approvals.reveiw: no approval stage in this workflow",
    );
    expect(unknownNames.stderr).toContain(
      "unknown.yaml: gates[0].gate: no gate named no_such_gate in this workflow",
    );
    expect(unknownNames.stdout).toBe("");

    const unknown = await simulate(repo, "--title", "x", "--workflow", "nope.flow");
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("no workflow nope.flow");
    expect(unknown.stderr).toContain("dev.issue-to-pr@2");

    // An absent default agent is the copy built into `factory`, as in `factory up`...
    repo.remove(".factory/agents/implement.md");
    expect((await simulate(repo, "--title", "x")).code).toBe(0);
    // ...but a custom agent that doesn't exist is refused.
    writeFileSync(
      join(repo.dir, ".factory/workflows/dev.issue-to-pr.yaml"),
      readFileSync(join(repo.dir, ".factory/workflows/dev.issue-to-pr.yaml"), "utf8").replace(
        "    - id: implement\n",
        "    - { id: notes, kind: agent, agent: coder, outputs: [spec] }\n    - id: implement\n",
      ),
    );
    const broken = await simulate(repo, "--title", "x");
    expect(broken.code).toBe(1);
    expect(broken.stderr).toContain("unknown-agent");
    expect(broken.stderr).toContain('"coder"');
    expect(broken.stdout).toBe("");
  });

  it("parses its command line", () => {
    expect(parseArgs(["simulate"])).toMatchObject({ command: "error" });
    expect(parseArgs(["simulate", "--title"])).toMatchObject({ command: "error" });
    expect(parseArgs(["simulate", "--title", "x", "--repo", "nope"])).toMatchObject({
      command: "error",
    });
    expect(parseArgs(["simulate", "--title", "x", "--json=1"])).toMatchObject({ command: "error" });
    expect(parseArgs(["simulate", "--help"])).toEqual({ command: "help" });
    expect(
      parseArgs(["simulate", "here", "--title", "x", "--label", "a", "--labels", "b, c"]),
    ).toMatchObject({
      command: "simulate",
      args: { dir: "here", title: "x", labels: ["a", "b", "c"], json: false },
    });
  });
});

describe("parseScenario", () => {
  it("maps the YAML's snake_case to the engine's scenario", () => {
    const parsed = parseScenario(`
triage: { risk: high, duplicate_of: "#12", question: "Which one?" }
gates: [satisfied, { outcome: failed, gate: tests, advisory_fail: ai_review }, broken]
approvals: { review: [approve, { decision: reject, comment: "No." }] }
agents: { implement: [submit, { question: "Where?" }, { fail: "boom", retryable: true }] }
answers: ["There."]
effects: { github.merge_pull_request: [retryable, ok] }
change: { paths: [src/a.ts, .github/x.yml], lines_changed: 12 }
`);
    expect(parsed).toEqual({
      ok: true,
      value: {
        triage: { risk: "high", duplicateOf: "#12", question: "Which one?" },
        gates: [
          "satisfied",
          { outcome: "failed", gate: "tests", advisoryFail: "ai_review" },
          "broken",
        ],
        approvals: { review: ["approve", { decision: "reject", comment: "No." }] },
        agents: {
          implement: ["submit", { question: "Where?" }, { fail: "boom", retryable: true }],
        },
        answers: ["There."],
        effects: { "github.merge_pull_request": ["retryable", "ok"] },
        change: { paths: ["src/a.ts", ".github/x.yml"], linesChanged: 12, filesChanged: 2 },
      },
    });
    expect(parseScenario("")).toEqual({ ok: true, value: {} });
  });

  it("says what is wrong with each field", () => {
    const parsed = parseScenario(
      "triage: { risk: severe }\napprovals: { review: maybe }\neffects: { x: [sometimes] }\nchange: { lines_changed: -1 }\n",
    );
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toEqual([
      "triage.risk: must be one of low, medium, high",
      "approvals.review: must be a list",
      "effects.x[0]: must be one of ok, fail, retryable",
      "change: must be { paths: [texts], lines_changed: a whole number, files_changed: a whole number }",
    ]);
    expect(parseScenario("- a\n- b\n")).toEqual({
      ok: false,
      error: ["the scenario must be a YAML mapping"],
    });
    expect(parseScenario("a: [").ok).toBe(false);
  });
});
