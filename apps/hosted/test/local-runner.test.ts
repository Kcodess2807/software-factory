import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RunDetailResponse, validate } from "@agentrail/contracts";
import { expect, it, vi } from "vitest";
import { type LocalRunnerView, type RunnerCapabilities, runnerStatus } from "../src/model.ts";
import { runRunner } from "../src/runner-cli.ts";
import { failureDetail } from "../src/runner-jobs.ts";
import {
  type Exec,
  execute,
  type Job,
  prepareChange,
  type RunnerOptions,
} from "../src/runner-prepare.ts";
import { captureTurn } from "../src/runner-transcript.ts";
import { digest } from "../src/storage.ts";
import { byoExecutor, type Fixture, fixture, model, passing, repo } from "./fixture.ts";

const attestation = { ...passing, baseSha: "a".repeat(40), treeSha: "b".repeat(40) };
type Client = ReturnType<Fixture["client"]>;
function enroll(c: Client, id: string) {
  return c.json<{
    runner: LocalRunnerView;
    token: string;
    setupCommand: string;
    setupCommands: Record<string, string>;
    enrollToken: string;
    enrollExpiresAt: string;
  }>("POST", `/api/hosted/workspaces/${id}/runners`, { name: "  laptop  " }, 201);
}
async function claim(f: Fixture, token: string) {
  const res = await send(f, token, "claim");
  expect(res.status).toBe(200);
  return ((await res.json()) as { job: Job | null }).job;
}
async function claimJob(f: Fixture, token: string) {
  const job = await claim(f, token);
  if (!job?.leaseId) throw Error("Expected a leased job");
  return job;
}
function send(f: Fixture, token: string, path: string, body: unknown = {}) {
  return fetch(`${f.origin}/api/hosted/runner/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
it("enrolls with a one-time token, enforces roles and host checks, and revokes immediately", async () => {
  const f = await fixture();
  try {
    const c = f.client();
    await c.register();
    const { id } = await c.workspace();
    const root = `/api/hosted/workspaces/${id}`,
      path = `${root}/runners`;
    const { runner, token, setupCommand, setupCommands, enrollToken, enrollExpiresAt } =
      await enroll(c, id);
    expect(/^sfe_[\w-]{43}$/.test(enrollToken)).toBe(true);
    expect(Date.parse(enrollExpiresAt)).toBeGreaterThan(Date.now());
    expect(runner).toMatchObject({
      name: "laptop",
      status: "pending",
      capabilities: { claude: false, docker: false, codex: false },
    });
    expect(/^sfr_[\w-]{43}$/.test(token)).toBe(true);
    expect(setupCommand).toBe(
      `factory runner enroll --url ${f.origin} --token ${enrollToken} && factory runner run --url ${f.origin}`,
    );
    expect(setupCommands).toEqual({
      unix: setupCommand,
      windows: `factory runner enroll --url ${f.origin} --token ${enrollToken} && factory runner run --url ${f.origin}`,
      docker: `docker run --pull=never -d --restart unless-stopped -e FACTORY_URL=${f.origin} -e FACTORY_ENROLL_TOKEN=${enrollToken} agentrail-factory-runner:local`,
      macAppUrl: `agentrail://connect-runner?url=${encodeURIComponent(f.origin)}&token=${encodeURIComponent(enrollToken)}`,
    });
    for (const command of Object.values(setupCommands)) {
      expect(/git clone|--repo-dir|sfr_|[\r\n]/.test(command)).toBe(false);
    }
    const db = await readFile(join(f.dir, "catalog.sqlite"));
    expect(db.includes(token)).toBe(false);
    expect(db.includes(digest(token))).toBe(true);
    const list = await c.json("GET", path);
    expect(list).toEqual({ runners: [runner] });
    expect(JSON.stringify(list).includes(token)).toBe(false);
    expect(JSON.stringify(list).includes(enrollToken)).toBe(false);
    for (const role of ["viewer", "reviewer", "maintainer"]) {
      const other = f.client(),
        email = `${role}@example.test`;
      await other.register(email);
      await c.addMember(id, other, { email, role });
      await other.json("GET", path);
      if (role === "maintainer") {
        const row = await enroll(other, id);
        await other.json("DELETE", `${path}/${row.runner.id}`);
      } else {
        await other.json("POST", path, { name: "bad" }, 403);
        await other.json("DELETE", `${path}/${runner.id}`, undefined, 403);
      }
    }
    expect(
      (await c.request("POST", path, { name: "csrf" }, { origin: "https://other.test" })).status,
    ).toBe(403);
    const heartbeat = "/api/hosted/runner/heartbeat";
    expect((await c.request("POST", heartbeat, {})).status).toBe(401);
    expect(
      (
        await f.app.fetch(
          new Request(f.origin + heartbeat, {
            method: "POST",
            headers: { host: "other.test", authorization: `Bearer ${token}` },
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (await send(f, token, "heartbeat", { capabilities: { claude: true, os: "linux" } })).status,
    ).toBe(200);
    expect(
      (
        await c.json<{ activeWorkspace: { onlineRunnerCount: number } }>(
          "GET",
          "/api/hosted/session",
        )
      ).activeWorkspace.onlineRunnerCount,
    ).toBe(1);
    expect(
      runnerStatus({
        ...runner,
        tokenHash: "",
        lastSeenAt: new Date(Date.now() - 46000).toISOString(),
      }),
    ).toBe("offline");
    await c.json("DELETE", `${path}/${runner.id}`);
    for (const action of ["claim", "heartbeat", "progress", "report"])
      expect((await send(f, token, action)).status).toBe(401);
  } finally {
    await f.close();
  }
});

it("binds the claimed revision and artifact to its workspace and completes a keyless local run", async () => {
  const f = await fixture();
  try {
    const c = f.client();
    await c.register();
    const w = await c.workspace(),
      root = `/api/hosted/workspaces/${w.id}`;
    await c.json("POST", `${root}/repos`, repo, 201);
    const { token } = await enroll(c, w.id),
      competitor = await enroll(c, w.id);
    const b = f.client();
    await b.register("b@example.test");
    const wb = await b.workspace("Other");
    const foreign = await enroll(b, wb.id);
    const form = { title: "Revise the readme", repo: repo.fullName };
    await send(f, token, "heartbeat", { capabilities: { claude: true } });
    await c.json("POST", "/api/v0/estimate", form);
    const { runId } = await c.json<{ runId: string }>("POST", "/api/v0/work-items", form, 202),
      path = `/api/v0/runs/${runId}`;
    expect(await (await send(f, foreign.token, "claim")).json()).toEqual({ job: null });
    const tokens = [token, competitor.token],
      results = await Promise.all(tokens.map((t) => claim(f, t)));
    expect(results.filter(Boolean)).toHaveLength(1);
    const claimant = results[0] ? token : competitor.token,
      other = results[0] ? competitor.token : token;
    expect(results.find(Boolean)).toMatchObject({
      runId,
      revision: 1,
      title: form.title,
      repo: form.repo,
    });
    const live = await c.json<RunDetailResponse>("GET", path);
    const grant = live.events.find((e) => e.type === "lease.granted")!;
    expect(grant.payload).toMatchObject({
      runId,
      pool: "local-runner",
      stage: { id: "implement", attempt: 1 },
    });
    expect(
      live.events.find((e) => e.type === "stage.started" && e.payload.stage.id === "implement")
        ?.payload,
    ).toMatchObject({ leaseId: grant.payload.leaseId, runner: "local", isolation: "direct" });
    const renewal = { runId, revision: 1, leaseId: grant.payload.leaseId };
    expect((await send(f, other, "progress", renewal)).status).toBe(409);
    expect((await send(f, claimant, "progress", { ...renewal, leaseId: "stale" })).status).toBe(
      409,
    );
    const originalExpiry = Date.parse(grant.payload.expiresAt);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => originalExpiry - 60_000);
    try {
      expect((await send(f, claimant, "progress", renewal)).status).toBe(200);
      clock.mockImplementation(() => originalExpiry + 1);
      expect(await claim(f, other)).toBeNull();
    } finally {
      clock.mockRestore();
    }
    const renewed = (await c.json<RunDetailResponse>("GET", path)).events.find(
      (e) => e.type === "lease.renewed",
    )!;
    expect(Date.parse(renewed.payload.expiresAt)).toBeGreaterThan(
      Date.parse(grant.payload.expiresAt),
    );
    const diff =
      "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-old\n+new\n";
    const report = {
      runId,
      revision: 1,
      outcome: "prepared",
      diff,
      summary: "Readme update",
      ...attestation,
      leaseId: renewal.leaseId,
    };
    for (const t of [foreign.token, other])
      expect((await send(f, t, "report", report)).status).toBe(409);
    expect((await send(f, claimant, "report", { ...report, revision: 2 })).status).toBe(409);
    expect((await send(f, claimant, "report", { ...report, diff: " " })).status).toBe(400);
    expect(
      (await send(f, claimant, "report", { ...report, diff: "é".repeat(1024 * 1024 + 1) })).status,
    ).toBe(400);
    for (const invalid of [
      { transcript: "not json" },
      { evidence: undefined },
      { results: undefined },
      { treeSha: undefined },
      { results: { tests: "pass" } },
      { evidence: { tests: "test" } },
      { transcript: "{}" },
      { telemetry: { harness: "codex", costUsd: -1, activeMs: 0 } },
    ])
      expect((await send(f, claimant, "report", { ...report, ...invalid })).status).toBe(400);
    expect((await send(f, claimant, "report", report)).status).toBe(200);
    expect((await send(f, claimant, "report", report)).status).toBe(200);
    expect((await send(f, claimant, "report", { ...report, summary: "changed" })).status).toBe(409);
    const detail = await c.json<RunDetailResponse>("GET", path),
      approval = detail.approvals![0]!;
    for (const e of detail.events) expect(validate("Event", e).ok).toBe(true);
    expect(
      detail.events.filter((e) => e.type === "stage.started" && e.payload.stage.id === "implement"),
    ).toHaveLength(1);
    expect(detail.events.find((e) => e.type === "lease.released")?.payload).toMatchObject({
      leaseId: grant.payload.leaseId,
    });
    expect(detail.run.status).toBe("awaiting_approval");
    expect(JSON.stringify(await c.json("GET", "/api/v0/inbox"))).toContain(runId);
    expect(approval.bindsTo).toContainEqual({ name: "change", hash: digest(diff) });
    expect(await (await c.request("GET", `/api/v0/blobs/${digest(diff)}`)).text()).toBe(diff);
    await c.json(
      "POST",
      `${path}/actions`,
      {
        kind: "decide",
        decision: "approve",
        approvalId: approval.approvalId,
        bindsTo: approval.bindsTo,
      },
      202,
    );
    let status = detail.run.status;
    for (let i = 0; i < 100 && status !== "succeeded"; i++) {
      await new Promise((r) => setTimeout(r, 10));
      status = (await c.json<RunDetailResponse>("GET", path)).run.status;
    }
    expect(status).toBe("succeeded");
  } finally {
    await f.close();
  }
});

