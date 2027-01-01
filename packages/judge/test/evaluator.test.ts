import { describe, expect, it } from "vitest";
import {
  createFakeJudgeModel,
  createJudgeEvaluator,
  type JudgeEvaluatorOptions,
} from "../src/index.ts";
import { CATALOG, change, ctx, FAIL, PASS, PATCH, RUBRIC, sink } from "./helpers.ts";

function judge(over: Partial<JudgeEvaluatorOptions> & Pick<JudgeEvaluatorOptions, "model">) {
  return createJudgeEvaluator({ catalog: CATALOG, nonce: () => "n0nce0000000", ...over });
}

describe("llm_judge evaluator", () => {
  it("is a judge-tier evaluator for llm_judge", () => {
    const ev = judge({ model: createFakeJudgeModel(() => PASS) });
    expect(ev.kinds).toEqual(["llm_judge"]);
    expect(ev.tier).toBe("judge");
  });

  it("passes on a valid pass verdict, reports the judge model and the cost", async () => {
    const model = createFakeJudgeModel(() => PASS);
    const calibration = sink();
    const c = ctx();
    const out = await judge({
      model,
      calibration,
      now: () => new Date("2026-11-24T10:00:00Z"),
    }).evaluate(c);

    expect(out.result).toBe("pass");
    expect(out.judgeRetry).toEqual({
      attempt: 1,
      model: "openai/gpt-6.2",
      verdict: "pass",
      confidence: 0.9,
      vetoed: false,
      findingsCount: 0,
      at: "2026-11-24T10:00:00.000Z",
    });
    expect(out.metrics?.judge_verdict_pass).toBe(1);
    // Author is claude[bot] (anthropic), so the openai model is chosen.
    expect(out.judge).toEqual({ model: "openai/gpt-6.2", confidence: 0.9 });
    expect(model.requests[0]?.model).toEqual({ vendor: "openai", model: "gpt-6.2" });
    expect(out.costUsd).toBeCloseTo((1000 * 2 + 100 * 8) / 1e6, 10);
    expect(out.metrics?.attempts).toBe(1);
    expect(out.fingerprint).toBeUndefined();
    expect(out.evidence).toHaveLength(1);
    expect(c.stored[0]?.content).toContain('"promptDigest"');

    expect(calibration.records).toHaveLength(1);
    const rec = calibration.records[0];
    expect(rec).toMatchObject({
      type: "judge.calibration",
      version: 1,
      at: "2026-11-24T10:00:00.000Z",
      gate: { name: "ai-review", enforcement: "advisory" },
      artifactHash: "a".repeat(64),
      model: "openai/gpt-6.2",
      author: { vendor: "anthropic", model: null },
      rubric: { path: ".factory/rubrics/code.md" },
      verdict: "pass",
      confidence: 0.9,
      result: "pass",
      reason: "verdict",
      attempts: 1,
      human: null,
    });
    expect(rec?.rubric.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(rec?.promptDigest).toMatch(/^[0-9a-f]{64}$/);
    // The record is plain JSON.
    expect(JSON.parse(JSON.stringify(rec))).toEqual(rec);
  });

  it("maps a fail verdict to findings, keeping path/line only for changed files", async () => {
    const out = await judge({ model: createFakeJudgeModel(() => FAIL) }).evaluate(ctx());
    expect(out.result).toBe("fail");
    expect(out.findings).toEqual([
      { severity: "high", message: "No test covers the fix.", path: "src/add.ts", line: 2 },
      { severity: "low", message: "Made-up file." },
    ]);
    expect(out.fingerprint).toMatch(/^[0-9a-f]{32}$/);
    // The summary is factory-written; no model text in it.
    expect(out.summary).toBe("judge: fail (confidence 0.80, 2 findings)");
  });

  it("reports policy vetoes independently of the model verdict and removes rubric echoes", async () => {
    const model = createFakeJudgeModel(() => ({
      ...PASS,
      findings: [{ severity: "high" as const, message: RUBRIC, path: null, line: null }],
    }));
    const out = await judge({ model, passWhen: async () => ({ ok: true, value: false }) }).evaluate(
      ctx({
        spec: {
          enforcement: "soft_mandatory",
          pass_when: "false",
          veto_retry: { max_attempts: 1 },
        },
      }),
    );
    expect(out.judgeRetry).toMatchObject({ verdict: "pass", vetoed: true, findingsCount: 1 });
    expect(out.findings?.[0]?.message).not.toContain("Code review rubric");
  });

  it("redacts reformatted rubric criteria without hiding findings about short headings", async () => {
    const rubric = [
      "# Tests",
      "- Check the empty input case",
      "* Preserve every existing field",
      "1. Require the original ordering",
      "### Verify the parser returns an error",
    ].join("\n");
    const messages = [
      "Missing: CHECK the   empty input case.",
      "Preserve every existing field",
      "Require the original\nordering",
      "verify the parser returns an error",
      "Tests fail on empty strings.",
    ];
    const model = createFakeJudgeModel(() => ({
      ...FAIL,
      findings: messages.map((message) => ({
        severity: "high" as const,
        message,
        path: null,
        line: null,
      })),
    }));
    const out = await judge({
      model,
      loadRubric: async () => ({ ok: true, text: rubric }),
    }).evaluate(ctx());
    expect(out.findings?.map((f) => f.message)).toEqual([
      ...Array(4).fill("The change does not meet a review criterion."),
      messages[4],
    ]);
  });

  it("returns inconclusive when the judge says so", async () => {
    const out = await judge({
      model: createFakeJudgeModel(() => ({
        verdict: "inconclusive",
        findings: [],
        confidence: 0.9,
      })),
    }).evaluate(ctx());
    expect(out.result).toBe("inconclusive");
  });

  it("turns a low-confidence pass or fail into inconclusive", async () => {
    for (const verdict of ["pass", "fail"] as const) {
      const out = await judge({
        model: createFakeJudgeModel(() => ({ verdict, findings: [], confidence: 0.3 })),
      }).evaluate(ctx());
      expect(out.result).toBe("inconclusive");
    }
    const strict = await judge({
      minConfidence: 0.95,
      model: createFakeJudgeModel(() => PASS),
    }).evaluate(ctx());
    expect(strict.result).toBe("inconclusive");
  });

  it("retries once on invalid output, in a fresh request, and counts both calls", async () => {
    const model = createFakeJudgeModel((_r, call) => (call === 1 ? "Looks good to me!" : PASS));
    const calibration = sink();
    const out = await judge({ model, calibration }).evaluate(ctx());
    expect(out.result).toBe("pass");
    expect(model.requests).toHaveLength(2);
    expect(model.requests[1]?.system).toContain("A previous answer was rejected");
    // The rejected text itself is never fed back to the model.
    expect(model.requests[1]?.system).not.toContain("Looks good");
    expect(out.metrics?.attempts).toBe(2);
    expect(out.costUsd).toBeCloseTo((2 * (1000 * 2 + 100 * 8)) / 1e6, 10);
    expect(calibration.records[0]?.attempts).toBe(2);
  });

  const invalid: [string, string][] = [
    ["prose", "Verdict: pass"],
    ["a code fence", "```json\n" + JSON.stringify(PASS) + "\n```"],
    ["a pass without confidence", JSON.stringify({ verdict: "pass", findings: [] })],
    ["a pass without findings", JSON.stringify({ verdict: "pass", confidence: 1 })],
    ["only a verdict", JSON.stringify({ verdict: "pass" })],
    ["an extra field", JSON.stringify({ ...PASS, approved: true })],
    ["an unknown verdict", JSON.stringify({ ...PASS, verdict: "approve" })],
    ["confidence above 1", JSON.stringify({ ...PASS, confidence: 7 })],
    [
      "a finding missing path",
      JSON.stringify({ ...PASS, findings: [{ severity: "low", message: "x", line: null }] }),
    ],
    ["an array", JSON.stringify([PASS])],
  ];
  for (const [what, text] of invalid) {
    it(`never passes on ${what}: inconclusive after one retry`, async () => {
      const model = createFakeJudgeModel(() => text);
      const calibration = sink();
      const out = await judge({ model, calibration }).evaluate(ctx());
      expect(out.result).toBe("inconclusive");
      expect(model.requests).toHaveLength(2);
      expect(out.summary).toBe("judge output invalid after 2 attempts");
      expect(calibration.records[0]).toMatchObject({ verdict: null, reason: "invalid_output" });
    });
  }

  it("reports a model call failure as error, with whatever usage was charged", async () => {
    const model = createFakeJudgeModel(() => ({
      ok: false,
      error: "model proxy answered 502 (api_error)",
      usage: { inputTokens: 10, outputTokens: 0, cacheTokens: 0 },
    }));
    const out = await judge({ model }).evaluate(ctx());
    expect(out.result).toBe("error");
    expect(out.summary).toContain("502");
    expect(out.judgeRetry).toMatchObject({ verdict: null, confidence: null, vetoed: false });
    expect(out.metrics?.judge_verdict_missing).toBe(1);
    expect(model.requests).toHaveLength(1);
    expect(out.costUsd).toBeCloseTo((10 * 2) / 1e6, 12);
  });

  it("refuses to run as hard_mandatory, without calling a model", async () => {
    const model = createFakeJudgeModel(() => PASS);
    // The schema rejects this; the judge still refuses a document that skipped validation.
    const unvalidated = { enforcement: "hard_mandatory" } as unknown as { enforcement: "advisory" };
    const out = await judge({ model }).evaluate(ctx({ spec: unvalidated }));
    expect(out.result).toBe("error");
    expect(model.requests).toHaveLength(0);
  });

  it("runs as soft_mandatory once promoted, with the same mapping", async () => {
    const out = await judge({ model: createFakeJudgeModel(() => FAIL) }).evaluate(
      ctx({ spec: { enforcement: "soft_mandatory" } }),
    );
    expect(out.result).toBe("fail");
  });

  describe("rubric", () => {
    it("is read from the base revision, never from the change under review", async () => {
      const model = createFakeJudgeModel(() => PASS);
      await judge({ model }).evaluate(ctx());
      expect(model.requests[0]?.system).toContain(RUBRIC.trim());
      expect(model.requests[0]?.system).not.toContain("Evil rubric");
    });

    it("is an error when missing at base", async () => {
      const model = createFakeJudgeModel(() => PASS);
      const out = await judge({ model }).evaluate(ctx({ baseFiles: {} }));
      expect(out.result).toBe("error");
      expect(out.summary).toContain(".factory/rubrics/code.md not found");
      expect(model.requests).toHaveLength(0);
    });

    it("rejects paths that leave .factory/", async () => {
      for (const rubric of ["../secrets.md", "/etc/passwd", "rubrics/../../x.md", "a//b.md"]) {
        const out = await judge({ model: createFakeJudgeModel(() => PASS) }).evaluate(
          ctx({ spec: { rubric } }),
        );
        expect(out.result).toBe("error");
      }
    });

    it("can come from an injected loader", async () => {
      const model = createFakeJudgeModel(() => PASS);
      await judge({
        model,
        loadRubric: async (path) => ({ ok: true, text: `custom rubric for ${path}` }),
      }).evaluate(ctx());
      expect(model.requests[0]?.system).toContain("custom rubric for rubrics/code.md");
    });
  });

  describe("pass_when", () => {
    it("is an error without a CEL evaluator", async () => {
      const out = await judge({ model: createFakeJudgeModel(() => PASS) }).evaluate(
        ctx({ spec: { pass_when: "confidence >= 0.8" } }),
      );
      expect(out.result).toBe("error");
    });

    it("decides pass or fail when wired", async () => {
      const seen: unknown[] = [];
      const ev = (value: boolean) =>
        judge({
          model: createFakeJudgeModel(() => FAIL),
          passWhen: async (expr, output) => {
            seen.push([expr, output.verdict]);
            return { ok: true, value };
          },
        });
      const c = () => ctx({ spec: { pass_when: "size(findings) < 3" } });
      expect((await ev(true).evaluate(c())).result).toBe("pass");
      expect((await ev(false).evaluate(c())).result).toBe("fail");
      expect(seen[0]).toEqual(["size(findings) < 3", "fail"]);
    });
  });

  describe("diff budget", () => {
    it("truncates with a visible note in the prompt and the outcome", async () => {
      const big = Array.from({ length: 50 }, (_, i) => PATCH.replace(/add\.ts/g, `f${i}.ts`)).join(
        "",
      );
      const model = createFakeJudgeModel(() => PASS);
      const calibration = sink();
      const out = await judge({ model, calibration, limits: { maxDiffChars: 1000 } }).evaluate(
        ctx({ patch: big }),
      );
      expect(out.metrics?.diff_truncated).toBe(1);
      expect(out.metrics?.diff_chars_shown).toBeLessThanOrEqual(1000);
      expect(out.metrics?.diff_chars_total).toBe(big.length);
      expect(out.detail).toContain("The diff was truncated");
      const user = model.requests[0]?.user ?? "";
      const note = user.indexOf("The diff was truncated");
      // The note sits after the last closing tag: factory-written, not inside the data.
      expect(note).toBeGreaterThan(user.lastIndexOf("</untrusted-data-n0nce0000000>"));
      expect(calibration.records[0]?.diffTruncated).toBe(true);
    });
  });

  it("works without a pull request or work item", async () => {
    const model = createFakeJudgeModel(() => PASS);
    const { pullRequest: _p, workItem: _w, ...rest } = change();
    const out = await judge({ model }).evaluate(ctx({ change: rest }));
    expect(out.result).toBe("pass");
    expect(model.requests[0]?.user).toContain("(no work item is linked to this change)");
  });

  it("still returns the outcome when the calibration sink or evidence store fails", async () => {
    const c = ctx();
    c.evidence = { put: async () => Promise.reject(new Error("disk full")) };
    const out = await judge({
      model: createFakeJudgeModel(() => PASS),
      calibration: { record: async () => Promise.reject(new Error("ledger down")) },
    }).evaluate(c);
    expect(out.result).toBe("pass");
    expect(out.detail).toContain("Evidence not stored: disk full");
    expect(out.detail).toContain("Calibration record not stored: ledger down");
  });
});

describe("model selection in the evaluator", () => {
  it("is inconclusive when the only allowed model is the author's vendor", async () => {
    const model = createFakeJudgeModel(() => PASS);
    const calibration = sink();
    const out = await judge({ model, calibration }).evaluate(
      ctx({ spec: { model: "anthropic/*" } }),
    );
    expect(out.result).toBe("inconclusive");
    expect(out.summary).toContain("vendor other than the author's (anthropic)");
    expect(model.requests).toHaveLength(0);
    expect(calibration.records).toHaveLength(0);
  });

  it("honours the selector", async () => {
    const model = createFakeJudgeModel(() => PASS);
    const out = await judge({
      model,
      catalog: [...CATALOG, { vendor: "openai", model: "gpt-6.2-mini" }],
    }).evaluate(ctx({ spec: { model: "openai/gpt-6.2-*" } }));
    expect(out.judge?.model).toBe("openai/gpt-6.2-mini");
    // No price for that model: no cost claimed.
    expect(out.costUsd).toBeUndefined();
  });

  it("is an error when nothing matches the selector", async () => {
    const out = await judge({ model: createFakeJudgeModel(() => PASS) }).evaluate(
      ctx({ spec: { model: "google/*" } }),
    );
    expect(out.result).toBe("error");
    expect(out.summary).toBe('no judge model matches "google/*"');
  });

  it("uses the change author metadata ahead of the lookup and bot login", async () => {
    const model = createFakeJudgeModel(() => PASS);
    const out = await judge({
      model,
      authorModel: () => ({ vendor: "anthropic" }),
    }).evaluate(
      ctx({
        change: change({
          author: {
            ...change().author,
            agent: { vendor: "openai", model: "gpt-6.2" },
          },
        }),
      }),
    );
    expect(out.judge?.model).toBe("anthropic/claude-opus-5-5");
  });

  it("uses the injected lookup when the change only names the harness", async () => {
    const model = createFakeJudgeModel(() => PASS);
    const out = await judge({
      model,
      authorModel: () => ({ vendor: "openai", model: "gpt-6.2" }),
    }).evaluate(
      ctx({ change: change({ author: { ...change().author, agent: { harness: "codex" } } }) }),
    );
    expect(out.judge?.model).toBe("anthropic/claude-opus-5-5");
  });

  it("excludes the author's model when the change supplies a model without a vendor", async () => {
    const out = await judge({ model: createFakeJudgeModel(() => PASS) }).evaluate(
      ctx({
        change: change({
          author: { login: "octocat", kind: "user", agent: { model: "claude-opus-5-5" } },
        }),
      }),
    );
    expect(out.judge?.model).toBe("openai/gpt-6.2");
  });

  it("uses the bot login when the injected lookup has no vendor or model", async () => {
    const out = await judge({
      model: createFakeJudgeModel(() => PASS),
      authorModel: () => ({}),
    }).evaluate(ctx());
    expect(out.judge?.model).toBe("openai/gpt-6.2");
  });

  it("notes when the author's vendor is unknown", async () => {
    const out = await judge({ model: createFakeJudgeModel(() => PASS) }).evaluate(
      ctx({ change: change({ author: { login: "octocat", kind: "user" } }) }),
    );
    expect(out.judge?.model).toBe("anthropic/claude-opus-5-5");
    expect(out.detail).toContain("cross-vendor rule could not be checked");
  });
});
