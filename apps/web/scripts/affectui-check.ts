/** Keep the vendored UI inventory separate from original components in components/factory. */
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ui = "src/components/ui/";
const forbidden = /affectui\s+pro\b|affectui\.com\/(?:license|pro)|affectui\x5ftoken/i;
const registry = /affectui\.com\/r\/([^\s?#"'`<>()[\],;]+)/gi;

// Frozen at the pre-existing paths. New original components belong in components/factory.
const legacy = new Set([
  "agent-ledger.tsx",
  "agent-trail.tsx",
  "command-menu.tsx",
  "cost-waterfall.tsx",
  "data-table.tsx",
  "diff-timeline.tsx",
  "fan-out-grid.tsx",
  "parallel-attempts.tsx",
  "review-center.tsx",
  "running-now.tsx",
  "stat-card.tsx",
  "toaster.tsx",
  "trace-waterfall.tsx",
  "trend-chart.tsx",
]);

type LockEntry = { tier: string; files: { path: string }[] };
type Manifest = { free: string[]; pro?: string[] };

const lock = JSON.parse(await readFile(join(root, "affectui.lock.json"), "utf8")) as Record<
  string,
  LockEntry
>;
const manifest = JSON.parse(await readFile(join(root, "affectui.json"), "utf8")) as Manifest;
const problems: string[] = [];
const free = new Set(manifest.free);
const missing = new Set<string>();

if (manifest.pro?.length) problems.push("affectui.json: only free items are permitted");
for (const slug of free) {
  if (!Object.hasOwn(lock, slug)) problems.push(`affectui.json: missing lock entry for ${slug}`);
}
for (const [slug, entry] of Object.entries(lock)) {
  if (entry.tier !== "free" || !free.has(slug) || !entry.files.length) {
    problems.push(`affectui.lock.json: expected a declared free item with files for ${slug}`);
    continue;
  }
  for (const file of entry.files) missing.add(file.path);
}

async function* walk(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (dir === root && entry.name === "node_modules") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile()) yield path;
    else problems.push(`${relative(root, path)}: expected a regular file`);
  }
}

let scanned = 0;
for await (const path of walk(root)) {
  const name = relative(root, path).split(sep).join("/");
  if (!missing.delete(name) && name.startsWith(ui) && !legacy.has(name.slice(ui.length))) {
    problems.push(
      `${name}: undeclared UI file. Put original components in src/components/factory/`,
    );
  }
  scanned++;
  const content = await readFile(path, "utf8");
  if (forbidden.test(content)) problems.push(`${name}: restricted registry reference`);
  for (const [, item] of content.matchAll(registry)) {
    if (name === "affectui.json" && item === "{name}.json") continue;
    const slug = item.replace(/\/$/, "").replace(/\.json$/, "");
    if (!free.has(slug)) problems.push(`${name}: registry item outside the free inventory`);
  }
}
for (const path of missing) problems.push(`affectui.lock.json: missing ${path}`);

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`affectUI: ${free.size} free (MIT) items recorded, ${scanned} files scanned`);