it("records baseline-tolerated checks as inconclusive with the base commit, not as passes", async () => {
  const f = await fixture();
  try {
    const c = f.client();
    await c.register();
    const w = await c.workspace(),
      root = `/api/hosted/workspaces/${w.id}`;
    await c.json("POST", `${root}/repos`, repo, 201);
    const { token } = await enroll(c, w.id);
    await send(f, token, "heartbeat", { capabilities: { claude: true } });
    const form = { title: "Revise the readme", repo: repo.fullName };
    await c.json("POST", "/api/v0/estimate", form);
    const { runId } = await c.json<{ runId: string }>("POST", "/api/v0/work-items", form, 202),
      path = `/api/v0/runs/${runId}`;
    const job = await claimJob(f, token);
    expect(job).toMatchObject({ runId, revision: 1 });
    const diff =
      "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-old\n+new\n";
    const baseSha = "a".repeat(40);
    const report = {
      runId,
      revision: 1,
      outcome: "prepared",
      diff,
      summary: "Readme update",
      ...attestation,
      leaseId: job.leaseId,
      results: { ...passing.results, tests: "inconclusive" },
      evidence: {
        ...passing.evidence,
        tests: "pnpm run test failed on proposed changes and also fails on the base.",
      },
      baselineFailures: ["tests"],
      baseSha,
    };
    for (const invalid of [
      { baselineFailures: ["secret_scan"] },
      { baselineFailures: "tests" },
      { baseSha: "HEAD" },
    ])
      expect((await send(f, token, "report", { ...report, ...invalid })).status).toBe(400);
    expect((await send(f, token, "report", report)).status).toBe(200);
    const detail = await c.json<RunDetailResponse>("GET", path);
    for (const e of detail.events) expect(validate("Event", e).ok).toBe(true);
    const results = Object.fromEntries(
      detail.events.flatMap((e) =>
        e.type === "gate.result_recorded" ? [[e.payload.gate, e.payload]] : [],
      ),
    );
    expect(results.tests).toMatchObject({ result: "inconclusive", baseSha });
    for (const gate of ["protected_paths", "secret_scan", "typecheck", "lint"])
      expect(results[gate]).toMatchObject({ result: "pass", baseSha });
    expect(detail.events.find((e) => e.type === "gate.pass_completed")?.payload).toMatchObject({
      outcome: "inconclusive",
    });
    expect(detail.run.status).toBe("awaiting_approval");
    const approval = detail.approvals![0]!;
    await c.json(
      "POST",
      path + "/actions",
      {
        kind: "decide",
        decision: "approve",
        approvalId: approval.approvalId,
        bindsTo: approval.bindsTo,
      },
      409,
    );
    expect((await c.json<RunDetailResponse>("GET", path)).run.status).toBe("awaiting_approval");
  } finally {
    await f.close();
  }
});

