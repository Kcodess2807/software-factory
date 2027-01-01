/**
 * Scorecards and judges: what ran against what, when two scores may be compared, that a holdout
 * tells nothing but its id, and that a veto stays visible after a later pass.
 */
import type {
  EvalScorecardView,
  EvidenceCard,
  FactoryEvent,
  GateRow,
  WorkflowsResponse,
} from "@agentrail/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  configuredOf,
  deltaText,
  EvalScorecardPanel,
  headProblem,
  holdoutScenario,
  judgeHistory,
  readScorecard,
  scoreText,
} from "../src/components/factory/EvalScorecardPanel.tsx";
import {
  GatesAndCommitPanel,
  type Props as GatesProps,
  retryOf,
} from "../src/components/factory/GatesAndCommitPanel.tsx";
import { checkKey } from "../src/components/factory/ReviewProof.ts";
import { createKeep, KeepDrafts, keyOf } from "../src/components/factory/ThreadWorkspace.tsx";
import { readConfigured } from "../src/screens/factory/GuardrailsScreen.tsx";
import { readEvals } from "../src/screens/factory/RunScreen.tsx";
import { HASH, HASH2 } from "./helpers.ts";
import { textOf } from "./wave4-render.ts";

const head = "2".repeat(40);
const SCENARIO = "20000000-0000-4000-8000-000000000002";
const TRACE = "https://app.agentrail.co/executions/10000000-0000-4000-8000-000000000001";
const SECRET = "SENTINEL: invite a teammate called Zed";
const score = (over: Partial<EvalScorecardView> = {}): EvalScorecardView => ({
  target: "candidate",
  provider: "agentrail_cloud",
  holdout: false,
  score: 87,
  unit: "/100",
  baseline: 82,
  baselineRef: "main",
  comparable: true,
  delta: 5,
  behaviors: [
    { id: "b1", label: "Sends the invite", status: "pass" },
    { id: "b2", label: "Shows it as pending", status: "fail" },
  ],
  headSha: head,
  traceUrl: TRACE,
  ...over,
});
const row = (over: Partial<GateRow> = {}): GateRow => ({
  name: "invite",
  kind: "builtin.agentrail_simulation",
  enforcement: "advisory",
  state: "done",
  result: "pass",
  artifactHash: HASH,
  summary: SECRET,
  detail: SECRET,
  reproduce: SECRET,
  findings: [{ severity: "low", message: SECRET }],
  ...over,
});
const gates = (rows: GateRow[], over: Partial<GatesProps> = {}) => {
  const evidence = {
    runId: "r_1",
    evidenceHash: HASH2,
    approving: [{ name: "change", type: "git/change", hash: HASH }],
    gates: rows,
    gateSummary: { total: rows.length },
    claims: [],
  } as unknown as EvidenceCard;
  // The first check is open, as a click on its name would leave it
  const keep = createKeep();
  keep.write(keyOf("gate", "r_1"), "", () => rows[0]?.name ?? "");
  const view = createElement(GatesAndCommitPanel, {
    tab: "gates",
    state: { loading: false, pending: false, error: null, stale: false },
    revision: { runId: "r_1", hash: HASH, baseSha: "1".repeat(40), headSha: head },
    detail: { run: { id: "r_1" }, evidence: [evidence], events: [], approvals: [] },
    evidence,
    artifact: { name: "change", type: "git/change", hash: HASH },
    hunks: [],
    status: null,
    signer: null,
    committed: null,
    publishBlockers: null,
    missingScanner: null,
    steward: null,
    canCommit: false,
    canRerun: false,
    onAct: async () => ({ ok: true }),
    onSetup: () => {},
    onReview: () => {},
    onReload: () => {},
    ...over,
  } as unknown as GatesProps);
  return renderToStaticMarkup(createElement(KeepDrafts, { keep } as never, view));
};
const panel = (card: EvalScorecardView | null, over: object = {}) =>
  renderToStaticMarkup(
    createElement(EvalScorecardPanel, {
      surface: "gates",
      gate: "invite",
      state: { kind: "active" },
      row: row(),
      headSha: head,
      read: { scorecard: card, scenarioId: null },
      fact: null,
      holdout: card ? (card.holdout ? "holdout" : "open") : "unknown",
      history: [],
      onReload: () => {},
      ...over,
    } as never),
  );

