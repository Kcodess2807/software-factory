/**
 * `factory baseline`: runs the factory's command gates once on a commit of the default branch,
 * before the first change, in the same verifier sandbox the real gates use.
 *
 * It answers the two questions an operator has after `factory init`: can the runner image run the
 * repository's checks at all, and do they already fail? A gate that fails on the default branch
 * fails on every change too, and a reviewer would read that as the change's fault.
 *
 * - The commit (`--ref`, default HEAD) is checked out fresh by the verifier, as for a pull request,
 *   so uncommitted changes are never included.
 * - The gates come from the working tree's `.factory/`, loaded and validated the way
 *   `factory gate run` loads the base revision's, so this can run before `.factory/` is committed.
 * - Only `command` gates run. The others are listed with why: they need a change (fail_to_pass,
 *   the diff checks), a forge (required checks) or a model (llm_judge).
 * - The pass goes through @agentrail/gates' `runGatePass` with the verifier from
 *   @agentrail/verify's `buildVerifier`: same runner resolution, image, isolation and timeouts.
 */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { GateRow } from "@agentrail/contracts";
import {
  type Change,
  createMemoryGateCache,
  type EvidenceSink,
  type GateEvaluator,
  type GatePassOutcome,
  type GateRunResult,
  type RecordedResult,
  type ResolvedGate,
  runGatePass,
  type VerifierProvider,
} from "@agentrail/gates";
import { createCommandEvaluator } from "@agentrail/verifier";
import {
  buildVerifier,
  directoryEvidenceSink,
  type FactoryConfig,
  memoryEvidenceSink,
  resolveVerifyPlan,
} from "@agentrail/verify";
import { BASELINE_EXIT, BASELINE_USAGE, type BaselineArgs } from "./baseline-args.ts";
import { defaultSeams } from "./defaults.ts";
import { detectStack } from "./detect.ts";
import { allowDirect, loadFactoryConfig } from "./gate-config.ts";
import type { CommandRuntime } from "./schemas-cmd.ts";
import type { Seams } from "./seams.ts";

const exec = promisify(execFile);

export interface BaselineRuntime extends CommandRuntime {
  seams?: Seams;
  /** Replaces the verifier sandbox (tests). */
  verifier?: VerifierProvider;
  /** Replaces the command evaluator (tests). */
  evaluators?: GateEvaluator[];
  signal?: AbortSignal;
}

export type BaselineGate = {
  gate: string;
  kind: string;
  enforcement: string;
  /** `skipped`: not a gate a baseline can run; `why` says what it needs. */
  result: RecordedResult | "skipped" | "not_run";
  summary?: string;
  detail?: string;
  reproduce?: string;
  durationMs?: number;
  timedOut?: boolean;
  /** Logs and reports that aren't empty; files under `evidenceDir` when it is set */
  evidence?: GateRow["evidence"];
  /** The end of each non-empty log, for a gate that didn't pass */
  output?: { label: string; tail: string[] }[];
  why?: string;
};

export type BaselineVerdict = "ready" | "failing" | "error" | "nothing_to_run";

export type BaselineResult = {
  ok: boolean;
  root: string;
  ref: string;
  /** The branch the ref names, when it names one */
  branch?: string;
  sha: string;
  workflow: string;
  isolation: "docker" | "local";
  runner?: { name: string; image?: string };
  /** Uncommitted changes outside `.factory/` that the check doesn't include */
  uncommitted: boolean;
  gates: BaselineGate[];
  /** Whether fail_to_pass can run this repository's tests, when the workflow has one */
  failToPass?: { supported: boolean; stack: string };
  verdict: BaselineVerdict;
  headline: string;
  next: string[];
  outcome?: GatePassOutcome;
  evidenceDir?: string;
};

/** Why a gate kind can't run on a commit alone. */
const NEEDS: Record<string, string> = {
  "builtin.fail_to_pass": "needs a change: it runs the change's new tests on base and head",
  "builtin.diff_limits": "checks a change's diff",
  "builtin.protected_paths": "checks a change's diff",
  "builtin.dedupe": "checks a change against other runs",
  "builtin.changed_files_match_intent": "checks a change's diff against its work item",
  "builtin.agentrail_simulation": "runs against the deployed product during a gate pass",
  "builtin.policy": "checks a change",
  "builtin.secret_scan": "scans a change",
  "builtin.required_checks": "reads a pull request's checks on the forge",
  external_check: "reads a pull request's checks on the forge",
  llm_judge: "needs a model and a change to review",
};

const ENV = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
};

