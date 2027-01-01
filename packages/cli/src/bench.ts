import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, parse as parsePath, resolve, sep } from "node:path";
import { type BenchmarkSuite, validate, validateRef } from "@agentrail/contracts";
import {
  type BenchmarkExecuteInput,
  type BenchmarkExecutor,
  type BenchmarkObservation,
  type BenchmarkReport,
  loadCaseManifest,
  loadCassettes,
  manifestDigest,
  runBenchmarkSuite,
} from "@agentrail/evals";
import { parse } from "yaml";
import type { AsyncIo, Outcome } from "./main.ts";
import { isRec } from "./util.ts";
import { findFactoryDir } from "./workspace.ts";

export type BenchArgs = {
  dir?: string;
  suite?: string;
  mode: "replay" | "live";
  json: boolean;
};

// A recording binds the full variant, case and zero-based repetition. Renaming an
// id back after changing its inputs must never make an old measurement usable.
export function benchmarkKey(
  { suite, variant, benchCase, repetition }: BenchmarkExecuteInput,
  manifest?: string,
) {
  return manifestDigest({
    workflow: suite.spec.workflow,
    variant,
    benchCase,
    repetition,
    ...(manifest && { manifest }),
    evaluators: suite.spec.evaluators ?? [],
  });
}

function loadSuite(path: string) {
  const result = validate("BenchmarkSuite", parse(readFileSync(path, "utf8")));
  if (!result.ok) throw Error(`Invalid BenchmarkSuite in ${path}`);
  const suite = result.value;
  const { spec } = suite;
  let manifest: string | undefined;
  if (spec.manifest_ref) {
    const root = realpathSync(dirname(path));
    const file = realpathSync(resolve(root, spec.manifest_ref));
    if (!file.startsWith(root + sep))
      throw Error("Manifest must stay inside the benchmark directory");
    const loaded = loadCaseManifest(
      readFileSync(file, "utf8"),
      readFileSync(`${file}.sha256`, "utf8").trim(),
    );
    if (!loaded.ok) throw Error(loaded.error.code);
    if (loaded.manifest.classification !== "unrestricted")
      throw Error("Restricted benchmark manifest");
    if (spec.cases) throw Error("Specify cases or manifest_ref, not both");
    manifest = loaded.manifestDigest;
    spec.cases = loaded.manifest.cases.map((c) => ({
      id: c.id,
      title: c.id,
      split: c.split,
      expected_gates: Object.fromEntries(
        Object.entries(c.expectedGates).map(([gate, pass]) => [gate, pass ? "pass" : "fail"]),
      ),
    }));
  }
  if (!spec.cases?.length) throw Error("No benchmark cases");
  for (const items of [spec.cases, spec.variants])
    if (new Set(items.map((item) => item.id)).size !== items.length)
      throw Error("Duplicate case or variant id");
  return { suite, manifest };
}

type Simulation = NonNullable<BenchmarkObservation["simulation"]>;