/** Stored blobs by hash, each with its answers in turn. Null: the server is down. */
const blobs = (answers: Record<string, (string | null)[]>) =>
  ({
    getBlob: async (hash: string) => {
      const text = answers[hash]?.shift();
      return text === null || text === undefined
        ? { ok: false, error: "HTTP 503", status: 503 }
        : { ok: true, value: { hash, text } };
    },
  }) as unknown as Parameters<typeof readEvals>[0];

describe("a score", () => {
  it("is compared only with a baseline that says it can be", () => {
    expect(deltaText(score())).toBe("+5 points");
    expect(deltaText(score({ unit: "%" }))).toBe("+5 percentage points");
    expect(deltaText(score({ score: 80, delta: -2 }))).toBe("−2 points");
    expect(deltaText(score({ baseline: null, delta: null }))).toBe("No baseline");
    expect(deltaText(score({ comparable: false, delta: null }))).toBe("Not comparable");
    expect(deltaText(score({ delta: null }))).toBe("Delta unavailable");
    expect(deltaText(score({ delta: 40 }))).toContain("doesn't match");
    // Zero is data
    expect(deltaText(score({ score: 5, baseline: 0, delta: 5 }))).toBe("+5 points");
    expect(deltaText(score({ baseline: 87, delta: -0 }))).toBe("0 points");
    expect(scoreText(87.456, "/100")).toBe("87.46/100");
  });

  it("is read whole or not at all", () => {
    expect(readScorecard(JSON.stringify(score()))).toEqual(score());
    expect(readScorecard("{")).toBeNull();
    expect(readScorecard(JSON.stringify({ ...score(), rubric: SECRET }))).toBeNull();
    expect(readScorecard(JSON.stringify(score({ traceUrl: "http://example.com/x" })))).toBeNull();
  });

  it("keeps a failed behavior in sight under a passing result", () => {
    const text = textOf(panel(score()));
    expect(text).toContain("1 passed, 1 failed, 0 inconclusive");
    expect(text).toContain("Shows it as pending");
    expect(text).toContain("Candidate PR");
  });

  it("isn't made up where none was sent", () => {
    const text = textOf(panel(null));
    expect(text).toContain("Not reported");
    expect(text).toContain("No breakdown supplied.");
    expect(text).not.toMatch(/\d+\/100/);
  });
});

describe("what it ran against", () => {
  it("speaks for a version only when that version was tested", () => {
    expect(headProblem("candidate", head, head)).toBeNull();
    expect(headProblem("candidate", "3".repeat(40), head)).toContain("another commit");
    expect(headProblem("candidate", undefined, head)).toContain("isn't recorded");
    expect(headProblem("deployed", undefined, head)).toBeNull();
  });

  it("is never mixed up", () => {
    const live = textOf(panel(score({ target: "deployed", headSha: undefined })));
    expect(live).toContain("Deployed · live product");
    expect(live).toContain("says nothing about whether this change works");
    const replay = score({ target: "local_replay", provider: "local_evals", traceUrl: undefined });
    const text = textOf(panel(replay));
    expect(text).toContain("Local replay · recorded cases");
    expect(text).not.toContain("Trace unavailable");
    expect(
      textOf(panel(score({ target: "deployed" }), { row: row({ enforcement: "hard_mandatory" }) })),
    ).toContain("tested the live product instead of the change");
  });

  it("links to the execution safely, or not", () => {
    expect(panel(score())).toContain(`href="${TRACE}" target="_blank" rel="noopener noreferrer"`);
    const other = panel(score({ traceUrl: "https://example.com/executions/1" }));
    expect(other).not.toContain("example.com");
    expect(textOf(other)).toContain("Trace unavailable");
  });
});

