import { validate, validateRef } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import type {
  Enforcement,
  GateEffect,
  GatePassOutcome,
  GatePassSummary,
  GateRunDone,
  GateRunResult,
} from "../src/index.ts";
import { createPolicyEvaluator, runGatePass } from "../src/index.ts";
import {
  ARTIFACT,
  BASE_SHA,
  envelopeOf,
  errored,
  fail,
  fakeEvaluator,
  gate,
  harness,
  inconclusive,
  makeChange,
  manualClock,
  pass,
  type Step,
  sha,
  tick,
  typesOf,
} from "./support.ts";

async function run(h: ReturnType<typeof harness>, input: Parameters<typeof runGatePass>[0]) {
  const result = await runGatePass(input, h.deps);
  if (!result.ok) throw new Error(`pass did not complete: ${result.error.message}`);
  return result.summary;
}

const done = (summary: GatePassSummary, name: string): GateRunDone => {
  const found = summary.results.find((r) => r.gate === name);
  if (found?.status !== "done") throw new Error(`${name} did not run`);
  return found;
};
const statusOf = (summary: GatePassSummary, name: string): GateRunResult["status"] | undefined =>
  summary.results.find((r) => r.gate === name)?.status;

describe("enforcement × result (§2.2, §5.5 'When a gate fails')", () => {
  type Case = { steps: Step[] | "missing"; timesOut?: boolean };
  const RESULTS: Record<string, Case> = {
    pass: { steps: [pass()] },
    fail: { steps: [fail()] },
    inconclusive: { steps: [inconclusive()] },
    "error (persists after the retry)": { steps: [errored()] },
    "throw (persists after the retry)": { steps: ["throw"] },
    timeout: { steps: ["hang"], timesOut: true },
    "no evaluator for the kind": { steps: "missing" },
  };
  const RECORDED: Record<string, string> = {
    pass: "pass",
    fail: "fail",
    inconclusive: "inconclusive",
    "error (persists after the retry)": "error",
    "throw (persists after the retry)": "error",
    timeout: "fail",
    "no evaluator for the kind": "error",
  };
  const EXPECTED: Record<
    Enforcement,
    (recorded: string) => { effect: GateEffect; outcome: GatePassOutcome; auto: boolean }
  > = {
    shadow: (r) => ({
      effect: r === "pass" ? "passed" : "recorded",
      outcome: "satisfied",
      auto: true,
    }),
    advisory: (r) => ({
      effect: r === "pass" ? "passed" : "advisory",
      outcome: "satisfied",
      auto: r === "pass",
    }),
    soft_mandatory: (r) => mandatory(r),
    hard_mandatory: (r) => mandatory(r),
  };
  function mandatory(r: string) {
    if (r === "pass")
      return { effect: "passed" as const, outcome: "satisfied" as const, auto: true };
    const outcome = r === "fail" ? "failed" : r === "error" ? "error" : "inconclusive";
    return { effect: "blocks" as const, outcome: outcome as GatePassOutcome, auto: false };
  }

  for (const enforcement of Object.keys(EXPECTED) as Enforcement[]) {
    for (const [label, scenario] of Object.entries(RESULTS)) {
      const recorded = RECORDED[label] as string;
      const expected = EXPECTED[enforcement](recorded);

      it(`${enforcement} + ${label} → ${expected.effect}, pass ${expected.outcome}`, async () => {
        const timers = manualClock();
        const later = fakeEvaluator("builtin.later", "execution");
        const judge = fakeEvaluator("llm_judge", "judge");
        const subject =
          scenario.steps === "missing"
            ? []
            : [fakeEvaluator("builtin.subject", "static", scenario.steps)];
        const h = harness([...subject, later, judge], {
          clock: timers.clock,
          verifier: async () => ({
            exec: async () => ({ code: 0, reason: "exit", stdout: "", stderr: "", durationMs: 0 }),
            readFile: async () => null,
            dispose: async () => undefined,
          }),
        });
        const pending = runGatePass(
          h.input([
            gate("subject", { kind: "builtin.subject", enforcement }, { timeoutMs: 5_000 }),
            gate("later", { kind: "builtin.later", enforcement: "hard_mandatory" }),
            gate("review", {
              kind: "llm_judge",
              enforcement: "advisory",
              rubric: "rubrics/code.md",
            }),
          ]),
          h.deps,
        );
        if (scenario.timesOut) {
          await tick();
          timers.advance(5_000);
        }
        const result = await pending;
        if (!result.ok) throw new Error(result.error.message);
        const summary = result.summary;
        const subjectResult = done(summary, "subject");

        expect(subjectResult.result).toBe(recorded);
        expect(subjectResult.effect).toBe(expected.effect);
        expect(summary.outcome).toBe(expected.outcome);
        expect(summary.autoApproval.allowed).toBe(expected.auto);

        const blocks = expected.effect === "blocks";
        expect(summary.stoppedAt).toBe(blocks ? "subject" : undefined);
        expect(summary.blocking).toEqual(blocks ? ["subject"] : []);
        // A blocking gate stops the pass: the later tiers don't run, and the judge isn't paid.
        expect(statusOf(summary, "later")).toBe(blocks ? "not_run" : "done");
        expect(statusOf(summary, "review")).toBe(blocks ? "not_run" : "done");
        expect(later.calls.length).toBe(blocks ? 0 : 1);
        expect(judge.calls.length).toBe(blocks ? 0 : 1);

        // The evidence card counts each non-shadow gate once.
        const counts = summary.gateSummary;
        expect(counts.total).toBe(enforcement === "shadow" ? 2 : 3);
        expect(
          counts.passed +
            counts.failed +
            counts.advisory +
            counts.inconclusive +
            counts.error +
            counts.waived +
            counts.pending,
        ).toBe(counts.total);
        if (enforcement === "shadow") {
          expect(counts.passed).toBe(2);
        } else if (expected.effect === "advisory") {
          expect(counts.advisory).toBe(1);
        } else if (blocks) {
          expect(counts.pending).toBe(2);
          expect(
            counts[recorded === "fail" ? "failed" : (recorded as "error" | "inconclusive")],
          ).toBe(1);
        } else {
          expect(counts.passed).toBe(3);
        }
        expect(timers.pending()).toBe(0);
      });
    }
  }
});

