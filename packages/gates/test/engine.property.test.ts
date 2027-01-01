import { validate } from "@agentrail/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  Enforcement,
  GateEvaluator,
  GateOutcome,
  GatePassSummary,
  GateTier,
  GateWaiver,
} from "../src/index.ts";
import { GATE_TIERS, isMandatory, runGatePass } from "../src/index.ts";
import { ARTIFACT, envelopeOf, fakeVerifier, gate, harness } from "./support.ts";

type Step = "pass" | "fail" | "inconclusive" | "error" | "throw" | "hang";
type Scripted = {
  tier: GateTier;
  enforcement: Enforcement;
  /** What the first execution does, and the second if the first was an error. */
  first: Step;
  second: Step;
  hasEvaluator: boolean;
  /** Promise hops before the evaluator answers, to shuffle the order gates finish in. */
  delay: number;
  waived: boolean;
};

const scripted: fc.Arbitrary<Scripted> = fc.record({
  tier: fc.constantFrom<GateTier>(...GATE_TIERS),
  enforcement: fc.constantFrom<Enforcement>(
    "shadow",
    "advisory",
    "soft_mandatory",
    "hard_mandatory",
  ),
  first: fc.constantFrom<Step>(
    "pass",
    "pass",
    "pass",
    "fail",
    "inconclusive",
    "error",
    "throw",
    "hang",
  ),
  second: fc.constantFrom<Step>("pass", "fail", "inconclusive", "error", "throw", "hang"),
  hasEvaluator: fc.constant(true),
  delay: fc.nat({ max: 4 }),
  waived: fc.boolean(),
});
// One gate in ten has no evaluator registered for its kind.
const scriptedGate = fc
  .tuple(scripted, fc.integer({ min: 0, max: 9 }))
  .map(([g, n]) => ({ ...g, hasEvaluator: n !== 0 }));
const scriptedPass = fc.array(scriptedGate, { minLength: 1, maxLength: 7 });

const name = (i: number) => `g${i}`;
const kind = (i: number) => `builtin.g${i}` as const;

type Trace = Array<{ gate: number; at: "start" | "end"; seq: number }>;

/** Runs a scripted pass. Gate timeouts fire on the next timer tick, so a "hang" ends at once. */
async function execute(gates: Scripted[], options: { reverseDelays?: boolean } = {}) {
  const trace: Trace = [];
  let seq = 0;
  const maxDelay = Math.max(0, ...gates.map((g) => g.delay));
  const evaluators: GateEvaluator[] = gates.flatMap((g, i) => {
    if (!g.hasEvaluator) return [];
    let calls = 0;
    const evaluator: GateEvaluator = {
      kinds: [kind(i)],
      tier: g.tier,
      async evaluate(ctx): Promise<GateOutcome> {
        const step = calls++ === 0 ? g.first : g.second;
        trace.push({ gate: i, at: "start", seq: seq++ });
        try {
          const hops = options.reverseDelays ? maxDelay - g.delay : g.delay;
          for (let k = 0; k < hops; k++) await Promise.resolve();
          if (step === "throw") throw new Error("boom");
          if (step === "hang") {
            return await new Promise<GateOutcome>((_resolve, reject) => {
              ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true });
            });
          }
          return { result: step, summary: step };
        } finally {
          trace.push({ gate: i, at: "end", seq: seq++ });
        }
      },
    };
    return [evaluator];
  });
  const verifier = fakeVerifier();
  const h = harness(evaluators, {
    verifier: verifier.provider,
    clock: {
      now: () => 1_795_000_000_000,
      setTimer(callback) {
        const timer = setTimeout(callback, 0);
        return () => clearTimeout(timer);
      },
    },
  });
  const waivers: GateWaiver[] = gates.flatMap((g, i) =>
    g.waived
      ? [
          {
            gate: name(i),
            artifactHash: ARTIFACT,
            by: { kind: "user", id: "frank" },
            reason: "Checked by hand; the gate is wrong about this change.",
            at: "2026-11-24T10:00:00.000Z",
          },
        ]
      : [],
  );
  const input = h.input(
    gates.map((g, i) =>
      gate(
        name(i),
        { kind: kind(i), enforcement: g.enforcement },
        { digest: `sha256:${String(i).padStart(64, "0")}` },
      ),
    ),
    { waivers },
  );
  const result = await runGatePass(input, h.deps);
  if (!result.ok) throw new Error(result.error.message);
  return { summary: result.summary, events: h.events, trace, verifier };
}