describe("a holdout", () => {
  const hidden = score({
    holdout: true,
    traceUrl: undefined,
    behaviors: [{ id: "sends-zed-an-invite", label: null, status: "fail" }],
  });

  it("shows its id and outcome and none of its text", () => {
    const markup = gates([row()], {
      focus: null,
      evals: {
        loading: false,
        reload: () => {},
        byCheck: new Map([
          [checkKey(row()), { scorecard: hidden, scenarioId: SCENARIO, error: null }],
        ]),
      },
    });
    expect(markup).not.toContain("SENTINEL");
    expect(textOf(markup)).toContain(SCENARIO);
    const text = textOf(panel(hidden, { read: { scorecard: hidden, scenarioId: SCENARIO } }));
    expect(text).toContain("Holdout");
    expect(text).toContain(SCENARIO);
    expect(text).toContain("Behavior 1");
    expect(text).not.toContain("zed");
    expect(text).not.toContain("SENTINEL");
  });

  it("is assumed when the record doesn't say", () => {
    expect(gates([row()])).not.toContain("SENTINEL");
    expect(textOf(gates([row()]))).toContain("its details aren't shown");
    // Any other check's text is shown as before
    expect(gates([row({ kind: "command" })])).toContain("SENTINEL");
  });

  it("names its scenario from the report alone when there is no scorecard", async () => {
    const report = {
      hash: HASH2,
      kind: "report" as const,
      label: `Agentrail holdout execution ${SCENARIO}`,
    };
    const failed = row({ result: "error", evidence: [report] });
    const byCheck = await readEvals(
      blobs({ [HASH2]: [JSON.stringify({ holdout: true, scenarioId: SCENARIO, ask: SECRET })] }),
      [failed],
    );
    expect(byCheck.get(checkKey(failed))).toEqual({
      scorecard: null,
      scenarioId: SCENARIO,
      error: null,
    });
    const markup = gates([failed], { evals: { loading: false, reload: () => {}, byCheck } });
    expect(textOf(markup)).toContain(`Scenario ${SCENARIO}`);
    expect(markup).not.toContain("id not reported");
    expect(markup).not.toContain("SENTINEL");
  });

  it("gives its scenario id away and nothing else from the report", () => {
    const report = { holdout: true, scenarioId: SCENARIO, ask: SECRET };
    expect(holdoutScenario(JSON.stringify(report))).toBe(SCENARIO);
    expect(holdoutScenario(JSON.stringify({ ...report, holdout: false }))).toBeNull();
    expect(holdoutScenario(JSON.stringify({ ...report, scenarioId: SECRET }))).toBeNull();
  });
});

describe("a stored scorecard", () => {
  const link = (hash: string) => ({
    hash,
    kind: "report" as const,
    label: "Agentrail evaluation scorecard",
  });
  const text = JSON.stringify(score());

  it("that couldn't be read is read again on Retry", async () => {
    const client = blobs({ [HASH2]: [null, text] });
    const rows = [row({ evidence: [link(HASH2)] })];
    const first = await readEvals(client, rows);
    expect(first.get(checkKey(rows[0]))).toMatchObject({ scorecard: null, error: "HTTP 503" });

    const calls: string[] = [];
    const evals = { loading: false, byCheck: first, reload: () => calls.push("scorecard") };
    const run = () => calls.push("run");
    expect(textOf(gates(rows, { evals }))).toContain("HTTP 503 Retry");
    retryOf(rows[0], evals, run)();
    expect(calls).toEqual(["scorecard"]);

    const second = await readEvals(client, rows);
    expect(second.get(checkKey(rows[0]))).toEqual({
      scorecard: score(),
      scenarioId: null,
      error: null,
    });
    retryOf(rows[0], { ...evals, byCheck: second }, run)();
    expect(calls).toEqual(["scorecard", "run"]);
  });

  it("that fails leaves the other checks' scorecards alone", async () => {
    const got = await readEvals(blobs({ [HASH]: [text], [HASH2]: [null] }), [
      row({ evidence: [link(HASH2)] }),
      row({ name: "pay", evidence: [link(HASH)] }),
      row({ name: "lint", kind: "command", evidence: [link(HASH)] }),
    ]);
    expect([...got].map(([key, r]) => [JSON.parse(key)[1], r.error])).toEqual([
      ["invite", "HTTP 503"],
      ["pay", null],
    ]);
  });
});

