/**
 * Dependency license check for an open-source release.
 *
 * Reads the license field of every package installed under node_modules (after
 * `bun install`) and checks it against ALLOWED. Anything else fails:
 *   - "incompatible": copyleft or non-open licenses (GPL, AGPL, SSPL, BUSL, ...)
 *   - "review":       open-source-looking but not on the allow list
 *   - "unknown":      no license field at all
 * A failing package is fixed by replacing it, or by a reviewed entry in EXCEPTIONS
 * with the reason written down.
 *
 * Vendored code is not in node_modules. The free (MIT) affectUI components in
 * apps/web/src/components/ui/ are recorded in THIRD_PARTY.md instead, and this
 * script checks that the record and its MIT notice exist. Paid affectUI Pro
 * items are not allowed at all: the repository ships under Apache-2.0 only.
 *
 * Only node:* built-ins, so it runs under Bun and under Node 24.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Licenses that fit an open-source release. Each one permits redistribution with its notice. */
const ALLOWED = new Set([
  "0BSD",
  "Apache-2.0",
  "BlueOak-1.0.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "CC0-1.0",
  "ISC",
  "MIT",
  "MIT-0",
  "Python-2.0",
  // File-level copyleft. We use it unmodified (lightningcss, pulled in by Vite), so it needs no reciprocal release.
  "MPL-2.0",
  "Unlicense",
]);

/** Licenses that block an open-source release outright. */
const INCOMPATIBLE =
  /^(A?GPL|LGPL|SSPL|BUSL|CC-BY-NC|CC-BY-SA|Commercial|PROPRIETARY|UNLICEN[CS]ED)/i;

/** Sentry's upload tools. Bun installs only the platform package that matches the machine. */
const SENTRY_UPLOAD_TOOLS = [
  ...["2.58.6", "3.8.2"].flatMap((version) =>
    [
      "",
      "-darwin",
      "-linux-arm",
      "-linux-arm64",
      "-linux-i686",
      "-linux-x64",
      "-win32-arm64",
      "-win32-i686",
      "-win32-x64",
    ].map((platform) => [`@sentry/cli${platform}@${version}`, "FSL-1.1-MIT"]),
  ),
  ["sentry@0.50.0", "FSL-1.1-Apache-2.0"],
  ["sentry@4.9.0", "FSL-1.1-Apache-2.0"],
];

/**
 * Reviewed exceptions, keyed by "name@version". Each entry needs a reason.
 * Example: "some-package@1.2.3": { license: "LGPL-2.1", reason: "dynamically linked, reviewed 2026-12-01" }
 */
const EXCEPTIONS: Record<string, { license: string; reason: string }> = {
  "caniuse-lite@1.0.30001830": {
    license: "CC-BY-4.0",
    reason:
      "build-time browser/platform data table pulled in by Expo/Metro browserslist; not shipped in runtime binaries, reviewed 2026-12-04",
  },
  // AgentRail's brand typefaces, bundled unmodified into apps/web. The SIL OFL permits bundling
  // fonts with any software; the copyright and license travel in each font file's metadata.
  "@fontsource/chakra-petch@5.3.1": {
    license: "OFL-1.1",
    reason: "brand font bundled unmodified in apps/web, reviewed 2026-12-08",
  },
  "@fontsource-variable/outfit@5.3.1": {
    license: "OFL-1.1",
    reason: "brand font bundled unmodified in apps/web, reviewed 2026-12-08",
  },
  "@fontsource-variable/jetbrains-mono@5.3.1": {
    license: "OFL-1.1",
    reason: "brand font bundled unmodified in apps/web, reviewed 2026-12-08",
  },
  ...Object.fromEntries(
    SENTRY_UPLOAD_TOOLS.map(([id, license]) => [
      id,
      {
        license,
        reason:
          "source-available (it bars competing products); build-time source map upload only, never shipped or redistributed, reviewed 2026-12-27",
      },
    ]),
  ),
};

/** Packages in this workspace are ours: Apache-2.0, the repo's license (LICENSE). */
const OWN_SCOPES = ["@agentrail/"];

type Finding = { pkg: string; license: string; verdict: "incompatible" | "review" | "unknown" };

type Json = { name?: string; version?: string; license?: unknown; licenses?: unknown };

/** Evaluates an SPDX expression: `A OR B` passes if any side passes, `A AND B` if both do. */
export function evaluate(expression: string, allowed: ReadonlySet<string> = ALLOWED): boolean {
  const tokens = expression.match(/\(|\)|[^\s()]+/g) ?? [];
  let pos = 0;

  const parseOr = (): boolean => {
    let result = parseAnd();
    while (tokens[pos] === "OR") {
      pos++;
      result = parseAnd() || result;
    }
    return result;
  };
  const parseAnd = (): boolean => {
    let result = parseAtom();
    while (tokens[pos] === "AND") {
      pos++;
      result = parseAtom() && result;
    }
    return result;
  };
  const parseAtom = (): boolean => {
    const token = tokens[pos++];
    if (token === "(") {
      const inner = parseOr();
      if (tokens[pos] === ")") pos++;
      return inner;
    }
    if (token === undefined) return false;
    // `X WITH exception` counts as X.
    if (tokens[pos] === "WITH") pos += 2;
    return allowed.has(token);
  };

  return tokens.length > 0 && parseOr();
}

