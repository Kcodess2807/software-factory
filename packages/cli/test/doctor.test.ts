/** `factory doctor`: every probe is a fake, so no git, Docker daemon or network is needed. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { USAGE } from "../src/args.ts";
import { type DoctorProbes, type DoctorReport, gitProbeEnv } from "../src/doctor.ts";
import { runAsync } from "../src/main.ts";
import { BUN_REPO, type TempRepo, tempRepo } from "./repos.ts";

const fixture = (name: string) => join(import.meta.dirname, "fixtures", name);
const REPO = join(import.meta.dirname, "..", "..", "..");
const TOKEN = "test-token-not-a-real-credential";

const ok = (stdout = "") => ({ ok: true, stdout });
const no = { ok: false, stdout: "" };

const healthy: DoctorProbes = {
  git: (args) => (args[0] === "remote" ? ok("origin\n") : ok()),
  docker: () => ok(),
  env: { GITHUB_TOKEN: TOKEN, ANTHROPIC_API_KEY: TOKEN },
};

const doctor = (cwd: string, argv: string[] = [], probes: Partial<DoctorProbes> = {}) =>
  runAsync(["doctor", ...argv], { cwd, doctorProbes: { ...healthy, ...probes } });

const statusOf = (out: string) =>
  Object.fromEntries((JSON.parse(out) as DoctorReport).checks.map((c) => [c.id, c.status]));

const repos: TempRepo[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

describe("factory doctor", () => {
  it("passes on a healthy setup", async () => {
    const outcome = await doctor(fixture("valid-minimal"));
    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toContain("factory doctor: ok. 6 passed, 0 warnings, 0 failed.");
    expect(outcome.stdout).not.toContain("hint:");
  });

  it("fails when the Docker daemon isn't reachable, and skips the image checks", async () => {
    const outcome = await doctor(REPO, ["--json"], { docker: () => no });
    expect(outcome.code).toBe(1);
    const report = JSON.parse(outcome.stdout) as DoctorReport;
    const docker = report.checks.find((c) => c.id === "docker");
    expect(docker?.status).toBe("fail");
    expect(docker?.hint).toContain("Start Docker");
    expect(report.checks.some((c) => c.id === "runner-image")).toBe(false);
  });

  it("warns about a runner image that isn't present locally", async () => {
    const outcome = await doctor(REPO, [], {
      docker: (args) => (args[0] === "image" ? no : ok()),
    });
    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toMatch(/warn {2}runner-image: runner image agentrail-agent-runner:/);
    expect(outcome.stdout).toContain("docker pull agentrail-agent-runner:");
  });

  it("fails on an invalid configuration", async () => {
    const outcome = await doctor(fixture("broken-schema"), ["--json"]);
    expect(outcome.code).toBe(1);
    expect(statusOf(outcome.stdout).config).toBe("fail");
  });

  it("points at factory init when there is no .factory directory", async () => {
    const outcome = await doctor(fixture("valid-minimal"), [fixture("no-factory-dir")]);
    expect(outcome.code).toBe(1);
    expect(outcome.stdout).toContain("factory init");
  });

  it("fails outside a Git repository and warns about a dirty tree or a missing remote", async () => {
    expect(
      statusOf((await doctor(fixture("valid-minimal"), ["--json"], { git: () => no })).stdout),
    ).toEqual(expect.objectContaining({ git: "fail" }));
    const dirty = await doctor(fixture("valid-minimal"), ["--json"], {
      git: (args) => (args[0] === "status" ? ok(" M a.ts\n?? b.ts\n") : ok()),
    });
    expect(dirty.code).toBe(0);
    expect(statusOf(dirty.stdout)).toEqual(
      expect.objectContaining({ git: "warn", "git-remote": "warn" }),
    );
  });

  it("prints the report as JSON, without credential values", async () => {
    const outcome = await doctor(fixture("valid-minimal"), ["--json"], {
      env: { GITHUB_TOKEN: TOKEN },
    });
    expect(outcome.code).toBe(0);
    expect(outcome.stdout).not.toContain(TOKEN);
    const report = JSON.parse(outcome.stdout) as DoctorReport;
    expect(report).toMatchObject({
      ok: true,
      verifyOnly: false,
      summary: { pass: 5, warn: 1, fail: 0 },
    });
    expect(report.checks.find((c) => c.id === "model-credentials")).toEqual({
      id: "model-credentials",
      status: "warn",
      message: expect.stringContaining("no model API key"),
      hint: expect.any(String),
    });
  });

  it("leaves the credential checks out with --verify-only", async () => {
    const outcome = await doctor(fixture("valid-minimal"), ["--json", "--verify-only"], {
      env: {},
    });
    expect(outcome.code).toBe(0);
    const report = JSON.parse(outcome.stdout) as DoctorReport;
    expect(report.verifyOnly).toBe(true);
    expect(report.checks.map((c) => c.id)).toEqual(["git", "git-remote", "config", "docker"]);
  });

  it("rejects a wrong command line and is listed in the usage", async () => {
    expect((await doctor(fixture("valid-minimal"), ["--nope"])).code).toBe(2);
    expect((await doctor(fixture("valid-minimal"), ["a", "b"])).code).toBe(2);
    expect(USAGE).toContain("factory doctor [dir] [--json] [--verify-only]");
  });

  it("fails on what only the workflow compile refuses, as factory validate does", async () => {
    const repo = tempRepo(BUN_REPO);
    repos.push(repo);
    const init = await runAsync(["init", "--no-editor"], {
      cwd: repo.dir,
      remoteUrl: () => undefined,
    });
    expect(init.code).toBe(0);
    expect((await doctor(repo.dir)).code).toBe(0);
    const workflow = join(repo.dir, ".factory", "workflows", "dev.issue-to-pr.yaml");
    writeFileSync(
      workflow,
      [
        "apiVersion: factory/v1beta1",
        "kind: WorkflowTemplate",
        "metadata:",
        "  name: dev.issue-to-pr",
        "  version: 2",
        "extends: dev.issue-to-pr@9",
        "spec: {}",
        "",
      ].join("\n"),
    );
    const outcome = await doctor(repo.dir, ["--json"]);
    expect(outcome.code).toBe(1);
    const report = JSON.parse(outcome.stdout) as DoctorReport;
    expect(report.checks.find((c) => c.id === "config")).toMatchObject({
      status: "fail",
      message: expect.stringContaining("dev.issue-to-pr@9 was not found"),
    });
    expect(report.checks.some((c) => c.id === "runner-image")).toBe(false);
  });

  it("aims git at the given directory and keeps it read-only", () => {
    const env = gitProbeEnv({
      PATH: "/usr/bin",
      GIT_DIR: "/elsewhere/.git",
      GIT_WORK_TREE: "/elsewhere",
      GIT_INDEX_FILE: "/elsewhere/index",
    });
    expect(env).toEqual({ PATH: "/usr/bin", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" });
  });
});