/** The rules, restated without the engine: what each gate records and what the pass decides. */
function model(gates: Scripted[]) {
  const recorded = (s: Step) => (s === "throw" ? "error" : s === "hang" ? "fail" : s);
  const tierOf = (g: Scripted): GateTier => (g.hasEvaluator ? g.tier : "static");
  const resultOf = (g: Scripted) => {
    if (!g.hasEvaluator) return "error";
    const first = recorded(g.first);
    return first === "error" ? recorded(g.second) : first;
  };
  const effectOf = (g: Scripted) => {
    const result = resultOf(g);
    if (result === "pass") return "passed";
    if (g.enforcement === "shadow") return "recorded";
    if (g.enforcement === "advisory") return "advisory";
    const final = recorded(g.first) === "error" ? g.second : g.first;
    if (result === "error" || final === "hang") return "blocks";
    return g.enforcement === "soft_mandatory" && g.waived ? "waived" : "blocks";
  };
  const ran = new Set<number>();
  let stopped = false;
  for (const tier of GATE_TIERS) {
    if (stopped) break;
    gates.forEach((g, i) => {
      if (tierOf(g) === tier) ran.add(i);
    });
    stopped = gates.some((g, i) => ran.has(i) && effectOf(g) === "blocks");
  }
  const blocking = gates.flatMap((g, i) => (ran.has(i) && effectOf(g) === "blocks" ? [i] : []));
  const has = (r: string) => blocking.some((i) => resultOf(gates[i] as Scripted) === r);
  const outcome = has("fail")
    ? "failed"
    : has("error")
      ? "error"
      : has("inconclusive")
        ? "inconclusive"
        : "satisfied";
  return { ran, blocking, outcome, resultOf, effectOf, tierOf };
}

const byName = (summary: GatePassSummary) => new Map(summary.results.map((r) => [r.gate, r]));
const RUNS = { numRuns: 120 };

