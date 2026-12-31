import type { EvidenceCard, GateSpec } from "@agentrail/contracts";
import { createGitHubClient } from "@agentrail/github";
import { createFakeGitHub, type FakePR, type FakeRepo } from "@agentrail/github/testing";
import { createFakeJudgeModel } from "@agentrail/judge";
import { coreSource } from "@agentrail/server";
import { openSqlite } from "@agentrail/store";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  createPullRequestVerifier,
  type FactoryConfig,
  type PullRequestVerifierDeps,
  resolveRun,
  runStateOf,
  sourceVerifyLog,
  type VerifyLog,
  verifyRunIdFor,
} from "../../src/index.ts";

const open = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;
const target = { repo: "acme/widgets", number: 7 };
const runId = await verifyRunIdFor("github.com", target.repo, target.number);
const sizeGate: GateSpec = {
  kind: "builtin.diff_limits",
  enforcement: "hard_mandatory",
  max_files: 1,
};
let pr: FakePR;
let seed: FakeRepo;
let forge: Awaited<ReturnType<typeof createFakeGitHub>>;
let store: Awaited<ReturnType<typeof openSqlite>>;
let source: Awaited<ReturnType<typeof coreSource>>;
let log: VerifyLog;

beforeEach(async () => {
  pr = {
    number: target.number,
    title: "Update readme",
    user: { login: "octo", type: "User" },
    base: { ref: "main", sha: "a".repeat(40) },
    head: { ref: "topic", sha: "b".repeat(40) },
    files: [{ filename: "README.md", status: "modified", additions: 1, deletions: 0 }],
  };
  seed = { slug: target.repo, pulls: [pr], checks: [] };
  forge = await createFakeGitHub({ repos: [seed] });
  store = await openSqlite(open, ":memory:");
  source = await coreSource(store);
  log = sourceVerifyLog(source);
});
afterEach(async () => {
  await source.close();
  await store.close();
  await forge.close();
});

function verifier(
  gates: Record<string, GateSpec> = { size: sizeGate },
  deps: Partial<PullRequestVerifierDeps> = {},
) {
  const config: FactoryConfig = {
    factory: {
      pools: { laptop: { providers: [{ type: "docker", isolation: "container" }] } },
      routing: [{ default: "laptop" }],
      intake: { sources: [{ type: "github.pull_request", workflow: "verify.pr" }] },
    },
    workflows: [
      {
        name: "verify.pr",
        version: 1,
        complete: true,
        spec: { stages: [{ id: "verify", kind: "gate", gates: Object.keys(gates) }] },
      },
    ],
    gates,
    runners: {},
  };
  const verify = createPullRequestVerifier({
    github: createGitHubClient({
      baseUrl: forge.baseUrl,
      maxRetries: 0,
      tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-r1a" }) },
    }),
    log,
    loadConfig: async () => ({ ok: true, config }),
    ...deps,
  });
  return (rerun?: string[]) =>
    verify(target, { signal: AbortSignal.timeout(10_000), ...(rerun ? { rerun } : {}) });
}

it("VER-01: retry settles a durably completed pass after interrupted finalization", async () => {
  const interrupted = verifier(undefined, {
    log: {
      runEvents: log.runEvents,
      async append(facts) {
        if (facts.some((f) => f.type === "stage.completed")) throw new Error("fixture interrupted");
        await log.append(facts);
      },
    },
  });
  expect(await interrupted()).toMatchObject({ ok: false, error: "fixture interrupted" });
  expect(runStateOf(await log.runEvents(runId)).verified.size).toBe(1);
  expect((await verifier()()).ok).toBe(true);
  expect(runStateOf(await log.runEvents(runId)).status).toBe("awaiting_approval");
});

it("VER-01: retry completes the existing check after an unavailable forge recovers", async () => {
  forge.inject({ path: "/repos/acme/widgets/check-runs/1", method: "PATCH", status: 503 });
  await verifier()();
  expect(seed.checks?.map((c) => c.status)).toEqual(["in_progress"]);
  await verifier()();
  expect(seed.checks?.map((c) => c.status)).toEqual(["completed"]);
});

it("VER-02: an interrupted first append can resume on a later clock tick", async () => {
  const before = Date.UTC(2026, 10, 24);
  const interrupted = verifier(undefined, {
    now: () => before,
    log: {
      runEvents: log.runEvents,
      async append(facts) {
        await log.append(facts.slice(0, 1));
        throw new Error("fixture interrupted");
      },
    },
  });
  expect(await interrupted()).toMatchObject({ ok: false, error: "fixture interrupted" });
  expect(await source.head()).toBe("local:1");
  const retry = await verifier(undefined, { now: () => before + 1000 })();
  expect(retry).toMatchObject({ ok: true, value: { status: "verified" } });
});

it("VER-03: returning to a previous head updates the run to that head's outcome", async () => {
  const first = { ...pr.head };
  const extraFile = { filename: "CHANGES.md", status: "added", additions: 1, deletions: 0 };
  pr.files.push(extraFile);
  const run = verifier();
  expect(await run()).toMatchObject({ value: { outcome: "failed" } });
  pr.head = { ...pr.head, sha: "c".repeat(40) };
  pr.files.pop();
  expect(await run()).toMatchObject({ value: { outcome: "satisfied" } });
  pr.head = first;
  pr.files.push(extraFile);
  expect((await run()).ok).toBe(true);
  expect(runStateOf(await log.runEvents(runId)).status).toBe("blocked");
});

