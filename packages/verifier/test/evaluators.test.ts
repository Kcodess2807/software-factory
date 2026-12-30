import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildFeedback,
  createMemoryGateCache,
  type ExecResult,
  failureFingerprint,
  formatFeedback,
  runGatePass,
} from "@agentrail/gates";
import { describe, expect, it, vi } from "vitest";
import {
  createCommandEvaluator,
  createFailToPassEvaluator,
  type ExecutionWorkspace,
  secretScanEvaluator,
} from "../src/index.ts";
import { addedLineNumbers } from "../src/secret-scan.ts";
import { decode, encode, evidenceRecorder, fakeChange, gateContext, reader } from "./harness.ts";

const exit = (code = 0): ExecResult => ({
  code,
  reason: "exit",
  stdout: "out",
  stderr: "err",
  durationMs: 12,
});
const testFile = {
  path: "test_fix.py",
  status: "modified",
  added: 2,
  removed: 1,
  binary: false,
} as const;

function fakeWorkspace() {
  const workspace = {
    verifyCommands: { test: "printf 'ok'" },
    exec: vi.fn<ExecutionWorkspace["exec"]>(async () => exit()),
    readFile: vi.fn<ExecutionWorkspace["readFile"]>(async () => null),
    writeFile: vi.fn<NonNullable<ExecutionWorkspace["writeFile"]>>(async () => {}),
    installScanner: vi.fn(async () => {}),
    reset: vi.fn<NonNullable<ExecutionWorkspace["reset"]>>(async () => {}),
    async dispose() {},
  };
  return workspace;
}

const testReport = (status: string) =>
  encode(`<testsuite><testcase classname="suite" name="example">${status}</testcase></testsuite>`);

