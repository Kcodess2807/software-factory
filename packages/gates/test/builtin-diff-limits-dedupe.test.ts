import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { DedupeLookup, OpenWork } from "../src/index.ts";
import {
  cachePolicyOf,
  createDedupeEvaluator,
  createDiffLimitsEvaluator,
  diffStat,
  touchedPaths,
} from "../src/index.ts";
import { BASE_SHA, contextFor, fakeReader, file, gate, HEAD_SHA, makeChange } from "./support.ts";

describe("builtin.diff_limits", () => {
  const evaluator = createDiffLimitsEvaluator();
  const limits = (fields: Record<string, unknown>) =>
    gate("diff_limits", { kind: "builtin.diff_limits", enforcement: "hard_mandatory", ...fields });
  const change = makeChange({
    files: [file("billing/export.ts", 31, 6), file("billing/export.test.ts", 7, 0)],
  });

  it("is a static-tier evaluator for its kind", () => {
    expect(evaluator.kinds).toEqual(["builtin.diff_limits"]);
    expect(evaluator.tier).toBe("static");
  });

  it("passes inside both limits, with the size as the summary and the metrics", async () => {
    const outcome = await evaluator.evaluate(
      contextFor(limits({ max_files: 20, max_lines: 600 }), change),
    );
    expect(outcome).toEqual({
      result: "pass",
      summary: "+38 −6 in 2 files",
      metrics: { files: 2, lines: 44, added: 38, removed: 6 },
    });
  });

  it("warns on removed tests and newly skipped tests, keeping the real head line numbers", async () => {
    const change = makeChange({
      files: [
        file("test/old.js", 0, 2, { status: "removed" }),
        file("src/app.spec.ts", 4, 1),
        file("src/other.test.ts", 0, 3, { status: "removed" }),
        file("src/app.ts", 1),
      ],
    });
    const reader = fakeReader(
      {},
      `diff --git a/src/app.spec.ts b/src/app.spec.ts
--- a/src/app.spec.ts
+++ b/src/app.spec.ts
@@ -1,2 +8,4 @@
-test.skip("old")
 it.skip("existing")
+test.skip("new")
+xit("disabled")
+xdescribe ("suite")
@@ -6,0 +18 @@
+describe.skip("disabled")
diff --git a/src/app.ts b/src/app.ts
--- a/src/app.ts
+++ b/src/app.ts
@@ -0,0 +1 @@
+list.skip(1)
`,
    );
    for (const max_files of [2, 4]) {
      const outcome = await evaluator.evaluate(
        contextFor(limits({ max_files }), change, { reader }),
      );
      expect(outcome.result).toBe(max_files === 2 ? "fail" : "pass");
      const warnings = outcome.findings?.filter((f) =>
        f.message.startsWith("Possible test tampering"),
      );
      expect(warnings?.map((f) => [f.path, f.line])).toEqual([
        ["test/old.js", undefined],
        ["src/other.test.ts", undefined],
        ...[9, 10, 11, 18].map((line) => ["src/app.spec.ts", line]),
      ]);
      expect(warnings?.every((f) => f.severity === "medium")).toBe(true);
    }
  });

  it("preserves the size verdict and deletion evidence when the forge declines a large patch", async () => {
    const reader = fakeReader();
    reader.patch = async () => {
      throw new Error("406");
    };
    for (const max_lines of [400, 40000]) {
      const change = makeChange({
        files: [file("app.test.ts", 30000), file("test/old.ts", 0, 1, { status: "removed" })],
      });
      const result = await evaluator.evaluate(
        contextFor(limits({ max_lines }), change, { reader }),
      );
      expect(result.result).toBe(max_lines === 400 ? "fail" : "pass");
      expect(result.summary).toContain("Possible test tampering (1)");
      if (max_lines === 400) expect(result.summary).toContain("over max_lines");
      expect(result.findings?.at(-1)).toMatchObject({
        severity: "info",
        message: expect.stringContaining("unavailable"),
      });
    }
  });

  it("distinguishes a focused test from a method named fit", async () => {
    const change = makeChange({ files: [file("model.test.js", 2)] });
    const reader = fakeReader(
      {},
      `+++ b/model.test.js
@@ -0,0 +1,2 @@
+model.fit(data)
+fit("focused", () => {})
`,
    );
    const result = await evaluator.evaluate(
      contextFor(limits({ max_files: 1 }), change, { reader }),
    );
    expect(result.findings?.map((f) => f.line)).toEqual([2]);
  });

  it("detects test renames and disabled or focused tests across starter languages", async () => {
    const snippets = [
      ["__tests__/app.js", "describe.skip.each([])"],
      ["__tests__/table.js", "it.skip.each`table`"],
      ["suite.test.js", "fdescribe('focused')"],
      ["app.test.ts", "it.only('one')"],
      ["parser_test.go", "t.Skip()"],
      ["test_app.py", "@pytest.mark.skip"],
      ["test_parser.py", "@unittest.skip('parser')"],
      ["src/lib.rs", "#[ignore]"],
    ] as const;
    const change = makeChange({
      files: [
        file("app.js", 0, 0, { status: "renamed", previousPath: "test/app.js" }),
        ...snippets.map(([path]) => file(path, 1)),
      ],
    });
    const reader = fakeReader(
      {},
      snippets
        .map(
          ([path, code]) =>
            `diff --git a/${path} b/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n+${code}\n`,
        )
        .join(""),
    );
    const result = await evaluator.evaluate(
      contextFor(limits({ max_files: 10 }), change, { reader }),
    );
    expect(result.result).toBe("pass");
    expect(result.findings?.map((f) => f.path)).toEqual(change.files.map((f) => f.path));
  });

  it("a limit is inclusive: exactly at the limit passes, one over fails", async () => {
    expect(
      (await evaluator.evaluate(contextFor(limits({ max_files: 2, max_lines: 44 }), change)))
        .result,
    ).toBe("pass");
    expect((await evaluator.evaluate(contextFor(limits({ max_files: 1 }), change))).result).toBe(
      "fail",
    );
    expect((await evaluator.evaluate(contextFor(limits({ max_lines: 43 }), change))).result).toBe(
      "fail",
    );
  });

  it("fails naming each limit that was exceeded", async () => {
    const outcome = await evaluator.evaluate(
      contextFor(limits({ max_files: 1, max_lines: 40 }), change),
    );
    expect(outcome).toMatchObject({
      result: "fail",
      summary: "+38 −6 in 2 files: over max_files and max_lines",
      detail: "2 files changed; the limit is 1\n44 lines changed; the limit is 40",
      reproduce: `git diff --shortstat ${BASE_SHA}...${HEAD_SHA}`,
      findings: [
        { severity: "medium", message: "2 files changed; the limit is 1" },
        { severity: "medium", message: "44 lines changed; the limit is 40" },
      ],
      metrics: { files: 2, lines: 44, added: 38, removed: 6 },
    });
  });

  it("checks only the limit that is set", async () => {
    const big = makeChange({ files: [file("a.ts", 5_000, 0)] });
    expect((await evaluator.evaluate(contextFor(limits({ max_files: 3 }), big))).result).toBe(
      "pass",
    );
    expect((await evaluator.evaluate(contextFor(limits({ max_lines: 300 }), big))).summary).toBe(
      "+5000 −0 in 1 file: over max_lines",
    );
  });

  it("counts a binary file as a file with no lines, and a rename once", async () => {
    const mixed = makeChange({
      files: [
        file("logo.png", 0, 0, { binary: true, status: "added" }),
        file("src/new.ts", 2, 2, { status: "renamed", previousPath: "src/old.ts" }),
      ],
    });
    const outcome = await evaluator.evaluate(
      contextFor(limits({ max_files: 2, max_lines: 4 }), mixed),
    );
    expect(outcome).toMatchObject({ result: "pass", metrics: { files: 2, lines: 4 } });
  });

  it("passes an empty change", async () => {
    const outcome = await evaluator.evaluate(
      contextFor(limits({ max_files: 1 }), makeChange({ files: [] })),
    );
    expect(outcome).toMatchObject({ result: "pass", summary: "+0 −0 in 0 files" });
  });

  it("fingerprints which limit was exceeded, not by how much", async () => {
    const gateSpec = limits({ max_lines: 10 });
    const first = await evaluator.evaluate(
      contextFor(gateSpec, makeChange({ files: [file("a.ts", 500)] })),
    );
    const smaller = await evaluator.evaluate(
      contextFor(gateSpec, makeChange({ files: [file("a.ts", 20)] })),
    );
    const other = await evaluator.evaluate(
      contextFor(limits({ max_files: 1 }), makeChange({ files: [file("a.ts"), file("b.ts")] })),
    );
    expect(smaller.fingerprint).toBe(first.fingerprint);
    expect(other.fingerprint).not.toBe(first.fingerprint);
  });

  it("is an error with no limit, or a limit that is not a whole number ≥ 1", async () => {
    expect(await evaluator.evaluate(contextFor(limits({}), change))).toEqual({
      result: "error",
      summary: "Neither `max_files` nor `max_lines` is set",
    });
    for (const bad of [0, -1, 1.5, "20", null]) {
      const outcome = await evaluator.evaluate(contextFor(limits({ max_files: bad }), change));
      expect([bad, outcome.result]).toEqual([bad, "error"]);
    }
  });

  it("reads a limit a YAML reader left as a bigint", async () => {
    const outcome = await evaluator.evaluate(contextFor(limits({ max_files: 1n }), change));
    expect(outcome.result).toBe("fail");
  });

  it("fails exactly when a set limit is exceeded", async () => {
    const files = fc.array(
      fc.record({ added: fc.nat({ max: 500 }), removed: fc.nat({ max: 500 }) }),
      { maxLength: 30 },
    );
    const limit = fc.option(fc.integer({ min: 1, max: 2_000 }), { nil: undefined });
    await fc.assert(
      fc.asyncProperty(files, limit, limit, async (stats, maxFiles, maxLines) => {
        fc.pre(maxFiles !== undefined || maxLines !== undefined);
        const generated = makeChange({
          files: stats.map((s, i) => file(`src/f${i}.ts`, s.added, s.removed)),
        });
        const lines = stats.reduce((n, s) => n + s.added + s.removed, 0);
        const over =
          (maxFiles !== undefined && stats.length > maxFiles) ||
          (maxLines !== undefined && lines > maxLines);
        const outcome = await evaluator.evaluate(
          contextFor(limits({ max_files: maxFiles, max_lines: maxLines }), generated),
        );
        expect(outcome.result).toBe(over ? "fail" : "pass");
        expect(outcome.metrics).toMatchObject({ files: stats.length, lines });
      }),
    );
  });
});