describe("retrying an error (§5.5 step 1)", () => {
  const one = (steps: Step[], enforcement: Enforcement = "hard_mandatory") => {
    const evaluator = fakeEvaluator("builtin.subject", "static", steps);
    const h = harness([evaluator]);
    return { evaluator, h, gates: [gate("subject", { kind: "builtin.subject", enforcement })] };
  };

  it("runs the gate once more after an error, and takes the second result", async () => {
    const { evaluator, h, gates } = one([errored(), pass("412 passed")]);
    const summary = await run(h, h.input(gates));
    expect(evaluator.calls.length).toBe(2);
    expect(done(summary, "subject")).toMatchObject({ result: "pass", execution: 2 });
    expect(summary.outcome).toBe("satisfied");
    // One result per gate goes into the log: the final one, marked as the second execution.
    const recorded = h.events.filter((e) => e.type === "gate.result_recorded");
    expect(recorded.length).toBe(1);
    expect(recorded[0]?.payload).toMatchObject({ result: "pass", execution: 2 });
  });

  it("retries an evaluator that throws", async () => {
    const { evaluator, h, gates } = one(["throw", pass()]);
    const summary = await run(h, h.input(gates));
    expect(evaluator.calls.length).toBe(2);
    expect(done(summary, "subject").result).toBe("pass");
  });

  it("retries only once: a persistent error on a mandatory gate fails closed", async () => {
    const { evaluator, h, gates } = one([errored(), errored(), pass()]);
    const summary = await run(h, h.input(gates));
    expect(evaluator.calls.length).toBe(2);
    expect(done(summary, "subject")).toMatchObject({
      result: "error",
      execution: 2,
      effect: "blocks",
    });
    expect(summary.outcome).toBe("error");
    expect(summary.stoppedAt).toBe("subject");
  });

  it("names what the evaluator threw", async () => {
    const { h, gates } = one(["throw"]);
    const summary = await run(h, h.input(gates));
    expect(done(summary, "subject").outcome.summary).toBe(
      "The evaluator threw: evaluator exploded",
    );
  });

  it("does not retry a fail, an inconclusive result or a pass", async () => {
    for (const step of [fail(), inconclusive(), pass()]) {
      const { evaluator, h, gates } = one([step, pass()]);
      const summary = await run(h, h.input(gates));
      expect(evaluator.calls.length).toBe(1);
      expect(done(summary, "subject")).toMatchObject({ result: step.result, execution: 1 });
    }
  });

  it("does not retry a missing evaluator: running again can't help", async () => {
    const h = harness([]);
    const summary = await run(
      h,
      h.input([gate("subject", { kind: "builtin.nobody_home", enforcement: "hard_mandatory" })]),
    );
    expect(done(summary, "subject")).toMatchObject({ result: "error", execution: 1 });
    expect(done(summary, "subject").outcome.summary).toContain("builtin.nobody_home");
    expect(summary.outcome).toBe("error");
  });

  it("an error result an evaluator returns that isn't in the contract is an error", async () => {
    for (const bad of [null, "pass", { result: "waived", summary: "nope" }, { summary: "x" }]) {
      const evaluator = fakeEvaluator("builtin.subject", "static", [() => bad as never]);
      const h = harness([evaluator]);
      const summary = await run(
        h,
        h.input([gate("subject", { kind: "builtin.subject", enforcement: "hard_mandatory" })]),
      );
      expect(done(summary, "subject").result).toBe("error");
      expect(summary.outcome).toBe("error");
    }
  });

  it("adds up the cost of both executions", async () => {
    const { h, gates } = one([
      { ...errored(), costUsd: 0.02 },
      { ...pass(), costUsd: 0.03 },
    ]);
    const summary = await run(h, h.input(gates));
    expect(summary.costUsd).toBeCloseTo(0.05);
  });
});