describe("command gate", () => {
  it("renders CEL from the runner, runs in head and links both logs", async () => {
    const workspace = fakeWorkspace();
    const { evidence, stored } = evidenceRecorder();
    const outcome = await createCommandEvaluator().evaluate(
      gateContext(
        {
          kind: "command",
          enforcement: "hard_mandatory",
          run: "{{ runner.verify_commands.test }} && echo {{ 2 + 3 }}",
        },
        { workspace, evidence },
      ),
    );
    expect(outcome.result).toBe("pass");
    expect(outcome.reproduce).toBe("printf 'ok' && echo 5");
    expect(workspace.exec.mock.calls[0]?.[0]).toBe("head");
    expect(stored.map((entry) => entry.content)).toEqual(["out", "err"]);
    expect(outcome.evidence?.length).toBe(2);
  });

  it("fails on a timeout", async () => {
    const workspace = fakeWorkspace();
    workspace.exec.mockResolvedValueOnce({ ...exit(), code: null, reason: "timeout" });
    const outcome = await createCommandEvaluator().evaluate(
      gateContext(
        { kind: "command", enforcement: "hard_mandatory", run: "sleep 42" },
        { workspace },
      ),
    );
    expect(outcome.result).toBe("fail");
    expect(outcome.reproduce).toBe("sleep 42");
  });

  it("doesn't cut a gate short when its timeout is longer than a timer can hold", async () => {
    const workspace = fakeWorkspace();
    let aborted: boolean | undefined;
    workspace.exec.mockImplementationOnce(async (_rev, _command, signal) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      aborted = signal?.aborted;
      return exit();
    });
    const ctx = gateContext(
      { kind: "command", enforcement: "hard_mandatory", run: "sleep 1" },
      { workspace },
    );
    const outcome = await createCommandEvaluator().evaluate({
      ...ctx,
      gate: { ...ctx.gate, timeoutMs: 30 * 24 * 60 * 60 * 1000 },
    });
    expect(aborted).toBe(false);
    expect(outcome.result).toBe("pass");
  });

  const spec = { kind: "command", enforcement: "hard_mandatory", run: "npm test" } as const;
  const run = (result: Partial<ExecResult>) => {
    const workspace = fakeWorkspace();
    workspace.exec.mockResolvedValue({ ...exit(1), stdout: "", stderr: "", ...result });
    return createCommandEvaluator().evaluate(gateContext(spec, { workspace }));
  };
  const fingerprint = async (stdout: string, code = 1) => (await run({ stdout, code })).fingerprint;

  it("gives different failures different fingerprints", async () => {
    const outputs = [
      "src/a.ts(4,7): error TS2304: Cannot find name 'tokens'.",
      "src/a.ts(4,7): error TS2552: Cannot find name 'tokens'.",
      "src/b.ts(4,7): error TS2304: Cannot find name 'tokens'.",
      "FAIL test/export.test.ts > rounds totals",
      "FAIL test/export.test.ts > adds totals",
      "FAIL test/export.test.ts > rounds totals\nAssertionError: expected 10 to be 9",
      "FAIL test/export.test.ts > rounds totals\nAssertionError: expected 11 to be 9",
      "AssertionError: expected 1000000 to be 9",
      "AssertionError: expected 2000000 to be 9",
      "",
    ];
    const prints = await Promise.all([
      ...outputs.map((output) => fingerprint(output)),
      fingerprint("", 2),
    ]);
    expect(new Set(prints).size).toBe(prints.length);
  });

  it("tells an exit code from printed text", async () => {
    expect(await fingerprint("exit:2", 1)).not.toBe(await fingerprint("exit:1", 2));
  });

  it("ignores spaces on a blank line", async () => {
    expect(await fingerprint("FAIL adds\n \nexpected 1 to be 2")).toBe(
      await fingerprint("FAIL adds\n\nexpected 1 to be 2"),
    );
  });

  it("fingerprints a failure that printed nothing", async () => {
    const outcome = await run({});
    expect(outcome.fingerprint).toMatch(/^[0-9a-f]{32}$/);
    expect(outcome).not.toHaveProperty("detail");
    expect((await run({})).fingerprint).toBe(outcome.fingerprint);
  });

  const reruns: Record<string, [string, string]> = {
    "timings, temp paths and line numbers together": [
      "FAIL /tmp/sf-a1/test/a.test.ts:41:7 > adds 12ms\nDuration 1.84s",
      "FAIL /tmp/sf-b2/test/a.test.ts:52:9 > adds 3ms\nDuration 2.10s",
    ],
    "timings and line numbers": [
      "FAIL test/a.test.ts > adds 12ms\n ❯ test/a.test.ts:41:7\n  41|   expect(sum).toBe(9)\nStart at 04:13:00\nDuration 1.84s",
      "FAIL test/a.test.ts > adds 9ms\n ❯ test/a.test.ts:52:7\n  52|   expect(sum).toBe(9)\nStart at 09:27:41\nDuration 2.10s",
    ],
    "compiler and linter positions": [
      "src/a.ts(4,7): error TS2304: no 'x'\n  4:7  error  no-undef\n  File \"a.py\", line 4",
      "src/a.ts(19,3): error TS2304: no 'x'\n  19:3  error  no-undef\n  File \"a.py\", line 19",
    ],
    "temp paths": [
      "ENOENT '/tmp/sf-a1/src/a.json' /var/folders/x1/y1/T/sf-a1/b C:\\Users\\me\\AppData\\Local\\Temp\\sf-a1\\c",
      "ENOENT '/tmp/sf-b2/src/a.json' /var/folders/x2/y2/T/sf-b2/b C:\\Users\\me\\AppData\\Local\\Temp\\sf-b2\\c",
    ],
    "hex ids": [
      "panic at 0xc000123 in 3f2a9b1c4d, request 0b9f6a52-1c1e-4b7a-9f0e-2d6c8e1a7b34",
      "panic at 0xc000fff in 9e8d7c6b5a, request 7c3d1e90-52aa-4f0b-8b1d-e4f5a6b7c8d9",
    ],
    colors: ["\u001b[31mFAIL\u001b[39m test/a.test.ts", "FAIL test/a.test.ts"],
    "the order of the lines": ["FAIL a.test.ts\nFAIL b.test.ts", "FAIL b.test.ts\nFAIL a.test.ts"],
  };
  for (const [what, [first, second]] of Object.entries(reruns))
    it(`gives the same failure the same fingerprint whatever its ${what}`, async () => {
      expect(await fingerprint(second)).toBe(await fingerprint(first));
    });

  it("gives a timeout the engine's timeout fingerprint, and the output so far", async () => {
    const outcome = await run({ code: null, reason: "timeout", stdout: "waiting for port 80" });
    expect(outcome.detail).toBe("waiting for port 80");
    expect(outcome.fingerprint).toBe(await failureFingerprint("command", ["timeout"]));
  });

  it("gives two timeouts the same fingerprint when they printed different output", async () => {
    const timeout = { code: null, reason: "timeout" } as const;
    const first = await run({ ...timeout, stdout: "PASS a.test.ts" });
    const second = await run({ ...timeout, stdout: "PASS a.test.ts\nFAIL b.test.ts" });
    expect(second.detail).not.toBe(first.detail);
    expect(second.fingerprint).toBe(first.fingerprint);
  });

  it("sets no detail or fingerprint on a pass", async () => {
    const outcome = await run({ code: 0, stdout: "12 passed" });
    expect(outcome).not.toHaveProperty("detail");
    expect(outcome).not.toHaveProperty("fingerprint");
  });

  it("keeps the end of both streams when they are long", async () => {
    const noise = "a line of log\n".repeat(4_000);
    const { detail } = await run({ stdout: `${noise}FAIL adds`, stderr: `${noise}error TS2304` });
    expect(detail).toContain("[earlier output omitted]");
    expect(detail).toContain("FAIL adds");
    expect(detail).toContain("error TS2304");
    expect(detail?.length).toBeLessThan(8_000);
  });

  it("redacts credentials before cutting the output", async () => {
    const secret = "testtoken0".repeat(4);
    const key = `-----BEGIN PRIVATE KEY-----\n${`${secret}\n`.repeat(200)}-----END PRIVATE KEY-----`;
    for (const text of [
      `token ghp_${secret}`,
      `token github_pat_${secret}`,
      `Authorization: Bearer ${secret}`,
      `https://user:${secret}@example.com/repo.git`,
      key,
      // The cut falls inside the token.
      `${"x ".repeat(4_000)}ghp_${secret} ${"y".repeat(3_480)}`,
      // The workspace cut the stream inside the token.
      `${"FAIL adds\n".padEnd(64 * 1024 - 14, "z ")}ghp_testtoken0`,
    ]) {
      const { detail } = await run({ stdout: text, stderr: "failed" });
      expect(detail).toContain("failed");
      expect(detail).not.toContain("testtoken0");
    }
  });

  it("keeps ordinary words after basic and bearer", async () => {
    const lines = [
      "FAIL basic addition works",
      "FAIL basic subtraction works",
      "Bearer token is refreshed",
      "basic internationalization",
      "basic closeTo works",
      "basic test",
      "https://example.com?case:one",
      "https://example.com?case:two",
      "basic src/auth/token2.test.ts",
      "basic add-2-numbers-and-check",
      "basic ====================",
    ];
    for (const line of lines) expect((await run({ stdout: line })).detail).toBe(line);
    const prints = await Promise.all(lines.map((line) => fingerprint(line)));
    expect(new Set(prints).size).toBe(lines.length);
  });

  it("redacts authorization values, and bare ones that look like a credential", async () => {
    const random = "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY";
    const redacted = {
      "Authorization: Basic dXNlcjpwYXNz": "Authorization: [redacted]",
      "authorization: bearer abc": "authorization: [redacted]",
      '{"Authorization":"Bearer abc"}': '{"Authorization":"[redacted]"}',
      "Authorization: token abc": "Authorization: [redacted]",
      '{"authorization": "token abc"}': '{"authorization": "[redacted]"}',
      '"{\\"authorization\\":\\"token abc\\"}"': '"{\\"authorization\\":\\"[redacted]\\"}"',
      "authorization=abc": "authorization=[redacted]",
      "Authorization: AWS key:abc/d=": "Authorization: [redacted]",
      "Authorization: token abc\nFAIL adds": "Authorization: [redacted]\nFAIL adds",
      "Authorization: abc\nFAIL adds": "Authorization: [redacted]\nFAIL adds",
      "Authorization:\r\nFAIL adds": "Authorization:\r\nFAIL adds",
      [`sent Bearer ${random} to the API`]: "sent [redacted] to the API",
      "Bearer 0b9f6a52-1c1e-4b7a-9f0e-2d6c8e1a7b34": "[redacted]",
      "Basic dXNlcjpwYXNzd29yZA==": "[redacted]",
      "Basic dXNlcjpwYXNz": "[redacted]",
      "Basic dTpw": "[redacted]",
    };
    for (const [stdout, detail] of Object.entries(redacted))
      expect((await run({ stdout })).detail).toBe(detail);
  });

  it("redacts a URL's password that the end of the output cuts off", async () => {
    const outputs = {
      "clone https://user:secretpa": "clone https://***",
      "clone https://user:12ab": "clone https://***",
      "listening on http://localhost:3000": "listening on http://localhost:3000",
      "is it on http://localhost:3000?": "is it on http://localhost:3000?",
      "listening on http://[::1]:3000": "listening on http://[::1]:3000",
      '{"url":"http://localhost:3000","ok":false}': '{"url":"http://localhost:3000","ok":false}',
      "see https://example.com/a:b": "see https://example.com/a:b",
    };
    for (const [stdout, detail] of Object.entries(outputs))
      expect((await run({ stdout })).detail).toBe(detail);
  });

  it("redacts a URL's password that has an @ in it", async () => {
    const { detail } = await run({
      stdout: "clone https://user:p@ss@example.com/a@b then https://example.com/@scope/pkg",
    });
    expect(detail).toBe("clone https://***@example.com/a@b then https://example.com/@scope/pkg");
  });

  it("keeps an @ in a URL's query or fragment", async () => {
    const lines = [
      "https://example.com?u=a@y.com",
      "https://example.com?u=b@y.com",
      "https://example.com#a@y.com",
      "https://example.com#b@y.com",
    ];
    for (const line of lines) expect((await run({ stdout: line })).detail).toBe(line);
    const prints = await Promise.all(lines.map((line) => fingerprint(line)));
    expect(new Set(prints).size).toBe(lines.length);
  });

  it("redacts a URL's password that has an @ in it from a verifier error", async () => {
    const workspace = fakeWorkspace();
    workspace.exec.mockRejectedValueOnce(
      new Error("clone https://user:p@ss@example.com/a failed, see https://example.com?u=a@y.com"),
    );
    const outcome = await createCommandEvaluator().evaluate(gateContext(spec, { workspace }));
    expect(outcome).toMatchObject({
      result: "error",
      summary:
        "Verifier operation failed: clone https://***@example.com/a failed, see https://example.com?u=a@y.com",
    });
  });

  // A pattern that backtracks takes several seconds on these, and the test times out.
  it("redacts one very long line quickly", async () => {
    for (const filler of [" ", '"', "a", "a@", "a://b", "authorization: "]) {
      const line = filler.repeat(60_000 / filler.length);
      const { detail } = await run({ stdout: `https://u:${line}\nAuthorization: token abc` });
      expect(detail).toMatch(/Authorization: \[redacted\]$/);
    }
  });

  it("drops only the last word of a full stream that is one line", async () => {
    const full = (start: string, end: string) => start.padEnd(64 * 1024 - end.length, "z ") + end;
    const { detail } = await run({ stdout: full("", " FAIL adds ghp_testtoken0") });
    expect(detail).toMatch(/ FAIL adds$/);
    expect(await run({ stdout: "z".repeat(64 * 1024) })).not.toHaveProperty("detail");
  });

  it("redacts credentials in both streams", async () => {
    const { detail } = await run({
      stdout: `FAIL adds ghp_${"testtoken1".repeat(4)}`,
      stderr: `error TS2304 https://user:testtoken2@example.com`,
    });
    expect(detail).toBe("FAIL adds [redacted]\nerror TS2304 https://***@example.com");
  });

  it("shows the agent the command's output", async () => {
    const workspace = fakeWorkspace();
    workspace.exec.mockResolvedValue({
      ...exit(1),
      stdout: "FAIL test/export.test.ts > rounds totals",
      stderr: "error TS2304: Cannot find name 'tokens'.",
    });
    const pass = await runGatePass(
      {
        runId: "r_1",
        stage: { id: "implement", attempt: 1 },
        passId: "gp_1",
        trigger: "submit",
        change: fakeChange,
        gates: [
          { name: "tests", spec, definitionDigest: `sha256:${"d".repeat(64)}`, timeoutMs: 30_000 },
        ],
      },
      {
        evaluators: [createCommandEvaluator()],
        verifier: async () => workspace,
        reader: reader(),
        evidence: evidenceRecorder().evidence,
        cache: createMemoryGateCache(),
        clock: { now: () => 0 },
        emit: () => {},
      },
    );
    if (!pass.ok) throw new Error(pass.error.message);
    const feedback = buildFeedback(pass.summary);
    if (!feedback) throw new Error("expected feedback");
    const text = formatFeedback(feedback);
    expect(text).toContain("FAIL test/export.test.ts > rounds totals");
    expect(text).toContain("error TS2304: Cannot find name 'tokens'.");
  });
});

