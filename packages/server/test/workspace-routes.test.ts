import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  API_ROUTES,
  type AwayModePolicy,
  type CiStewardStatus,
  type PatchSelectionResult,
} from "@agentrail/contracts";
import { gitChangeHash } from "@agentrail/workflow";
import { afterEach, expect, it, vi } from "vitest";
import {
  createApp,
  memorySource,
  type ReplaceRevision,
  type StewardHost,
  type WorkspaceOptions,
} from "../src/index.ts";
import { parseWorkItem } from "../src/requests.ts";
import { demoEvents, NOW, ORIGIN, OWNER, PORT } from "./helpers.ts";

const dirs: string[] = [];
function temp() {
  const dir = mkdtempSync(join(tmpdir(), "sf-workspace-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const repo = "owner/app";
const id = "r_demo913";
const patchPath = API_ROUTES.patchSelection.replace(":id", id);
const ciPath = API_ROUTES.ciSteward.replace(":id", id);

function client(workspace: WorkspaceOptions, source = memorySource(), me = OWNER) {
  const api = createApp({ source, me, workspace, version: "test", port: () => PORT });
  const request = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
    api.fetch(
      new Request(ORIGIN + path, {
        method,
        headers: { host: `127.0.0.1:${PORT}`, origin: ORIGIN, "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
  return { request, close: api.closeStreams };
}

async function fixture(baseSha = "a".repeat(40), headSha = "b".repeat(40)) {
  const source = memorySource(demoEvents());
  const run = await source.getRun(id);
  if (!run) throw Error("missing seed");
  const git = { repo, ref: "refs/heads/change", baseSha, headSha };
  const hash = gitChangeHash(git);
  const stage = { id: "implement", attempt: 1 };
  run.run.artifact = { name: "change", type: "git/change", hash };
  run.artifacts = [
    {
      type: "git/change",
      name: "change",
      createdAt: new Date(NOW).toISOString(),
      git,
      hash,
      stage,
      pullRequest: { number: 23, url: "https://github.com/owner/app/pull/23" },
    },
  ];
  run.approvals = [
    {
      approvalId: "review",
      stage,
      policy: "human",
      bindsTo: [{ name: "change", hash }],
      status: "satisfied",
      decisions: [],
      excluded: [],
      quorum: [],
      viewer: { canDecide: false },
    },
  ];
  const card = run.evidence[0];
  if (!card) throw Error("no card");
  card.gates = [];
  source.getRun = async (runId) => (runId === id ? structuredClone(run) : undefined);
  const replaceRevision = vi.fn<ReplaceRevision>(async (input) => {
    if (input.reviewed.hash !== run.artifacts?.at(-1)?.hash) return false;
    for (const approval of run.approvals ?? [])
      if (input.invalidateApprovalIds.includes(approval.approvalId))
        approval.status = "invalidated";
    card.gates = card.gates.filter((g) => g.artifactHash !== input.invalidateEvidenceFor);
    run.run.artifact = { name: "change", type: "git/change", hash: input.artifact.hash };
    run.artifacts.push(input.artifact);
    return true;
  });
  const fail = () => {
    card.gates = [
      {
        name: "required_checks",
        kind: "builtin.required_checks",
        state: "done",
        enforcement: "hard_mandatory",
        result: "fail",
        artifactHash: run?.artifacts?.at(-1)?.hash ?? "",
      },
    ];
  };
  return {
    source,
    run,
    card,
    reviewed: { runId: id, hash, baseSha, headSha },
    replaceRevision,
    fail,
  };
}

it("applies selected hunks on the reviewed base without touching the checkout, locks approvals and fences stale writes", async () => {
  const dir = temp();
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd: dir, encoding: "utf8" },
    ).trim();
  git("init", "-q");
  const file = join(dir, "change.txt");
  const lines = Array.from({ length: 40 }, (_, i) => String(i));
  const commit = () => {
    writeFileSync(file, lines.join("\n"));
    git("add", "change.txt");
    git("commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  };
  const base = commit();
  lines[0] = "first\ninserted\r@@ -3 +3 @@ x";
  lines[19] = "rejected";
  lines[39] = "last";
  const head = commit();
  writeFileSync(file, "unsaved");
  const f = await fixture(base, head);
  f.fail();
  let addApproval = false;
  const { request } = client(
    {
      stateDir: temp(),
      patch: {
        repository: () => {
          const approval = f.run.approvals?.[0];
          if (addApproval && approval)
            f.run.approvals?.push({ ...approval, approvalId: "during-patch" });
          return dir;
        },
        replaceRevision: f.replaceRevision,
      },
    },
    f.source,
  );
  const send = (includedIds: string[], reviewed = f.reviewed) =>
    request(patchPath, { reviewed, acceptedIds: ["h1", "h2", "h3"], includedIds });
  expect((await send(["h2"], { ...f.reviewed, headSha: base })).status).toBe(409);
  expect((await send(["h2"], { ...f.reviewed, baseSha: head })).status).toBe(409);
  expect(
    (await request(patchPath, { reviewed: f.reviewed, acceptedIds: ["unknown"], includedIds: [] }))
      .status,
  ).toBe(422);
  expect((await send(["h1", "h2", "h3"])).status).toBe(200);
  expect(f.replaceRevision).not.toHaveBeenCalled();
  addApproval = true;
  const res = await send(["h3"]);
  addApproval = false;
  const selected = (await res.json()) as PatchSelectionResult;
  if (!selected.ok) throw Error(selected.error);
  expect(selected.revision.hash).not.toBe(f.reviewed.hash);
  expect(selected.revision.hash).toBe(
    gitChangeHash({ repo, baseSha: base, headSha: selected.revision.headSha }),
  );
  lines[0] = "0";
  lines[19] = "19";
  expect(git("show", selected.revision.headSha + ":change.txt")).toBe(lines.join("\n"));
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(readFileSync(file, "utf8")).toBe("unsaved");
  expect(f.run.approvals?.[0]?.status).toBe("invalidated");
  expect(f.run.evidence[0]?.gates).toEqual([]);
  expect(f.replaceRevision.mock.calls[0]?.[0]).toMatchObject({
    requireHumanApproval: true,
    invalidateApprovalIds: ["review", "during-patch"],
  });
  expect((await send(["h1"])).status).toBe(409);
  expect(
    (await request(patchPath, { reviewed: selected.revision, acceptedIds: [], includedIds: [] }))
      .status,
  ).toBe(200);
  expect(f.run.artifacts?.at(-1)?.git?.headSha).toBe(base);
}, 120_000);

it("retains a racing third commit after stop and refuses a fourth attempt across reconnects", async () => {
  const f = await fixture();
  const stateDir = temp();
  let notify: Parameters<StewardHost["subscribe"]>[0] = async () => {};
  const third = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const fix = vi.fn<StewardHost["fix"]>(async ({ attempt }) => ({
    headSha: String(attempt).repeat(40),
  }));
  const steward: StewardHost = {
    subscribe: (cb) => {
      notify = cb;
      return () => {};
    },
    fix,
    replaceRevision: async (input) => {
      if (input.artifact.git.headSha === "3".repeat(40)) {
        started.resolve();
        await third.promise;
      }
      return f.replaceRevision(input);
    },
  };
  const { request, close } = client({ stateDir, steward }, f.source);
  const status = async () => (await (await request(ciPath)).json()) as CiStewardStatus;
  const send = (s: CiStewardStatus, action: string) =>
    request(ciPath, { action, scopeId: s.scopeId, expectedGeneration: s.generation });
  const initial = await status();
  expect((await send(initial, "resume")).status).toBe(200);
  expect((await send(initial, "stop")).status).toBe(409);
  await send(await status(), "pause");
  f.fail();
  await notify(id);
  expect(fix).not.toHaveBeenCalled();
  f.card.gates = [];
  await send(await status(), "resume");
  for (const attempt of [1, 2]) {
    f.fail();
    await Promise.all([notify(id), notify(id)]);
    expect(await status()).toMatchObject({
      attempt,
      state: "checking",
      lastCommitSha: String(attempt).repeat(40),
    });
  }
  f.fail();
  const running = notify(id);
  await started.promise;
  const active = await status();
  expect(active).toMatchObject({ attempt: 3, state: "fixing", canStop: true });
  expect((await send(active, "stop")).status).toBe(200);
  expect(await status()).toMatchObject({ state: "stopping" });
  expect(fix.mock.calls[2]?.[0].signal.aborted).toBe(true);
  third.resolve();
  await running;
  const stopped = await status();
  expect(stopped).toMatchObject({
    state: "stopped",
    canEnable: false,
    attempt: 3,
    lastCommitSha: "3".repeat(40),
  });
  expect(stopped.attempts.map((a) => a.outcome)).toEqual(["committed", "committed", "committed"]);
  expect(stopped.attempts.every((a) => a.finishedAt && a.artifactHash)).toBe(true);
  expect(f.replaceRevision.mock.calls.every(([input]) => input.requireHumanApproval)).toBe(true);
  expect((await send(stopped, "resume")).status).toBe(409);
  close();
  const second = client({ stateDir, steward }, f.source);
  f.fail();
  await notify(id);
  expect(await (await second.request(ciPath)).json()).toEqual(stopped);
  expect(fix).toHaveBeenCalledTimes(3);
  second.close();
});

it("persists only personal preferences, fences versions, and expires using server time", async () => {
  let clock = NOW;
  const workspace = { stateDir: temp(), now: () => clock };
  const { request } = client(workspace);
  const path = API_ROUTES.awayMode + "?repo=" + encodeURIComponent(repo);
  const initial = (await (await request(path)).json()) as AwayModePolicy;
  const input = { ...initial, enabled: true, until: new Date(clock + 5000).toISOString() };
  expect(
    (
      await request(
        API_ROUTES.awayMode,
        { ...input, rules: [{ label: "Policy", effect: "hold", recipient: null, locked: true }] },
        "PUT",
      )
    ).status,
  ).toBe(403);
  const writes = await Promise.all([1, 2].map(() => request(API_ROUTES.awayMode, input, "PUT")));
  expect(writes.map((r) => r.status).sort()).toEqual([200, 409]);
  const read = async (who = OWNER) =>
    (await (await client(workspace, undefined, who).request(path)).json()) as AwayModePolicy;
  expect((await read()).enabled).toBe(true);
  expect((await read({ ...OWNER, id: "other" })).enabled).toBe(false);
  clock += 5000;
  const expired = await read();
  expect(expired.enabled).toBe(false);
  expect(expired.version).not.toBe(initial.version);
  expect((await request(API_ROUTES.awayMode, { ...expired, enabled: true }, "PUT")).status).toBe(
    422,
  );
  expect(
    (await request(API_ROUTES.awayMode, { ...expired, allowAutoProceedTiers: ["admin"] }, "PUT"))
      .status,
  ).toBe(400);
});

it("extracts only allowlisted source identifiers without reflecting credentials, queries or fragments", async () => {
  const { request } = client({ stateDir: temp() });
  const resolve = (...urls: string[]) => request(API_ROUTES.sourceResolve, { repo, urls });
  const good = await resolve(
    "https://github.com/owner/app/issues/9?access_token=test-token-sensitive",
    "https://github.com/owner/app/pull/42#test-token",
    "https://linear.app/team/issue/APP-7/test-token",
    "https://team.sentry.io/issues/42/events/" + "a".repeat(32) + "/",
  );
  expect(good.status).toBe(200);
  const body = await good.text();
  expect(body).not.toContain("test-token");
  expect(JSON.parse(body).sources.map((s: { service: string }) => s.service)).toEqual([
    "github",
    "github",
    "linear",
    "sentry",
  ]);
  for (const url of [
    "http://github.com/a/b/issues/3",
    "https://127.0.0.1/",
    "https://test-token@github.com/a/b/issues/3",
    "https://github.com.example.com/a/b/issues/3",
    "https://sentry.io.example.com/issues/1",
    "https://github.com/a/b/issues/3/../../pull/5",
    "https://linear.app:8000/team/issue/APP-7",
  ]) {
    const res = await resolve(url);
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain(url);
  }
});

it("ignores stale evidence, exhausts after three failed revisions, and fences the scope", async () => {
  const f = await fixture();
  let notify: Parameters<StewardHost["subscribe"]>[0] = async () => {};
  const fix = vi.fn<StewardHost["fix"]>(async ({ attempt }) => ({
    headSha: String(attempt).repeat(40),
  }));
  const { request, close } = client(
    {
      stateDir: temp(),
      steward: {
        fix,
        replaceRevision: f.replaceRevision,
        subscribe: (cb) => {
          notify = cb;
          return () => {};
        },
      },
    },
    f.source,
  );
  const get = async () => (await (await request(ciPath)).json()) as CiStewardStatus;
  const initial = await get();
  expect(
    (await request(ciPath, { scopeId: "another#23", expectedGeneration: "0", action: "resume" }))
      .status,
  ).toBe(409);
  expect(
    (await request(ciPath, { scopeId: initial.scopeId, expectedGeneration: "0", action: "enable" }))
      .status,
  ).toBe(400);
  await request(ciPath, { scopeId: initial.scopeId, expectedGeneration: "0", action: "resume" });
  f.fail();
  const stale = f.card.gates;
  await notify(id);
  f.card.gates = stale;
  await notify(id);
  expect(fix).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 3; i++) {
    f.fail();
    await notify(id);
  }
  expect(await get()).toMatchObject({ state: "exhausted", attempt: 3, canEnable: false });
  expect(fix).toHaveBeenCalledTimes(3);
  close();
});

it("cancels an in-flight candidate before it reaches the coordinator", async () => {
  const f = await fixture();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let notify: Parameters<StewardHost["subscribe"]>[0] = async () => {};
  const { request, close } = client(
    {
      stateDir: temp(),
      steward: {
        subscribe: (cb) => {
          notify = cb;
          return () => {};
        },
        replaceRevision: f.replaceRevision,
        fix: async () => {
          started.resolve();
          await finish.promise;
          return { headSha: "c".repeat(40) };
        },
      },
    },
    f.source,
  );
  const get = async () => (await (await request(ciPath)).json()) as CiStewardStatus;
  const send = async (action: string) => {
    const s = await get();
    return request(ciPath, { scopeId: s.scopeId, expectedGeneration: s.generation, action });
  };
  await send("resume");
  f.fail();
  const active = notify(id);
  await started.promise;
  await send("stop");
  finish.resolve();
  await active;
  expect(f.replaceRevision).not.toHaveBeenCalled();
  expect(await get()).toMatchObject({ state: "stopped", attempts: [{ outcome: "canceled" }] });
  close();
});

async function stewardRig() {
  const f = await fixture();
  let notify: Parameters<StewardHost["subscribe"]>[0] = async () => {};
  const fix = vi.fn<StewardHost["fix"]>(async ({ attempt }) => ({
    headSha: String(attempt).repeat(40),
  }));
  const { request, close } = client(
    {
      stateDir: temp(),
      steward: {
        fix,
        subscribe: (cb) => {
          notify = cb;
          return () => {};
        },
        replaceRevision: f.replaceRevision,
      },
    },
    f.source,
  );
  const status = async () => (await (await request(ciPath)).json()) as CiStewardStatus;
  const resume = async () => {
    const s = await status();
    return request(ciPath, {
      scopeId: s.scopeId,
      expectedGeneration: s.generation,
      action: "resume",
    });
  };
  expect((await resume()).status).toBe(200);
  return { ...f, fix, status, resume, close, observe: () => notify(id) };
}

it("observes current evidence on an outside push without resetting the repair budget", async () => {
  const rig = await stewardRig();
  rig.fail();
  await rig.observe();
  const external = rig.run.artifacts?.at(-1);
  if (!external?.git) throw Error("missing change");
  external.git.headSha = "d".repeat(40);
  external.hash = gitChangeHash(external.git);
  rig.run.run.artifact = { name: external.name, type: external.type, hash: external.hash };
  rig.fail();
  const check = rig.card.gates[0];
  if (!check) throw Error("missing check");
  check.result = "pass";
  await rig.observe();
  expect(await rig.status()).toMatchObject({
    state: "watching",
    attempt: 1,
    lastFailureReason: null,
  });
  rig.fail();
  await rig.observe();
  expect(rig.fix.mock.calls[1]?.[0].reviewed.headSha).toBe(external.git.headSha);
  expect(await rig.status()).toMatchObject({ state: "checking", attempt: 2 });
  rig.close();
});

it("stops completed runs before repair or replacement", async () => {
  for (const phase of ["before", "during"]) {
    const rig = await stewardRig();
    if (phase === "before") rig.run.run.status = "succeeded";
    else
      rig.fix.mockImplementation(async () => {
        rig.run.run.status = "canceled";
        return { headSha: "c".repeat(40) };
      });
    rig.fail();
    await rig.observe();
    expect(rig.fix).toHaveBeenCalledTimes(phase === "before" ? 0 : 1);
    expect(rig.replaceRevision).not.toHaveBeenCalled();
    expect(await rig.status()).toMatchObject({
      state: "stopped",
      enabled: false,
      canEnable: false,
    });
    expect((await rig.resume()).status).toBe(409);
    rig.close();
  }
});

it("refreshes approvals granted while fixing and reconciles a lost replacement acknowledgement", async () => {
  const rig = await stewardRig();
  rig.fix.mockImplementation(async () => {
    const approval = rig.run.approvals?.[0];
    if (!approval) throw Error("missing approval");
    rig.run.approvals?.push({ ...approval, approvalId: "during-repair" });
    return { headSha: "d".repeat(40) };
  });
  const replace = rig.replaceRevision.getMockImplementation();
  if (!replace) throw Error("missing coordinator");
  rig.replaceRevision.mockImplementation(async (input) => {
    await replace(input);
    throw Error("lost acknowledgement");
  });
  rig.fail();
  await rig.observe();
  expect(rig.run.approvals?.map((a) => a.status)).toEqual(["invalidated", "invalidated"]);
  expect(await rig.status()).toMatchObject({
    state: "checking",
    attempt: 1,
    lastCommitSha: "d".repeat(40),
    attempts: [{ outcome: "committed" }],
  });
  rig.close();
});

it("follows a force-push back to the previously replaced head for both pass and fail", async () => {
  for (const outcome of ["pass", "fail"] as const) {
    const rig = await stewardRig();
    const original = rig.run.artifacts?.at(-1);
    if (!original?.git) throw Error("missing original change");
    const originalSha = original.git.headSha;
    const originalHash = original.hash;
    rig.fail();
    await rig.observe();
    expect(await rig.status()).toMatchObject({ state: "checking", attempt: 1 });
    // Force-push back to head A after replacement B has already been observed.
    const reverted = rig.run.artifacts?.at(-1);
    if (!reverted?.git) throw Error("missing current change");
    reverted.git.headSha = originalSha;
    reverted.hash = originalHash;
    rig.run.run.artifact = { name: reverted.name, type: reverted.type, hash: originalHash };
    rig.fail();
    if (outcome === "pass") {
      const check = rig.card.gates[0];
      if (!check) throw Error("missing check");
      check.result = "pass";
    }
    await rig.observe();
    if (outcome === "pass") {
      expect(await rig.status()).toMatchObject({
        state: "watching",
        attempt: 1,
        lastFailureReason: null,
      });
    } else {
      expect(rig.fix).toHaveBeenCalledTimes(2);
      expect(await rig.status()).toMatchObject({ state: "checking", attempt: 2 });
    }
    rig.close();
  }
});

it("serves the canonical unified diff on GET patchSelection for hunk review", async () => {
  const dir = temp();
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd: dir, encoding: "utf8" },
    ).trim();
  git("init", "-q");
  writeFileSync(join(dir, "app.txt"), "one\ntwo\n");
  git("add", "app.txt");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "app.txt"), "one\nTWO\n");
  git("add", "app.txt");
  git("commit", "-qm", "head");
  const head = git("rev-parse", "HEAD");
  const f = await fixture(base, head);
  const { request, close } = client(
    {
      stateDir: temp(),
      patch: { repository: () => dir, replaceRevision: f.replaceRevision },
    },
    f.source,
  );
  const res = await request(patchPath);
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    revision: { runId: string; hash: string; baseSha: string; headSha: string };
    diff: string;
  };
  expect(body.revision).toEqual(f.reviewed);
  expect(body.diff).toContain("diff --git a/app.txt b/app.txt");
  expect(body.diff).toContain("@@ -1,2 +1,2 @@");
  close();
});

it("accepts LaunchConfig fields in parseWorkItem, rejects invalid values, and fails closed on unsupported overrides", async () => {
  const valid = parseWorkItem({
    title: "Fix retry backoff",
    repo: "acme/billing",
    mode: "local_isolated_subscription",
    providerId: "codex",
    worktreePath: "/tmp/wt-1",
    sources: ["https://github.com/acme/billing/issues/42"],
  });
  expect(typeof valid).toBe("object");
  expect(parseWorkItem({ title: "Fix", mode: "bogus_tier" })).toBe("invalid field: mode");
  expect(parseWorkItem({ title: "Fix", sources: [123] })).toBe("invalid field: sources");
  expect(parseWorkItem({ title: "Fix", providerId: "   " })).toBe("invalid field: providerId");

  const { request, close } = client({ stateDir: temp() });
  for (const field of [
    { mode: "local_isolated_subscription" },
    { providerId: "codex" },
    { worktreePath: "/tmp/wt-1" },
    { sources: ["https://github.com/acme/billing/issues/42"] },
  ]) {
    const res = await request(API_ROUTES.workItems, { title: "Fix retry backoff", ...field });
    expect(res.status).toBe(501);
  }
  const bad = await request(API_ROUTES.workItems, { title: "Fix retry backoff", mode: "bogus" });
  expect(bad.status).toBe(400);
  close();
});