describe("timeouts (§2.2: a timeout counts as a fail)", () => {
  it("fails the gate when its timeoutMs passes, and aborts its signal", async () => {
    const timers = manualClock();
    const evaluator = fakeEvaluator("builtin.slow", "static", ["hang"]);
    const h = harness([evaluator], { clock: timers.clock });
    const pending = runGatePass(
      h.input([
        gate(
          "slow",
          { kind: "builtin.slow", enforcement: "hard_mandatory" },
          { timeoutMs: 90_000 },
        ),
      ]),
      h.deps,
    );
    await tick();
    expect(evaluator.calls[0]?.signal.aborted).toBe(false);
    timers.advance(89_999);
    await tick();
    expect(evaluator.calls[0]?.signal.aborted).toBe(false);
    timers.advance(1);
    const result = await pending;
    if (!result.ok) throw new Error(result.error.message);

    const slow = done(result.summary, "slow");
    expect(slow).toMatchObject({
      result: "fail",
      timedOut: true,
      execution: 1,
      durationMs: 90_000,
    });
    expect(slow.outcome.summary).toBe("Timed out after 1m 30s");
    expect(evaluator.calls[0]?.signal.aborted).toBe(true);
    // A timeout is a fail, so it is not retried.
    expect(evaluator.calls.length).toBe(1);
    expect(result.summary.outcome).toBe("failed");
  });

  it("does not wait for an evaluator that ignores the abort", async () => {
    const timers = manualClock();
    const h = harness([fakeEvaluator("builtin.slow", "static", ["stuck"])], {
      clock: timers.clock,
    });
    const pending = runGatePass(
      h.input([gate("slow", { kind: "builtin.slow", enforcement: "advisory" }, { timeoutMs: 10 })]),
      h.deps,
    );
    await tick();
    timers.advance(10);
    const result = await pending;
    expect(result.ok && done(result.summary, "slow").timedOut).toBe(true);
  });

  it("times out for real with the default timer", async () => {
    const h = harness([fakeEvaluator("builtin.slow", "static", ["hang"])], {
      clock: { now: () => Date.now() },
    });
    const summary = await run(
      h,
      h.input([
        gate("slow", { kind: "builtin.slow", enforcement: "hard_mandatory" }, { timeoutMs: 15 }),
      ]),
    );
    expect(done(summary, "slow")).toMatchObject({ result: "fail", timedOut: true });
  });

  it("an error followed by a timeout on the retry is a fail", async () => {
    const timers = manualClock();
    const evaluator = fakeEvaluator("builtin.slow", "static", [errored(), "hang"]);
    const h = harness([evaluator], { clock: timers.clock });
    const pending = runGatePass(
      h.input([
        gate("slow", { kind: "builtin.slow", enforcement: "hard_mandatory" }, { timeoutMs: 10 }),
      ]),
      h.deps,
    );
    await tick();
    timers.advance(10);
    const result = await pending;
    if (!result.ok) throw new Error(result.error.message);
    expect(done(result.summary, "slow")).toMatchObject({
      result: "fail",
      execution: 2,
      timedOut: true,
    });
  });

  it("cancels the timer of a gate that finishes in time", async () => {
    const timers = manualClock();
    const h = harness([fakeEvaluator("builtin.quick", "static")], { clock: timers.clock });
    await run(
      h,
      h.input([gate("quick", { kind: "builtin.quick", enforcement: "hard_mandatory" })]),
    );
    expect(timers.pending()).toBe(0);
  });
});

describe("tier order and stopping (§5.5 'Order inside one pass')", () => {
  it("runs static → execution → external → judge, whatever order the gates are listed in", async () => {
    const order: string[] = [];
    const log = (name: string) => async () => {
      order.push(name);
      return pass();
    };
    const h = harness(
      [
        fakeEvaluator("llm_judge", "judge", [log("judge")]),
        fakeEvaluator("external_check", "external", [log("external")]),
        fakeEvaluator("command", "execution", [log("execution")]),
        fakeEvaluator("builtin.diff_limits", "static", [log("static")]),
      ],
      {
        verifier: async () => ({
          exec: async () => never(),
          readFile: async () => null,
          dispose: async () => undefined,
        }),
      },
    );
    const summary = await run(
      h,
      h.input([
        gate("review", { kind: "llm_judge", enforcement: "advisory", rubric: "r.md" }),
        gate("ci", { kind: "external_check", enforcement: "hard_mandatory", name: "ci/main" }),
        gate("tests", { kind: "command", enforcement: "hard_mandatory", run: "bun test" }),
        gate("diff_limits", {
          kind: "builtin.diff_limits",
          enforcement: "hard_mandatory",
          max_files: 5,
        }),
      ]),
    );
    expect(order).toEqual(["static", "execution", "external", "judge"]);
    // Results and rows are listed cheapest tier first.
    expect(summary.results.map((r) => r.gate)).toEqual(["diff_limits", "tests", "ci", "review"]);
    expect(summary.rows.map((r) => r.name)).toEqual(["diff_limits", "tests", "ci", "review"]);
    expect(h.events[0]?.payload).toMatchObject({
      gates: ["review", "ci", "tests", "diff_limits"],
      plan: [
        {
          gate: "diff_limits",
          kind: "builtin.diff_limits",
          enforcement: "hard_mandatory",
          tier: "static",
        },
        { gate: "tests", kind: "command", enforcement: "hard_mandatory", tier: "execution" },
        { gate: "ci", kind: "external_check", enforcement: "hard_mandatory", tier: "external" },
        { gate: "review", kind: "llm_judge", enforcement: "advisory", tier: "judge" },
      ],
    });
  });

  it("runs the gates of one tier in parallel", async () => {
    const release: Array<() => void> = [];
    const started: string[] = [];
    const waiting = (name: string) => () =>
      new Promise<ReturnType<typeof pass>>((resolve) => {
        started.push(name);
        release.push(() => resolve(pass()));
      });
    const h = harness([
      fakeEvaluator("builtin.a", "static", [waiting("a")]),
      fakeEvaluator("builtin.b", "static", [waiting("b")]),
    ]);
    const pending = runGatePass(
      h.input([
        gate("a", { kind: "builtin.a", enforcement: "hard_mandatory" }),
        gate("b", { kind: "builtin.b", enforcement: "hard_mandatory" }),
      ]),
      h.deps,
    );
    await tick();
    // Both started before either finished.
    expect(started).toEqual(["a", "b"]);
    for (const go of release) go();
    expect((await pending).ok).toBe(true);
  });

  it("stops after the tier with the first mandatory failure, and says what did not run", async () => {
    const tests = fakeEvaluator("command", "execution");
    const ci = fakeEvaluator("external_check", "external");
    const judge = fakeEvaluator("llm_judge", "judge");
    const sibling = fakeEvaluator("builtin.diff_limits", "static");
    const h = harness([
      fakeEvaluator("builtin.protected_paths", "static", [fail("2 protected paths changed")]),
      sibling,
      tests,
      ci,
      judge,
    ]);
    const summary = await run(
      h,
      h.input([
        gate("protected_paths", { kind: "builtin.protected_paths", enforcement: "hard_mandatory" }),
        gate("diff_limits", {
          kind: "builtin.diff_limits",
          enforcement: "hard_mandatory",
          max_files: 5,
        }),
        gate("tests", { kind: "command", enforcement: "hard_mandatory", run: "bun test" }),
        gate("ci", { kind: "external_check", enforcement: "hard_mandatory", name: "ci/main" }),
        gate("review", { kind: "llm_judge", enforcement: "advisory", rubric: "r.md" }),
      ]),
    );
    expect(summary.outcome).toBe("failed");
    expect(summary.stoppedAt).toBe("protected_paths");
    // The failing gate's own tier finishes, so the agent hears about all of it at once.
    expect(sibling.calls.length).toBe(1);
    expect(tests.calls.length + ci.calls.length + judge.calls.length).toBe(0);

    const notRun = summary.results.filter((r) => r.status === "not_run");
    expect(notRun.map((r) => [r.gate, r.reason.code, r.reason.stoppedAt])).toEqual([
      ["tests", "mandatory_gate_did_not_pass", "protected_paths"],
      ["ci", "mandatory_gate_did_not_pass", "protected_paths"],
      ["review", "judge_needs_mandatory_gates", "protected_paths"],
    ]);
    // Only gates that ran get a result event.
    expect(typesOf(h.events)).toEqual([
      "gate.pass_started",
      "gate.result_recorded",
      "gate.result_recorded",
      "gate.pass_completed",
    ]);
    expect(h.events.at(-1)?.payload).toMatchObject({
      outcome: "failed",
      stoppedAt: "protected_paths",
    });
    // On the card a gate that did not run is pending, with the reason.
    expect(summary.rows.find((r) => r.name === "tests")).toMatchObject({
      state: "pending",
      summary: "Not run: the pass stopped at protected_paths.",
    });
    expect(summary.gateSummary).toMatchObject({ total: 5, passed: 1, failed: 1, pending: 3 });
  });

  it("a failure outranks an error, which outranks an inconclusive result", async () => {
    const h = harness([
      fakeEvaluator("builtin.a", "static", [inconclusive()]),
      fakeEvaluator("builtin.b", "static", [errored()]),
      fakeEvaluator("builtin.c", "static", [fail()]),
      fakeEvaluator("builtin.d", "static", [fail()]),
    ]);
    const hard = (name: string) =>
      gate(name, { kind: `builtin.${name}`, enforcement: "hard_mandatory" });
    const all = await run(h, h.input([hard("a"), hard("b"), hard("c"), hard("d")]));
    expect(all).toMatchObject({
      outcome: "failed",
      stoppedAt: "c",
      blocking: ["a", "b", "c", "d"],
    });

    const noFail = await run(h, h.input([hard("a"), hard("b")]));
    expect(noFail).toMatchObject({ outcome: "error", stoppedAt: "b", blocking: ["a", "b"] });

    const onlyInconclusive = await run(h, h.input([hard("a")]));
    expect(onlyInconclusive).toMatchObject({ outcome: "inconclusive", stoppedAt: "a" });
  });
});