describe("a judge", () => {
  const verdict = (id: string, result: string, over: object = {}): FactoryEvent =>
    ({
      id,
      type: "gate.result_recorded",
      occurredAt: `2026-11-24T15:0${id}:00Z`,
      payload: {
        gate: "ai_review",
        kind: "llm_judge",
        stage: { id: "implement", attempt: Number(id) },
        result,
        artifactHash: HASH,
        cached: false,
        evidence: [],
        judge: { model: "vendor/judge", confidence: 0.8 },
        ...over,
      },
    }) as unknown as FactoryEvent;

  it("keeps every verdict in order, each with what the model said", () => {
    const events = [
      verdict("1", "fail", { artifactHash: HASH2, metrics: { judge_verdict_pass: 1 } }),
      verdict("1", "fail"),
      verdict("2", "error", { metrics: { judge_verdict_missing: 1 } }),
      verdict("3", "pass", { judge: { model: "vendor/judge", confidence: 7 } }),
      verdict("4", "pass", { gate: "other" }),
      verdict("5", "pass", { cached: true }),
    ];
    expect(
      judgeHistory(events, "ai_review", HASH)[0].attempts.map((a) => [
        a.attempt,
        a.verdict,
        a.vetoed,
        a.confidence,
      ]),
    ).toEqual([
      [1, "pass", true, 0.8],
      [2, null, false, 0.8],
      [3, "pass", false, null],
    ]);
  });

  it("shows the veto after a later pass, and claims no fresh context", () => {
    const history = judgeHistory(
      [verdict("1", "fail", { artifactHash: HASH2 }), verdict("2", "pass")],
      "ai_review",
      HASH,
    );
    const text = textOf(
      panel(null, {
        gate: "ai_review",
        row: row({ name: "ai_review", kind: "llm_judge", judge: { model: "vendor/judge" } }),
        history,
      }),
    );
    expect(text).toContain("Veto");
    expect(text).toContain("Earlier version");
    expect(text).toContain("Judged again in attempt 2");
    expect(text).toContain("Context unconfirmed");
    expect(text.toLowerCase()).not.toContain("fresh context");
  });
});

describe("judges in several places", () => {
  const verdict = (id: number, stage: object, result: string, artifactHash = HASH): FactoryEvent =>
    ({
      id: `e${id}`,
      type: "gate.result_recorded",
      occurredAt: `2026-11-24T15:0${id}:00Z`,
      payload: {
        gate: "ai_review",
        kind: "llm_judge",
        stage,
        result,
        artifactHash,
        cached: false,
        evidence: [],
        judge: { model: "vendor/judge" },
      },
    }) as unknown as FactoryEvent;
  const branch = (name: string, attempt = 1) => ({ id: "implement", attempt, branch: name });
  const numbers = (events: FactoryEvent[], hash = HASH) =>
    judgeHistory(events, "ai_review", hash).map((h) => [
      h.place,
      h.attempts.map((a) => [a.attempt, a.vetoed]),
    ]);

  it("never turn two branches into a first and a second attempt", () => {
    const events = [verdict(1, branch("a"), "fail", HASH2), verdict(2, branch("b"), "pass")];
    expect(numbers(events)).toEqual([["implement, branch b", [[1, false]]]]);
    expect(numbers(events, HASH2)).toEqual([["implement, branch a", [[1, true]]]]);
  });

  it("count the retries of one branch, whichever order they came in", () => {
    const events = [
      verdict(1, branch("a"), "fail", HASH2),
      verdict(2, branch("b"), "fail", HASH2),
      verdict(3, branch("a", 2), "pass"),
    ];
    expect(numbers(events)).toEqual([
      [
        "implement, branch a",
        [
          [1, true],
          [2, false],
        ],
      ],
    ]);
  });

  it("are told apart by name when both judged this version", () => {
    const events = [
      verdict(1, { id: "implement", attempt: 1 }, "pass"),
      verdict(2, { id: "verify", attempt: 1 }, "fail"),
    ];
    const judge = row({ name: "ai_review", kind: "llm_judge", judge: { model: "vendor/judge" } });
    const text = textOf(
      panel(null, { row: judge, history: judgeHistory(events, "ai_review", HASH) }),
    );
    expect(text).toMatch(/implement .*Attempt 1 .*Pass.*verify .*Attempt 1 .*Veto/);
    expect(text).not.toContain("Attempt 2");
  });
});

