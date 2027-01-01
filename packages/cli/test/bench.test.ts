import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_VERSION, type BenchmarkSuite, TEAM_API_ROUTES } from "@agentrail/contracts";
import { send } from "@agentrail/net";
import { afterEach, expect, it } from "vitest";
import { benchmarkKey } from "../src/bench.ts";
import { runAsync } from "../src/main.ts";
import { runPhase4Command } from "../src/phase4/index.ts";
import { OWNER_SOCKET_HEADERS, postOwner } from "../src/team-client.ts";
import { earnedAutonomy } from "../src/up-agents.ts";
import { allEvents, checkout, clockFrom, OWNER, workflowYaml } from "./wave4/support.ts";

const benchCase = { id: "fix", title: "Repair a typo", expected_gates: { tests: "pass" } } as const;
const suite: BenchmarkSuite = {
  apiVersion: API_VERSION,
  kind: "BenchmarkSuite",
  metadata: { name: "trial" },
  spec: {
    workflow: "dev.issue-to-pr",
    repetitions: 2,
    variants: [{ id: "quick" }, { id: "slow" }],
    cases: [benchCase],
  },
};
const measurements = suite.spec.variants.flatMap((variant, i) =>
  [0, 1].map((repetition) => ({
    key: benchmarkKey({ suite, variant, benchCase, repetition }),
    response: { gateResults: { tests: i ? "fail" : "pass" }, costUsd: i + 0.5, latencyMs: i + 10 },
  })),
);
const dirs: string[] = [];
function fixture(recordings: unknown = measurements) {
  const cwd = mkdtempSync(join(tmpdir(), "sf-bench-"));
  dirs.push(cwd);
  const dir = join(cwd, ".factory", "benchmarks");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "suite.yaml"), JSON.stringify(suite));
  writeFileSync(join(dir, "suite.cassettes.json"), JSON.stringify(recordings));
  return { cwd, env: {} };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("runs all repetitions offline and prints only the non-dominated variants", async () => {
  const io = fixture();
  const result = await runAsync(["bench"], io);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("Pareto frontier");
  expect(result.stdout).toMatch(/quick +100\.00% +0\.5000 +10/);
  expect(result.stdout).not.toContain("slow");
  expect(result.stdout).toContain("Recommended variant (best value)  quick");
  const json = await runAsync(
    ["bench", ".", "--suite", ".factory/benchmarks/suite.yaml", "--mode", "replay", "--json"],
    io,
  );
  expect(JSON.parse(json.stdout)).toMatchObject({
    mode: "replay",
    repetitions: 2,
    frontiers: { costVsQuality: ["quick"], latencyVsQuality: ["quick"] },
    recommendations: { bestValue: "quick" },
  });
});

it("rejects missing, duplicate, stale and malformed recordings without falling back to live", async () => {
  for (const data of [
    measurements.slice(1),
    [...measurements, ...measurements],
    measurements.map((r) => ({ ...r, response: { ...r.response, costUsd: -1 } })),
  ]) {
    expect((await runAsync(["bench"], fixture(data))).code).toBe(1);
  }
  const io = fixture();
  writeFileSync(
    join(io.cwd, ".factory/benchmarks/suite.yaml"),
    JSON.stringify({ ...suite, spec: { ...suite.spec, workflow: "other.workflow" } }),
  );
  expect((await runAsync(["bench"], io)).stderr).toContain("Missing cassette");
  expect((await runAsync(["bench", "--mode", "live"], io)).stderr).toContain("FACTORY_BENCH_URL");
  expect((await runAsync(["bench", "--mode", "other"], io)).code).toBe(2);
  expect((await runAsync(["bench", "--help"], io)).stdout).toContain("--mode replay|live");
});

it("runs live against a loopback executor without transmitting answer labels", async () => {
  const inputs: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    inputs.push(body);
    res.end(JSON.stringify(measurements[0]?.response));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error("Missing loopback port");
    const result = await runAsync(["bench", "--mode", "live", "--json"], {
      ...fixture([]),
      env: { FACTORY_BENCH_URL: `http://127.0.0.1:${addr.port}` },
    });
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout).executionMode).toBe("live");
    expect(inputs).toHaveLength(4);
    expect(inputs.join("")).not.toContain("expected_gates");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});

