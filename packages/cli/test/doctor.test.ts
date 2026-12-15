/** `factory doctor`: every probe is a fake, so no git, Docker daemon or network is needed. */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { USAGE } from "../src/args.ts";
import type { DoctorProbes, DoctorReport } from "../src/doctor.ts";
import { run } from "../src/main.ts";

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
  run(["doctor", ...argv], { cwd, doctorProbes: { ...healthy, ...probes } });

const statusOf = (out: string) =>
  Object.fromEntries((JSON.parse(out) as DoctorReport).checks.map((c) => [c.id, c.status]));

describe("factory doctor", () => {
  it("passes on a healthy setup", () => {
    const outcome = doctor(fixture("valid-minimal"));
    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toContain("factory doctor: ok. 6 passed, 0 warnings, 0 failed.");
    expect(outcome.stdout).not.toContain("hint:");
  });

  it("fails when the Docker daemon isn't reachable, and skips the image checks", () => {
    const outcome = doctor(REPO, ["--json"], { docker: () => no });
    expect(outcome.code).toBe(1);
    const report = JSON.parse(outcome.stdout) as DoctorReport;
    const docker = report.checks.find((c) => c.id === "docker");
    expect(docker?.status).toBe("fail");
    expect(docker?.hint).toContain("Start Docker");
    expect(report.checks.some((c) => c.id === "runner-image")).toBe(false);
  });

  it("warns about a runner image that isn't present locally", () => {
    const outcome = doctor(REPO, [], {
      docker: (args) => (args[0] === "image" ? no : ok()),
    });
    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toMatch(/warn {2}runner-image: runner image agentrail-agent-runner:/);
    expect(outcome.stdout).toContain("docker pull agentrail-agent-runner:");
  });

  it("fails on an invalid configuration", () => {
    const outcome = doctor(fixture("broken-schema"), ["--json"]);
    expect(outcome.code).toBe(1);
    expect(statusOf(outcome.stdout).config).toBe("fail");
  });

  it("points at factory init when there is no .factory directory", () => {
    const outcome = doctor(fixture("valid-minimal"), [fixture("no-factory-dir")]);
    expect(outcome.code).toBe(1);
    expect(outcome.stdout).toContain("factory init");
  });

  it("fails outside a Git repository and warns about a dirty tree or a missing remote", () => {
    expect(
      statusOf(doctor(fixture("valid-minimal"), ["--json"], { git: () => no }).stdout),
    ).toEqual(expect.objectContaining({ git: "fail" }));
    const dirty = doctor(fixture("valid-minimal"), ["--json"], {
      git: (args) => (args[0] === "status" ? ok(" M a.ts\n?? b.ts\n") : ok()),
    });
    expect(dirty.code).toBe(0);
    expect(statusOf(dirty.stdout)).toEqual(
      expect.objectContaining({ git: "warn", "git-remote": "warn" }),
    );
  });

  it("prints the report as JSON, without credential values", () => {
    const outcome = doctor(fixture("valid-minimal"), ["--json"], { env: { GITHUB_TOKEN: TOKEN } });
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

  it("leaves the credential checks out with --verify-only", () => {
    const outcome = doctor(fixture("valid-minimal"), ["--json", "--verify-only"], { env: {} });
    expect(outcome.code).toBe(0);
    const report = JSON.parse(outcome.stdout) as DoctorReport;
    expect(report.verifyOnly).toBe(true);
    expect(report.checks.map((c) => c.id)).toEqual(["git", "git-remote", "config", "docker"]);
  });

  it("rejects a wrong command line and is listed in the usage", () => {
    expect(doctor(fixture("valid-minimal"), ["--nope"]).code).toBe(2);
    expect(doctor(fixture("valid-minimal"), ["a", "b"]).code).toBe(2);
    expect(USAGE).toContain("factory doctor [dir] [--json] [--verify-only]");
  });
});
