import { type EvidenceCard, parseCognitiveTour } from "@agentrail/contracts";
import { digestOf, hashBytes } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { buildReviewProof, reviewHunks, summaryOfRows } from "../src/index.ts";

const artifactHash = hashBytes("current");
const run = { id: "r_invite", riskTier: "medium" as const };
const change = { name: "change", hash: artifactHash };
const hunks = reviewHunks(`diff --git a/src/send.ts b/src/send.ts
--- a/src/send.ts
+++ b/src/send.ts
@@ -1 +1 @@
-secret
+new
@@ -30 +30 @@
-test
+test2
diff --git a/old.ts b/old.ts
--- a/old.ts
+++ /dev/null
@@ -1 +0,0 @@
-old
`);
function fixture() {
  const base = {
    state: "done" as const,
    artifactHash,
    result: "pass" as const,
    enforcement: "advisory" as const,
  };
  const gates: EvidenceCard["gates"] = [
    {
      ...base,
      name: "tests",
      kind: "command",
      metrics: { passed: 40, failed: 1, skipped: 1, total: 42 },
    },
    {
      ...base,
      name: "review",
      kind: "llm_judge",
      result: "fail",
      metrics: { attempt: 2 },
      summary: "private judge output",
    },
    { ...base, name: "eval", kind: "builtin.agentrail_simulation", summary: "private rubric" },
  ];
  const card: EvidenceCard = {
    runId: run.id,
    workItem: { id: "w_invite", title: "Trim email addresses" },
    workflow: { name: "dev.issue", version: 1 },
    approving: [{ ...change, type: "git/change" }],
    evidenceHash: digestOf(gates),
    gates,
    gateSummary: summaryOfRows(gates),
    claims: [],
    cost: { usd: 0 },
    time: { activeMs: 1, wallMs: 1 },
  };
  return { run, card, change, hunks };
}
it("pins a deterministic, canonical walkthrough to the full diff and the exact evidence", () => {
  const input = fixture();
  const original = structuredClone(input);
  const proof = buildReviewProof(input);
  expect(input).toEqual(original);
  expect(proof).toEqual(buildReviewProof(input));
  expect(parseCognitiveTour(proof.tour)).toEqual(proof.tour);
  expect(proof.tour.stops.map((s) => s.id)).toEqual([
    "intent",
    "h1",
    "h2",
    "h3",
    "proof:tests",
    "proof:review",
    "proof:eval",
    "risk",
  ]);
  expect(proof.tour.stops[3]?.target).toEqual({ artifactHash, path: "old.ts", hunkId: "h3" });
  expect(proof.pyramid.affected).toEqual(["src/send.ts", "old.ts"]);
  expect(proof.pyramid.facts).toMatchObject([
    { kind: "tests", total: 42, passed: 40, failed: 1, skipped: 1 },
    { kind: "judge", outcome: "veto", attempt: 2 },
  ]);
  expect(JSON.stringify(proof)).not.toMatch(/secret|private/);
  input.card.evidenceHash = hashBytes("new evidence");
  expect(buildReviewProof(input).tour.hash).not.toBe(proof.tour.hash);
});
it("refuses mixed versions, mismatched names, reordered or unsafe hunk targets", () => {
  const input = fixture();
  for (const patch of [
    { run: { id: "r_other" } },
    { change: { ...change, name: "plan" } },
    { change: { hash: hashBytes("other") } },
    { hunks: hunks.slice(1) },
    { hunks: [...hunks, ...hunks] },
    { hunks: [{ id: "h1", path: "../bad" }] },
    { hunks: [{ id: "h1", path: "src/send.ts", artifactHash: hashBytes("other") }] },
  ]) {
    expect(() => buildReviewProof({ ...input, ...patch })).toThrow();
  }
  const tests = input.card.gates[0];
  if (!tests) throw Error("missing tests");
  tests.artifactHash = hashBytes("old");
  expect(() => buildReviewProof(input)).toThrow();
});
it("omits unknown counts and hunk links, and hides holdout scores", () => {
  const input = fixture();
  const [tests, , evaluation] = input.card.gates;
  if (!tests || !evaluation) throw Error("missing gates");
  tests.metrics = { passed: 0 };
  Object.assign(evaluation, {
    scorecard: {
      target: "candidate",
      provider: "agentrail_cloud",
      holdout: true,
      score: 87,
      unit: "/100",
      baseline: null,
      baselineRef: null,
      comparable: false,
      delta: null,
      behaviors: [],
    },
  });
  const proof = buildReviewProof({ ...input, hunks: [] });
  expect(proof.pyramid.affected).toBeNull();
  expect(proof.tour.stops.some((s) => s.target)).toBe(false);
  expect(proof.pyramid.facts.map((f) => f.kind)).toEqual(["judge", "agentrail_eval"]);
  expect(proof.pyramid.facts[1]).toMatchObject({ score: null, target: "candidate" });
});