function count(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// Both replay and live observations cross an untrusted JSON boundary. In particular,
// dropping unpricedAttempts would make an unknown price look like a free run.
function isSimulation(value: unknown): value is Simulation {
  return (
    isRec(value) &&
    Object.keys(value).every((key) =>
      [
        "configDigest",
        "status",
        "reason",
        "path",
        "inputTokens",
        "outputTokens",
        "unpricedAttempts",
        "assumedGates",
      ].includes(key),
    ) &&
    validateRef("common.schema.json#/$defs/Sha256", value.configDigest).ok &&
    validateRef("common.schema.json#/$defs/RunStatus", value.status).ok &&
    (value.reason === undefined || typeof value.reason === "string") &&
    count(value.inputTokens) &&
    count(value.outputTokens) &&
    count(value.unpricedAttempts) &&
    Array.isArray(value.assumedGates) &&
    value.assumedGates.every((gate) => typeof gate === "string") &&
    Array.isArray(value.path) &&
    value.path.every(
      (step) =>
        isRec(step) &&
        Object.keys(step).every((key) => ["stage", "kind", "skipped"].includes(key)) &&
        validateRef("artifact-manifest.schema.json#/$defs/StageInstance", step.stage).ok &&
        (step.kind === undefined ||
          validateRef("stage.schema.json#/$defs/StageKind", step.kind).ok) &&
        (step.skipped === undefined || typeof step.skipped === "string"),
    )
  );
}

function observation(raw: unknown, suite: BenchmarkSuite): BenchmarkObservation {
  const metric = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
  if (
    !isRec(raw) ||
    !isRec(raw.gateResults) ||
    !Object.values(raw.gateResults).every((v) => v === "pass" || v === "fail") ||
    !metric(raw.costUsd) ||
    !metric(raw.latencyMs) ||
    (raw.simulation !== undefined && !isSimulation(raw.simulation)) ||
    (raw.humanReviewMs !== undefined && !metric(raw.humanReviewMs)) ||
    (raw.externalScores !== undefined &&
      (!isRec(raw.externalScores) ||
        !Object.values(raw.externalScores).every((v) => metric(v) && v <= 1)))
  )
    throw Error("Invalid benchmark observation");
  if (
    suite.spec.evaluators?.some((e) => e.provider !== "builtin_gates") &&
    (!isRec(raw.externalScores) || !Object.keys(raw.externalScores).length)
  )
    throw Error("Missing external scores");
  return {
    gateResults: raw.gateResults as BenchmarkObservation["gateResults"],
    costUsd: raw.costUsd,
    latencyMs: raw.latencyMs,
    ...(raw.simulation !== undefined && { simulation: raw.simulation }),
    ...(raw.humanReviewMs !== undefined && { humanReviewMs: raw.humanReviewMs }),
    ...(raw.externalScores !== undefined && {
      externalScores: raw.externalScores as Record<string, number>,
    }),
  };
}

function replayExecutor(path: string, manifest?: string): BenchmarkExecutor {
  const cassette = join(dirname(path), `${parsePath(path).name}.cassettes.json`);
  const loaded = loadCassettes(readFileSync(cassette, "utf8"));
  if (!loaded.ok) throw Error(loaded.error.code);
  return (input) => {
    const record = loaded.store.lookup(benchmarkKey(input, manifest));
    if (!record.ok)
      throw Error(
        `Missing cassette for ${input.variant.id}/${input.benchCase.id} repetition ${input.repetition}`,
      );
    return observation(record.response, input.suite);
  };
}

// Live executors run outside the CLI. Only an operator-supplied endpoint can
// receive inputs, never a URL from a suite. Keep scoring labels in this process.
function liveExecutor(env: NodeJS.ProcessEnv, manifest?: string): BenchmarkExecutor {
  if (!env.FACTORY_BENCH_URL) throw Error("--mode live requires FACTORY_BENCH_URL");
  const url = new URL(env.FACTORY_BENCH_URL);
  if (
    url.username ||
    url.password ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  )
    throw Error("Expected HTTPS or a loopback benchmark executor");
  return async ({ suite, variant, benchCase, repetition }) => {
    const { expected_gates: _, ...task } = benchCase;
    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workflow: suite.spec.workflow,
        variant,
        benchCase: task,
        repetition,
        manifest,
      }),
    });
    if (!res.ok) throw Error(`Live benchmark executor returned HTTP ${res.status}`);
    return observation(await res.json(), suite);
  };
}

function table(report: BenchmarkReport) {
  const header = ["Variant", "Pass rate", "Median cost USD", "Median latency ms", "Frontier"];
  const rows = [header];
  for (const v of report.variants) {
    if (!v.paretoCostQuality && !v.paretoLatencyQuality) continue;
    rows.push([
      v.id,
      `${(v.qualityScore * 100).toFixed(2)}%`,
      v.costComplete === false ? "unpriced" : v.medianCostUsd.toFixed(4),
      String(v.medianLatencyMs),
      [v.paretoCostQuality && "cost", v.paretoLatencyQuality && "latency"]
        .filter(Boolean)
        .join(", "),
    ]);
  }
  const widths = header.map((_, i) => Math.max(...rows.map((r) => r[i]?.length ?? 0)));
  return [
    `Pareto frontier — ${report.suite}`,
    ...rows.map((row) =>
      row
        .map((cell, i) => cell.padEnd(widths[i] ?? 0))
        .join("  ")
        .trimEnd(),
    ),
    `Recommended variant (best value)  ${report.recommendations.bestValue ?? "none"}`,
  ].join("\n");
}

export async function benchCommand(args: BenchArgs, io: AsyncIo): Promise<Outcome> {
  try {
    let path: string;
    if (args.suite) path = resolve(io.cwd, args.dir ?? ".", args.suite);
    else {
      const found = findFactoryDir(args.dir, io.cwd);
      if (!found.ok) throw Error(found.error);
      const dir = join(found.root, "benchmarks");
      const files = readdirSync(dir).filter((f) => /\.ya?ml$/i.test(f));
      if (files.length !== 1 || !files[0])
        throw Error("Expected one suite in .factory/benchmarks. Select a file with --suite");
      path = join(dir, files[0]);
    }
    const { suite, manifest } = loadSuite(path);
    const execute =
      args.mode === "replay"
        ? replayExecutor(path, manifest)
        : liveExecutor(io.env ?? process.env, manifest);
    // The evaluator computes both Pareto frontiers and recommendations before hashing the report.
    const report = await runBenchmarkSuite({
      suite,
      execute,
      executionMode: args.mode === "live" ? "live" : "simulated",
    });
    return {
      code: 0,
      stdout: `${args.json ? JSON.stringify({ ...report, mode: args.mode }) : table(report)}\n`,
      stderr: "",
    };
  } catch (error) {
    return {
      code: 1,
      stdout: "",
      stderr: `factory bench: ${error instanceof Error ? error.message : "benchmark failed"}\n`,
    };
  }
}