function licenseOf(manifest: Json): string | undefined {
  if (typeof manifest.license === "string" && manifest.license.trim() !== "") {
    return manifest.license.trim();
  }
  if (typeof manifest.license === "object" && manifest.license !== null) {
    const type = (manifest.license as { type?: unknown }).type;
    if (typeof type === "string") return type;
  }
  if (Array.isArray(manifest.licenses)) {
    const types = manifest.licenses
      .map((entry) =>
        typeof entry === "object" && entry !== null
          ? (entry as { type?: unknown }).type
          : undefined,
      )
      .filter((type): type is string => typeof type === "string");
    if (types.length > 0) return types.map((type) => `(${type})`).join(" OR ");
  }
  return undefined;
}

/** Walks node_modules, including nested copies, and collects every package manifest. */
export function collectPackages(nodeModules: string): { id: string; manifest: Json }[] {
  const found: { id: string; manifest: Json }[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".")) continue;
      const names = entry.name.startsWith("@")
        ? readdirSync(join(dir, entry.name)).map((child) => `${entry.name}/${child}`)
        : [entry.name];
      for (const name of names) {
        const pkgDir = join(dir, name);
        const manifestPath = join(pkgDir, "package.json");
        if (existsSync(manifestPath)) {
          const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Json;
          found.push({ id: `${manifest.name ?? name}@${manifest.version ?? "?"}`, manifest });
        }
        const nested = join(pkgDir, "node_modules");
        if (existsSync(nested)) visit(nested);
      }
    }
  };
  visit(nodeModules);
  return found;
}

export function checkPackages(packages: { id: string; manifest: Json }[]): Finding[] {
  const findings: Finding[] = [];
  for (const { id, manifest } of packages) {
    const name = manifest.name ?? id;
    if (OWN_SCOPES.some((scope) => name.startsWith(scope))) continue;
    if (EXCEPTIONS[id] !== undefined) continue;

    const license = licenseOf(manifest);
    if (license === undefined) {
      findings.push({ pkg: id, license: "(none)", verdict: "unknown" });
    } else if (!evaluate(license)) {
      const verdict = INCOMPATIBLE.test(license) ? "incompatible" : "review";
      findings.push({ pkg: id, license, verdict });
    }
  }
  return findings;
}

function vendoredRecordProblems(): string[] {
  const vendoredDir = "apps/web/src/components/ui";
  if (!existsSync(join(ROOT, vendoredDir))) return [];
  const thirdParty = readFileSync(join(ROOT, "THIRD_PARTY.md"), "utf8");
  const registry = JSON.parse(
    readFileSync(join(ROOT, "apps/web/affectui.lock.json"), "utf8"),
  ) as Record<string, { tier: string }>;
  const count = (tier: string) =>
    Object.values(registry).filter((item) => item.tier === tier).length;
  const notFree = Object.values(registry).length - count("free");
  return [
    ...(notFree > 0
      ? [
          `apps/web/affectui.lock.json records ${notFree} non-free affectUI item(s); only MIT items are allowed`,
        ]
      : []),
    ...[
      `${vendoredDir}/`,
      `affectUI free items (${count("free")} components)`,
      "Copyright (c) affectUI (https://www.affectui.com)",
      "Permission is hereby granted",
      "Copyright (c) 2020, Juan Font",
      "Copyright (c) 2020 Tailscale Inc & contributors",
    ]
      .filter((text) => !thirdParty.includes(text))
      .map((text) => `missing from THIRD_PARTY.md: ${text}`),
  ];
}

function main(): void {
  const nodeModules = join(ROOT, "node_modules");
  if (!existsSync(nodeModules)) {
    console.error("license-check: node_modules is missing. Run `bun install` first.");
    process.exit(1);
  }

  const packages = collectPackages(nodeModules);
  const findings = checkPackages(packages);
  const problems = vendoredRecordProblems();

  for (const finding of findings) {
    console.error(
      `license-check: ${finding.verdict.toUpperCase()}  ${finding.pkg}  (${finding.license})`,
    );
  }
  for (const problem of problems) console.error(`license-check: ${problem}`);

  if (findings.length > 0 || problems.length > 0) {
    console.error(
      `license-check: ${findings.length} package(s) need a decision. Replace them, or add a reviewed entry to EXCEPTIONS in scripts/ci/license-check.ts.`,
    );
    process.exit(1);
  }
  console.log(`license-check: ${packages.length} installed packages use allowed licenses`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
