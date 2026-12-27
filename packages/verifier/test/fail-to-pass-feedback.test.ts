/** What the agent is told when fail_to_pass fails on head. */
import {
  buildFeedback,
  createMemoryGateCache,
  type ExecResult,
  formatFeedback,
  runGatePass,
} from "@agentrail/gates";
import { describe, expect, it } from "vitest";
import { createFailToPassEvaluator, type ExecutionWorkspace } from "../src/index.ts";
import { encode, evidenceRecorder, fakeChange, reader } from "./harness.ts";

const exit = (code: number): ExecResult => ({
  code,
  reason: "exit",
  stdout: "",
  stderr: "",
  durationMs: 1,
});

/** A pytest JUnit report: each test's name and whether it passed. */
const report = (tests: Record<string, boolean>) =>
  encode(
    `<testsuite>${Object.entries(tests)
      .map(
        ([name, ok]) =>
          `<testcase classname="test_fix" name="${name}">${ok ? "" : "<failure/>"}</testcase>`,
      )
      .join("")}</testsuite>`,
  );

describe("fail_to_pass feedback", () => {
  it("lists only the tests that still fail on head as failing", async () => {
    const onBase = report({ test_fixed: false, test_broken: false });
    const onHead = report({ test_fixed: true, test_broken: false });
    // Base, head, then the automatic head rerun.
    const reports = [onBase, onHead, onHead];
    const workspace: ExecutionWorkspace = {
      exec: async () => exit(1),
      readFile: async () => reports.shift() ?? null,
      writeFile: async () => {},
      reset: async () => {},
      dispose: async () => {},
    };
    const result = await runGatePass(
      {
        runId: "r_1",
        stage: { id: "implement", attempt: 1 },
        passId: "gp_1",
        trigger: "submit",
        change: {
          ...fakeChange,
          files: [{ path: "test_fix.py", status: "added", added: 9, removed: 0, binary: false }],
        },
        gates: [
          {
            name: "fail_to_pass",
            spec: { kind: "builtin.fail_to_pass", enforcement: "soft_mandatory" },
            definitionDigest: `sha256:${"d".repeat(64)}`,
            timeoutMs: 30_000,
          },
        ],
      },
      {
        evaluators: [createFailToPassEvaluator()],
        verifier: async () => workspace,
        reader: reader({ "test_fix.py": "test contents" }),
        evidence: evidenceRecorder().evidence,
        cache: createMemoryGateCache(),
        clock: { now: () => 0 },
        emit: () => {},
      },
    );
    if (!result.ok) throw new Error(result.error.message);
    const feedback = buildFeedback(result.summary);
    if (!feedback) throw new Error("expected feedback");
    const text = formatFeedback(feedback);
    expect(feedback.failures[0]?.failingTests).toEqual(["test_fix / test_broken"]);
    expect(text).not.toContain("test_fixed");
  });
});
