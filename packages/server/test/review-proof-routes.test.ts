import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  API_ROUTES,
  type FindingFeedbackRequest,
  type FindingFeedbackResponse,
  parseCognitiveTour,
  type RunDetailResponse,
  type SaveRepoRuleRequest,
} from "@agentrail/contracts";
import { directoryBlobStore, type ReviewProof } from "@agentrail/verify";
import { gitChangeHash, hashBytes } from "@agentrail/workflow";
import { afterEach, expect, it } from "vitest";
import {
  type AppOptions,
  createProjection,
  memorySource,
  startServer,
  toEvents,
} from "../src/index.ts";
import { saveRule } from "../src/review-proof-routes.ts";
import { serveBun } from "../src/serve-bun.ts";
import { serveNode } from "../src/serve-node.ts";
import { workspaceState } from "../src/workspace-state.ts";
import { demoApp, demoEvents, NOW, ORIGIN, OWNER } from "./helpers.ts";
import { ALICE, teamApp } from "./team-app.ts";

const id = "r_demomine";
const raw = (hash: string) => API_ROUTES.blobRaw.replace(":hash", encodeURIComponent(hash));
const feedback = API_ROUTES.findingFeedback.replace(":id", id);
const rules = API_ROUTES.configRules;
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const hash = hashBytes(png);
const text = Buffer.from("example log");
const log = hashBytes(text);
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "sf-review-proof-"));
  dirs.push(dir);
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".factory", "policy"), { recursive: true });
  const events = demoEvents();
  const result = events.findLast(
    (e) => e.type === "gate.result_recorded" && e.payload.runId === id,
  );
  if (result?.type !== "gate.result_recorded") throw Error("missing result");
  result.payload.findings = [
    { severity: "low", message: "The test does not cover a second delivery." },
  ];
  result.payload.evidence = [
    { kind: "screenshot", mediaType: "image/png", hash },
    { kind: "log", mediaType: "text/plain", hash: log },
  ];
  const source = memorySource(events, { now: () => NOW });
  const options: Omit<AppOptions, "port"> = {
    source,
    version: "test",
    me: OWNER,
    workspace: { stateDir: join(dir, "state"), now: () => NOW },
    configStudio: { factoryDir: repo },
    blobs: {
      get: async (key) =>
        key === hash
          ? { content: png, mediaType: "image/png" }
          : key === log
            ? { content: text, mediaType: "text/plain" }
            : null,
    },
  };
  return { dir, repo, source, options, result };
}
const rule: SaveRepoRuleRequest = {
  expectedDigest: null,
  targetFile: "AGENTS.md",
  ruleText: "Preserve address case.",
  mode: "direct",
  idempotencyKey: "save-rule",
};
function post(body: unknown, origin = ORIGIN) {
  return {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}
it("serves verified bytes, durable calibration and fenced saves over real loopback HTTP", async () => {
  const { options, source, repo, dir } = setup();
  const blobs = directoryBlobStore(join(dir, "blobs"));
  expect(await blobs.put(png, "image/png")).toBe(hash);
  expect(await blobs.put(text, "text/plain")).toBe(log);
  options.blobs = blobs;
  const server = await startServer({
    ...options,
    serve: process.versions.bun ? serveBun : serveNode,
    port: 0,
  });
  const request = (path: string, body?: unknown) =>
    fetch(
      new URL(path, server.url),
      body === undefined ? {} : post(body, new URL(server.url).origin),
    );
  try {
    const before = await source.getRun(id);
    expect(before?.approvals?.at(-1)?.status).toBe("open");
    const run = await request(API_ROUTES.run.replace(":id", id));
    expect(run.status).toBe(200);
    const detail = (await run.json()) as RunDetailResponse & { reviewProof: ReviewProof };
    expect(parseCognitiveTour(detail.reviewProof.tour)?.artifactHash).toBe(
      detail.run.artifact?.hash,
    );
    expect(detail.evidence[0]?.attachments?.[0]?.hash).toBe(hash);
    const image = await request(raw(hash));
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(image.headers.get("x-content-type-options")).toBe("nosniff");
    expect(image.headers.get("cache-control")).toBe("private, no-store");
    expect(Buffer.from(await image.arrayBuffer())).toEqual(png);
    expect((await request(raw(hashBytes("unknown")))).status).toBe(403);
    expect((await request(raw(log))).status).toBe(415);
    const findingId = detail.evidence[0]?.gates.at(-1)?.findings?.[0]?.findingId;
    if (!findingId || !detail.run.artifact) throw Error("missing finding");
    const req: FindingFeedbackRequest = {
      findingId,
      artifactHash: detail.run.artifact.hash,
      reason: "wrong_scope",
      value: "not_useful",
      idempotencyKey: "review",
    };
    const [a, b] = await Promise.all([request(feedback, req), request(feedback, req)]);
    expect(a.status).toBe(200);
    const snapshot = await a.json();
    expect(await b.json()).toEqual(snapshot);
    expect(snapshot).toMatchObject({
      records: [{ findingId, actor: OWNER }],
      counts: { useful: 0, not_useful: 1 },
    });
    expect(await (await request(feedback)).json()).toEqual(snapshot);
    expect((await request(feedback, { ...req, idempotencyKey: "second" })).status).toBe(200);
    expect((await request(feedback, { ...req, value: "useful" })).status).toBe(409);
    expect((await request(feedback, { ...req, actor: OWNER })).status).toBe(400);
    expect((await request(feedback, { ...req, findingId: "stale" })).status).toBe(409);
    expect((await request(feedback, { ...req, artifactHash: log })).status).toBe(409);
    const restarted = demoApp(options);
    expect(await (await restarted.request(feedback)).json()).toEqual(snapshot);
    const another = demoApp({ ...options, me: { kind: "user", id: "other" } });
    expect(await (await another.request(feedback)).json()).toMatchObject({ records: [] });
    const path = join(repo, "AGENTS.md");
    writeFileSync(path, "Existing");
    expect((await request(rules, rule)).status).toBe(409);
    const current = { ...rule, expectedDigest: hashBytes("Existing") };
    const saved = await request(rules, current);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({
      ok: true,
      mode: "direct",
      digest: hashBytes("Existing\nPreserve address case.\n"),
    });
    expect((await request(rules, current)).status).toBe(200);
    expect(readFileSync(path, "utf8")).toBe("Existing\nPreserve address case.\n");
    expect(await source.getRun(id)).toEqual(before);
  } finally {
    await server.close();
  }
});
async function calibratedRun() {
  const { options, source, result } = setup();
  const { request } = demoApp(options);
  const card = (await source.getRun(id))?.evidence[0];
  const findingId = card?.gates[0]?.findings?.[0]?.findingId;
  if (!card || !findingId) throw Error("missing finding");
  const req: FindingFeedbackRequest = {
    findingId,
    artifactHash: result.payload.artifactHash,
    value: "not_useful",
    reason: "wrong_scope",
    idempotencyKey: "rated",
  };
  const accepted = await request(feedback, post(req));
  expect(accepted.status).toBe(200);
  const snapshot = await accepted.json();
  expect(snapshot).toMatchObject({ counts: { useful: 0, not_useful: 1 } });
  return { source, result, request, req, snapshot, card };
}
it("keeps one feedback record when another gate finishes and is waived", async () => {
  const { source, result, request, req, snapshot, card } = await calibratedRun();
  const { stage, artifactHash } = result.payload;
  const other = { runId: id, stage, artifactHash, gate: "lint", enforcement: "soft_mandatory" };
  const changes = toEvents(
    [
      {
        type: "gate.result_recorded",
        typeVersion: 1,
        stream: result.stream,
        actor: result.actor,
        payload: {
          ...result.payload,
          ...other,
          result: "fail",
          summary: "Lint failed",
          findings: [],
          evidence: [],
        },
        at: NOW,
      },
      {
        type: "gate.waived",
        typeVersion: 1,
        stream: result.stream,
        actor: { kind: "user", id: OWNER.id },
        payload: { ...other, previousResult: "fail", reason: "Existing lint issue" },
        at: NOW + 1,
      },
    ],
    "updates",
  );
  let previous = card.evidenceHash;
  for (const event of changes) {
    source.append([event]);
    const updated = (await source.getRun(id))?.evidence[0];
    if (!updated) throw Error("missing card");
    expect(updated.evidenceHash).not.toBe(previous);
    previous = updated.evidenceHash;
    const gate = updated.gates.find((g) => g.name === result.payload.gate);
    expect(gate?.findings?.[0]?.findingId).toBe(req.findingId);
    for (const idempotencyKey of [req.idempotencyKey, event.id]) {
      const retry = await request(feedback, post({ ...req, idempotencyKey }));
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual(snapshot);
    }
  }
});
it("binds every accepted key to one finding", async () => {
  const { options, source, result } = setup();
  const [finding] = result.payload.findings ?? [];
  if (!finding) throw Error("missing finding");
  source.append(
    toEvents(
      [
        {
          type: result.type,
          typeVersion: 1,
          stream: result.stream,
          actor: result.actor,
          payload: {
            ...result.payload,
            findings: ["A", "B", "C"].map((message) => ({ ...finding, message })),
          },
          at: NOW,
        },
      ],
      "three",
    ),
  );
  const gates = (await source.getRun(id))?.evidence[0]?.gates;
  const ids = gates?.find((g) => g.name === result.payload.gate)?.findings?.map((f) => f.findingId);
  const [a, b, c] = ids ?? [];
  if (!a || !b || !c) throw Error("missing finding ids");
  const { request } = demoApp(options);
  const rate = (findingId: string, idempotencyKey: string) =>
    request(
      feedback,
      post({
        findingId,
        artifactHash: result.payload.artifactHash,
        value: "not_useful",
        reason: "wrong_scope",
        idempotencyKey,
      }),
    );
  expect((await rate(a, "k1")).status).toBe(200);
  expect((await rate(b, "k2")).status).toBe(200);
  // k2 already names B's feedback, so it cannot also acknowledge A's.
  expect((await rate(a, "k2")).status).toBe(409);
  // k3 is accepted for A without a second record, and then belongs to it.
  for (let i = 0; i < 2; i++) expect((await rate(a, "k3")).status).toBe(200);
  expect((await rate(c, "k3")).status).toBe(409);
  const { records, counts } = (await (
    await request(feedback)
  ).json()) as FindingFeedbackResponse & {
    ok: true;
  };
  expect(records.map((r) => r.findingId)).toEqual([a, b]);
  expect(counts).toEqual({ useful: 0, not_useful: 2 });
});
it("replays accepted feedback after a gate rerun removes the finding", async () => {
  const { source, result, request, req, snapshot } = await calibratedRun();
  source.append(
    toEvents(
      [
        {
          type: result.type,
          typeVersion: 1,
          stream: result.stream,
          actor: result.actor,
          payload: { ...result.payload, execution: 2, findings: [] },
          at: NOW,
        },
      ],
      "rerun",
    ),
  );
  const retry = await request(feedback, post(req));
  expect(retry.status).toBe(200);
  expect(await retry.json()).toEqual(snapshot);
  expect((await request(feedback, post({ ...req, value: "useful" }))).status).toBe(409);
  expect(
    (await request(feedback, post({ ...req, findingId: "missing", idempotencyKey: "new" }))).status,
  ).toBe(409);
});
it("preserves run reads when the proof cache is corrupt or unavailable", async () => {
  const { dir, options } = setup();
  const path = API_ROUTES.run.replace(":id", id);
  const { request } = demoApp(options);
  const first = await request(path);
  const { reviewProof, ...detail } = (await first.json()) as RunDetailResponse & {
    reviewProof: ReviewProof;
  };
  expect(reviewProof).toBeDefined();
  const state = join(dir, "state");
  const [file] = readdirSync(state);
  if (!file) throw Error("missing proof cache");
  writeFileSync(join(state, file), "{");
  const corrupt = await request(path);
  expect(corrupt.status).toBe(200);
  expect(await corrupt.json()).toEqual(detail);
  const unavailable = demoApp({ ...options, workspace: { stateDir: join(state, file) } });
  const blocked = await unavailable.request(path);
  expect(blocked.status).toBe(200);
  expect(await blocked.json()).toEqual(detail);
});
it("preserves run reads if proof generation rejects mismatched gate data", async () => {
  const { source, options } = setup();
  const detail = await source.getRun(id);
  const gate = detail?.evidence[0]?.gates[0];
  if (!detail || !gate) throw Error("missing gate");
  gate.artifactHash = log;
  source.getRun = async () => structuredClone(detail);
  const { request } = demoApp(options);
  const response = await request(API_ROUTES.run.replace(":id", id));
  expect(response.status).toBe(200);
  const data = (await response.json()) as RunDetailResponse;
  expect(data.run.id).toBe(id);
  expect(data).not.toHaveProperty("reviewProof");
});
it("uses the coordinator Git diff for canonical targets and reuses the persisted proof", async () => {
  const { repo, source, options } = setup();
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.email=review@example.com",
        "-c",
        "user.name=Review",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      {
        cwd: repo,
        encoding: "utf8",
        env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      },
    ).trim();
  git("init", "-q");
  function commit(value: string) {
    for (const name of ["a.txt", "b.txt"]) writeFileSync(join(repo, name), value);
    git("add", "a.txt", "b.txt");
    git("commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  }
  const baseSha = commit("initial\n");
  const headSha = commit("changed\n");
  const detail = await source.getRun(id);
  const change = detail?.run.artifact;
  const artifact = detail?.artifacts?.find((a) => a.hash === change?.hash);
  const card = detail?.evidence[0];
  if (!detail || !change?.git || !artifact?.git || !card) throw Error("missing change");
  artifact.git = { ...artifact.git, baseSha, headSha };
  const hash = gitChangeHash(artifact.git);
  change.git = { ...change.git, baseCommit: baseSha, commit: headSha };
  change.hash = artifact.hash = hash;
  card.approving = [change];
  for (const gate of card.gates) gate.artifactHash = hash;
  source.getRun = async () => structuredClone(detail);
  let reads = 0;
  options.workspace = {
    ...options.workspace,
    patch: {
      repository: () => {
        reads++;
        return repo;
      },
      replaceRevision: async () => {
        throw Error("unexpected revision change");
      },
    },
  };
  const fetchProof = async () => {
    const api = demoApp(options);
    try {
      const res = await api.request(API_ROUTES.run.replace(":id", id));
      const data = (await res.json()) as { reviewProof: ReviewProof };
      return data.reviewProof;
    } finally {
      api.api.closeStreams();
    }
  };
  const proof = await fetchProof();
  expect(proof.tour.stops.flatMap((s) => s.target ?? [])).toEqual([
    { path: "a.txt", hunkId: "h1", artifactHash: hash },
    { path: "b.txt", hunkId: "h2", artifactHash: hash },
  ]);
  expect(await fetchProof()).toEqual(proof);
  expect(reads).toBe(1);
  card.evidenceHash = hashBytes("replacement evidence");
  expect((await fetchProof()).tour.hash).not.toBe(proof.tour.hash);
  expect(reads).toBe(2);
});
it("separates team read, approval feedback, restricted evidence and config permissions", async () => {
  const { options, source } = setup();
  const team = await teamApp(options);
  try {
    const detail = await source.getRun(id);
    const findingId = detail?.evidence[0]?.gates[0]?.findings?.[0]?.findingId;
    if (!findingId || !detail?.run.artifact) throw Error("missing finding");
    const body = {
      findingId,
      artifactHash: detail.run.artifact.hash,
      value: "useful",
      reason: "other",
      note: "Covered by a second check.",
      idempotencyKey: "review",
    };
    const submit = () => team.peer(feedback, { method: "POST", body });
    const save = () => team.peer(rules, { method: "POST", body: rule });
    expect((await submit()).status).toBe(403);
    expect((await team.peer(raw(hash))).status).toBe(403);
    team.role("approver");
    const recorded = await submit();
    expect(recorded.status).toBe(200);
    expect(await recorded.json()).toMatchObject({ records: [{ actor: { id: ALICE } }] });
    expect((await save()).status).toBe(403);
    team.role("maintainer");
    expect((await team.peer(raw(hash))).status).toBe(200);
    team.role("admin");
    expect((await save()).status).toBe(200);
    expect((await source.getRun(id))?.approvals).toEqual(detail.approvals);
  } finally {
    team.close();
  }
});
it("rechecks authorization after reading bytes and rejects corrupt content", async () => {
  const { options } = setup();
  let allowed = true;
  const { request } = demoApp({
    ...options,
    readRights: () => (allowed ? { restricted: true } : null),
    blobs: {
      get: async () => {
        allowed = false;
        return { content: png, mediaType: "image/png" };
      },
    },
  });
  expect((await request(raw(hash))).status).toBe(404);
  expect((await request(feedback)).status).toBe(401);
  const corrupt = demoApp({
    ...options,
    blobs: { get: async () => ({ content: Buffer.concat([png, text]), mediaType: "image/png" }) },
  });
  expect((await corrupt.request(raw(hash))).status).toBe(409);
  const restricted = demoApp({ ...options, readRights: () => ({ restricted: false }) });
  expect((await restricted.request(raw(hash))).status).toBe(403);
  expect((await restricted.request(rules, post(rule))).status).toBe(403);
});
it("selects the live review reference after thousands of expired references", () => {
  const seed = demoEvents();
  const projection = createProjection({ owner: OWNER, now: () => NOW });
  for (const event of seed) projection.apply(event);
  const image = (runId: string) => {
    const row = seed.find((e) => e.type === "gate.result_recorded" && e.payload.runId === runId);
    if (row?.type !== "gate.result_recorded") throw Error("missing gate");
    return {
      type: row.type,
      typeVersion: 1,
      stream: row.stream,
      actor: row.actor,
      payload: {
        ...row.payload,
        evidence: [{ kind: "screenshot", mediaType: "image/png", hash }],
      },
      at: NOW - 86400000,
    };
  };
  const old = image("r_demo861");
  const refs = toEvents([...Array.from({ length: 3999 }, () => old), image(id)], "images");
  const expired = toEvents(
    refs.map((ref) => ({
      type: "artifact.tombstoned" as const,
      typeVersion: 2,
      stream: ref.stream,
      actor: { kind: "system" as const, component: "retention" },
      payload: {
        refEvent: ref.id,
        sha256: hash,
        reason: "retention",
        policy: { class: "previews", maxAgeDays: 1 },
        tombstonedAt: new Date(NOW).toISOString(),
      },
      at: NOW,
    })),
    "expiry",
  );
  for (const event of refs) projection.apply(event);
  for (const event of expired.slice(0, -1)) projection.apply(event);
  expect(projection.blobAvailability(hash, true)).toEqual({ state: "live", reviewRunId: id });
  const last = expired.at(-1);
  if (!last) throw Error("missing expiry");
  projection.apply(last);
  expect(projection.blobAvailability(hash, true)?.state).toBe("tombstoned");
});
it("recovers a dead writer and its config backup but leaves a live writer alone", async () => {
  const { repo, options } = setup();
  const { request } = demoApp(options);
  const guard = join(repo, ".factory-write-lock");
  mkdirSync(guard);
  const owner = (pid: string) => join(guard, `owner-${pid}-00000000-0000-4000-8000-000000000001`);
  const live = owner(String(process.pid));
  writeFileSync(live, "");
  expect((await request(rules, post(rule))).status).toBe(409);
  expect(existsSync(live)).toBe(true);
  expect(existsSync(join(repo, rule.targetFile))).toBe(false);
  const pid = execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
    encoding: "utf8",
  });
  renameSync(live, owner(pid));
  writeFileSync(join(repo, ".factory", "keep"), "original");
  renameSync(join(repo, ".factory"), join(guard, "previous"));
  writeFileSync(join(guard, "rule"), "abandoned");
  expect((await request(rules, post(rule))).status).toBe(200);
  expect(readFileSync(join(repo, ".factory", "keep"), "utf8")).toBe("original");
  expect(readFileSync(join(repo, rule.targetFile), "utf8")).toBe(`${rule.ruleText}\n`);
  expect(existsSync(guard)).toBe(false);
});
it("reconciles interrupted rule saves before and after the file rename", async () => {
  for (const phase of ["before", "after", "unrelated"]) {
    const { dir, repo, options } = setup();
    const path = join(repo, rule.targetFile);
    const state = workspaceState(join(dir, "state"));
    const original = "Existing";
    const next = `${original}\n${rule.ruleText}\n`;
    writeFileSync(path, original);
    const req = { ...rule, expectedDigest: hashBytes(original) };
    const key = JSON.stringify(["rule", repo, OWNER.kind, OWNER.id, req.idempotencyKey]);
    const interrupted = {
      ...state,
      write(k: string, value: unknown) {
        if (readFileSync(path, "utf8") === next) throw Error("crash after rename");
        state.write(k, value);
        if (phase === "before") throw Error("crash before rename");
      },
    };
    expect(() => saveRule(repo, req, false, interrupted, key)).toThrow(
      phase === "before" ? "crash before rename" : "crash after rename",
    );
    expect(readFileSync(path, "utf8")).toBe(phase === "before" ? original : next);
    const { request } = demoApp(options);
    expect((await request(rules, post({ ...req, ruleText: "Different" }))).status).toBe(409);
    if (phase === "unrelated") {
      writeFileSync(path, "Another writer");
      expect((await request(rules, post(req))).status).toBe(409);
      expect(readFileSync(path, "utf8")).toBe("Another writer");
      continue;
    }
    for (let retry = 0; retry < 2; retry++) {
      const response = await request(rules, post(req));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, mode: "direct", digest: hashBytes(next) });
      expect(readFileSync(path, "utf8")).toBe(next);
    }
  }
});
it("limits paths, rejects links, serializes competing writers and proposes protected files", async () => {
  const { options, repo, dir } = setup();
  const { request } = demoApp(options);
  const save = (changes: Record<string, unknown>) => request(rules, post({ ...rule, ...changes }));
  for (const targetFile of [
    "../AGENTS.md",
    "/AGENTS.md",
    ".factory/policy/../secret.txt",
    ".factory/policy/a/b.txt",
    ".factory/policy/x\\y.txt",
    ".factory/policy/.x.txt",
    ".factory/policy/a.yaml",
  ]) {
    expect((await save({ targetFile })).status).toBe(400);
  }
  for (const ruleText of [" ", "../other", "x\ny", "x\r", "x\0", "x\u2028y", "a".repeat(501)])
    expect((await save({ ruleText })).status).toBe(400);
  const policy = join(repo, ".factory/policy");
  const targetFile = ".factory/policy/review.txt";
  const outside = join(dir, "outside");
  symlinkSync(outside, join(repo, "AGENTS.md"));
  expect((await save({})).status).toBe(400);
  expect(existsSync(outside)).toBe(false);
  writeFileSync(join(policy, "protected-paths.txt"), ".factory/policy/review.txt\n");
  const proposal = await save({ targetFile });
  expect(await proposal.json()).toMatchObject({
    mode: "pr",
    proposal: { targetFile, ruleText: rule.ruleText },
  });
  expect(existsSync(join(repo, targetFile))).toBe(false);
  const other = ".factory/policy/testing.txt";
  const saves = await Promise.all(
    ["first", "second"].map((idempotencyKey) => save({ targetFile: other, idempotencyKey })),
  );
  expect(saves.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(readFileSync(join(repo, other), "utf8")).toBe(`${rule.ruleText}\n`);
  rmSync(policy, { recursive: true });
  symlinkSync(dir, policy);
  expect((await save({ targetFile, idempotencyKey: "linked" })).status).toBe(400);
  expect(existsSync(join(dir, "review.txt"))).toBe(false);
});
it("projects routine, high risk, blocked, inconclusive and advisory judge veto items", async () => {
  const { source } = setup();
  const items = await source.inbox();
  expect(items.find((i) => i.run.id === "r_demomine")?.disposition).toBe("routine");
  for (const item of items.filter(
    (i) => i.riskTier === "high" || i.kind === "blocked" || i.kind === "inconclusive",
  ))
    expect(item.disposition).toBe("escalation");
  const events = demoEvents();
  const judge = events.findLast(
    (e) => e.type === "gate.result_recorded" && e.payload.runId === "r_demomine",
  );
  if (judge?.type !== "gate.result_recorded") throw Error("missing judge");
  judge.payload.kind = "llm_judge";
  judge.payload.enforcement = "advisory";
  judge.payload.result = "fail";
  expect(
    (await memorySource(events).inbox()).find((i) => i.run.id === "r_demomine")?.disposition,
  ).toBe("escalation");
});
