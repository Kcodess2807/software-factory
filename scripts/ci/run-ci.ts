/**
 * `bun run ci`: runs the same checks as .github/workflows/ci.yml, in the same
 * order, on this machine. Every step runs even if an earlier one fails, so you
 * see everything CI would see. The exit code is 1 if any step failed.
 *
 * Hooks (store-postgres, factory-binary, factory-net, cel-wasm, sandbox-suite, gateway-stack) run only
 * when their code exists, as decided by scripts/ci/detect-hooks.sh. Each hook script also skips
 * itself locally when it lacks its tool or input.
 *
 * Node 24 is expected for the Vitest step. A warning prints otherwise.
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

type Step = {
  name: string;
  /** Command as argv. Runs with cwd at the repo root. */
  argv: string[];
  /** Hook key from detect-hooks.sh; the step runs only when it is "true". */
  hook?: string;
};

const STEPS: Step[] = [
  { name: "lint", argv: ["bun", "run", "lint"] },
  { name: "workspace-imports:check", argv: ["bun", "run", "workspace-imports:check"] },
  { name: "version:check", argv: ["bun", "run", "version:check"] },
  { name: "typecheck", argv: ["bun", "run", "typecheck"] },
  { name: "typecheck:ci", argv: ["bun", "run", "typecheck:ci"] },
  { name: "test shard coverage", argv: ["node", "scripts/ci/test-shards-check.ts"] },
  { name: "ui:check", argv: ["bun", "run", "ui:check"] },
  { name: "test (Node 24, Vitest)", argv: ["bun", "run", "test"] },
  { name: "test:bun (Bun runner)", argv: ["bun", "run", "test:bun"] },
  {
    name: "hook: store-postgres",
    argv: ["bash", "scripts/ci/store-postgres.sh"],
    hook: "store_postgres",
  },
  {
    name: "hook: factory-binary",
    argv: ["bash", "scripts/ci/factory-binary-smoke.sh"],
    hook: "factory_binary",
  },
  {
    name: "hook: factory-net",
    argv: ["bash", "scripts/ci/factory-net-test.sh"],
    hook: "factory_net",
  },
  {
    name: "hook: cel-wasm",
    argv: ["bash", "scripts/ci/cel-wasm-test.sh"],
    hook: "cel_wasm",
  },
  {
    name: "hook: sandbox-suite",
    argv: ["bash", "scripts/ci/sandbox-suite.sh"],
    hook: "sandbox_suite",
  },
  {
    name: "hook: gateway-stack",
    argv: ["bash", "scripts/ci/gateway-stack.sh"],
    hook: "gateway_stack",
  },
  { name: "web:build", argv: ["bun", "run", "web:build"] },
  {
    name: "release-build",
    argv: [
      "bash",
      "-c",
      "bun test scripts/release/packaging.test.ts && bun scripts/release/build.ts && FACTORY_SMOKE_SKIP_DOCKER=1 bun scripts/release/smoke.ts",
    ],
  },
  { name: "license:check", argv: ["bun", "run", "license:check"] },
  { name: "secrets:scan", argv: ["bun", "run", "secrets:scan"] },
  { name: "workflows:lint", argv: ["bash", "scripts/ci/workflows-lint.sh"] },
];

function readHooks(): Record<string, boolean> {
  const result = spawnSync("bash", ["scripts/ci/detect-hooks.sh"], { cwd: ROOT, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`detect-hooks.sh failed: ${result.stderr}`);
  }
  const hooks: Record<string, boolean> = {};
  for (const line of result.stdout.split("\n")) {
    const [key, value] = line.split("=");
    if (key && value) hooks[key] = value === "true";
  }
  return hooks;
}

function warnIfWrongNode(): void {
  // This script runs under Bun, whose process.versions.node is its compatibility level, not the
  // Node that Vitest will use. Ask the `node` on PATH instead.
  const result = spawnSync("node", ["--version"], { cwd: ROOT, encoding: "utf8" });
  const version = result.status === 0 ? result.stdout.trim().replace(/^v/, "") : "not found";
  if (Number(version.split(".")[0]) !== 24) {
    console.warn(
      `ci: the node on PATH is ${version}, CI uses Node 24. Run \`source ~/.nvm/nvm.sh && nvm use\` first.`,
    );
  }
}

function main(): void {
  warnIfWrongNode();
  const hooks = readHooks();
  const results: { name: string; status: "pass" | "fail" | "skip"; ms: number }[] = [];

  for (const step of STEPS) {
    if (step.hook !== undefined && hooks[step.hook] !== true) {
      console.log(`\n=== ${step.name}: skipped, its code does not exist yet ===`);
      results.push({ name: step.name, status: "skip", ms: 0 });
      continue;
    }
    console.log(`\n=== ${step.name}: ${step.argv.join(" ")} ===`);
    const started = Date.now();
    const [command, ...args] = step.argv;
    const run = spawnSync(command ?? "", args, { cwd: ROOT, stdio: "inherit" });
    const ms = Date.now() - started;
    const status = run.status === 0 ? "pass" : "fail";
    results.push({ name: step.name, status, ms });
  }

  console.log("\n=== ci summary ===");
  for (const result of results) {
    const seconds = (result.ms / 1000).toFixed(1);
    console.log(
      `${result.status.padEnd(5)} ${result.name}${result.status === "skip" ? "" : ` (${seconds}s)`}`,
    );
  }

  const failed = results.filter((result) => result.status === "fail");
  if (failed.length > 0) {
    console.error(`\nci: ${failed.length} step(s) failed`);
    process.exit(1);
  }
  console.log("\nci: all steps passed");
}

main();
