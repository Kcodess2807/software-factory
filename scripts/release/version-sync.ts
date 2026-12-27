import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dirname, "../..");

/**
 * Supported release version format (SemVer 2.0.0 core + optional prerelease; build metadata is
 * excluded to match tag and archive naming in scripts/release/layout.ts).
 */
const RELEASE_VERSION_BODY =
  "(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)(?:-(?:(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)(?:\\.(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*))*))?";

export const SEMVER_RE = new RegExp(`^${RELEASE_VERSION_BODY}$`);

export interface VersionMismatch {
  file: string;
  description: string;
  found: string;
  expected: string;
}

export interface VersionCheckResult {
  ok: boolean;
  version: string;
  mismatches: VersionMismatch[];
}

export interface BumpChange {
  file: string;
  replacements: number;
}

export interface BumpOptions {
  root?: string;
  dryRun?: boolean;
  allowDowngrade?: boolean;
  /** Optional write hook for testing rollback on I/O failure. */
  writeFile?: (path: string, content: string) => void;
}

interface VersionRule {
  file: string;
  description: string;
  /** Regex with capture group 1 (or 2 when prefixed) matching the version string (no leading `v`). */
  pattern: RegExp;
  /** Replace one match with the target version (without leading `v`). */
  replace: (match: string, captured: string, nextVersion: string) => string;
  /** Minimum expected matches in the file (default 1). */
  minMatches?: number;
}

const V = `(${RELEASE_VERSION_BODY})`;
/** Token boundary after a version so suffixes like `0.5.0oops`, `0.5.0_bad`, or `+build.1` fail. */
const END = "(?![0-9A-Za-z._+-])";

function replaceCaptured(match: string, captured: string, nextVersion: string): string {
  const index = match.lastIndexOf(captured);
  if (index === -1) return match;
  return `${match.slice(0, index)}${nextVersion}${match.slice(index + captured.length)}`;
}

/**
 * Source-coupled release version references checked against `packages/cli/package.json`.
 * Independently published distribution channels (npm, macOS .dmg, GHCR runner images, and
 * post-release GitLab SHA-256 pairs) are intentionally excluded so pre-release PRs never
 * advertise unpublished artifacts.
 */
const VERSION_RULES: readonly VersionRule[] = [
  {
    file: "README.md",
    description: "Project Status CLI version",
    pattern: new RegExp(`\\(version \`${V}\`\\)`, "g"),
    replace: replaceCaptured,
  },
  {
    file: "CONTRIBUTING.md",
    description: "current pre-1.0 version",
    pattern: new RegExp(`\\(current version \`${V}\`\\)`, "g"),
    replace: replaceCaptured,
  },
  {
    file: "docs/quickstart.md",
    description: "release archive name version",
    pattern: new RegExp(`factory-${V}-darwin-arm64`, "g"),
    replace: replaceCaptured,
  },
  {
    file: "docs/quickstart.md",
    description: "CLI --version output example",
    pattern: new RegExp(`prints \`${V}\``, "g"),
    replace: replaceCaptured,
  },
  {
    file: "docs/quickstart.md",
    description: "checkout version note",
    pattern: new RegExp(`\\(\`${V}\` for this release\\)`, "g"),
    replace: replaceCaptured,
  },
  {
    file: "docs/release.md",
    description: "archive verification examples",
    pattern: new RegExp(`factory-${V}-(?:darwin-arm64|windows-x64|linux-x64)`, "g"),
    replace: replaceCaptured,
    minMatches: 4,
  },
  {
    file: "deploy/agentrail-get/README.md",
    description: "FACTORY_PIN_VERSION example",
    pattern: new RegExp(`FACTORY_PIN_VERSION=v${V}${END}`, "g"),
    replace: replaceCaptured,
  },
  {
    file: "action/README.md",
    description: "GitHub Action workflow uses pin",
    pattern: new RegExp(
      `^([ \\t]*uses:[ \\t]*agentrail-co/software-factory/action@v)${V}[ \\t]*\\r?$`,
      "gm",
    ),
    replace: (match, captured, nextVersion) => replaceCaptured(match, captured, nextVersion),
  },
  {
    file: "action/README.md",
    description: "GitHub Action release references",
    pattern: new RegExp(
      `(?:pinned to the \`v|SHA of the \`v|software-factory/action@<commit-sha> # v|software-factory/releases/tag/v)${V}${END}`,
      "g",
    ),
    replace: replaceCaptured,
    minMatches: 4,
  },
  {
    file: "action/examples/factory-gates.yml",
    description: "GitHub Action example workflow uses pin",
    pattern: new RegExp(
      `^([ \\t]*uses:[ \\t]*agentrail-co/software-factory/action@v)${V}[ \\t]*\\r?$`,
      "gm",
    ),
    replace: (match, captured, nextVersion) => replaceCaptured(match, captured, nextVersion),
  },
  {
    file: "action/examples/factory-gates.yml",
    description: "GitHub Action example release references",
    pattern: new RegExp(
      `(?:pinned to the v|SHA of the v|software-factory/action@<commit-sha> # v|software-factory/releases/tag/v)${V}${END}`,
      "g",
    ),
    replace: replaceCaptured,
    minMatches: 4,
  },
  {
    file: "apps/web/index.html",
    description: "hosted landing Action tag",
    pattern: new RegExp(`uses: agentrail-co/software-factory/action@v${V}(?=<)`, "g"),
    replace: replaceCaptured,
  },
  {
    file: "apps/web/src/hosted/landing.ts",
    description: "hosted landing Action tag",
    pattern: new RegExp(`uses: agentrail-co/software-factory/action@v${V}(?=")`, "g"),
    replace: replaceCaptured,
  },
  {
    file: "apps/web/test/hosted-landing.test.ts",
    description: "hosted landing Action test assertion",
    pattern: new RegExp(`uses: agentrail-co/software-factory/action@v${V}(?=<)`, "g"),
    replace: replaceCaptured,
  },
];