const workflow =
  workflowYaml() +
  `    - {id: review, kind: approval, policy: human}
    - {id: merge, kind: effect, input: change, effector: github.merge_pull_request}
  approvals:
    human: {binds_to: change, approvers: {static: ["user:reviewer"]}}
  autonomy:
    scope: {tiers: [low], classes: [docs]}
    mode: auto
    promote_when: {min_runs: 1, human_agreement: ">=1", reverts_14d: 0}
    demote_on: [revert, incident, failed_audit, policy_tightening, audit_backlog]
    audit_sample: 1
`;

it("serves the solo browser without control privileges or an unconfigured owner socket", async () => {
  const repo = await checkout({ short: true });
  try {
    const started = await repo.start();
    expect(existsSync(join(repo.stateDir, "owner.sock"))).toBe(false);
    const response = await fetch(`${started.url}/api/v0/operator`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      operator: false,
      canControl: false,
      canControlFactory: false,
    });
  } finally {
    await repo.dispose();
  }
}, 30000);

it("keeps solo autonomy controls on the owner socket and tolerates an unavailable socket", async () => {
  const repo = await checkout({ short: true, files: { "workflows/acme.yaml": workflow } });
  const socketPath = join(repo.stateDir, "owner.sock");
  try {
    const first = await repo.start();
    expect(existsSync(socketPath)).toBe(true);
    const response = await fetch(`${first.url}/api/v0/operator`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ operator: false, canControl: false, scopes: [] });
    const denied = await fetch(`${first.url}/api/v0/operator/switch`, {
      method: "POST",
      headers: { origin: first.url, "content-type": "application/json" },
      body: "{}",
    });
    expect(denied.status).toBe(403);
    await first.close();
    writeFileSync(socketPath, "not a socket");
    const occupied = await repo.start();
    expect((await fetch(`${occupied.url}/api/v0/operator`)).status).toBe(200);
    expect(repo.warnings.some((w) => w.includes("owner socket") && w.includes("EADDRINUSE"))).toBe(
      true,
    );
    await occupied.close();
    rmSync(socketPath);
    chmodSync(repo.stateDir, 0o755);
    const loose = await repo.start();
    expect(existsSync(socketPath)).toBe(false);
    expect(repo.warnings.some((w) => w.includes("owner socket") && w.includes("0700"))).toBe(true);
    await loose.close();
    const long = await repo.start({ args: { stateDir: join(repo.checkout, "long".repeat(30)) } });
    expect((await fetch(`${long.url}/api/v0/operator`)).status).toBe(200);
    expect(repo.warnings.some((w) => w.includes("owner socket") && w.includes("103"))).toBe(true);
  } finally {
    await repo.dispose();
  }
}, 30000);

it("replays solo catalog events recorded while an autonomy scope was absent", async () => {
  const repo = await checkout({ short: true });
  try {
    for (const [week, contents] of [workflow, workflowYaml(), workflow].entries()) {
      writeFileSync(join(repo.checkout, ".factory/workflows/acme.yaml"), contents);
      const now = clockFrom(Date.parse("2026-11-25T10:00:00Z") + week * 7 * 86400000);
      const started = await repo.start({ rt: { now } });
      expect(await started.agents?.findings.tick()).toMatchObject({ status: "reported" });
      expect((await allEvents(started)).filter((e) => e.type === "findings.reported")).toHaveLength(
        week + 1,
      );
      await started.close();
    }
  } finally {
    await repo.dispose();
  }
}, 30000);

