import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { checkFixtureCoverage } from "./sandbox-coverage.ts";
import { root, sandboxFiles, shardArgs } from "./test-shard.ts";

function read(file: string): string {
  return readFileSync(new URL(file, import.meta.url), "utf8");
}

function vitestFiles(filters: string[] = []): string[] {
  // A path after --json would be treated as the report's output filename.
  const args = ["list", ...filters, "--filesOnly", "--json"];
  const run = spawnSync("node", ["node_modules/vitest/vitest.mjs", ...args], {
    cwd: root,
    encoding: "utf8",
  });
  if (run.status !== 0) throw new Error(`Vitest discovery failed: ${run.stderr}`);
  const tests: { file: string }[] = JSON.parse(run.stdout);
  return tests.map(({ file }) => relative(root, file));
}

function bunFiles(filters: string[] = [], paths?: string[]): string[] {
  // The JUnit reporter includes files that produce no console output, even
  // when the name filter prevents every test body from running.
  const directory = mkdtempSync(join(tmpdir(), "sf-bun-discovery-"));
  try {
    const report = join(directory, "files.xml");
    const args = [
      ...(paths ? ["test", ...paths] : ["run", "test:bun"]),
      ...filters,
      "--test-name-pattern=(?!)",
      "--reporter=junit",
      `--reporter-outfile=${report}`,
    ];
    const run = spawnSync("bun", args, { cwd: root, encoding: "utf8" });
    const output = stripVTControlCharacters(`${run.stdout}\n${run.stderr}`);
    const noMatches = /^error: regex "\(\?!\)" matched 0 tests\. Searched ([\d,]+) files?\b/m;
    const ran = /^Ran .* across ([\d,]+) files?\b/m;
    const summary = run.status === 0 ? ran : noMatches;
    const count = Number(summary.exec(output)?.[1]?.replaceAll(",", ""));
    const failure = () =>
      new Error(`Bun discovery failed (${filters[0] ?? "unsharded"}): ${output}`);
    if ((run.status !== 0 && run.status !== 1) || !count) throw failure();

    // File-level suites use the path for both name and file. Nested suites
    // also carry a source line and may have arbitrary describe names.
    const fileSuite =
      /<testsuite name="((?:packages|apps|spikes|scripts\/ci|scripts\/release)\/[^"]+)" file="\1"(?! line=)/g;
    const entities: Record<string, string> = { amp: "&", apos: "'", gt: ">", lt: "<", quot: '"' };
    const files = Array.from(readFileSync(report, "utf8").matchAll(fileSuite), ([, file = ""]) =>
      file.replace(
        /&(amp|apos|gt|lt|quot);/g,
        (match, entity: string) => entities[entity] ?? match,
      ),
    );
    if (files.length !== count) throw failure();
    return files;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function checkSameFiles(label: string, expected: Set<string>, actual: Set<string>): void {
  const missing = [...expected].filter((file) => !actual.has(file));
  const extra = [...actual].filter((file) => !expected.has(file));
  const problems = [
    ...missing.map((file) => `${file}: missing`),
    ...extra.map((file) => `${file}: unexpected`),
  ];
  if (problems.length > 0) throw new Error(`${label}:\n${problems.join("\n")}`);
}

function checkShards(
  name: string,
  shards: string[],
  expected: Set<string>,
  discover: (shard: string) => string[],
): void {
  const assigned = new Map<string, number>();
  for (const shard of shards) {
    for (const file of discover(shard)) {
      assigned.set(file, (assigned.get(file) ?? 0) + 1);
    }
  }
  const problems: string[] = [];
  for (const file of expected) {
    const count = assigned.get(file) ?? 0;
    if (count !== 1) problems.push(`${file}: in ${count} shards, expected 1`);
  }
  for (const file of assigned.keys()) {
    if (!expected.has(file)) problems.push(`${file}: unexpected in shards`);
  }
  if (problems.length > 0) throw new Error(`${name} shard coverage:\n${problems.join("\n")}`);
  console.log(`${name}: ${expected.size} files across ${shards.length} shards, each assigned once`);
}

function checkSandbox(discovered: Set<string>, sandbox: Set<string>): void {
  if (sandbox.size !== sandboxFiles.length)
    throw new Error("Duplicate entry in sandbox-test-files.txt");
  if (sandbox.size === 0) throw new Error("No sandbox tests listed");
  for (const [runtime, runner] of [
    ["node", "Vitest"],
    ["bun", "Bun"],
  ] as const) {
    const launch = spawnSync("bash", ["packages/sandbox/fixtures/check.sh", "--report-only"], {
      env: { ...process.env, SF_SANDBOX_RUNNER: runtime },
      cwd: root,
      encoding: "utf8",
    });
    if (launch.status !== 0) throw new Error(`Sandbox invocation check failed: ${launch.stderr}`);
    const dispatch = launch.stdout.split("\n");
    if (
      dispatch.some(
        (line) =>
          line.startsWith("sandbox-test-file ") && !line.startsWith(`sandbox-test-file ${runner} `),
      )
    ) {
      throw new Error(`Sandbox ${runtime} job dispatched the other runtime`);
    }
    const prefix = `sandbox-test-file ${runner} ./`;
    const files = dispatch.filter((line) => line.startsWith(prefix));
    const selected = new Set(files.map((line) => line.slice(prefix.length)));
    if (selected.size !== files.length) throw new Error(`Duplicate sandbox ${runner} invocation`);
    checkSameFiles(`Sandbox ${runner} invocation`, sandbox, selected);
    if (
      !dispatch.includes(`sandbox-test-gates ${runner} SANDBOX_REFERENCE_TESTS=1 MCP_UP_SUITE=1`)
    ) {
      throw new Error(`Sandbox ${runner} invocation must enable the reference and MCP tests`);
    }
  }

  // The cross-uid checks require Linux and run after check.sh has built the image.
  const preview = "packages/sandbox/test/preview.test.ts";
  const wrapper = read("sandbox-suite.sh")
    .split("\n")
    .map((line) => line.trim());
  if (
    !wrapper.includes("bash packages/sandbox/fixtures/check.sh") ||
    !wrapper.includes(`bun run test ${preview}`) ||
    !wrapper.includes(`bun test ${preview}`)
  ) {
    throw new Error("Sandbox suite must run the fixture and the Linux preview on both runners");
  }

  const covered = new Set([...sandbox, preview]);
  for (const file of covered) {
    if (!discovered.has(file)) throw new Error(`Sandbox test not discoverable: ${file}`);
  }
  checkFixtureCoverage(discovered, covered);

  const paths = sandboxFiles.map((file) => `./${file}`);
  checkSameFiles("Sandbox Vitest selection", sandbox, new Set(vitestFiles(paths)));
  checkSameFiles("Sandbox Bun selection", sandbox, new Set(bunFiles([], paths)));
  console.log(`Sandbox: ${sandbox.size} manifest files on both runners, plus the Linux preview`);
}

const matrix: { node: string[]; bun: string[] } = JSON.parse(read("test-shards.json"));
const all = new Set(vitestFiles());
checkSameFiles("Bun discovery compared with Vitest", all, new Set(bunFiles()));

const sandbox = new Set(sandboxFiles);
checkSandbox(all, sandbox);
const regular = new Set([...all].filter((file) => !sandbox.has(file)));
checkShards("Vitest", matrix.node, regular, (shard) => vitestFiles(shardArgs("node", shard)));
checkShards("Bun", matrix.bun, regular, (shard) => bunFiles(shardArgs("bun", shard)));