it("verifies setup tokens and queues BYO work before a runner connects", async () => {
  const f = await fixture({ executor: byoExecutor, executorMode: "byo_worker" });
  try {
    const c = f.client();
    await c.register();
    const w = await c.workspace(),
      root = `/api/hosted/workspaces/${w.id}`;
    const { key } = await c.json<{ key: { id: string } }>("PUT", `${root}/model-keys`, {
      ...model,
      secret: "sk-ant-oat01-test-token-example",
      authKind: "subscription",
    });
    await c.json("POST", `${root}/model-keys/${key.id}/verify`, {});
    await c.json("POST", `${root}/repos`, repo, 201);
    const { runId } = await c.json<{ runId: string }>(
      "POST",
      "/api/v0/work-items",
      { title: "Preview runner" },
      202,
    );
    const path = `/api/v0/runs/${runId}`,
      { token } = await enroll(c, w.id);
    // This queued instruction belongs to revision 1. The next claim must only
    // include the reviewer's request for changes.
    await c.json("POST", path + "/actions", { kind: "guide", message: "First draft" }, 202);
    const caps = { docker: false, claude: true, codex: false };
    await runRunner(
      { url: f.origin, token, once: true, dryRun: true },
      { capabilities: caps, log: () => {} },
    );
    const afterDryRun = await c.json<RunDetailResponse>("GET", path);
    expect(
      afterDryRun.events.some(
        (e) => e.type === "lease.granted" || e.type === "gate.result_recorded",
      ),
    ).toBe(false);
    const first = await claimJob(f, token);
    expect(
      (
        await send(f, token, "report", {
          runId,
          revision: 1,
          leaseId: first.leaseId,
          outcome: "prepared",
          diff: "+test",
          summary: "test",
          ...attestation,
        })
      ).status,
    ).toBe(200);
    const detail = await c.json<RunDetailResponse>("GET", path),
      approval = detail.approvals![0]!;
    await c.json(
      "POST",
      `${path}/actions`,
      {
        kind: "decide",
        decision: "request_changes",
        comment: "Add more detail",
        approvalId: approval.approvalId,
        bindsTo: approval.bindsTo,
      },
      202,
    );
    const job = await claimJob(f, token);
    expect(job).toMatchObject({ runId, revision: 2, feedback: "Add more detail" });
    expect(
      (
        await send(f, token, "report", {
          runId,
          revision: 2,
          leaseId: job.leaseId,
          outcome: "failed",
          error: "test-token-sensitive-detail",
          reasonCode: "agent_failed",
        })
      ).status,
    ).toBe(200);
    const result = await c.json<RunDetailResponse>("GET", path);
    expect(result.run.status).toBe("failed");
    expect(JSON.stringify(result)).toContain("Local coding CLI failed while preparing changes.");
    expect(JSON.stringify(result)).not.toContain("test-token-sensitive-detail");
  } finally {
    await f.close();
  }
});