it("serves ledger scopes over the owner socket, checks evidence, and persists revocation across startup", async () => {
  const repo = await checkout({ short: true, files: { "workflows/acme.yaml": workflow } });
  const socketPath = join(repo.stateDir, "owner.sock");
  async function call(
    path: string,
    body?: unknown,
    method: "GET" | "PUT" | "POST" = body ? "POST" : "GET",
  ) {
    const result = await send({
      socketPath,
      method,
      path,
      headers: { ...OWNER_SOCKET_HEADERS, "content-type": "application/json" },
      timeoutMs: 10000,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!result.ok) throw Error(result.error.message);
    const text = new TextDecoder().decode(result.value.body);
    expect(result.value.status, text).toBe(200);
    return JSON.parse(text);
  }
  async function autonomy(...args: string[]) {
    let output = "";
    const code = await runPhase4Command(["autonomy", ...args, "--json"], {
      request: async (path, body) => ({ status: 200, body: await call(path, body) }),
      out: (line) => {
        output += line;
      },
      err: (message) => {
        throw Error(message);
      },
    });
    expect(code, output).toBe(0);
    return JSON.parse(output);
  }
  try {
    const first = await repo.start({ team: true });
    // The catalog writer shares the team's writer ID. Its first report must be
    // visible to the next directory/policy command in the same ledger sequence.
    expect(await first.agents?.findings.tick()).toMatchObject({ status: "reported" });
    expect((await allEvents(first)).some((e) => e.type === "findings.reported")).toBe(true);
    const config = first.agents?.factory.get("acme.triage");
    if (!config) throw Error("Missing triage workflow");
    expect(() =>
      earnedAutonomy(
        [{ ...config, pin: { ...config.pin, name: "meta.improve" } }],
        { tenantId: "local", teamId: "local" },
        {},
      ),
    ).toThrow(/CODEOWNERS/);
    expect(
      await postOwner(socketPath, TEAM_API_ROUTES.users, {
        kind: "initialize",
        id: "tester.owner",
        github: { kind: "github", login: OWNER, id: 4242 },
      }),
    ).toMatchObject({ ok: true, value: { status: 202 } });
    const floor = {
      min_runs: 1,
      human_agreement: { comparator: ">=", value: 1 },
      reverts_14d: 0,
      false_positives: 0,
      high_findings: 0,
      audit_sample: 1,
      audit_backlog_max_age: "7d",
      audit_backlog_max_count: 10,
      demote_on: ["revert", "incident", "failed_audit", "policy_tightening", "audit_backlog"],
    };
    const policy = await call(
      TEAM_API_ROUTES.teamPolicy,
      {
        expect: 0,
        policy: {
          apiVersion: API_VERSION,
          kind: "TeamPolicy",
          spec: { floors: { autonomy: floor } },
        },
      },
      "PUT",
    );
    await first.close();
    const second = await repo.start({ team: true });
    const status = await autonomy("status");
    const scope = status.scopes.find((s: { workflow: string }) => s.workflow === "acme.triage");
    expect(scope).toMatchObject({ action: "github.merge_pull_request", riskTier: "low" });
    const state = await autonomy("eligibility", scope.key);
    expect(state.fence.policyDigest).toBe(policy.digest);
    expect(state.promotion).toMatchObject({
      canEnableShadow: true,
      canPromoteToAuto: false,
      cohort: { eligibleRuns: 0 },
    });
    await autonomy("promote", scope.key, "shadow");
    const shadow = await autonomy("status", scope.key);
    expect(shadow.fence.mode).toBe("shadow");
    await autonomy("demote", scope.key, "operator review");
    expect((await autonomy("status", scope.key)).fence.mode).toBe("approve");
    await second.source.append([
      {
        key: "check-expired:example",
        type: "effect.failed",
        typeVersion: 1,
        stream: "check-publications",
        actor: { kind: "system", component: "verifier" },
        payload: {
          runId: "r_example",
          effect: "github.publish_check",
          kind: "outbox",
          idempotencyKey: "r_example:checks:1:github.publish_check",
          error: { code: "check_publication_expired", message: "Check expired" },
          retryable: false,
        },
      },
    ]);
    await autonomy("kill", scope.key, "0", "review");
    await second.close();
    const file = join(repo.checkout, ".factory/workflows/acme.yaml");
    writeFileSync(file, workflow.replace("min_runs: 1", "min_runs: 2"));
    const changed = await repo.start({ team: true });
    const next = (await autonomy("status")).scopes.find(
      (s: { workflow: string }) => s.workflow === "acme.triage",
    );
    expect(next.key).not.toBe(scope.key);
    expect((await autonomy("status", next.key)).workflowSwitchActive).toBe(true);
    await autonomy("resume", next.key, "1", "reviewed");
    await changed.close();
    writeFileSync(file, workflow);
    await repo.start({ team: true });
    expect(await autonomy("status", scope.key)).toMatchObject({
      workflowSwitchActive: false,
      fence: { mode: "approve", teamSwitchGen: 2 },
    });
  } finally {
    await repo.dispose();
  }
}, 30000);

const simulation = {
  configDigest: `sha256:${"a".repeat(64)}`,
  status: "succeeded",
  reason: "complete",
  path: [{ stage: { id: "implement", attempt: 1 }, kind: "agent" }],
  inputTokens: 40,
  outputTokens: 12,
  unpricedAttempts: 1,
  assumedGates: ["tests"],
};

it("excludes unpriced zero-dollar simulations from the replay cost frontier", async () => {
  const io = fixture(
    measurements.map(({ key, response }, i) => ({
      key,
      response: {
        ...response,
        gateResults: { tests: "pass" },
        costUsd: i < 2 ? 0 : 1,
        simulation: { ...simulation, unpricedAttempts: i < 2 ? 1 : 0 },
      },
    })),
  );
  const result = await runAsync(["bench", "--json"], io);
  expect(result.code, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report.frontiers).toEqual({ costVsQuality: ["slow"], latencyVsQuality: ["quick"] });
  expect(report.recommendations.bestValue).toBe("slow");
  expect(report.variants[0].costComplete).toBe(false);
  expect(report.variants[0].cases[0].simulation).toEqual(simulation);
  expect((await runAsync(["bench"], io)).stdout).toMatch(/quick +100.00% +unpriced/);
});

it("rejects malformed benchmark simulation fields before scoring", async () => {
  for (const invalid of [
    null,
    {},
    { ...simulation, configDigest: "invalid" },
    { ...simulation, status: "unknown" },
    { ...simulation, reason: 1 },
    { ...simulation, inputTokens: -1 },
    { ...simulation, outputTokens: 0.1 },
    { ...simulation, unpricedAttempts: "1" },
    { ...simulation, assumedGates: [false] },
    { ...simulation, path: [{ stage: { id: "attempt", attempt: 0 } }] },
    { ...simulation, path: [{ stage: simulation.path[0]?.stage, kind: "invalid" }] },
    { ...simulation, path: [{ stage: simulation.path[0]?.stage, skipped: 1 }] },
  ]) {
    const io = fixture(
      measurements.map(({ key, response }) => ({
        key,
        response: { ...response, simulation: invalid },
      })),
    );
    expect((await runAsync(["bench"], io)).code).toBe(1);
  }
});

it("matches classified docs work when scope classes are omitted, without pooling evidence", async () => {
  const repo = await checkout({
    short: true,
    files: { "workflows/acme.yaml": workflow.replace(", classes: [docs]", "") },
  });
  try {
    const { agents } = await repo.start();
    const config = agents?.factory.get("acme.triage");
    if (!agents || !config) throw Error("Missing agents or workflow");
    await agents.findings.tick();
    const setup = earnedAutonomy([config], { tenantId: "local", teamId: "local" }, {});
    const authority = setup.bind({
      handle: (cmd) => agents.engine.core.handle(cmd),
      underAuthority: agents.engine.core.retentionTransaction,
    });
    const snapshot = (workClass: string) =>
      setup.snapshot(
        authority,
        config,
        {
          template: config.pin,
          configDigest: config.configDigest,
          risk: { tier: "low", rule: "triage" },
          workClass,
        },
        "review",
      );
    const docs = await snapshot("docs");
    if (!docs) throw Error("Missing docs scope");
    expect(authority.policy(docs.scopeKey)?.scope.taskClass).toBe("docs");
    const other = await snapshot("ci");
    expect(other).toBeDefined();
    expect(other?.scopeKey).not.toBe(docs.scopeKey);
    expect(await snapshot("unclassified")).toBeUndefined();
  } finally {
    await repo.dispose();
  }
}, 30000);

it("changes the authority scope when active notes or run summaries enter context", async () => {
  const repo = await checkout({ short: true, files: { "workflows/acme.yaml": workflow } });
  try {
    let started = await repo.start();
    for (const kind of ["note", "run_summary"] as const) {
      const previous = Object.keys(started.agents?.engine.options.autonomyProjections ?? {});
      expect(previous).toHaveLength(1);
      const result = await started.agents?.server.context?.service.create(
        { key: kind, actor: { kind: "user", id: OWNER } },
        {
          kind,
          content: {
            scope: { level: "team" },
            title: "Release instructions",
            body: "Review the release.",
            ...(kind === "run_summary" && { runId: "r_example" }),
          },
        },
      );
      expect(result).toMatchObject({ ok: true });
      await started.close();
      started = await repo.start();
      expect(Object.keys(started.agents?.engine.options.autonomyProjections ?? {})).not.toEqual(
        previous,
      );
    }
  } finally {
    await repo.dispose();
  }
}, 30000);
