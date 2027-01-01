// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import {
  type CognitiveTourStop,
  type CognitiveTourView,
  type EvalScorecardView,
  parseCognitiveTour,
  parseEvalScorecard,
} from "../src/index.ts";

const behavior = { id: "first", label: "Open form", status: "pass" } as const;
const card: EvalScorecardView = {
  target: "candidate",
  provider: "agentrail_cloud",
  holdout: false,
  score: 87,
  unit: "/100",
  baseline: 90,
  delta: -3,
  baselineRef: "main",
  comparable: true,
  behaviors: [behavior],
};
const traceUrl = "https://example.com/executions/123?attempt=2";
const previewUrl = "https://preview.example.com/";

describe("parseEvalScorecard", () => {
  it("accepts candidate links, deployed scores and local replays with missing or zero baselines", () => {
    const candidate = { ...card, headSha: "a".repeat(40), traceUrl, previewUrl };
    expect(parseEvalScorecard(candidate)).toEqual(candidate);
    const deployed = {
      ...card,
      target: "deployed",
      score: 0,
      baseline: 0,
      delta: 0,
      unit: "%",
      behaviors: [],
    };
    expect(parseEvalScorecard(deployed)).toEqual(deployed);
    const local = {
      ...card,
      target: "local_replay",
      provider: "local_evals",
      baseline: null,
      baselineRef: null,
      delta: null,
      comparable: false,
    };
    expect(parseEvalScorecard(local)).toEqual(local);
    expect(parseEvalScorecard({ ...local, traceUrl })).toBeUndefined();
    expect(parseEvalScorecard({ ...deployed, previewUrl })).toBeUndefined();
  });

  it("rejects unsafe or malformed URLs in both fields before a browser can normalize them", () => {
    for (const url of [
      "javascript:alert(1)",
      "data:text/plain,test",
      "http://example.com",
      "//example.com",
      "/relative",
      "https:",
      "https:example.com",
      "https:///example.com",
      "https://?x",
      "https://.",
      "https://bad..host",
      "https://example.com:",
      "https://example.com:65536",
      "https://[bad",
      "https://@example.com",
      "https://user:pass@example.com",
      "https://example.com#fragment",
      "https://example.com/%zz",
      " https://example.com",
      "https://example.com/with spaces",
      "https://example.com\\other",
      "https://example.com/\tpath",
      "https://example.com/\0",
      null,
      {},
      undefined,
    ]) {
      for (const key of ["traceUrl", "previewUrl"])
        expect(
          parseEvalScorecard({ ...card, [key]: url }),
          `${key} ${String(url)}`,
        ).toBeUndefined();
    }
  });

  it("keeps behavior order and forbids traces, free-form labels and extra fields on holdouts", () => {
    const behaviors = [
      { id: "b", label: null, status: "fail" },
      { id: "a", label: null, status: "inconclusive" },
    ];
    const holdout = { ...card, holdout: true, behaviors };
    expect(parseEvalScorecard(holdout)).toEqual(holdout);
    for (const bad of [
      { traceUrl },
      { behaviors: [behavior] },
      { ask: "hidden" },
      { behaviors: [{ ...behaviors[0], detail: "hidden" }] },
    ]) {
      expect(parseEvalScorecard({ ...holdout, ...bad })).toBeUndefined();
    }
  });

  it("allows negative half-cent rounding within one hundredth of the actual delta", () => {
    const comparison = { ...card, score: 80.125, baseline: 80.25 };
    expect(parseEvalScorecard({ ...comparison, delta: -0.13 })).toBeDefined();
    expect(parseEvalScorecard({ ...comparison, delta: -0.135 })).toBeDefined();
    expect(parseEvalScorecard({ ...comparison, delta: -0.136 })).toBeUndefined();
    expect(parseEvalScorecard({ ...comparison, delta: 5 })).toBeUndefined();
  });

  it("requires closed data, finite scores, coherent comparisons and unique behavior IDs", () => {
    for (const bad of [
      { target: "unknown" },
      { provider: "local_evals" },
      { holdout: 1 },
      { headSha: "abc" },
      { score: NaN },
      { score: 101 },
      { score: -1 },
      { unit: "points" },
      { baseline: Infinity },
      { baseline: null },
      { baselineRef: null },
      { baselineRef: " " },
      { delta: 0 },
      { delta: NaN },
      { comparable: false },
      { extra: 1 },
      { behaviors: null },
      { behaviors: [behavior, behavior] },
      { behaviors: [{ ...behavior, id: " " }] },
      { behaviors: [{ ...behavior, status: "error" }] },
      { behaviors: [{ ...behavior, label: 42 }] },
      { behaviors: Array(2) },
    ])
      expect(parseEvalScorecard({ ...card, ...bad }), JSON.stringify(bad)).toBeUndefined();
    expect(parseEvalScorecard(null)).toBeUndefined();
    expect(parseEvalScorecard({})).toBeUndefined();
    expect(parseEvalScorecard({ ...card, score: 87.123, delta: -2.88 })).toBeDefined();
    const accessor = Object.defineProperty({ ...card }, "score", {
      get() {
        throw new Error("getter invoked");
      },
    });
    expect(parseEvalScorecard(accessor)).toBeUndefined();
  });
});