describe("the judge tier", () => {
  const judgeGate = () =>
    gate("review", { kind: "llm_judge", enforcement: "advisory", rubric: "r.md" });

  it("does not run when a mandatory gate failed, so failing work doesn't pay for a review", async () => {
    const judge = fakeEvaluator("llm_judge", "judge", [{ ...pass(), costUsd: 0.4 }]);
    const h = harness([
      judge,
      fakeEvaluator("external_check", "external", [fail("ci/main is red")]),
    ]);
    const summary = await run(
      h,
      h.input([
        judgeGate(),
        gate("ci", { kind: "external_check", enforcement: "soft_mandatory", name: "ci/main" }),
      ]),
    );
    expect(judge.calls.length).toBe(0);
    expect(summary.costUsd).toBe(0);
    expect(statusOf(summary, "review")).toBe("not_run");
  });

  it("runs when only advisory and shadow gates did not pass", async () => {
    const judge = fakeEvaluator("llm_judge", "judge", [
      {
        ...fail("1 finding"),
        judge: { model: "other-vendor/model", confidence: 0.74 },
        costUsd: 0.4,
      },
    ]);
    const h = harness([
      judge,
      fakeEvaluator("builtin.a", "static", [fail()]),
      fakeEvaluator("builtin.b", "static", [errored()]),
    ]);
    const summary = await run(
      h,
      h.input([
        judgeGate(),
        gate("a", { kind: "builtin.a", enforcement: "advisory" }),
        gate("b", { kind: "builtin.b", enforcement: "shadow" }),
      ]),
    );
    expect(judge.calls.length).toBe(1);
    expect(summary.outcome).toBe("satisfied");
    expect(summary.costUsd).toBe(0.4);
    expect(summary.rows.find((r) => r.name === "review")).toMatchObject({
      result: "fail",
      judge: { model: "other-vendor/model", confidence: 0.74 },
    });
    // Two advisory gates did not pass; the shadow gate is in no count.
    expect(summary.gateSummary).toMatchObject({ total: 2, advisory: 2, failed: 0 });
    expect(summary.autoApproval.allowed).toBe(false);
  });

  it("a mandatory judge that fails blocks like any mandatory gate", async () => {
    const h = harness([fakeEvaluator("llm_judge", "judge", [fail("2 findings")])]);
    const summary = await run(
      h,
      h.input([
        gate("review", { kind: "llm_judge", enforcement: "soft_mandatory", rubric: "r.md" }),
      ]),
    );
    expect(summary).toMatchObject({ outcome: "failed", stoppedAt: "review" });
  });
});

