/** Keep the vendored UI inventory separate from original components in components/factory. */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ui = "src/components/ui/";
const forbidden =
  /affectui[\s_-]*pro\b|pro\.affectui\.com\b|affectui\.com\/+(?:components\/+)?(?:license|pro)|affectui\x5ftoken/i;
const registry = /(?:affectui\.com\/+r\/+|@affectui\/)([^\s?#"'`<>()[\],;]*)/gi;

// A manifest or lock change alone cannot authorize another registry item.
const approved = new Set([
  "badge",
  "button",
  "card",
  "change-summary",
  "checkbox",
  "code-block",
  "dialog",
  "empty-state",
  "icon-button",
  "kbd",
  "resizable",
  "segmented-control",
  "select",
  "skeleton",
  "spinner",
  "switch",
  "tag-input",
  "text-area",
  "text-field",
  "toggle-group",
  "tooltip",
  "tree-view",
]);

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

type LockEntry = { tier: string; files: { path: string; sha256: string }[] };
type Manifest = { free: string[]; pro?: string[] };

const lock = JSON.parse(await readFile(join(root, "affectui.lock.json"), "utf8")) as Record<
  string,
  LockEntry
>;
const manifest = JSON.parse(await readFile(join(root, "affectui.json"), "utf8")) as Manifest;
const problems: string[] = [];
const free = new Set(manifest.free);
const expectedHashes = new Map<string, string>();

if (manifest.pro?.length) problems.push("affectui.json: only free items are permitted");
for (const slug of free) {
  if (!approved.has(slug)) problems.push(`affectui.json: unapproved item ${slug}`);
  if (!Object.hasOwn(lock, slug)) problems.push(`affectui.json: missing lock entry for ${slug}`);
}
for (const [slug, entry] of Object.entries(lock)) {
  const path = `${ui}${slug}.tsx`;
  if (entry.tier !== "free" || !free.has(slug) || !approved.has(slug)) {
    problems.push(`affectui.lock.json: unexpected item ${slug}`);
  } else if (entry.files.length !== 1 || entry.files[0].path !== path) {
    problems.push(`affectui.lock.json: ${slug} must own exactly ${path}`);
  } else {
    expectedHashes.set(path, entry.files[0].sha256);
  }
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
  const bytes = await readFile(path);
  if (expectedHashes.has(name)) {
    if (createHash("sha256").update(bytes).digest("hex") !== expectedHashes.get(name))
      problems.push(`${name}: content does not match locked sha256`);
    expectedHashes.delete(name);
  } else if (name.startsWith(ui) && !legacy.has(name.slice(ui.length))) {
    problems.push(
      `${name}: undeclared UI file. Put original components in src/components/factory/`,
    );
  }
  scanned++;
  const content = bytes
    .toString("utf8")
    .replace(/%([a-f0-9]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
  if (forbidden.test(content)) problems.push(`${name}: restricted registry reference`);
  for (const [, item] of content.matchAll(registry)) {
    if (name === "affectui.json" && item === "{name}.json") continue;
    const slug = item.replace(/\/$/, "").replace(/\.json$/, "");
    if (!free.has(slug)) problems.push(`${name}: registry item outside the free inventory`);
  }
}
for (const path of expectedHashes.keys()) problems.push(`affectui.lock.json: missing ${path}`);

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`affectUI: ${free.size} free (MIT) items recorded, ${scanned} files scanned`);
