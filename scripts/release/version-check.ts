import { checkVersions } from "./version-sync.ts";

const result = checkVersions();
if (result.ok) {
  console.log(`version-check: ok (all tracked release references match ${result.version})`);
  process.exit(0);
}

console.error(
  `version-check: FAILED — ${result.mismatches.length} reference(s) out of sync with packages/cli/package.json (${result.version}):`,
);
for (const m of result.mismatches) {
  console.error(`  - ${m.file} (${m.description}): found ${m.found}, expected ${m.expected}`);
}
console.error(
  `\nRun \`bun scripts/release/bump-version.ts ${result.version}\` to sync pinned references, and ensure CHANGELOG.md has a \`## ${result.version} — YYYY-MM-DD\` entry.`,
);
process.exit(1);