describe("fail-to-pass gate", () => {
  const spec = { kind: "builtin.fail_to_pass", enforcement: "hard_mandatory" } as const;
  const common = {
    change: { ...fakeChange, files: [testFile] },
    reader: reader({ [testFile.path]: "test contents" }),
  };

  it("reports when the workspace lacks writeFile", async () => {
    const { writeFile: _writeFile, ...workspace } = fakeWorkspace();
    const outcome = await createFailToPassEvaluator().evaluate(
      gateContext(spec, { ...common, workspace }),
    );
    expect(outcome).toMatchObject({
      result: "error",
      summary: "Fail-to-pass needs a verifier workspace with writeFile",
    });
  });

  it("projects only changed tests onto base and flags a recovery after one head rerun", async () => {
    const workspace = fakeWorkspace();
    workspace.exec
      .mockResolvedValueOnce(exit(1))
      .mockResolvedValueOnce(exit(1))
      .mockImplementationOnce(async () => {
        expect(workspace.reset).toHaveBeenCalledWith("head");
        return exit();
      });
    workspace.readFile
      .mockResolvedValueOnce(testReport("<failure/>"))
      .mockResolvedValueOnce(testReport("<failure/>"))
      .mockResolvedValueOnce(testReport(""));
    const outcome = await createFailToPassEvaluator().evaluate(
      gateContext(spec, { ...common, workspace }),
    );
    expect(outcome.result).toBe("pass");
    expect(outcome.flaky).toBe(true);
    expect(outcome.findings?.map((entry) => entry.test)).toEqual([
      "suite / example",
      "suite / example",
    ]);
    expect(workspace.exec.mock.calls.map(([rev]) => rev)).toEqual(["base", "head", "head"]);
    expect(workspace.writeFile.mock.calls[0]).toEqual([
      "base",
      testFile.path,
      encode("test contents"),
    ]);
  });

  it("does not count collection errors as a failing assertion", async () => {
    const workspace = fakeWorkspace();
    workspace.exec.mockResolvedValueOnce(exit(2));
    workspace.readFile.mockResolvedValueOnce(testReport("<error/>"));
    const outcome = await createFailToPassEvaluator().evaluate(
      gateContext(spec, { ...common, workspace }),
    );
    expect(outcome.result).toBe("error");
    expect(workspace.exec.mock.calls.length).toBe(1);
  });

  it("matches a nested pytest collection failure to passing tests in the same file", async () => {
    const workspace = fakeWorkspace();
    const path = "tests/unit/test_fix.py";
    workspace.exec.mockResolvedValueOnce(exit(2)).mockResolvedValueOnce(exit());
    workspace.readFile
      .mockResolvedValueOnce(
        encode(
          '<testsuite><testcase classname="" name="tests.unit.test_fix"><error message="collection failure"/></testcase></testsuite>',
        ),
      )
      .mockResolvedValueOnce(
        encode(
          '<testsuite><testcase classname="tests.unit.test_fix" name="test_fix"/></testsuite>',
        ),
      );
    const outcome = await createFailToPassEvaluator().evaluate(
      gateContext(spec, {
        workspace,
        change: { ...fakeChange, files: [{ ...testFile, path }] },
        reader: reader({ [path]: "from new_module import fix" }),
      }),
    );
    expect(outcome.result).toBe("pass");
  });

  it("fails when the selected tests already pass on base", async () => {
    const workspace = fakeWorkspace();
    workspace.readFile.mockResolvedValue(testReport(""));
    expect(
      await createFailToPassEvaluator().evaluate(gateContext(spec, { ...common, workspace })),
    ).toMatchObject({ result: "fail", summary: "Changed tests already pass on base" });
  });

  it("refuses oversized reports before parsing or storing them", async () => {
    const workspace = fakeWorkspace();
    workspace.readFile.mockResolvedValue(new Uint8Array(4 * 1024 * 1024 + 1));
    const { evidence, stored } = evidenceRecorder();
    expect(
      await createFailToPassEvaluator().evaluate(
        gateContext(spec, { ...common, workspace, evidence }),
      ),
    ).toMatchObject({ result: "error", summary: "Base test report exceeds the 4 MiB limit" });
    expect(stored.some((item) => item.kind === "junit")).toBe(false);
  });

  it("requires the same failing test to actually execute on head", async () => {
    const workspace = fakeWorkspace();
    workspace.exec.mockResolvedValueOnce(exit(1)).mockResolvedValueOnce(exit());
    workspace.readFile
      .mockResolvedValueOnce(testReport("<failure/>"))
      .mockResolvedValueOnce(encode('<testsuite><testcase name="different"/></testsuite>'));
    const outcome = await createFailToPassEvaluator().evaluate(
      gateContext(spec, { ...common, workspace }),
    );
    expect(outcome.result).toBe("fail");
    expect(
      outcome.findings?.some((finding) => finding.message.includes("Expected a passing")),
    ).toBe(true);
  });

  it("is inconclusive when no changed test matches", async () => {
    const workspace = fakeWorkspace();
    const outcome = await createFailToPassEvaluator().evaluate(gateContext(spec, { workspace }));
    expect(outcome.result).toBe("inconclusive");
    expect(workspace.exec).not.toHaveBeenCalled();
  });
  // Runs the gate's real launcher and reproduce command in a temporary directory tree with
  // stand-in runners that print their name and the directory they run in.
  async function launcherFor(path: string, files: Record<string, string>) {
    const workspace = fakeWorkspace();
    workspace.exec.mockResolvedValueOnce(exit(127));
    const outcome = await createFailToPassEvaluator().evaluate(
      gateContext(spec, {
        workspace,
        change: {
          ...fakeChange,
          files: [{ path, status: "added", added: 1, removed: 0, binary: false }],
        },
        reader: reader({ [path]: "func TestAdd(t *testing.T) {}", ...files }),
      }),
    );
    const command = workspace.exec.mock.calls[0]?.[1];
    if (!command || !outcome.reproduce) throw Error("the gate ran no test command");
    // The launcher starts at the checkout root and changes to the test directory itself.
    expect(command.cwd).toBe(".");
    const outer = realpathSync(mkdtempSync(join(tmpdir(), "sf-hoisted-")));
    const root = join(outer, "checkout");
    mkdirSync(root);
    const run = (argv: readonly string[], env = { PATH: "/usr/bin:/bin" }) => {
      const [shell = "", ...args] = argv;
      return spawnSync(shell, args, { cwd: join(root, command.cwd ?? "."), env, encoding: "utf8" });
    };
    return {
      outer,
      root,
      launch: (env?: { PATH: string }) => run(command.argv, env),
      reproduce: () => run(["/bin/sh", "-c", outcome.reproduce ?? ""]),
      runner(dir: string, name: string, bin = "vitest") {
        mkdirSync(join(dir, "node_modules/.bin"), { recursive: true });
        writeFileSync(
          join(dir, "node_modules/.bin", bin),
          `#!/bin/sh\necho ${name} "$(basename "$PWD")"\n`,
          { mode: 0o755 },
        );
      },
      dispose: () => rmSync(outer, { recursive: true, force: true }),
    };
  }
  const vitestPackage = { "packages/a/package.json": '{"scripts":{"test":"vitest run"}}' };

  it("finds JS test runners from the package directory up to the checkout root, nearest first", async () => {
    const t = await launcherFor("packages/a/src/add.test.js", vitestPackage);
    try {
      mkdirSync(join(t.root, "packages/a"), { recursive: true });
      // A runner above the checkout root is never used.
      t.runner(t.outer, "outside");
      expect(t.launch()).toMatchObject({ status: 127, stdout: "" });
      // Hoisted to the repository root, as npm and Bun workspaces install it.
      t.runner(t.root, "root");
      expect(t.launch().stdout).toBe("root a\n");
      expect(t.reproduce().stdout).toBe("root a\n");
      // The package's own runner wins over the hoisted one, as with `npm run`.
      t.runner(join(t.root, "packages/a"), "package");
      expect(t.launch().stdout).toBe("package a\n");
      expect(t.reproduce().stdout).toBe("package a\n");
    } finally {
      t.dispose();
    }
  });

  it("doesn't search above the checkout root when the test directory is a symlink", async () => {
    const t = await launcherFor("packages/a/src/add.test.js", vitestPackage);
    try {
      // Base has `packages/a -> .`, which checkout staging allows: packages/a is packages.
      mkdirSync(join(t.root, "packages"));
      symlinkSync(".", join(t.root, "packages/a"));
      t.runner(t.outer, "outside");
      expect(t.launch()).toMatchObject({ status: 127, stdout: "" });
      // A runner inside the checkout is still found.
      t.runner(t.root, "root");
      expect(t.launch().stdout).toBe("root a\n");
    } finally {
      t.dispose();
    }
  });

  it("refuses a test directory that resolves outside the checkout", async () => {
    const t = await launcherFor("packages/a/src/add.test.js", vitestPackage);
    try {
      mkdirSync(join(t.root, "packages"));
      symlinkSync(t.outer, join(t.root, "packages/a"));
      t.runner(t.root, "root");
      expect(t.launch()).toMatchObject({ status: 126, stdout: "" });
      expect(t.launch().stderr).toContain("is outside the checkout");
    } finally {
      t.dispose();
    }
  });

  it("keeps the image's PATH for Go tests", async () => {
    const t = await launcherFor("pkg/add_test.go", {});
    try {
      mkdirSync(join(t.root, "pkg"));
      // A JavaScript dependency directory can't supply the Go report's python3.
      t.runner(t.root, "shadow", "python3");
      t.runner(join(t.root, "pkg"), "shadow", "python3");
      expect(t.launch({ PATH: "/nonexistent" })).toMatchObject({ status: 127, stdout: "" });
    } finally {
      t.dispose();
    }
  });
});