describe("the configuration", () => {
  const spec = (over: object) => ({ kind: "builtin.agentrail_simulation", ...over });

  it("keeps only what is safe to show", () => {
    expect(
      configuredOf(
        spec({
          enforcement: "soft_mandatory",
          with: { target: "candidate", holdout: true, scenario_ask: SECRET },
        }),
      ),
    ).toEqual({
      kind: "agentrail_eval",
      enforcement: "soft_mandatory",
      target: "candidate",
      holdout: true,
    });
    expect(
      configuredOf({ kind: "llm_judge", rubric: SECRET, veto_retry: { max_attempts: 2 } }),
    ).toEqual({ kind: "judge", enforcement: null, retries: 2 });
    expect(configuredOf({ kind: "command" })).toBeNull();
  });

  it("flags a required check of the live product", () => {
    const configured = configuredOf(
      spec({ enforcement: "hard_mandatory", with: { target: "deployed" } }),
    );
    const text = textOf(
      renderToStaticMarkup(
        createElement(EvalScorecardPanel, {
          surface: "guardrails",
          gate: "invite",
          configured,
          state: { kind: "active" },
          onReload: () => {},
        } as never),
      ),
    );
    expect(text).toContain("can't show that a change works");
    expect(text).not.toMatch(/\/100/);
  });

  const flows = [
    {
      name: "dev",
      version: 1,
      digest: HASH,
      source: { path: ".factory/workflows/dev.yaml" },
      stages: [{ id: "verify", kind: "gate", gates: ["invite", "ai_review", "lint"] }],
      intake: [],
    },
  ] as unknown as WorkflowsResponse;
  const studio = (inSync: boolean) => {
    const files: Record<string, string> = {
      "workflows/dev.yaml":
        "spec:\n  gates:\n    ai_review: { kind: llm_judge, rubric: r.md, enforcement: advisory }\n",
      "gates/invite.yaml":
        "spec:\n  kind: builtin.agentrail_simulation\n  enforcement: advisory\n  with: { target: deployed }\n",
      "gates/lint.yaml": "spec: { kind: command, run: lint }\n",
    };
    const entries = Object.keys(files).map((path) => ({
      path,
      category: path.split("/")[0],
      name: path.replace(/^.*\/|\.yaml$/g, ""),
    }));
    return {
      configStudio: {
        tree: async () => ({ ok: true, value: { entries, revision: { inSync } } }),
        readFile: async (path: string) => ({ ok: true, value: { content: files[path] } }),
      },
    } as never;
  };

  it("is read from the files that are running", async () => {
    const { gates: found } = await readConfigured(studio(true), flows);
    expect(Object.fromEntries(found)).toEqual({
      "dev@1 ai_review": { kind: "judge", enforcement: "advisory", retries: null },
      "dev@1 invite": {
        kind: "agentrail_eval",
        enforcement: "advisory",
        target: "deployed",
        holdout: false,
      },
    });
    expect(await readConfigured(studio(false), flows)).toEqual({ inSync: false, gates: new Map() });
    expect((await readConfigured({} as never, flows)).gates.size).toBe(0);
  });
});