it("prepares a real git diff in a temporary clone and leaves the operator checkout intact", async () => {
  const f = await fixture(),
    dir = join(f.dir, "checkout"),
    signal = new AbortController().signal;
  try {
    await mkdir(dir);
    const git = (...args: string[]) => execute("git", args, dir, signal);
    await git("init");
    await git("remote", "add", "origin", "https://example.test/acme/service.git");
    await writeFile(join(dir, "README.md"), "old\n");
    await writeFile(join(dir, "package.json"), JSON.stringify({ scripts: { test: "echo tests" } }));
    await git("add", ".");
    await git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "-m",
      "Initial",
    );
    const c = f.client();
    await c.register();
    const w = await c.workspace();
    const { token } = await enroll(c, w.id);
    await send(f, token, "heartbeat", { capabilities: { claude: true } });
    await c.json("POST", `/api/hosted/workspaces/${w.id}/repos`, repo, 201);
    const { runId } = await c.json<{ runId: string }>(
      "POST",
      "/api/v0/work-items",
      { title: "Update readme" },
      202,
    );
    let checked = false;
    await runRunner(
      { url: f.origin, token, repoDir: dir, once: true },
      {
        capabilities: { claude: true, docker: true, codex: false },
        log: () => {},
        exec: (program, ...args) => {
          if (program === "docker") {
            expect(args[0].at(-1)).toBe("test");
            expect(args[0]).toContain("none");
            checked = true;
            return Promise.resolve("");
          }
          return program === "claude"
            ? Promise.resolve(
                "Here is the change.\n```diff\ndiff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-old\n+new\n```\nDone.",
              )
            : execute(program, ...args);
        },
      },
    );
    const detail = await c.json<RunDetailResponse>("GET", `/api/v0/runs/${runId}`);
    expect(detail.run.status).toBe("awaiting_approval");
    expect(
      detail.events
        .filter((e) => e.type === "gate.result_recorded" && e.payload.result === "inconclusive")
        .map((e) => e.payload),
    ).toMatchObject([{ gate: "typecheck" }, { gate: "lint" }]);
    const approval = detail.approvals?.[0];
    if (!approval) throw Error("Missing review");
    await c.json(
      "POST",
      `/api/v0/runs/${runId}/actions`,
      {
        kind: "decide",
        decision: "approve",
        approvalId: approval.approvalId,
        bindsTo: approval.bindsTo,
      },
      409,
    );
    expect(checked).toBe(true);
    expect(await readFile(join(dir, "README.md"), "utf8")).toBe("old\n");
  } finally {
    await f.close();
  }
});

it("reassigns an expired lease and requires a different eligible reviewer in a shared workspace", async () => {
  const f = await fixture();
  try {
    const c = f.client(),
      reviewer = f.client();
    await c.register();
    const w = await c.workspace();
    const root = `/api/hosted/workspaces/${w.id}`,
      email = "second@example.test";
    await reviewer.register(email);
    await c.addMember(w.id, reviewer, { email, role: "reviewer" });
    await reviewer.json("POST", `${root}/select`, {});
    await c.json("POST", `${root}/repos`, repo, 201);
    const first = await enroll(c, w.id),
      second = await enroll(c, w.id);
    await send(f, first.token, "heartbeat", { capabilities: { codex: true } });
    const { runId } = await c.json<{ runId: string }>(
      "POST",
      "/api/v0/work-items",
      { title: "Use local credentials" },
      202,
    );
    expect(await claim(f, first.token)).toMatchObject({ runId, revision: 1 });
    const expired = Date.now() + 6 * 60_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => expired);
    try {
      const next = await claimJob(f, second.token);
      expect(next).toMatchObject({ runId, revision: 1 });
      const report = {
        runId,
        revision: 1,
        outcome: "prepared",
        diff: "+patch",
        summary: "Updated.",
        ...attestation,
        leaseId: next.leaseId,
      };
      expect((await send(f, first.token, "report", report)).status).toBe(409);
      expect((await send(f, second.token, "report", report)).status).toBe(200);
    } finally {
      clock.mockRestore();
    }
    const path = `/api/v0/runs/${runId}`;
    const detail = await c.json<RunDetailResponse>("GET", path);
    expect(detail.events.filter((e) => e.type.startsWith("lease.")).map((e) => e.type)).toEqual([
      "lease.granted",
      "lease.expired",
      "lease.granted",
      "lease.released",
    ]);
    expect(
      detail.events.filter((e) => e.type === "stage.started" && e.payload.stage.id === "implement"),
    ).toHaveLength(1);
    expect((await c.json<RunDetailResponse>("GET", path)).approvals?.[0]?.viewer.canDecide).toBe(
      false,
    );
    expect(
      (await reviewer.json<RunDetailResponse>("GET", path)).approvals?.[0]?.viewer.canDecide,
    ).toBe(true);
  } finally {
    await f.close();
  }
});