describe("gate pass properties", () => {
  it("agrees with the rules restated as a model: results, effects, what ran, the outcome", async () => {
    await fc.assert(
      fc.asyncProperty(scriptedPass, async (gates) => {
        const { summary } = await execute(gates);
        const expected = model(gates);
        const results = byName(summary);
        gates.forEach((g, i) => {
          const actual = results.get(name(i));
          if (!expected.ran.has(i)) {
            expect(actual?.status).toBe("not_run");
            return;
          }
          expect(actual).toMatchObject({
            status: "done",
            result: expected.resultOf(g),
            effect: expected.effectOf(g),
            tier: expected.tierOf(g),
          });
        });
        expect(summary.outcome).toBe(expected.outcome);
        expect([...summary.blocking].sort()).toEqual(expected.blocking.map(name).sort());
      }),
      RUNS,
    );
  });

  it("is never satisfied while a mandatory gate did not pass and was not waived", async () => {
    await fc.assert(
      fc.asyncProperty(scriptedPass, async (gates) => {
        const { summary } = await execute(gates);
        const unmet = summary.results.filter(
          (r) =>
            isMandatory(r.enforcement) &&
            (r.status === "not_run" || (r.effectiveResult !== "pass" && r.effect !== "waived")),
        );
        expect(summary.outcome === "satisfied").toBe(unmet.length === 0);
        if (summary.outcome === "satisfied") {
          expect(summary.stoppedAt).toBeUndefined();
          expect(summary.results.every((r) => r.status === "done")).toBe(true);
        } else {
          // stoppedAt names a mandatory gate that did not pass.
          const at = byName(summary).get(summary.stoppedAt as string);
          expect(at).toMatchObject({ status: "done", effect: "blocks" });
          expect(isMandatory((at as { enforcement: Enforcement }).enforcement)).toBe(true);
        }
      }),
      RUNS,
    );
  });

  it("runs the tiers in order: nothing in a later tier starts before an earlier tier has ended", async () => {
    await fc.assert(
      fc.asyncProperty(scriptedPass, async (gates) => {
        const { trace } = await execute(gates);
        const tierIndex = (i: number) => GATE_TIERS.indexOf((gates[i] as Scripted).tier);
        for (const start of trace.filter((t) => t.at === "start")) {
          for (const end of trace.filter((t) => t.at === "end")) {
            if (tierIndex(end.gate) < tierIndex(start.gate))
              expect(end.seq).toBeLessThan(start.seq);
          }
        }
      }),
      RUNS,
    );
  });

  it("never calls a judge-tier evaluator unless every mandatory gate before it passed or was waived", async () => {
    await fc.assert(
      fc.asyncProperty(scriptedPass, async (gates) => {
        const { summary, trace } = await execute(gates);
        const judgeRan = trace.some((t) => (gates[t.gate] as Scripted).tier === "judge");
        if (!judgeRan) return;
        for (const r of summary.results) {
          if (r.tier === "judge" || !isMandatory(r.enforcement)) continue;
          expect(r.status).toBe("done");
          expect(r.status === "done" && ["passed", "waived"].includes(r.effect)).toBe(true);
        }
      }),
      RUNS,
    );
  });

  it("is deterministic: the same evaluator outcomes give the same summary, whatever finishes first", async () => {
    await fc.assert(
      fc.asyncProperty(scriptedPass, async (gates) => {
        const first = await execute(gates);
        const second = await execute(gates, { reverseDelays: true });
        expect(second.summary).toEqual(first.summary);
      }),
      RUNS,
    );
  });

  it("is not changed by what shadow and advisory gates return", async () => {
    await fc.assert(
      fc.asyncProperty(scriptedPass, async (gates) => {
        const { summary } = await execute(gates);
        const quiet = gates.map((g) =>
          isMandatory(g.enforcement) ? g : { ...g, first: "pass" as const, hasEvaluator: true },
        );
        const { summary: other } = await execute(quiet);
        expect(other.outcome).toBe(summary.outcome);
        expect(other.stoppedAt).toBe(summary.stoppedAt);
        expect(other.blocking).toEqual(summary.blocking);
      }),
      RUNS,
    );
  });

  it("allows auto-approval only for a satisfied pass with no advisory finding and no waiver", async () => {
    await fc.assert(
      fc.asyncProperty(scriptedPass, async (gates) => {
        const { summary } = await execute(gates);
        const clean = summary.results.every(
          (r) => r.status === "done" && (r.effect === "passed" || r.effect === "recorded"),
        );
        expect(summary.autoApproval.allowed).toBe(summary.outcome === "satisfied" && clean);
        expect(summary.autoApproval.blockedBy.length === 0).toBe(summary.autoApproval.allowed);
      }),
      RUNS,
    );
  });

  it("emits valid events: started first, completed last, one result for each gate that ran", async () => {
    await fc.assert(
      fc.asyncProperty(scriptedPass, async (gates) => {
        const { summary, events } = await execute(gates);
        for (const [i, event] of events.entries()) {
          const checked = validate("Event", envelopeOf(event, i + 1));
          expect(checked.ok ? [] : checked.errors).toEqual([]);
        }
        expect(events[0]?.type).toBe("gate.pass_started");
        const last = events.at(-1);
        if (last?.type !== "gate.pass_completed") throw new Error("no gate.pass_completed");
        expect(last.payload.outcome).toBe(summary.outcome);
        expect(last.payload.stoppedAt).toBe(summary.stoppedAt);
        const recorded = events.flatMap((e) =>
          e.type === "gate.result_recorded" ? [e.payload.gate] : [],
        );
        const ran = summary.results.flatMap((r) => (r.status === "done" ? [r.gate] : []));
        expect([...recorded].sort()).toEqual([...ran].sort());
        expect(events.length).toBe(recorded.length + 2);
      }),
      RUNS,
    );
  });

  it("counts every gate that isn't a shadow gate exactly once on the card", async () => {
    await fc.assert(
      fc.asyncProperty(scriptedPass, async (gates) => {
        const { summary } = await execute(gates);
        const c = summary.gateSummary;
        expect(c.total).toBe(gates.filter((g) => g.enforcement !== "shadow").length);
        expect(
          c.passed + c.failed + c.advisory + c.inconclusive + c.error + c.waived + c.pending,
        ).toBe(c.total);
        expect(summary.rows.length).toBe(gates.length);
        expect(summary.rows.map((r) => r.name)).toEqual(summary.results.map((r) => r.gate));
      }),
      RUNS,
    );
  });

  it("starts the sandbox only when an execution-tier gate runs, and always disposes it", async () => {
    await fc.assert(
      fc.asyncProperty(scriptedPass, async (gates) => {
        const { summary, verifier } = await execute(gates);
        const executed = summary.results.some(
          (r) =>
            r.status === "done" &&
            r.tier === "execution" &&
            gates[Number(r.gate.slice(1))]?.hasEvaluator === true,
        );
        expect(verifier.calls()).toBe(executed ? 1 : 0);
        expect(verifier.workspaces.every((w) => w.disposed === 1)).toBe(true);
      }),
      RUNS,
    );
  });
});