describe("auto-approval", () => {
  it("is blocked by an advisory gate that passes with a finding above info", async () => {
    const withFinding = (severity: "info" | "low") =>
      fakeEvaluator("llm_judge", "judge", [
        { ...pass("1 finding"), findings: [{ severity, message: "Log when customer is null" }] },
      ]);
    const gates = () => [
      gate("review", { kind: "llm_judge", enforcement: "advisory", rubric: "r.md" }),
    ];

    const low = harness([withFinding("low")]);
    const blocked = await run(low, low.input(gates()));
    expect(blocked.outcome).toBe("satisfied");
    expect(blocked.autoApproval).toEqual({
      allowed: false,
      blockedBy: [{ gate: "review", reason: "advisory gate: 1 finding" }],
    });

    const info = harness([withFinding("info")]);
    expect((await run(info, info.input(gates()))).autoApproval.allowed).toBe(true);
  });

  it("is not blocked by findings on a mandatory gate that passed, or by a shadow gate", async () => {
    const h = harness([
      fakeEvaluator("builtin.a", "static", [
        { ...pass(), findings: [{ severity: "high", message: "noted" }] },
      ]),
      fakeEvaluator("builtin.b", "static", [fail()]),
    ]);
    const summary = await run(
      h,
      h.input([
        gate("a", { kind: "builtin.a", enforcement: "hard_mandatory" }),
        gate("b", { kind: "builtin.b", enforcement: "shadow" }),
      ]),
    );
    expect(summary.autoApproval).toEqual({ allowed: true, blockedBy: [] });
  });
});

describe("decisions by a person", () => {
  const waiver = (overrides = {}) => ({
    gate: "fail_to_pass",
    artifactHash: ARTIFACT,
    by: { kind: "user" as const, id: "frank" },
    reason: "Refactor only: no behavior change, so no new failing test is expected.",
    at: "2026-11-23T17:34:15.000Z",
    ...overrides,
  });
  const setup = (enforcement: Enforcement = "soft_mandatory") => {
    const tests = fakeEvaluator("command", "execution");
    const h = harness([
      fakeEvaluator("builtin.fail_to_pass", "static", [fail("no failing test")]),
      tests,
    ]);
    const gates = [
      gate("fail_to_pass", { kind: "builtin.fail_to_pass", enforcement }),
      gate("tests", { kind: "command", enforcement: "advisory", run: "bun test" }),
    ];
    return { h, gates, tests };
  };

  it("a waived soft_mandatory gate no longer blocks, and the row carries the waiver", async () => {
    const { h, gates } = setup();
    const summary = await run(h, h.input(gates, { waivers: [waiver()] }));
    expect(summary.outcome).toBe("satisfied");
    expect(done(summary, "fail_to_pass")).toMatchObject({ result: "fail", effect: "waived" });
    expect(statusOf(summary, "tests")).toBe("done");
    const row = summary.rows.find((r) => r.name === "fail_to_pass");
    expect(row).toMatchObject({ result: "waived", waiver: { by: { kind: "user", id: "frank" } } });
    expect(validateRef("evidence-card.schema.json#/$defs/GateRow", row).ok).toBe(true);
    expect(summary.gateSummary).toMatchObject({ waived: 1, failed: 0 });
    // The log still records what the gate found; gate.waived records the override.
    expect(h.events[1]?.payload).toMatchObject({ gate: "fail_to_pass", result: "fail" });
    // A person overrode a check, so a person also approves.
    expect(summary.autoApproval.allowed).toBe(false);
  });

  it("does not waive missing evaluators, errors or timeouts", async () => {
    for (const outcome of [undefined, errored(), fail("Head tests timed out")]) {
      const h = harness(
        outcome ? [fakeEvaluator("builtin.fail_to_pass", "static", [outcome])] : [],
      );
      const gates = [
        gate("fail_to_pass", { kind: "builtin.fail_to_pass", enforcement: "soft_mandatory" }),
      ];
      const summary = await run(h, h.input(gates, { waivers: [waiver()] }));
      expect(summary.outcome).toBe(outcome?.result === "fail" ? "failed" : "error");
      expect(done(summary, "fail_to_pass").effect).toBe("blocks");
    }
  });

  it("honours waivers when a failure merely mentions a timeout", async () => {
    for (const message of [
      "Changes to timeout settings need review",
      "Check did not pass: timeout",
      "The parser timed out in a prior run",
      "Timed out after 1s",
    ]) {
      const h = harness([createPolicyEvaluator()]);
      const gates = [
        gate("limits", {
          kind: "policy",
          enforcement: "soft_mandatory",
          pass_when: "false",
          message,
        }),
      ];
      const summary = await run(h, h.input(gates, { waivers: [waiver({ gate: "limits" })] }));
      expect(summary.outcome).toBe("satisfied");
      expect(done(summary, "limits")).toMatchObject({ timedOut: false, effect: "waived" });
    }
  });

  it("ignores a waiver made on another artifact version", async () => {
    const { h, gates } = setup();
    const summary = await run(h, h.input(gates, { waivers: [waiver({ artifactHash: sha("9") })] }));
    expect(summary).toMatchObject({ outcome: "failed", stoppedAt: "fail_to_pass" });
  });

  it("ignores a waiver of a hard_mandatory gate, and says so", async () => {
    const { h, gates } = setup("hard_mandatory");
    const summary = await run(h, h.input(gates, { waivers: [waiver()] }));
    expect(summary.outcome).toBe("failed");
    expect(summary.warnings.join("\n")).toContain("only a soft_mandatory gate can be waived");
  });

  it("ignores a waiver with no written reason", async () => {
    const { h, gates } = setup();
    const summary = await run(h, h.input(gates, { waivers: [waiver({ reason: "  " })] }));
    expect(summary.outcome).toBe("failed");
  });

  it("applies a person's answer to an inconclusive result", async () => {
    const resolution = (answer: "pass" | "fail", artifactHash = ARTIFACT) => ({
      gate: "citations",
      artifactHash,
      resolution: answer,
      reason: "The uncited claim restates the alert text.",
    });
    const gates = () => [
      gate("citations", { kind: "builtin.citations", enforcement: "hard_mandatory" }),
    ];
    const h = harness([fakeEvaluator("builtin.citations", "static", [inconclusive()])]);

    expect((await run(h, h.input(gates()))).outcome).toBe("inconclusive");

    const passed = await run(h, h.input(gates(), { resolutions: [resolution("pass")] }));
    expect(passed.outcome).toBe("satisfied");
    expect(done(passed, "citations")).toMatchObject({
      result: "inconclusive",
      effectiveResult: "pass",
      effect: "passed",
    });
    expect(passed.rows[0]).toMatchObject({ result: "pass" });
    expect(passed.rows[0]?.summary).toContain("a person resolved it as pass");

    const failed = await run(h, h.input(gates(), { resolutions: [resolution("fail")] }));
    expect(failed).toMatchObject({ outcome: "failed", stoppedAt: "citations" });

    const stale = await run(h, h.input(gates(), { resolutions: [resolution("pass", sha("9"))] }));
    expect(stale.outcome).toBe("inconclusive");
  });
});