describe("change helpers", () => {
  it("touchedPaths lists both sides of a rename, once each, in file order", () => {
    const change = makeChange({
      files: [
        file("b.ts"),
        file("new/a.ts", 0, 0, { status: "renamed", previousPath: "old/a.ts" }),
        file("old/a.ts", 3, 0, { status: "added" }),
      ],
    });
    expect(touchedPaths(change)).toEqual(["b.ts", "new/a.ts", "old/a.ts"]);
    expect(diffStat(change)).toEqual({ files: 3, added: 4, removed: 0, lines: 4 });
  });
});

describe("builtin.dedupe", () => {
  const dedupe = gate("dedupe", { kind: "builtin.dedupe", enforcement: "soft_mandatory" });
  const workItem = { id: "w_482", title: "Fix null check in invoice export" };
  const pullRequest = {
    number: 913,
    title: "Fix null check",
    body: "",
    url: "https://git.example.test/acme/web/pull/913",
    draft: false,
  };
  const withLookup = (found: OpenWork[]) => {
    const lookup = vi.fn<DedupeLookup>(async () => found);
    return { lookup, evaluator: createDedupeEvaluator({ lookup }) };
  };

  it("is a static-tier evaluator whose results are never cached", () => {
    const { evaluator } = withLookup([]);
    expect(evaluator.kinds).toEqual(["builtin.dedupe"]);
    expect(evaluator.tier).toBe("static");
    // The answer depends on what else is open, not on the change.
    expect(cachePolicyOf(evaluator)).toBe("never");
  });

  it("passes when nothing else is open for the work item", async () => {
    const { lookup, evaluator } = withLookup([]);
    const change = makeChange({ workItem });
    const ctx = contextFor(dedupe, change);
    const outcome = await evaluator.evaluate(ctx);
    expect(outcome).toEqual({
      result: "pass",
      summary: "No other open run or pull request for w_482",
      metrics: { duplicates: 0 },
    });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup.mock.calls[0]?.[0]).toEqual({ workItemId: "w_482", change });
    expect(lookup.mock.calls[0]?.[1]).toBe(ctx.signal);
  });

  it("fails listing the other open run and pull request", async () => {
    const { evaluator } = withLookup([
      {
        kind: "pull_request",
        id: "914",
        title: "Another fix",
        url: "https://git.example.test/acme/web/pull/914",
      },
      { kind: "run", id: "r_77aa" },
    ]);
    const outcome = await evaluator.evaluate(
      contextFor(dedupe, makeChange({ workItem, pullRequest })),
    );
    expect(outcome).toMatchObject({
      result: "fail",
      summary: "2 other open items for w_482: PR #914, run r_77aa",
      findings: [
        {
          severity: "medium",
          message:
            "PR #914 is open for the same work item · Another fix · https://git.example.test/acme/web/pull/914",
        },
        { severity: "medium", message: "run r_77aa is open for the same work item" },
      ],
      metrics: { duplicates: 2 },
    });
    expect(outcome.fingerprint).toMatch(/^[a-f0-9]{32}$/);
  });

  it("leaves out the change's own pull request, by number or by url", async () => {
    for (const own of [
      { kind: "pull_request" as const, id: "913" },
      { kind: "pull_request" as const, id: "#913" },
      { kind: "pull_request" as const, id: "PR-xyz", url: pullRequest.url },
    ]) {
      const { evaluator } = withLookup([own]);
      const outcome = await evaluator.evaluate(
        contextFor(dedupe, makeChange({ workItem, pullRequest })),
      );
      expect(outcome.result).toBe("pass");
    }
    // A run with the same id as the pull request number is not the pull request.
    const { evaluator } = withLookup([{ kind: "run", id: "913" }]);
    expect(
      (await evaluator.evaluate(contextFor(dedupe, makeChange({ workItem, pullRequest })))).result,
    ).toBe("fail");
  });

  it("counts a duplicate the lookup returns twice only once", async () => {
    const { evaluator } = withLookup([
      { kind: "run", id: "r_77aa" },
      { kind: "run", id: "r_77aa" },
    ]);
    const outcome = await evaluator.evaluate(contextFor(dedupe, makeChange({ workItem })));
    expect(outcome.metrics).toEqual({ duplicates: 1 });
  });

  it("passes without asking when the change has no work item", async () => {
    const { lookup, evaluator } = withLookup([{ kind: "run", id: "r_77aa" }]);
    const outcome = await evaluator.evaluate(contextFor(dedupe, makeChange()));
    expect(outcome).toEqual({
      result: "pass",
      summary: "No work item is linked, so there is nothing to compare",
    });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("lets a lookup failure escape, so the engine records an error and fails closed", async () => {
    const evaluator = createDedupeEvaluator({
      lookup: async () => {
        throw new Error("run store unavailable");
      },
    });
    await expect(evaluator.evaluate(contextFor(dedupe, makeChange({ workItem })))).rejects.toThrow(
      "run store unavailable",
    );
  });
});