describe("secret scan", () => {
  it("rejects a scanner location outside the files it scanned", async () => {
    const workspace = fakeWorkspace();
    workspace.exec.mockResolvedValueOnce(exit(3));
    workspace.readFile.mockResolvedValueOnce(encode('[{"path":"other.txt","line":1}]'));
    const file = { ...testFile, status: "added" as const };
    const outcome = await secretScanEvaluator.evaluate(
      gateContext(
        { kind: "builtin.secret_scan", enforcement: "hard_mandatory" },
        {
          workspace,
          change: { ...fakeChange, files: [file] },
          reader: reader({ [file.path]: "test-token-fake" }),
        },
      ),
    );
    expect(outcome).toMatchObject({
      result: "error",
      summary: "Secret scan reported an invalid source location",
    });
  });

  it("handles context, removals and Git-quoted file paths", () => {
    const diff =
      'diff --git "a/caf\\303\\251.py" "b/caf\\303\\251.py"\n' +
      '--- "a/caf\\303\\251.py"\n+++ "b/caf\\303\\251.py"\n' +
      "@@ -2,3 +2,3 @@\n context\n-removed\n+added\n context\n";
    expect(addedLineNumbers(diff, new Set(["café.py"])).get("café.py")).toEqual(new Set([3]));
    expect(() => addedLineNumbers(diff.slice(0, -10), new Set(["café.py"]))).toThrow();
  });

  it("masks all other lines and stores locations without scanner payload fields", async () => {
    const workspace = fakeWorkspace();
    workspace.exec.mockResolvedValueOnce(exit(3));
    workspace.readFile.mockResolvedValueOnce(
      encode('[{"path":"notes.txt","line":2,"secret":"test-token-fake"}]'),
    );
    const { evidence, stored } = evidenceRecorder();
    const outcome = await secretScanEvaluator.evaluate(
      gateContext(
        { kind: "builtin.secret_scan", enforcement: "hard_mandatory" },
        {
          workspace,
          evidence,
          change: {
            ...fakeChange,
            files: [{ ...testFile, path: "notes.txt", added: 1, removed: 0 }],
          },
          reader: reader(
            { "notes.txt": "unchanged\nadded\nlast\n" },
            "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1,2 +1,3 @@\n unchanged\n+added\n last\n",
          ),
        },
      ),
    );
    expect(workspace.writeFile.mock.calls[0]).toEqual([
      "head",
      "input/notes.txt",
      encode("\nadded\n\n"),
    ]);
    expect(outcome.result).toBe("fail");
    expect(outcome.findings?.[0]).toMatchObject({ path: "notes.txt", line: 2 });
    expect(stored.some((entry) => decode(entry.content).includes("test-token-fake"))).toBe(false);
  });
});