describe("events", () => {
  it("emits started, one result per gate that ran, then completed, all valid catalog events", async () => {
    const h = harness(
      [
        fakeEvaluator("builtin.diff_limits", "static", [
          { ...pass("+38 −6 in 2 files"), metrics: { files: 2, lines: 44 } },
        ]),
        fakeEvaluator("command", "execution", [
          {
            ...fail("2 failed, 410 passed"),
            detail: "FAIL export.test.ts > handles null customer",
            reproduce: "bun test",
            findings: [
              { severity: "high", message: "expected 1, got 0", test: "handles null customer" },
            ],
            evidence: [
              {
                hash: sha("1"),
                kind: "junit",
                label: "JUnit report",
                url: "https://ci.example.test/1",
              },
            ],
            flaky: true,
            fingerprint: "tests:handles-null-customer",
          },
        ]),
      ],
      {
        verifier: async () => ({
          exec: async () => never(),
          readFile: async () => null,
          dispose: async () => undefined,
        }),
      },
    );
    const summary = await run(
      h,
      h.input([
        gate("diff_limits", {
          kind: "builtin.diff_limits",
          enforcement: "hard_mandatory",
          max_files: 20,
        }),
        gate(
          "tests",
          { kind: "command", enforcement: "hard_mandatory", run: "bun test" },
          { digest: sha("d") },
        ),
      ]),
    );

    expect(typesOf(h.events)).toEqual([
      "gate.pass_started",
      "gate.result_recorded",
      "gate.result_recorded",
      "gate.pass_completed",
    ]);
    for (const [i, event] of h.events.entries()) {
      const checked = validate("Event", envelopeOf(event, i + 1));
      expect(checked.ok ? [] : checked.errors).toEqual([]);
      expect(event).toMatchObject({
        typeVersion: 1,
        stream: "run:r_8f2c",
        actor: { kind: "system", component: "verifier" },
        occurredAt: "2026-11-24T10:00:00.000Z",
      });
    }
    expect(h.events[0]?.payload).toEqual({
      runId: "r_8f2c",
      stage: { id: "implement", attempt: 1 },
      passId: "gp_1",
      trigger: "submit",
      artifactHash: ARTIFACT,
      baseSha: BASE_SHA,
      gates: ["diff_limits", "tests"],
      plan: [
        {
          gate: "diff_limits",
          kind: "builtin.diff_limits",
          enforcement: "hard_mandatory",
          tier: "static",
        },
        { gate: "tests", kind: "command", enforcement: "hard_mandatory", tier: "execution" },
      ],
    });
    expect(h.events[2]?.payload).toEqual({
      runId: "r_8f2c",
      stage: { id: "implement", attempt: 1 },
      passId: "gp_1",
      gate: "tests",
      kind: "command",
      enforcement: "hard_mandatory",
      result: "fail",
      artifactHash: ARTIFACT,
      baseSha: BASE_SHA,
      definitionDigest: sha("d"),
      cached: false,
      execution: 1,
      durationMs: 0,
      summary: "2 failed, 410 passed",
      // An event's evidence reference has no url; the card's link keeps it.
      evidence: [{ hash: sha("1"), kind: "junit", label: "JUnit report" }],
      findings: [{ severity: "high", message: "expected 1, got 0", test: "handles null customer" }],
      fingerprint: "tests:handles-null-customer",
      flaky: true,
    });
    expect(h.events[3]?.payload).toEqual({
      runId: "r_8f2c",
      stage: { id: "implement", attempt: 1 },
      passId: "gp_1",
      artifactHash: ARTIFACT,
      outcome: "failed",
      stoppedAt: "tests",
    });
    expect(summary.rows[1]).toMatchObject({
      detail: "FAIL export.test.ts > handles null customer",
      reproduce: "bun test",
      evidence: [{ url: "https://ci.example.test/1" }],
    });
  });

  it("accepts a bare-hex artifact hash and digest, and writes the sha256: form", async () => {
    const h = harness([fakeEvaluator("builtin.a", "static")]);
    const summary = await run(
      h,
      h.input(
        [
          gate(
            "a",
            { kind: "builtin.a", enforcement: "hard_mandatory" },
            { digest: "d".repeat(64) },
          ),
        ],
        {
          change: makeChange({ artifactHash: "e".repeat(64) }),
        },
      ),
    );
    expect(summary.artifactHash).toBe(sha("e"));
    expect(h.events[1]?.payload).toMatchObject({
      artifactHash: sha("e"),
      definitionDigest: sha("d"),
    });
  });

  it("leaves baseSha out of the events when the base is not a full commit id", async () => {
    const h = harness([fakeEvaluator("builtin.a", "static")]);
    await run(
      h,
      h.input([gate("a", { kind: "builtin.a", enforcement: "hard_mandatory" })], {
        change: makeChange({ base: { ref: "main", sha: "abc1234" } }),
      }),
    );
    for (const [i, event] of h.events.entries()) {
      expect("baseSha" in event.payload).toBe(false);
      expect(validate("Event", envelopeOf(event, i + 1)).ok).toBe(true);
    }
  });

  it("repairs what an evaluator returns so the events and rows still fit the schemas", async () => {
    const messy = {
      result: "fail",
      summary: "  two\nlines  ",
      detail: "x".repeat(20_000),
      reproduce: "   ",
      findings: [
        { severity: "critical", message: "kept, as info", line: 0, path: "" },
        { severity: "low", message: "" },
        "not a finding",
      ],
      evidence: [
        { hash: "nope", kind: "log" },
        { hash: sha("2"), kind: "telepathy" },
        { hash: sha("3"), kind: "log", url: "not a url", label: "" },
      ],
      metrics: { "Speed-Up": 1.5, bad: Number.NaN, "9lives": 9, ok_name: 2 },
      judge: { model: "m", confidence: 7 },
      costUsd: -1,
    };
    const h = harness([fakeEvaluator("builtin.messy", "static", [() => messy as never])]);
    const summary = await run(
      h,
      h.input([gate("messy", { kind: "builtin.messy", enforcement: "advisory" })]),
    );
    for (const [i, event] of h.events.entries()) {
      const checked = validate("Event", envelopeOf(event, i + 1));
      expect(checked.ok ? [] : checked.errors).toEqual([]);
    }
    const row = summary.rows[0];
    const checked = validateRef("evidence-card.schema.json#/$defs/GateRow", row);
    expect(checked.ok ? [] : checked.errors).toEqual([]);
    expect(row).toMatchObject({
      summary: "two lines",
      findings: [{ severity: "info", message: "kept, as info" }],
      evidence: [{ hash: sha("3"), kind: "log" }],
      metrics: { speed_up: 1.5, m_9lives: 9, ok_name: 2 },
      judge: { model: "m", confidence: 1 },
    });
    expect(row?.reproduce).toBeUndefined();
    expect(row?.detail?.length).toBeLessThan(8_200);
    expect(row?.detail).toContain("characters omitted");
    expect(summary.costUsd).toBe(0);
  });

  it("drops a fingerprint from a pass: only a failure has one", async () => {
    const h = harness([
      fakeEvaluator("builtin.a", "static", [{ ...pass(), fingerprint: "should-not-be-here" }]),
    ]);
    const summary = await run(
      h,
      h.input([gate("a", { kind: "builtin.a", enforcement: "hard_mandatory" })]),
    );
    expect(done(summary, "a").outcome.fingerprint).toBeUndefined();
    expect(h.events[1]?.payload).not.toHaveProperty("fingerprint");
    expect(summary.fingerprint).toBeUndefined();
  });

  it("returns emit_failed, and stops, when an event can't be written", async () => {
    const later = fakeEvaluator("command", "execution");
    const events: string[] = [];
    const h = harness([fakeEvaluator("builtin.a", "static"), later], {
      emit: async (event) => {
        if (event.type === "gate.result_recorded") throw new Error("disk full");
        events.push(event.type);
      },
    });
    const result = await runGatePass(
      h.input([
        gate("a", { kind: "builtin.a", enforcement: "hard_mandatory" }),
        gate("tests", { kind: "command", enforcement: "hard_mandatory", run: "bun test" }),
      ]),
      h.deps,
    );
    expect(result).toMatchObject({
      ok: false,
      error: { kind: "emit_failed", message: "Could not emit gate.result_recorded: disk full" },
    });
    expect(events).toEqual(["gate.pass_started"]);
    expect(later.calls.length).toBe(0);
  });
});