it("stores optional heartbeat metadata through legacy updates and rejects invalid fields", async () => {
  const f = await fixture();
  try {
    const c = f.client();
    await c.register();
    const { id } = await c.workspace();
    const { token } = await enroll(c, id);
    const metadata = { version: "0.1.0", arch: "arm64", libc: "musl", isolation: "preisolated" };
    expect((await send(f, token, "heartbeat", { capabilities: metadata })).status).toBe(200);
    expect((await send(f, token, "heartbeat", { capabilities: { claude: true } })).status).toBe(
      200,
    );
    for (const invalid of [
      { isolation: "invalid" },
      { arch: [] },
      { libc: " " },
      { version: "1".repeat(100) },
    ]) {
      expect(
        (await send(f, token, "heartbeat", { capabilities: { claude: false, ...invalid } })).status,
      ).toBe(400);
    }
    const result = await c.json<{ runners: LocalRunnerView[] }>(
      "GET",
      `/api/hosted/workspaces/${id}/runners`,
    );
    expect(result.runners[0]?.capabilities).toEqual({
      ...metadata,
      claude: true,
      docker: false,
      codex: false,
    });
  } finally {
    await f.close();
  }
});

const localJob: Job = { runId: "r_local", revision: 1, title: "Update docs", repo: repo.fullName };
const localCaps = { claude: true, codex: false, docker: false };
async function checkout() {
  const dir = await mkdtemp(join(tmpdir(), "sf-runner-test-"));
  const signal = new AbortController().signal;
  const git = (...args: string[]) => execute("git", args, dir, signal);
  await git("init");
  await git("remote", "add", "origin", "git@example.test:acme/service.git");
  await writeFile(join(dir, "README.md"), "original\n");
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ packageManager: "pnpm@10.0.0", scripts: { check: "astro check" } }),
  );
  await git("add", ".");
  await git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-m",
    "Initial",
  );
  const prepare = (
    handler: Exec,
    options: RunnerOptions = {},
    caps: RunnerCapabilities = localCaps,
  ) =>
    prepareChange(
      localJob,
      dir,
      caps,
      (program, ...args) =>
        program === "git" ? execute(program, ...args) : handler(program, ...args),
      signal,
      options,
    );
  return { dir, prepare, git, close: () => rm(dir, { recursive: true, force: true }) };
}

it("collects direct edits and new files from Claude and Codex without touching the source checkout", async () => {
  const r = await checkout();
  try {
    for (const agent of ["claude", "codex"] as const) {
      const change = await r.prepare(
        async (program, args, cwd) => {
          expect(program).toBe(agent);
          expect(args).toContain(
            agent === "claude" ? "Read,Glob,Grep,Edit,Write" : "workspace-write",
          );
          await writeFile(join(cwd, "README.md"), "updated\n");
          await writeFile(join(cwd, "new.md"), "created\n");
          await symlink("future.md", join(cwd, "latest"));
          return "Updated docs.";
        },
        { checks: "skip" },
        { ...localCaps, claude: agent === "claude", codex: true },
      );
      expect(change.transcript?.split("\n").map((line) => JSON.parse(line).type)).toEqual([
        "turn.started",
        "session.started",
        "message.completed",
        "turn.completed",
      ]);
      expect(change.diff).toContain("+created");
      expect(change.diff).toContain("-original");
      expect(change.evidence).toEqual({
        tests: "Skipped by operator (--skip-checks).",
        typecheck: "Skipped by operator (--skip-checks).",
        lint: "Skipped by operator (--skip-checks).",
        protected_paths: "Checked changed paths for protected configuration.",
        secret_scan: "Scanned the patch for credential patterns.",
      });
    }
    expect(await r.git("status", "--porcelain")).toBe("");
  } finally {
    await r.close();
  }
});

it("rejects unsafe, invalid and empty proposals even when scripts are skipped", async () => {
  const r = await checkout();
  try {
    const cases: [string, (dir: string) => Promise<unknown>][] = [
      ["symlink_escape", (dir) => symlink(r.dir, join(dir, "outside"))],
      ["symlink_escape", (dir) => symlink(".git/config", join(dir, "internal"))],
      ["protected_path", (dir) => writeFile(join(dir, ".env.local"), "sample")],
      ["secret_detected", (dir) => writeFile(join(dir, "key"), "sfr_" + "a".repeat(43))],
      ["no_changes", async () => "Done"],
      ["patch_invalid", async () => "diff --git invalid"],
    ];
    for (const [code, edit] of cases) {
      await expect(
        r.prepare(async (_p, _a, cwd) => String(await edit(cwd)), { checks: "skip" }),
      ).rejects.toMatchObject({ code });
    }
  } finally {
    await r.close();
  }
});