function extractCapturedVersion(match: RegExpExecArray | RegExpMatchArray): string {
  if (match.length >= 3 && match[2] !== undefined) return match[2];
  return match[1] ?? "";
}

function splitVersion(v: string): { core: string; prerelease: string | undefined } {
  const dash = v.indexOf("-");
  if (dash === -1) return { core: v, prerelease: undefined };
  return { core: v.slice(0, dash), prerelease: v.slice(dash + 1) };
}

export function compareSemver(a: string, b: string): number {
  if (!SEMVER_RE.test(a) || !SEMVER_RE.test(b)) {
    throw new Error(`Invalid SemVer comparison: ${a} vs ${b}`);
  }
  const parsedA = splitVersion(a);
  const parsedB = splitVersion(b);
  const aNums = parsedA.core.split(".").map((n) => BigInt(n));
  const bNums = parsedB.core.split(".").map((n) => BigInt(n));
  for (let i = 0; i < 3; i++) {
    const av = aNums[i] ?? 0n;
    const bv = bNums[i] ?? 0n;
    if (av !== bv) return av > bv ? 1 : -1;
  }
  if (parsedA.prerelease === undefined && parsedB.prerelease === undefined) return 0;
  if (parsedA.prerelease === undefined) return 1;
  if (parsedB.prerelease === undefined) return -1;
  const aParts = parsedA.prerelease.split(".");
  const bParts = parsedB.prerelease.split(".");
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const ap = aParts[i];
    const bp = bParts[i];
    if (ap === undefined) return -1;
    if (bp === undefined) return 1;
    if (ap === bp) continue;
    const aIsNum = /^\d+$/.test(ap);
    const bIsNum = /^\d+$/.test(bp);
    if (aIsNum && bIsNum) return BigInt(ap) > BigInt(bp) ? 1 : -1;
    if (aIsNum) return -1;
    if (bIsNum) return 1;
    return ap > bp ? 1 : -1;
  }
  return 0;
}