it("VER-04: two observers can acknowledge one merge against production receipts", async () => {
  expect(await verifier()()).toMatchObject({ value: { outcome: "satisfied" } });
  const merged = { resolution: "merged", headSha: pr.head.sha } as const;
  expect((await resolveRun(log, runId, { ...merged, observedVia: "poll" })).ok).toBe(true);
  const again = await resolveRun(log, runId, { ...merged, observedVia: "webhook" });
  expect(again).toMatchObject({ ok: true });
  expect((await log.runEvents(runId)).filter((e) => e.type === "change.resolved")).toHaveLength(1);
});

it("VER-05: an open PR with a new head can be verified after a recorded close", async () => {
  const run = verifier();
  expect(await run()).toMatchObject({ value: { outcome: "satisfied" } });
  expect(
    await resolveRun(log, runId, {
      resolution: "closed",
      headSha: pr.head.sha,
      observedVia: "poll",
    }),
  ).toMatchObject({ value: { to: "rejected" } });
  // GitHub records the close and the reopen on the PR's timeline, which the pipeline reads to
  // find the new open period (the fake implements the timeline since P1-F3).
  pr.timeline = [{ event: "closed" }, { event: "reopened" }];
  pr.head = { ...pr.head, sha: "d".repeat(40) };
  expect(await run()).toMatchObject({
    ok: true,
    value: { status: "verified", headSha: pr.head.sha },
  });
});

it("VER-07: overlapping requests get distinct attempts, a coalesced result, or an explicit busy response", async () => {
  const barrier = Promise.withResolvers<void>();
  let arrivals = 0;
  const concurrent: VerifyLog = {
    append: log.append,
    async runEvents(id) {
      const snapshot = await log.runEvents(id);
      if (++arrivals === 2) barrier.resolve();
      // A verifier may acquire a lock before reading. Let a serialized caller proceed too.
      const timer = setTimeout(() => barrier.resolve(), 100);
      try {
        await barrier.promise;
      } finally {
        clearTimeout(timer);
      }
      return snapshot;
    },
  };
  // Distinct times make accidental sharing of a receipt reproducible.
  const first = verifier(undefined, { log: concurrent, now: () => Date.UTC(2026, 10, 24) });
  const second = verifier(undefined, { log: concurrent, now: () => Date.UTC(2026, 10, 24) + 1 });
  const results = await Promise.all([first(), second()]);
  expect(results.some((r) => r.ok && r.value.status === "verified")).toBe(true);
  const errors = results.flatMap((r) =>
    !r.ok && !/busy|in progress/i.test(r.error) ? [r.error] : [],
  );
  expect(errors).toEqual([]);
  const verified = results.flatMap((r) =>
    r.ok && r.value.status === "verified" ? [r.value.passId] : [],
  );
  expect(seed.checks?.length).toBe(new Set(verified).size);
});

it("LED-02: a merge at a different SHA counts the unseen edit when only headSha is reported", async () => {
  expect(await verifier()()).toMatchObject({ value: { outcome: "satisfied" } });
  const merge = await resolveRun(log, runId, {
    resolution: "merged",
    headSha: "e".repeat(40),
    observedVia: "action",
  });
  // The ledger records the unseen edit, but this run never verified the merged head.
  expect(merge).toMatchObject({ value: { to: "failed" } });
  const [entry] = await source.ledger();
  expect(entry?.outcome.value).toBe("accepted_after_edits");
});

it("GATE-01: a corrected work-item title invalidates a cached policy on a targeted rerun", async () => {
  const run = verifier({
    size: sizeGate,
    title: {
      kind: "policy",
      pass_when: 'work.title == "Update README"',
      enforcement: "hard_mandatory",
    },
  });
  expect(await run()).toMatchObject({ value: { outcome: "failed" } });
  pr.title = "Update README";
  expect(await run(["size"])).toMatchObject({ value: { outcome: "satisfied" } });
});

it("CARD-01: the check and the server identify the same evidence on a failed gate", async () => {
  let card: EvidenceCard | undefined;
  pr.files.push({ filename: "CHANGELOG.md", status: "modified", additions: 1, deletions: 0 });
  expect(
    await verifier(undefined, {
      onEvidenceCard: (published) => {
        card = published;
      },
    })(),
  ).toMatchObject({ value: { outcome: "failed", checkRunId: 1 } });
  if (!card) throw new Error("expected a published card");
  expect(seed.checks?.[0]?.output?.summary).toContain(card.evidenceHash);
  const detail = await source.getRun(runId);
  expect(detail?.evidence[0]?.evidenceHash).toBe(card.evidenceHash);
});

it("CARD-02: an inconclusive advisory judge leaves the PR check nonblocking", async () => {
  seed.contents = { [pr.base.sha]: { ".factory/rubrics/review.md": "Review readability." } };
  pr.diff = "A short documentation edit.";
  const judge = createFakeJudgeModel(() => ({
    verdict: "inconclusive",
    findings: [],
    confidence: 0.4,
  }));
  const run = verifier(
    {
      size: sizeGate,
      review: { kind: "llm_judge", enforcement: "advisory", rubric: "rubrics/review.md" },
    },
    { judge: { catalog: [{ vendor: "openai", model: "reviewer" }], model: judge } },
  );
  expect(await run()).toMatchObject({ value: { outcome: "satisfied", checkRunId: 1 } });
  expect(judge.requests).toHaveLength(1);
  expect(["neutral", "success"]).toContain(seed.checks?.[0]?.conclusion);
});