it("requires explicit pre-isolation for pnpm on macOS and isolates manifest and lockfile edits", async () => {
  const r = await checkout();
  try {
    await mkdir(join(r.dir, "node_modules"));
    let changedFile = "";
    const calls: string[] = [];
    const exec: Exec = async (program, args, cwd, _signal, input) => {
      calls.push(program);
      if (program === "claude") {
        await writeFile(join(cwd, "README.md"), "updated\n");
        if (changedFile === "package.json")
          await writeFile(
            join(cwd, changedFile),
            JSON.stringify({ scripts: { check: "echo modified" } }),
          );
        else if (changedFile) await writeFile(join(cwd, changedFile), "updated");
      } else if (program === "pnpm") {
        expect(args).toEqual(["run", "check"]);
        expect(await realpath(join(cwd, "node_modules"))).not.toBe(
          await realpath(join(r.dir, "node_modules")),
        );
      } else if (program === "docker") {
        if (args[0] === "build") {
          expect(args).toEqual(["build", "--quiet", "-"]);
          expect(input).toContain("FROM node:24-alpine");
          expect(input).toContain("corepack install -g pnpm@10.0.0");
          return "sha256:test-image";
        }
        expect(args).toContain("sha256:test-image");
        expect(args).toContain("none");
        expect(args.join(" ")).not.toContain(":/repo/node_modules");
      } else throw Error("Unexpected program");
      return "";
    };
    const caps = { ...localCaps, os: "darwin" };
    expect((await r.prepare(exec, { isolation: "preisolated" }, caps)).evidence.tests).toBe(
      "pnpm run check exited successfully (pre-isolated sandbox).",
    );
    for (changedFile of ["package.json", "pnpm-lock.yaml"])
      await expect(r.prepare(exec, {}, caps)).rejects.toMatchObject({ code: "docker_required" });
    await r.prepare(exec, {}, { ...caps, docker: true });
    expect(calls).toEqual(["claude", "pnpm", "claude", "claude", "claude", "docker", "docker"]);
  } finally {
    await r.close();
  }
});

it("leaves a job queued when a runner checks out an unrelated repository", async () => {
  const f = await fixture();
  try {
    const c = f.client();
    await c.register();
    const w = await c.workspace();
    await c.json("POST", `/api/hosted/workspaces/${w.id}/repos`, repo, 201);
    const { token } = await enroll(c, w.id);
    expect(await (await send(f, token, "heartbeat", { capabilities: localCaps })).json()).toEqual({
      ok: true,
      workspaceName: "Acme",
      repos: [repo.fullName],
      claimByRepo: true,
    });
    const { runId } = await c.json<{ runId: string }>(
      "POST",
      "/api/v0/work-items",
      { title: "Update docs" },
      202,
    );
    const logs: string[] = [];
    await runRunner(
      { url: f.origin, token, repoDir: f.dir, once: true },
      {
        capabilities: localCaps,
        log: (line) => logs.push(line),
        exec: async () => "git@example.test:other/checkout.git",
      },
    );
    expect(logs.join("\n")).toContain("Warning: --repo-dir origin other/checkout");
    expect(logs.join("\n")).not.toContain("Claimed");
    const detail = await c.json<RunDetailResponse>("GET", `/api/v0/runs/${runId}`);
    expect(detail.run.status).toBe("running");
    expect(detail.events.some((e) => e.type === "lease.granted")).toBe(false);
  } finally {
    await f.close();
  }
});

it("retains bounded, redacted stderr locally", async () => {
  const error = await execute(
    "sh",
    [
      "-c",
      "echo 'failure sk-ant-test-token-example Bearer test-token sfr_example ghp_example' >&2; exit 1",
    ],
    ".",
    new AbortController().signal,
  ).catch((e) => String(e));
  expect(error).toContain("failure [redacted]");
  expect(error).not.toMatch(/test-token|sfr_|ghp_|sk-ant-/);
});

it("uses a generic reason for missing, inherited and arbitrary reason codes", () => {
  for (const code of [
    undefined,
    "__proto__",
    "constructor",
    "test-token-sensitive-detail",
    ["timeout"],
  ])
    expect(failureDetail(code)).toBe("The local runner could not prepare this revision.");
});

it("reports the preparation deadline without uploading local diagnostic text", async () => {
  const r = await checkout();
  try {
    let report: unknown;
    await runRunner(
      {
        url: "http://localhost",
        token: "test-token-runner",
        repoDir: r.dir,
        once: true,
        timeoutMs: 1,
      },
      {
        capabilities: localCaps,
        log: () => {},
        fetch: async (url, init) => {
          if (String(url).endsWith("/heartbeat"))
            return Response.json({ workspaceName: "Test", repos: [repo.fullName] });
          if (String(url).endsWith("/claim")) return Response.json({ job: localJob });
          report = JSON.parse(String(init?.body));
          return Response.json({ ok: true });
        },
        exec: async (program, args, cwd, signal) => {
          if (program === "claude") {
            await new Promise((resolve) => setTimeout(resolve, 5));
            signal.throwIfAborted();
          }
          return execute(program, args, cwd, signal);
        },
      },
    );
    expect(report).toEqual({
      runId: localJob.runId,
      revision: 1,
      outcome: "failed",
      reasonCode: "timeout",
    });
  } finally {
    await r.close();
  }
});

