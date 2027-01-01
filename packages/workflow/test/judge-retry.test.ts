import type { LlmJudgeGate } from "@agentrail/contracts";
import { createMemoryGateCache, resolveGate, runGatePass } from "@agentrail/gates";
import { describe, expect, it } from "vitest";
import {
  type FactoryDocument,
  type GatePassRequest,
  type GatePassRunner,
  hashBytes,
} from "../src/index.ts";
import { setup } from "./fixture.ts";

type Step = "fail" | "pass" | "crash" | "timeout" | "error" | "inconclusive";
const workflow = "example.judged";
const finding = {
  severity: "high" as const,
  path: "src/parser.ts",
  line: 7,
  message: "Cover empty input.",
};
async function simulate(
  steps: Step[],
  options: {
    standalone?: boolean;
    recover?: boolean;
    attempts?: number;
    passFindings?: boolean;
    advisory?: boolean;
    unitFirst?: boolean;
    limit?: number;
    onFail?: "fail" | "no_op";
  } = {},
) {
  const spec: LlmJudgeGate = {
    kind: "llm_judge",
    rubric: "rubrics/review.md",
    enforcement: options.advisory ? "advisory" : "soft_mandatory",
    veto_retry: {
      max_attempts: options.attempts ?? 1,
      ...(options.passFindings === undefined ? {} : { pass_findings: options.passFindings }),
    },
  };
  const unit = { kind: "command", run: "bun test", enforcement: "hard_mandatory" } as const;
  const doc: FactoryDocument = {
    file: ".factory/workflows/example.judged.yaml",
    data: {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name: workflow, version: 1 },
      spec: {
        artifacts: { change: { type: "git/change" } },
        gates: { review: spec, ...(options.unitFirst && { unit }) },
        stages: [
          {
            id: "author",
            kind: "agent",
            permissions: "workspace_write",
            outputs: ["change"],
            ...(options.limit !== undefined && { limits: { max_gate_retries: options.limit } }),
            ...(!options.standalone && {
              gates: options.unitFirst ? ["unit", "review"] : ["review"],
            }),
            ...(options.unitFirst && { on_gate_fail: { feedback_to: "author" } }),
          },
          ...(options.standalone
            ? [
                {
                  id: "check",
                  kind: "gate",
                  input: "author.change",
                  gates: ["review"],
                  ...(options.onFail && { on_fail: options.onFail }),
                },
              ]
            : []),
        ],
      },
    },
  };
  const resolved = await resolveGate("review", spec);
  const tests = await resolveGate("unit", unit);
  if (!resolved.ok || !tests.ok) throw Error("invalid gate");
  const requests: GatePassRequest[] = [];
  let recovered: Awaited<ReturnType<typeof setup>> | undefined;
  const runner: GatePassRunner = {
    async run(request, signal) {
      const step = steps[requests.length] ?? "pass";
      requests.push(request);
      if (step === "crash") throw Error("model runner crashed");
      let seq = 0;
      const result = await runGatePass(
        {
          runId: request.runId,
          stage: request.stage,
          passId: request.passId,
          trigger: "submit",
          gates: options.unitFirst ? [tests.gate, resolved.gate] : [resolved.gate],
          change: {
            artifactHash: request.change.hash,
            repo: { slug: "example/project", url: "https://example.com/project" },
            base: { ref: "main", sha: request.change.git.baseSha },
            head: { ref: "author", sha: request.change.git.headSha },
            files: [],
            author: { kind: "bot", login: "factory" },
            labels: [],
          },
        },
        {
          signal,
          clock: { now: () => t.clock.now++ },
          cache: createMemoryGateCache(),
          reader: { patch: async () => "", readFile: async () => null },
          evidence: {
            put: async () => {
              throw Error("no evidence expected");
            },
          },
          evaluators: [
            {
              kinds: ["command"],
              tier: "static",
              async evaluate() {
                return { result: requests.length === 1 ? "fail" : "pass", summary: "unit tests" };
              },
            },
            {
              kinds: ["llm_judge"],
              tier: "judge",
              async evaluate() {
                if (step === "timeout") return { result: "fail", summary: "Timed out" };
                return {
                  result: step,
                  summary: "PRIVATE RUBRIC",
                  detail: "PRIVATE HOLDOUT",
                  judge: { model: "vendor/judge", confidence: 0.9 },
                  fingerprint: "same",
                  metrics: { [`judge_verdict_${step === "error" ? "missing" : step}`]: 1 },
                  findings:
                    step === "fail"
                      ? [{ ...finding, test: "PRIVATE HOLDOUT", message: "Cover\nempty input." }]
                      : [],
                };
              },
            },
          ],
          emit: async (event) => {
            const stored = await t.engine.recordGateEvents(request.runId, [
              { key: `${request.passId}:${++seq}`, type: event.type, payload: event.payload },
            ]);
            if (!stored.ok) throw Error("record failed");
          },
        },
      );
      if (!result.ok) throw Error(result.error.message);
      // A new scheduler sees the durable pass before the first runner reports.
      if (options.recover && requests.length === 1) {
        recovered = await setup({
          factory: t.factory,
          store: t.store,
          blobs: t.blobs,
          clock: t.clock,
          workerId: "recovered",
          scheduler: { gates: runner },
        });
        await recovered.drain();
      }
      return {
        ok: true,
        value: {
          outcome: result.summary.outcome,
          feedback: { hash: hashBytes("private"), text: "PRIVATE RUBRIC AND HOLDOUT" },
        },
      };
    },
  };
  const errors: unknown[] = [];
  const t = await setup({
    docs: [doc],
    scheduler: {
      gates: runner,
      ...(steps.includes("crash") && { onError: (error: unknown) => errors.push(error) }),
    },
  });
  const id = await t.submit({ workflow });
  await t.drain();
  const view = await t.view(id);
  return {
    t,
    id,
    requests,
    errors,
    view,
    authors: [...t.executor.requests, ...(recovered?.executor.requests ?? [])],
  };
}