function isValidIsoDate(dateStr: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

export function readCliVersion(root: string = REPO_ROOT): string {
  const pkgPath = join(root, "packages/cli/package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
  if (typeof pkg.version !== "string" || !SEMVER_RE.test(pkg.version)) {
    throw new Error(`Invalid version in packages/cli/package.json: ${String(pkg.version)}`);
  }
  return pkg.version;
}

export function checkTopChangelogHeading(
  changelog: string,
  targetVersion: string,
): { ok: boolean; found: string } {
  const firstHeadingLine = changelog
    .split(/\r?\n/)
    .find((line) => line.startsWith("## "))
    ?.slice(3)
    .trim();
  if (!firstHeadingLine) return { ok: false, found: "<none>" };
  const escaped = targetVersion.replaceAll(".", "\\.");
  const match = new RegExp(`^${escaped} [—-] (\\d{4}-\\d{2}-\\d{2})$`).exec(firstHeadingLine);
  if (!match || !isValidIsoDate(match[1] ?? "")) {
    return { ok: false, found: firstHeadingLine };
  }
  return { ok: true, found: firstHeadingLine };
}

function checkRuleMatches(rule: VersionRule, content: string, expected: string): VersionMismatch[] {
  const regex = new RegExp(rule.pattern.source, rule.pattern.flags);
  const matches = [...content.matchAll(regex)];
  const min = rule.minMatches ?? 1;

  if (matches.length < min) {
    return [
      {
        file: rule.file,
        description: rule.description,
        found: `<missing: found ${matches.length}, expected at least ${min} match(es)>`,
        expected,
      },
    ];
  }

  const out: VersionMismatch[] = [];
  for (const match of matches) {
    const captured = extractCapturedVersion(match);
    if (captured !== expected) {
      out.push({
        file: rule.file,
        description: rule.description,
        found: captured,
        expected,
      });
    }
  }
  return out;
}

export function checkVersions(root: string = REPO_ROOT): VersionCheckResult {
  const expected = readCliVersion(root);
  const mismatches: VersionMismatch[] = [];

  const changelogPath = join(root, "CHANGELOG.md");
  const changelog = readFileSync(changelogPath, "utf8");
  const heading = checkTopChangelogHeading(changelog, expected);
  if (!heading.ok) {
    mismatches.push({
      file: "CHANGELOG.md",
      description: "top-level release heading",
      found: heading.found,
      expected: `${expected} — YYYY-MM-DD`,
    });
  }

  for (const rule of VERSION_RULES) {
    const content = readFileSync(join(root, rule.file), "utf8");
    mismatches.push(...checkRuleMatches(rule, content, expected));
  }

  return { ok: mismatches.length === 0, version: expected, mismatches };
}

export function bumpVersions(nextVersion: string, options: BumpOptions = {}): BumpChange[] {
  if (!SEMVER_RE.test(nextVersion)) {
    throw new Error(`Invalid SemVer version: ${nextVersion}`);
  }
  const root = options.root ?? REPO_ROOT;
  const dryRun = options.dryRun ?? false;
  const writer = options.writeFile ?? ((p: string, c: string) => writeFileSync(p, c, "utf8"));
  const currentVersion = readCliVersion(root);
  if (!options.allowDowngrade && compareSemver(nextVersion, currentVersion) < 0) {
    throw new Error(
      `Refusing to downgrade from ${currentVersion} to ${nextVersion}. Pass --allow-downgrade to override.`,
    );
  }

  const pendingWrites: { path: string; original: string; content: string }[] = [];
  const changes: BumpChange[] = [];

  // 1. Stage packages/cli/package.json update
  const cliPkgRel = "packages/cli/package.json";
  const cliPkgPath = join(root, cliPkgRel);
  const cliPkgRaw = readFileSync(cliPkgPath, "utf8");
  const cliPkgUpdated = cliPkgRaw.replace(/("version"\s*:\s*")([^"]+)(")/, `$1${nextVersion}$3`);
  if (cliPkgUpdated !== cliPkgRaw) {
    pendingWrites.push({ path: cliPkgPath, original: cliPkgRaw, content: cliPkgUpdated });
    changes.push({ file: cliPkgRel, replacements: 1 });
  }

  // 2. Read, stage, and validate every tracked file in memory BEFORE writing anything
  const rulesByFile = new Map<string, VersionRule[]>();
  for (const rule of VERSION_RULES) {
    const list = rulesByFile.get(rule.file) ?? [];
    list.push(rule);
    rulesByFile.set(rule.file, list);
  }

  const validationErrors: VersionMismatch[] = [];
  for (const [rel, rules] of rulesByFile) {
    const fullPath = join(root, rel);
    const original = readFileSync(fullPath, "utf8");
    let updated = original;
    let count = 0;

    for (const rule of rules) {
      const regex = new RegExp(rule.pattern.source, rule.pattern.flags);
      updated = updated.replace(regex, (...args: unknown[]) => {
        const match = String(args[0] ?? "");
        const g1 = typeof args[1] === "string" ? args[1] : "";
        const g2 = typeof args[2] === "string" ? args[2] : undefined;
        const captured = g2 !== undefined && SEMVER_RE.test(g2) ? g2 : g1;
        if (captured === nextVersion) return match;
        count += 1;
        return rule.replace(match, captured, nextVersion);
      });
    }

    for (const rule of rules) {
      validationErrors.push(...checkRuleMatches(rule, updated, nextVersion));
    }

    if (count > 0) {
      pendingWrites.push({ path: fullPath, original, content: updated });
      changes.push({ file: rel, replacements: count });
    }
  }

  if (validationErrors.length > 0) {
    const summary = validationErrors
      .map((m) => `${m.file} (${m.description}): found ${m.found}, expected ${m.expected}`)
      .join("; ");
    throw new Error(`Pre-write validation failed (no files modified): ${summary}`);
  }

  // 3. Commit writes with rollback to original contents (including partial writes) on I/O failure
  if (!dryRun) {
    const written: { path: string; original: string }[] = [];
    try {
      for (const write of pendingWrites) {
        written.push({ path: write.path, original: write.original });
        writer(write.path, write.content);
      }
    } catch (err) {
      for (const prev of written.reverse()) {
        try {
          writeFileSync(prev.path, prev.original, "utf8");
        } catch {
          // Continue restoring remaining files even if one restore fails.
        }
      }
      throw err;
    }
  }

  return changes;
}