async function git(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await exec("git", ["-C", cwd, ...args], {
      env: { ...ENV, HOME: process.env.HOME },
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

/** The workflow the pull request intake runs, else the one `factory init` writes. */
export function defaultWorkflow(config: FactoryConfig): string {
  const source = config.factory?.intake?.sources?.find(
    (s) => s.type === "github.pull_request" && typeof s.workflow === "string",
  );
  return source?.workflow ?? "verify.pull-request";
}

const short = (sha: string) => sha.slice(0, 7);
const tail = (text: string, lines = 12) => text.trimEnd().split("\n").slice(-lines);
const list = (names: string[]) =>
  names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

function verdictOf(
  gates: BaselineGate[],
  where: string,
): { verdict: BaselineVerdict; headline: string } {
  const ran = gates.filter((g) => g.result !== "skipped");
  if (ran.length === 0)
    return {
      verdict: "nothing_to_run",
      headline: `The workflow has no command gate to run on ${where}.`,
    };
  const failing = ran.filter((g) => g.result === "fail").map((g) => g.gate);
  if (failing.length > 0)
    return {
      verdict: "failing",
      headline: `${list(failing)} already fail${failing.length === 1 ? "s" : ""} on ${where}. Every change would fail ${failing.length === 1 ? "it" : "them"} too, and a reviewer would blame the change.`,
    };
  const broken = ran.filter((g) => g.result !== "pass").map((g) => g.gate);
  if (broken.length > 0)
    return {
      verdict: "error",
      headline: `${list(broken)} couldn't produce a result on ${where}: the verifier or the runner needs fixing before the first change.`,
    };
  return {
    verdict: "ready",
    headline: `Every command gate passes on ${where}. A failure on a change will be the change's own.`,
  };
}

function nextSteps(result: Omit<BaselineResult, "next">): string[] {
  const steps: string[] = [];
  const runnerFile = result.runner ? `.factory/runners/${result.runner.name}.yaml` : "the runner";
  if (result.verdict === "failing")
    steps.push(
      `Fix ${result.branch ?? result.ref} until the failing gates pass, or change their command in ${runnerFile} (verify_commands), then run \`factory baseline\` again.`,
    );
  if (result.verdict === "error")
    steps.push(
      result.isolation === "docker"
        ? `Check that Docker is running and that the runner image${result.runner?.image ? ` ${result.runner.image}` : ""} exists and holds the toolchain and dependencies (${runnerFile}, environment.image).`
        : "Check that the commands run on this machine (the detail above has the output).",
    );
  if (result.isolation === "local" && result.verdict === "ready")
    steps.push(
      "This ran without isolation. Run it again with `--isolation docker` to check the runner image the verifier will use.",
    );
  if (result.failToPass && !result.failToPass.supported)
    steps.push(
      `fail_to_pass doesn't know this repository's test runner (${result.failToPass.stack}): it will be inconclusive on every change. Remove it from the workflow or switch to a supported runner (Vitest, Jest, Bun, pytest, go test).`,
    );
  if (result.uncommitted)
    steps.push(
      "The working tree has uncommitted changes outside .factory/; they weren't included. Commit them to check them too.",
    );
  return steps;
}

export async function runBaseline(
  args: BaselineArgs,
  rt: BaselineRuntime,
): Promise<BaselineResult | string> {
  const dir = resolve(rt.cwd, args.dir ?? ".");
  if (!existsSync(dir) || !statSync(dir).isDirectory())
    return `not a directory: ${args.dir ?? "."}`;
  const root = await git(dir, ["rev-parse", "--show-toplevel"]);
  if (!root) return `not a git repository: ${dir}`;
  const sha = await git(root, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${args.ref}^{commit}`,
  ]);
  if (!sha) return `${args.ref} is not a commit in ${root}`;
  const branch =
    args.ref === "HEAD"
      ? await git(root, ["symbolic-ref", "--short", "-q", "HEAD"])
      : (await git(root, ["show-ref", "--verify", "-q", `refs/heads/${args.ref}`])) !== undefined
        ? args.ref
        : undefined;
  const status = await git(root, [
    "status",
    "--porcelain",
    "--untracked-files=no",
    "--",
    ".",
    ":(exclude).factory",
  ]);
  const uncommitted = args.ref === "HEAD" && (status ?? "") !== "";

  const factoryDir = join(root, ".factory");
  if (!existsSync(factoryDir))
    return `${root} has no .factory/ directory: run \`factory init\` first`;
  const loaded = loadFactoryConfig(factoryDir, rt.seams ?? defaultSeams());
  if (!loaded.ok)
    return `.factory/ does not validate; run \`factory validate\`: ${loaded.error.replace(/^\.factory\/ at the base revision does not validate /, "")}`;
  const config = loaded.config;
  if (!config) return `${root} has no .factory/ directory: run \`factory init\` first`;
  const workflow = args.workflow ?? defaultWorkflow(config);
  const resolved = await resolveVerifyPlan(config, workflow);
  if (!resolved.ok) return resolved.error.replace(" at the base revision", "");
  const plan = resolved.plan;

  const runnable: ResolvedGate[] = plan.gates.filter((g) => g.spec.kind === "command");
  const skipped: BaselineGate[] = plan.gates
    .filter((g) => g.spec.kind !== "command")
    .map((g) => ({
      gate: g.name,
      kind: g.spec.kind,
      enforcement: g.spec.enforcement ?? "hard_mandatory",
      result: "skipped" as const,
      why: NEEDS[g.spec.kind] ?? "needs a change",
    }));
  const runnerName = plan.runner;
  const runnerSpec = runnerName ? config.runners[runnerName] : undefined;
  const runner = runnerName
    ? {
        name: runnerName,
        ...(runnerSpec?.environment?.image ? { image: runnerSpec.environment.image } : {}),
      }
    : undefined;

  const ran: BaselineGate[] = [];
  let outcome: GatePassOutcome | undefined;
  let blobs: ReadonlyMap<string, Uint8Array> = new Map();
  if (runnable.length > 0) {
    // Kept in memory to print the end of a failing gate's logs, and on disk with --evidence-dir
    const memory = memoryEvidenceSink();
    const disk = args.evidenceDir
      ? directoryEvidenceSink(resolve(rt.cwd, args.evidenceDir))
      : undefined;
    const evidence: EvidenceSink = {
      async put(input) {
        const link = await memory.put(input);
        if (disk) await disk.put(input);
        return link;
      },
    };
    blobs = memory.blobs;
    const ref = branch ? `refs/heads/${branch}` : args.ref;
    const change: Change = {
      artifactHash: `sha256:${createHash("sha256").update(`factory-baseline:${sha}`).digest("hex")}`,
      repo: { slug: basename(root) || "repository", url: root },
      base: { ref, sha },
      head: { ref, sha },
      files: [],
      author: { login: "factory-baseline", kind: "bot" },
      labels: [],
    };
    const controller = new AbortController();
    rt.signal?.addEventListener("abort", () => controller.abort(rt.signal?.reason), {
      once: true,
    });
    const result = await runGatePass(
      {
        runId: "baseline",
        stage: { id: plan.stageId, attempt: 1 },
        passId: `baseline-${randomUUID()}`,
        trigger: "verify_only",
        change,
        gates: runnable,
      },
      {
        evaluators: rt.evaluators ?? [createCommandEvaluator()],
        verifier:
          rt.verifier ??
          buildVerifier({
            settings: { isolation: args.isolation, containerPrefix: "agentrail-baseline" },
            evidence,
            runner: plan.runner,
            runners: args.isolation === "local" ? allowDirect(config.runners) : config.runners,
          }),
        reader: {
          patch: async () => "",
          readFile: async (_rev, path) => {
            const text = await git(root, ["show", `${sha}:${path}`]);
            return text === undefined ? null : new TextEncoder().encode(text);
          },
        },
        evidence,
        cache: createMemoryGateCache(),
        clock: { now: () => Date.now() },
        emit: () => {},
        signal: controller.signal,
      },
    );
    if (!result.ok) return `the gate pass stopped: ${result.error.message}`;
    outcome = result.summary.outcome;
    const rows = new Map(result.summary.rows.map((r) => [r.name, r]));
    for (const r of result.summary.results as GateRunResult[]) {
      const row = rows.get(r.gate);
      if (r.status === "not_run") {
        ran.push({
          gate: r.gate,
          kind: r.kind,
          enforcement: r.enforcement,
          result: "not_run",
          summary: r.reason.message,
        });
        continue;
      }
      const kept = (row?.evidence ?? []).filter((e) => (blobs.get(e.hash)?.length ?? 1) > 0);
      const output =
        r.result === "pass"
          ? []
          : kept.flatMap((e) => {
              const bytes = e.kind === "log" ? blobs.get(e.hash) : undefined;
              if (!bytes) return [];
              return [
                { label: e.label ?? e.kind, tail: tail(new TextDecoder().decode(bytes), 20) },
              ];
            });
      ran.push({
        gate: r.gate,
        kind: r.kind,
        enforcement: r.enforcement,
        result: r.result,
        ...(row?.summary ? { summary: row.summary } : {}),
        ...(row?.detail ? { detail: row.detail } : {}),
        ...(row?.reproduce ? { reproduce: row.reproduce } : {}),
        durationMs: r.durationMs,
        ...(r.timedOut ? { timedOut: true } : {}),
        ...(kept.length > 0 ? { evidence: kept } : {}),
        ...(output.length > 0 ? { output } : {}),
      });
    }
  }

  const where = `${branch ?? args.ref} @ ${short(sha)}`;
  const gates = [...ran, ...skipped];
  const { verdict, headline } = verdictOf(gates, where);
  const hasFailToPass = plan.gates.some((g) => g.spec.kind === "builtin.fail_to_pass");
  const stack = hasFailToPass ? detectStack(root) : undefined;
  const partial: Omit<BaselineResult, "next"> = {
    ok: verdict === "ready" || verdict === "nothing_to_run",
    root,
    ref: args.ref,
    ...(branch ? { branch } : {}),
    sha,
    workflow: `${plan.workflow.name}@${plan.workflow.version}`,
    isolation: args.isolation,
    ...(runner ? { runner } : {}),
    uncommitted,
    gates,
    ...(stack
      ? {
          failToPass: {
            supported: stack.failToPass,
            stack: stack.packageManager ? `${stack.kind}, ${stack.packageManager}` : stack.kind,
          },
        }
      : {}),
    verdict,
    headline,
    ...(outcome ? { outcome } : {}),
    ...(args.evidenceDir ? { evidenceDir: resolve(rt.cwd, args.evidenceDir) } : {}),
  };
  return { ...partial, next: nextSteps(partial) };
}

const MARK: Record<BaselineGate["result"], string> = {
  pass: "✓",
  fail: "✗",
  error: "!",
  inconclusive: "?",
  not_run: "·",
  skipped: "–",
};

export function formatBaseline(r: BaselineResult): string {
  const out: string[] = [];
  const isolation =
    r.isolation === "docker"
      ? `docker sandbox${r.runner?.image ? `, image ${r.runner.image}` : ""}`
      : "local, no isolation";
  out.push(
    `factory baseline: ${r.root} (${r.branch ?? r.ref} @ ${short(r.sha)}, ${r.workflow}, ${isolation})`,
  );
  out.push("");
  const width = Math.max(...r.gates.map((g) => g.gate.length), 4);
  for (const g of r.gates) {
    const name = g.gate.padEnd(width);
    if (g.result === "skipped") {
      out.push(`  ${MARK.skipped} ${name}  not run here: ${g.why}`);
      continue;
    }
    const secs = g.durationMs === undefined ? "" : ` (${Math.round(g.durationMs / 1000)} s)`;
    out.push(`  ${MARK[g.result]} ${name}  ${g.result}${g.summary ? `: ${g.summary}` : ""}${secs}`);
    if (g.result !== "pass" && g.detail)
      for (const line of tail(g.detail)) out.push(`      ${line}`);
    for (const o of g.output ?? []) {
      out.push(`      ${o.label}:`);
      for (const line of o.tail) out.push(`        ${line}`);
    }
    if (g.result !== "pass" && g.reproduce) out.push(`      reproduce: ${g.reproduce}`);
    if (r.evidenceDir)
      for (const e of g.evidence ?? [])
        out.push(`      ${e.label ?? e.kind}: ${join(r.evidenceDir, e.hash.replace(":", "-"))}`);
  }
  if (r.failToPass)
    out.push(
      "",
      r.failToPass.supported
        ? `fail_to_pass supports this repository's test runner (${r.failToPass.stack}).`
        : `fail_to_pass doesn't support this repository's test runner (${r.failToPass.stack}).`,
    );
  if (r.evidenceDir) out.push("", `Evidence: ${r.evidenceDir}`);
  out.push("", r.headline);
  if (r.next.length > 0) out.push("", "Next:", ...r.next.map((s, i) => `  ${i + 1}. ${s}`));
  return `${out.join("\n")}\n`;
}

export function exitCodeOf(r: BaselineResult): number {
  switch (r.verdict) {
    case "ready":
    case "nothing_to_run":
      return BASELINE_EXIT.ready;
    case "failing":
      return BASELINE_EXIT.failing;
    case "error":
      return BASELINE_EXIT.error;
  }
}

export async function baselineCommand(args: BaselineArgs, rt: BaselineRuntime): Promise<number> {
  if (args.help) {
    rt.out(BASELINE_USAGE);
    return BASELINE_EXIT.ready;
  }
  const result = await runBaseline(args, rt);
  if (typeof result === "string") {
    rt.err(`factory: ${result}\n`);
    return BASELINE_EXIT.usage;
  }
  rt.out(args.json ? `${JSON.stringify(result, null, 2)}\n` : formatBaseline(result));
  return exitCodeOf(result);
}