describe("the summary", () => {
  it("has rows and counts that fit the evidence-card schema", async () => {
    const h = harness([
      fakeEvaluator("builtin.a", "static", [pass()]),
      fakeEvaluator("builtin.b", "static", [fail()]),
      fakeEvaluator("builtin.c", "static", [inconclusive()]),
      fakeEvaluator("builtin.d", "static", [errored()]),
      fakeEvaluator("builtin.e", "static", [fail()]),
      fakeEvaluator("command", "execution"),
    ]);
    const summary = await run(
      h,
      h.input([
        gate("a", { kind: "builtin.a", enforcement: "hard_mandatory" }),
        gate("b", { kind: "builtin.b", enforcement: "hard_mandatory" }),
        gate("c", { kind: "builtin.c", enforcement: "soft_mandatory" }),
        gate("d", { kind: "builtin.d", enforcement: "advisory" }),
        gate("e", { kind: "builtin.e", enforcement: "shadow" }),
        gate("tests", { kind: "command", enforcement: "hard_mandatory", run: "bun test" }),
      ]),
    );
    expect(summary.gateSummary).toEqual({
      total: 5,
      passed: 1,
      failed: 1,
      advisory: 1,
      inconclusive: 1,
      error: 0,
      waived: 0,
      pending: 1,
    });
    expect(validateRef("run-summary.schema.json#/$defs/GateSummary", summary.gateSummary).ok).toBe(
      true,
    );
    expect(summary.rows.length).toBe(6);
    for (const row of summary.rows) {
      const checked = validateRef("evidence-card.schema.json#/$defs/GateRow", row);
      expect(checked.ok ? [] : checked.errors).toEqual([]);
      expect(row.artifactHash).toBe(ARTIFACT);
    }
    expect(summary).toMatchObject({
      runId: "r_8f2c",
      passId: "gp_1",
      trigger: "submit",
      artifactHash: ARTIFACT,
      baseSha: BASE_SHA,
      startedAt: "2026-11-24T10:00:00.000Z",
      completedAt: "2026-11-24T10:00:00.000Z",
      durationMs: 0,
    });
  });

  it("gives a failing gate a fingerprint when its evaluator set none", async () => {
    const outcomeWith = (test: string) => ({
      ...fail("1 failed"),
      findings: [{ severity: "high" as const, message: "boom", test }],
    });
    const fingerprintOf = async (steps: Step[]) => {
      const h = harness([fakeEvaluator("command", "static", steps)]);
      const summary = await run(
        h,
        h.input([gate("tests", { kind: "command", enforcement: "hard_mandatory", run: "t" })]),
      );
      return { gate: done(summary, "tests").outcome.fingerprint, pass: summary.fingerprint };
    };
    const first = await fingerprintOf([outcomeWith("handles null customer")]);
    const again = await fingerprintOf([outcomeWith("handles null customer")]);
    const other = await fingerprintOf([outcomeWith("rounds totals")]);
    expect(first.gate).toMatch(/^[a-f0-9]{32}$/);
    expect(again).toEqual(first);
    expect(other.gate).not.toBe(first.gate);
    expect(other.pass).not.toBe(first.pass);
    // A pass has no fingerprint.
    const passing = await fingerprintOf([pass()]);
    expect(passing).toEqual({ gate: undefined, pass: undefined });
  });
});