it("streams recorded CLI turns and reports their redacted evidence and usage across preparation outcomes", async () => {
  const r = await checkout();
  const f = await fixture();
  try {
    const c = f.client();
    await c.register();
    const w = await c.workspace();
    await c.json("POST", `/api/hosted/workspaces/${w.id}/repos`, repo, 201);
    const { token } = await enroll(c, w.id);
    const caps = { ...localCaps, codex: true, docker: true };
    await send(f, token, "heartbeat", { capabilities: caps });
    for (const mode of ["claude", "codex", "checks_failed", "secret_detected"] as const) {
      const agent = mode === "codex" ? "codex" : "claude";
      const fixturePath = agent === "codex" ? "codex/simple.jsonl" : "claude/edit_files.jsonl";
      const secret = "ghp_testtokenfixture";
      const stream = (
        await readFile(
          new URL(`../../../packages/harness/fixtures/${fixturePath}`, import.meta.url),
          "utf8",
        )
      ).replace("File created successfully", `Bearer ${secret} created successfully`);
      const { runId } = await c.json<{ runId: string }>(
        "POST",
        "/api/v0/work-items",
        { title: `Update readme for ${mode}` },
        202,
      );
      let live = false;
      await runRunner(
        {
          url: f.origin,
          token,
          repoDir: r.dir,
          once: true,
          agent,
          checks: mode === "checks_failed" ? "docker" : "skip",
          onEvent: (e) => {
            if (e.type === "session.started") live = true;
          },
        },
        {
          capabilities: caps,
          log: () => {},
          exec: async (program, args, cwd, signal, input, chunk) => {
            if (program === "git") return execute(program, args, cwd, signal, input);
            if (program === "docker") throw Error("test-token-sensitive-detail");
            expect(args).toContain(agent === "codex" ? "--json" : "stream-json");
            for (let i = 0; i < stream.length; i += 97)
              chunk!(Buffer.from(stream.slice(i, i + 97)));
            expect(live).toBe(true);
            await writeFile(
              join(cwd, "README.md"),
              mode === "secret_detected" ? "sfr_" + "a".repeat(43) : "updated",
            );
            return "";
          },
        },
      );
      const detail = await c.json<RunDetailResponse>("GET", `/api/v0/runs/${runId}`);
      const failure = mode.endsWith("failed") || mode === "secret_detected";
      expect(detail.run.status).toBe(failure ? "failed" : "awaiting_approval");
      const completion = detail.events.find(
        (e) => e.type === "stage.completed" && e.payload.stage.id === "implement",
      );
      expect(completion?.payload).toMatchObject({
        outcome: failure ? "failed" : "succeeded",
        ...(failure && { error: { code: mode } }),
      });
      expect(detail.events.some((e) => e.type === "lease.released")).toBe(true);
      expect(JSON.stringify(detail)).not.toContain("test-token-sensitive-detail");
      for (const e of detail.events) expect(validate("Event", e).ok).toBe(true);
      expect(detail.run.cost).toMatchObject(
        agent === "codex"
          ? { usd: 0, inputTokens: 11234, outputTokens: 12 }
          : { usd: 0.0421, inputTokens: 42334, outputTokens: 209 },
      );
      expect(detail.run.time.activeMs).toBeGreaterThanOrEqual(0);
      if (mode === "secret_detected") {
        expect(detail.transcripts ?? []).toHaveLength(0);
        continue;
      }
      const link = detail.transcripts![0]!;
      expect(link.stage).toEqual({ id: "implement", attempt: 1 });
      const res = await c.request("GET", `/api/v0/blobs/${link.hash}`);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(secret);
      const types = text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).type);
      for (const type of [
        "session.started",
        "message.completed",
        "turn.completed",
        ...(agent === "claude" ? ["tool.started", "tool.completed", "file.changed"] : []),
      ])
        expect(types).toContain(type);
    }
  } finally {
    await r.close();
    await f.close();
  }
}, 20000);

it("redacts structured and plain-text credentials and keeps a terminal record at the transcript limit", () => {
  const sensitive = [
    "sfr_test-token-example",
    "sk-ant-test-token-example",
    "sk-test-token-example",
    "github_pat_test_token_example",
    "ghp_testtokenexample",
    "Bearer test-token-sensitive",
    "https://operator:test-token-password@example.test",
    "-----BEGIN PRIVATE KEY-----\ntest-token-private-material\n-----END PRIVATE KEY-----",
  ].join("\n");
  const plain = captureTurn("claude", "local").finish(sensitive, false);
  expect(plain.transcript).not.toMatch(/test.token|PRIVATE KEY|operator:/);
  const turn = captureTurn("codex", "local");
  const lines = [
    { type: "thread.started", thread_id: "local" },
    { type: "turn.started" },
    { type: "item.completed", item: { id: "small", type: "agent_message", text: sensitive } },
    {
      type: "item.completed",
      item: { id: "large", type: "agent_message", text: "é".repeat(1024 * 1024) },
    },
    { type: "turn.completed", usage: { input_tokens: 2, output_tokens: 3 } },
  ]
    .map((v) => JSON.stringify(v))
    .join("\n");
  const trace = turn.finish(lines, false);
  expect(trace.transcript).not.toMatch(/test.token|PRIVATE KEY|operator:/);
  expect(Buffer.byteLength(trace.transcript)).toBeLessThanOrEqual(1536 * 1024);
  expect(JSON.parse(trace.transcript.split("\n").at(-1)!)).toMatchObject({
    type: "turn.completed",
    status: "completed",
  });
});

it("retains the recorded Claude reasoning and Read calls when the agent makes no changes", async () => {
  const r = await checkout();
  try {
    const stream = await readFile(
      new URL(
        "../../../packages/harness/fixtures/claude/tool_call_read_only.jsonl",
        import.meta.url,
      ),
      "utf8",
    );
    const error = await r.prepare(async () => stream, { checks: "skip" }).catch((e) => e);
    expect(error).toMatchObject({
      code: "no_changes",
      telemetry: { harness: "claude-code", model: "claude-sonnet-4-6" },
    });
    const records = (error.transcript as string).split("\n").map((line) => JSON.parse(line));
    expect(records).toContainEqual(expect.objectContaining({ type: "tool.started", name: "Read" }));
    expect(records).toContainEqual(
      expect.objectContaining({ type: "message.completed", channel: "reasoning" }),
    );
  } finally {
    await r.close();
  }
});

