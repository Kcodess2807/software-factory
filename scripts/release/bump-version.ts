import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { bumpVersions, checkVersions, REPO_ROOT, SEMVER_RE } from "./version-sync.ts";

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    "dry-run": { type: "boolean", default: false },
    "allow-downgrade": { type: "boolean", default: false },
  },
  allowPositionals: true,
});

const rawVersion = positionals[0]?.replace(/^v/, "");
if (!rawVersion || !SEMVER_RE.test(rawVersion)) {
  console.error(
    "Usage: bun scripts/release/bump-version.ts <version> [--dry-run] [--allow-downgrade]",
  );
  console.error("Example: bun scripts/release/bump-version.ts 0.5.1");
  process.exit(2);
}

const dryRun = Boolean(values["dry-run"]);
const allowDowngrade = Boolean(values["allow-downgrade"]);
// Verify CHANGELOG.md is readable before modifying any files (the new heading is added after bump).
readFileSync(join(REPO_ROOT, "CHANGELOG.md"), "utf8");
const changes = bumpVersions(rawVersion, { dryRun, allowDowngrade });

if (changes.length === 0) {
  console.log(`bump-version: all tracked files already at ${rawVersion}`);
} else {
  const prefix = dryRun ? "[dry-run] would update" : "updated";
  for (const change of changes) {
    console.log(`${prefix} ${change.file} (${change.replacements} replacement(s))`);
  }
}

if (!dryRun) {
  const check = checkVersions();
  const unexpected = check.mismatches.filter((m) => m.file !== "CHANGELOG.md");
  const changelogPending = check.mismatches.filter((m) => m.file === "CHANGELOG.md");

  if (unexpected.length > 0) {
    console.error("\nbump-version: FAILED — unexpected mismatches remain:");
    for (const m of unexpected) {
      console.error(`  - ${m.file} (${m.description}): found ${m.found}, expected ${m.expected}`);
    }
    process.exit(1);
  }

  if (changelogPending.length > 0 || changes.some((c) => c.file === "packages/cli/package.json")) {
    console.log("\nNext steps:");
    for (const m of changelogPending) {
      console.log(`  - Add \`## ${m.expected}\` at the top of ${m.file}`);
    }
    if (changes.some((c) => c.file === "packages/cli/package.json")) {
      console.log("  - Run `bun install` to regenerate bun.lock if workspace version changed");
    }
  }
}