const artifactHash = `sha256:${"a".repeat(64)}`;
const target = { path: "src/form.ts", hunkId: "h1", artifactHash };
const intent: CognitiveTourStop = {
  id: "s1",
  kind: "intent",
  title: "Goal",
  summary: "Check whitespace",
  source: "policy",
};
const hunk: CognitiveTourStop = { ...intent, id: "s2", kind: "hunk", source: "agent", target };
const proof: CognitiveTourStop = {
  ...intent,
  id: "s3",
  kind: "proof",
  source: "verifier",
  gate: "test_form",
};
const risk: CognitiveTourStop = { ...intent, id: "s4", kind: "risk" };
const tour: CognitiveTourView = {
  hash: `sha256:${"b".repeat(64)}`,
  artifactHash,
  evidenceHash: `sha256:${"c".repeat(64)}`,
  stops: [intent, hunk, proof, risk],
};

describe("parseCognitiveTour", () => {
  it("preserves generator order and permits gaps without synthesizing stops", () => {
    expect(parseCognitiveTour(tour)).toEqual(tour);
    const partial = { ...tour, stops: [intent, risk] };
    expect(parseCognitiveTour(partial)).toEqual(partial);
    const file = { ...hunk, target: { path: "src/form.ts", artifactHash } };
    expect(parseCognitiveTour({ ...tour, stops: [intent, file, risk] })).toBeDefined();
  });

  it("rejects ambiguous ordering and malformed or extra data", () => {
    for (const stops of [
      [],
      [intent],
      [risk, intent],
      [intent, proof, hunk, risk],
      [intent, hunk, hunk, risk],
      [intent, { ...intent, id: "again" }, risk],
      [intent, { ...risk, id: "again" }, risk],
      Array(2),
      ...[
        { id: " " },
        { kind: "other" },
        { summary: 1 },
        { title: " " },
        { source: "unknown" },
        { gate: "tests" },
        { extra: true },
      ].map((patch) => [intent, { ...hunk, ...patch }, risk]),
      [intent, { ...proof, gate: "../gate" }, risk],
    ])
      expect(parseCognitiveTour({ ...tour, stops })).toBeUndefined();
    for (const bad of [
      null,
      {},
      { ...tour, hash: "bad" },
      { ...tour, evidenceHash: null },
      { ...tour, artifactHash: 123 },
      { ...tour, progress: 1 },
    ])
      expect(parseCognitiveTour(bad)).toBeUndefined();
  });

  it("accepts only relative repository paths, canonical hunk IDs and the exact patch hash", () => {
    for (const patch of [
      { artifactHash: tour.hash },
      { artifactHash: "bad" },
      { extra: true },
      { hunkId: "h0" },
      { hunkId: "h01" },
      { hunkId: "1" },
      { hunkId: 3 },
      ...[
        "",
        "/a",
        "../file",
        "a/../b",
        "./file",
        "a//b",
        "a\\b",
        "C:/file",
        "https://example.com",
        "a\0b",
      ].map((path) => ({ path })),
    ])
      expect(
        parseCognitiveTour({
          ...tour,
          stops: [intent, { ...hunk, target: { ...target, ...patch } }, risk],
        }),
      ).toBeUndefined();
  });
});