it("rejects unsupported workflows and unconfigured BYO execution before admitting work", async () => {
  for (const options of [
    { executorMode: "byo_worker" as const },
    { executorMode: "simulated" as const },
  ]) {
    const f = await fixture(options);
    try {
      const c = f.client();
      await c.register();
      const { id } = await c.workspace();
      const root = `/api/hosted/workspaces/${id}`;
      await c.json("PUT", root + "/model-keys", model);
      await c.json("POST", root + "/repos", repo, 201);
      const list = await c.json<{ name: string }[]>("GET", "/api/v0/workflows");
      expect(list.map((w) => w.name)).toEqual(["dev.issue-to-pr"]);
      const form = {
        title: "Check a PR",
        workflow: options.executorMode === "simulated" ? "verify.pull-request" : "dev.issue-to-pr",
      };
      await c.json("POST", "/api/v0/work-items", form, 400);
      const { token } = await enroll(c, id);
      expect(await claim(f, token)).toBeNull();
    } finally {
      await f.close();
    }
  }
});

it("fences a reclaimed revision even when the same runner omits its lease ID", async () => {
  const f = await fixture();
  try {
    const c = f.client();
    await c.register();
    const { id } = await c.workspace();
    await c.json("POST", `/api/hosted/workspaces/${id}/repos`, repo, 201);
    const { token } = await enroll(c, id);
    await send(f, token, "heartbeat", { capabilities: localCaps });
    const { runId } = await c.json<{ runId: string }>(
      "POST",
      "/api/v0/work-items",
      { title: "Reclaim" },
      202,
    );
    const first = await claimJob(f, token);
    const later = Date.now() + 360000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => later);
    try {
      const next = await claimJob(f, token);
      expect(next.leaseId).not.toBe(first.leaseId);
      for (const leaseId of [undefined, first.leaseId]) {
        for (const action of ["progress", "report"])
          expect(
            (await send(f, token, action, { runId, revision: 1, leaseId, outcome: "failed" }))
              .status,
          ).toBe(409);
      }
      expect((await send(f, token, "progress", next)).status).toBe(200);
    } finally {
      clock.mockRestore();
    }
  } finally {
    await f.close();
  }
});

it("independently verifies BYO reports and reruns only the bound gate on the approved tree", async () => {
  const diff = "+checked",
    hash = digest(diff),
    target = { baseSha: attestation.baseSha, treeSha: attestation.treeSha };
  const apply = vi.fn(byoExecutor.apply);
  const f = await fixture({
    executorMode: "byo_worker",
    executor: {
      ...byoExecutor,
      apply,
      async verify(task, sha, bytes) {
        expect(task.target).toEqual(target);
        expect(sha).toBe(hash);
        expect(new TextDecoder().decode(bytes)).toBe(diff);
        return { ...passing, results: { ...passing.results, tests: "fail" } };
      },
      async rerun(task, sha, selected) {
        expect(task).toMatchObject({ revision: 1, target });
        expect(sha).toBe(hash);
        expect(selected).toEqual(["tests"]);
        return { tests: { result: "pass", evidence: "Independently reran tests" } };
      },
    },
  });
  try {
    const c = f.client();
    await c.register();
    const { id } = await c.workspace();
    await c.json("POST", `/api/hosted/workspaces/${id}/repos`, repo, 201);
    const { token } = await enroll(c, id);
    await send(f, token, "heartbeat", { capabilities: localCaps });
    const { runId } = await c.json<{ runId: string }>(
      "POST",
      "/api/v0/work-items",
      { title: "Check again" },
      202,
    );
    const path = "/api/v0/runs/" + runId,
      job = await claimJob(f, token);
    expect(
      (
        await send(f, token, "report", {
          ...job,
          ...attestation,
          diff,
          summary: "test",
          outcome: "prepared",
        })
      ).status,
    ).toBe(200);
    const before = await c.json<RunDetailResponse>("GET", path);
    const approval = before.approvals?.[0];
    if (!approval) throw Error("Missing review");
    expect(approval.bindsTo.some((b) => b.name === "verification")).toBe(true);
    const decision = {
      kind: "decide",
      decision: "approve",
      approvalId: approval.approvalId,
      bindsTo: approval.bindsTo,
    };
    await c.json("POST", path + "/actions", decision, 409);
    expect(apply).not.toHaveBeenCalled();
    await c.json("POST", path + "/actions", { kind: "rerun_gate", gate: "tests" }, 202);
    const after = await c.json<RunDetailResponse>("GET", path);
    const results = after.events.filter((e) => e.type === "gate.result_recorded");
    expect(results).toHaveLength(6);
    expect(results.at(-1)?.payload).toMatchObject({
      gate: "tests",
      stage: { attempt: 1 },
      result: "pass",
      artifactHash: hash,
      baseSha: target.baseSha,
    });
    await c.json("POST", path + "/actions", decision, 202);
    for (let i = 0; i < 100 && !apply.mock.calls.length; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0]?.[0]).toMatchObject({ revision: 1, target });
    expect(apply.mock.calls[0]?.[1]).toBe(hash);
  } finally {
    await f.close();
  }
});
