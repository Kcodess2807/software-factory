import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  bumpVersions,
  checkTopChangelogHeading,
  checkVersions,
  compareSemver,
  REPO_ROOT,
  SEMVER_RE,
} from "./version-sync.ts";

const TRACKED_FILES = [
  "packages/cli/package.json",
  "CHANGELOG.md",
  "README.md",
  "CONTRIBUTING.md",
  "docs/quickstart.md",
  "docs/release.md",
  "deploy/agentrail-get/README.md",
  "action/README.md",
  "action/examples/factory-gates.yml",
  "apps/web/index.html",
  "apps/web/src/hosted/landing.ts",
  "apps/web/test/hosted-landing.test.ts",
] as const;

const tempDirs: string[] = [];

function copyTrackedTree(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-version-sync-"));
  tempDirs.push(dir);
  for (const rel of TRACKED_FILES) {
    cpSync(join(REPO_ROOT, rel), join(dir, rel), { recursive: true });
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("release version sync", () => {
  it("passes on the current repository", () => {
    const result = checkVersions(REPO_ROOT);
    expect(result.mismatches).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("enforces supported release version validation and ordering", () => {
    expect(SEMVER_RE.test("0.5.0")).toBe(true);
    expect(SEMVER_RE.test("0.5.1-rc.1")).toBe(true);
    expect(SEMVER_RE.test("0.6.0-rc-a")).toBe(true);
    expect(SEMVER_RE.test("00.5.1")).toBe(false);
    expect(SEMVER_RE.test("0.5.1-01")).toBe(false);
    expect(SEMVER_RE.test("0.5.1-rc..1")).toBe(false);
    expect(SEMVER_RE.test("0.5.0oops")).toBe(false);
    expect(SEMVER_RE.test("1.0.0+build.1")).toBe(false);

    expect(compareSemver("0.5.1", "0.5.0")).toBe(1);
    expect(compareSemver("0.5.1", "0.5.1-rc.1")).toBe(1);
    expect(compareSemver("0.5.1-rc.1", "0.5.1-rc.2")).toBe(-1);
    expect(compareSemver("0.6.0-rc-a", "0.6.0-rc-b")).toBe(-1);
    expect(compareSemver("0.6.0-rc-b", "0.6.0-rc-a")).toBe(1);
    expect(compareSemver("1.0.0-9007199254740993", "1.0.0-9007199254740992")).toBe(1);
    expect(compareSemver("0.5.0", "0.5.0")).toBe(0);
  });

  it("requires the top CHANGELOG heading to match the current version and a valid date", () => {
    const valid = "# Changelog\n\n## 0.5.0 — 2026-12-24\n";
    expect(checkTopChangelogHeading(valid, "0.5.0").ok).toBe(true);

    // Historical heading below a newer heading must not satisfy the check.
    const historical = "# Changelog\n\n## 0.6.0 — 2026-12-30\n\n## 0.5.0 — 2026-12-24\n";
    expect(checkTopChangelogHeading(historical, "0.5.0").ok).toBe(false);

    // Invalid calendar date must fail.
    const badDate = "# Changelog\n\n## 0.5.0 — 2026-02-31\n";
    expect(checkTopChangelogHeading(badDate, "0.5.0").ok).toBe(false);
  });

  it("bumps every tracked file, supports prereleases, and is idempotent", () => {
    const dir = copyTrackedTree();
    const changes = bumpVersions("9.9.9-rc.1", { root: dir });
    expect(changes.length).toBe(TRACKED_FILES.length - 1);

    const beforeChangelog = checkVersions(dir);
    expect(beforeChangelog.ok).toBe(false);
    expect(beforeChangelog.mismatches.map((m) => m.file)).toEqual(["CHANGELOG.md"]);

    const changelogPath = join(dir, "CHANGELOG.md");
    const changelog = readFileSync(changelogPath, "utf8");
    const nextChangelog = `# Changelog\n\n## 9.9.9-rc.1 — 2026-12-26\n\n${changelog}`;
    writeFileSync(changelogPath, nextChangelog, "utf8");

    const afterChangelog = checkVersions(dir);
    expect(afterChangelog.mismatches).toEqual([]);
    expect(afterChangelog.ok).toBe(true);

    // Idempotent second run changes nothing.
    expect(bumpVersions("9.9.9-rc.1", { root: dir })).toEqual([]);

    // Transitioning from prerelease to stable succeeds.
    const stableChanges = bumpVersions("9.9.9", { root: dir });
    expect(stableChanges.length).toBe(TRACKED_FILES.length - 1);
    expect(readFileSync(join(dir, "action/README.md"), "utf8")).toContain(
      "uses: agentrail-co/software-factory/action@v9.9.9",
    );
  });

  it("refuses downgrades including hyphenated prereleases unless allowDowngrade is set", () => {
    const dir = copyTrackedTree();
    expect(() => bumpVersions("0.1.0", { root: dir })).toThrow(/Refusing to downgrade/);

    bumpVersions("0.6.0-rc-b", { root: dir });
    expect(() => bumpVersions("0.6.0-rc-a", { root: dir })).toThrow(/Refusing to downgrade/);
    expect(bumpVersions("0.1.0", { root: dir, allowDowngrade: true }).length).toBeGreaterThan(0);
  });

  it("rejects suffixed tokens, preserves unrelated prose versions, and handles CRLF pins", () => {
    const dir = copyTrackedTree();
    const actionReadme = join(dir, "action/README.md");
    const original = readFileSync(actionReadme, "utf8").replaceAll("\n", "\r\n");
    writeFileSync(actionReadme, `${original}\r\nRequires Node \`v24.0.0\`.\r\n`, "utf8");

    bumpVersions("9.9.9", { root: dir });
    const afterBump = readFileSync(actionReadme, "utf8");
    expect(afterBump).toContain("Requires Node `v24.0.0`.");
    expect(afterBump).toContain("uses: agentrail-co/software-factory/action@v9.9.9");

    // Corrupt FACTORY_PIN_VERSION with unsupported suffixes: checker must reject both.
    const pinReadme = join(dir, "deploy/agentrail-get/README.md");
    const pinBefore = readFileSync(pinReadme, "utf8");
    for (const bad of ["FACTORY_PIN_VERSION=v9.9.9_bad", "FACTORY_PIN_VERSION=v9.9.9+build.1"]) {
      writeFileSync(pinReadme, pinBefore.replace("FACTORY_PIN_VERSION=v9.9.9", bad), "utf8");
      const result = checkVersions(dir);
      expect(result.ok).toBe(false);
      const hasPinMismatch = result.mismatches.some(
        (m) => m.file === "deploy/agentrail-get/README.md",
      );
      expect(hasPinMismatch).toBe(true);
    }
  });

  it("performs no writes when pre-write validation fails or a tracked file is missing", () => {
    const dir = copyTrackedTree();
    const pkgBefore = readFileSync(join(dir, "packages/cli/package.json"), "utf8");
    const actionPath = join(dir, "action/README.md");
    const brokenAction = readFileSync(actionPath, "utf8").replace(
      /uses:\s*agentrail-co\/software-factory\/action@v[^\s]+/,
      "uses: agentrail-co/software-factory/action@main",
    );
    writeFileSync(actionPath, brokenAction, "utf8");

    expect(() => bumpVersions("9.9.9", { root: dir })).toThrow(/Pre-write validation failed/);
    expect(readFileSync(join(dir, "packages/cli/package.json"), "utf8")).toBe(pkgBefore);

    rmSync(actionPath);
    expect(() => bumpVersions("9.9.9", { root: dir })).toThrow();
    expect(readFileSync(join(dir, "packages/cli/package.json"), "utf8")).toBe(pkgBefore);
  });

  it("rolls back all files including a partially written file if a write fails mid-commit", () => {
    const dir = copyTrackedTree();
    const snapshots = new Map(
      TRACKED_FILES.map((rel) => [rel, readFileSync(join(dir, rel), "utf8")]),
    );
    let writeCount = 0;
    expect(() =>
      bumpVersions("9.9.9", {
        root: dir,
        writeFile: (path, content) => {
          writeCount += 1;
          if (writeCount === 3) {
            writeFileSync(path, content.slice(0, 8), "utf8");
            throw new Error("simulated disk full");
          }
          writeFileSync(path, content, "utf8");
        },
      }),
    ).toThrow(/simulated disk full/);

    for (const [rel, expected] of snapshots) {
      expect(readFileSync(join(dir, rel), "utf8")).toBe(expected);
    }
  });

  it("supports --dry-run without modifying any file", () => {
    const dir = copyTrackedTree();
    const snapshots = new Map(
      TRACKED_FILES.map((rel) => [rel, readFileSync(join(dir, rel), "utf8")]),
    );
    const changes = bumpVersions("8.8.8", { root: dir, dryRun: true });
    expect(changes.length).toBeGreaterThan(0);
    for (const [rel, expected] of snapshots) {
      expect(readFileSync(join(dir, rel), "utf8")).toBe(expected);
    }
  });
});