describe("cancelling a pass", () => {
  it("aborts the running gates and returns `aborted`, with no gate.pass_completed", async () => {
    const controller = new AbortController();
    const evaluator = fakeEvaluator("builtin.slow", "static", ["hang"]);
    const h = harness([evaluator], { signal: controller.signal });
    const pending = runGatePass(
      h.input([gate("slow", { kind: "builtin.slow", enforcement: "hard_mandatory" })]),
      h.deps,
    );
    await tick();
    controller.abort(new Error("a newer version arrived"));
    const result = await pending;
    expect(result).toEqual({
      ok: false,
      error: { kind: "aborted", message: "The gate pass was aborted: a newer version arrived" },
    });
    expect(evaluator.calls[0]?.signal.aborted).toBe(true);
    expect(typesOf(h.events)).toEqual(["gate.pass_started"]);
  });

  it("emits nothing when the signal is already aborted", async () => {
    const evaluator = fakeEvaluator("builtin.a", "static");
    const h = harness([evaluator], { signal: AbortSignal.abort() });
    const result = await runGatePass(
      h.input([gate("a", { kind: "builtin.a", enforcement: "hard_mandatory" })]),
      h.deps,
    );
    expect(result.ok).toBe(false);
    expect(h.events).toEqual([]);
    expect(evaluator.calls.length).toBe(0);
  });
});

describe("programming errors throw", () => {
  const h = harness([fakeEvaluator("builtin.a", "static")]);
  const a = () => gate("a", { kind: "builtin.a", enforcement: "hard_mandatory" });

  it("a pass with no gates: it would be satisfied with nothing verified", async () => {
    await expect(runGatePass(h.input([]), h.deps)).rejects.toThrow("at least one gate");
  });
  it("a gate listed twice", async () => {
    await expect(runGatePass(h.input([a(), a()]), h.deps)).rejects.toThrow("listed twice");
  });
  it("an artifact hash or digest that is not a sha256", async () => {
    await expect(
      runGatePass(h.input([a()], { change: makeChange({ artifactHash: "abc" }) }), h.deps),
    ).rejects.toThrow("artifactHash");
    await expect(
      runGatePass(
        h.input([gate("a", { kind: "builtin.a", enforcement: "shadow" }, { digest: "x" })]),
        h.deps,
      ),
    ).rejects.toThrow("definitionDigest");
  });
  it("a timeout that is not positive", async () => {
    await expect(
      runGatePass(
        h.input([gate("a", { kind: "builtin.a", enforcement: "shadow" }, { timeoutMs: 0 })]),
        h.deps,
      ),
    ).rejects.toThrow("timeoutMs");
  });
  it("an enforcement level that doesn't exist", async () => {
    const bad = gate("a", { kind: "builtin.a", enforcement: "mandatory" as never });
    await expect(runGatePass(h.input([bad]), h.deps)).rejects.toThrow("unknown enforcement");
  });
  it("two evaluators for one kind", async () => {
    const twice = harness([
      fakeEvaluator("builtin.a", "static"),
      fakeEvaluator("builtin.a", "judge"),
    ]);
    await expect(runGatePass(twice.input([a()]), twice.deps)).rejects.toThrow("two evaluators");
  });
  it("emits nothing before throwing", () => {
    expect(h.events).toEqual([]);
  });
});

function never(): never {
  throw new Error("not used in this test");
}