describe("fresh judge veto repairs", () => {
  for (const standalone of [true, false])
    it(`returns a ${standalone ? "standalone" : "stage"} veto to the author and rejudges the new artifact`, async () => {
      const { t, requests, view, authors } = await simulate(["fail", "pass"], { standalone });
      expect(view.status).toBe("succeeded");
      expect(authors.map((r) => r.stage)).toEqual([
        { id: "author", attempt: 1 },
        { id: "author", attempt: 2 },
      ]);
      expect(authors[0]?.feedback).toBeUndefined();
      const feedback = authors[1]?.feedback;
      expect(feedback?.cause).toBe("gate_failed");
      expect(JSON.parse(feedback?.text ?? "null")).toEqual([finding]);
      expect(feedback?.hash).toBe(hashBytes(feedback?.text ?? ""));
      expect(requests.map((r) => r.rerun)).toEqual([["review"], ["review"]]);
      expect(requests[0]?.change.hash).not.toBe(requests[1]?.change.hash);
      expect(view.judgeFeedback).toBeUndefined();
      expect(view.judgeHistory).toMatchObject([
        {
          attempt: 1,
          model: "vendor/judge",
          confidence: 0.9,
          verdict: "fail",
          vetoed: true,
          findingsCount: 1,
        },
        {
          attempt: 2,
          model: "vendor/judge",
          confidence: 0.9,
          verdict: "pass",
          vetoed: false,
          findingsCount: 0,
        },
      ]);
      const history = view.judgeHistory ?? [];
      expect(Date.parse(history[1]?.at ?? "")).toBeGreaterThan(Date.parse(history[0]?.at ?? ""));
      expect((await t.checkLog()).matches).toBe(true);
    });
  it("settles a durable veto exactly once after a scheduler restart", async () => {
    const { authors, requests, t, view } = await simulate(["fail", "pass"], { recover: true });
    expect(authors).toHaveLength(2);
    expect(requests).toHaveLength(2);
    expect(JSON.parse(authors[1]?.feedback?.text ?? "null")).toEqual([finding]);
    expect(view.status).toBe("succeeded");
    expect(view.judgeHistory?.map((item) => item.verdict)).toEqual(["fail", "pass"]);
    expect((await t.checkLog()).matches).toBe(true);
  });
  it("caps repeated vetoes at the configured repair budget and honors pass_findings=false", async () => {
    const { authors, view, t } = await simulate(["fail", "fail", "fail", "fail"], {
      attempts: 3,
      passFindings: false,
    });
    expect(authors).toHaveLength(4);
    expect(authors.slice(1).map((r) => r.feedback?.text)).toEqual(["[]", "[]", "[]"]);
    expect(view.current).toMatchObject({ kind: "blocked", reason: "gate_failed" });
    expect(view.gateRetries.author?.used).toBe(3);
    expect(view.judgeHistory).toHaveLength(4);
    expect((await t.checkLog()).matches).toBe(true);
  });
  it("keeps a judge repair after an earlier unit failure while respecting the total limit", async () => {
    const repaired = await simulate(["fail", "fail", "pass"], { unitFirst: true, limit: 2 });
    expect(repaired.view.status).toBe("succeeded");
    expect(repaired.authors).toHaveLength(3);
    expect(JSON.parse(repaired.authors[2]?.feedback?.text ?? "null")).toEqual([finding]);
    expect(repaired.view.gateRetries.author?.used).toBe(2);
    expect(repaired.view.gateRetries.author?.judgeRepairs).toEqual({ review: 1 });
    expect((await repaired.t.checkLog()).matches).toBe(true);
    const bounded = await simulate(["fail", "fail", "pass"], { unitFirst: true, limit: 1 });
    expect(bounded.authors).toHaveLength(2);
    expect(bounded.view.status).toBe("blocked");
  });
  for (const onFail of ["fail", "no_op"] as const)
    it(`honors on_fail: ${onFail} after exhausting veto repairs`, async () => {
      const { authors, view, t } = await simulate(["fail", "fail"], { standalone: true, onFail });
      expect(authors).toHaveLength(2);
      expect(view.status).toBe(onFail === "fail" ? "failed" : "no_op");
      expect((await t.checkLog()).matches).toBe(true);
    });
  it("ends on a model failure, runner crash or timeout without a repair", async () => {
    for (const failure of ["crash", "timeout", "error"] as const) {
      const { authors, view, errors } = await simulate([failure]);
      expect(errors).toEqual(failure === "crash" ? [Error("model runner crashed")] : []);
      expect(authors).toHaveLength(1);
      expect(view.current).toMatchObject({ kind: "blocked", reason: "gate_error" });
    }
  });
  it("keeps an advisory failure advisory and an inconclusive decision with a human", async () => {
    const advisory = await simulate(["fail"], { advisory: true });
    expect(advisory.authors).toHaveLength(1);
    expect(advisory.view.status).toBe("succeeded");
    const uncertain = await simulate(["inconclusive"]);
    expect(uncertain.authors).toHaveLength(1);
    expect(uncertain.view.status).toBe("awaiting_input");
  });
});
