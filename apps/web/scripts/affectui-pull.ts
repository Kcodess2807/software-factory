/**
 * Downloads the free (MIT) affectUI items listed in affectui.json into src/components/ui and
 * records them in affectui.lock.json. Paid registry items are refused: this repository is
 * Apache-2.0, and `bun run ui:check` fails if Pro code comes back.
 *
 *   bun run affectui:pull            # everything in affectui.json
 *   bun run affectui:pull agent-plan # one more free item (add it to affectui.json too)
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type Manifest = { registry: string; outDir: string; free: string[] };
type RegistryFile = { path: string; type?: string; target?: string; content: string };
type RegistryItem = {
  name: string;
  files: RegistryFile[];
  dependencies?: string[];
  registryDependencies?: string[];
};
type LockEntry = {
  tier: "free";
  files: { path: string; sha256: string }[];
  dependencies: string[];
  registryDependencies: string[];
};

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(await readFile(join(root, "affectui.json"), "utf8")) as Manifest;
const requested = process.argv.slice(2);

const queue = requested.length > 0 ? [...requested] : [...manifest.free];
const lock: Record<string, LockEntry> = {};
const npmDeps = new Set<string>();
const failures: string[] = [];

function slugOf(dep: string): string {
  // Registry dependencies may be names, "@affectui/name" or full URLs to <name>.json.
  const m = /([a-z0-9-]+)(?:\.json)?$/.exec(dep.replace(/\/$/, ""));
  return m?.[1] ?? dep;
}

/**
 * Fetches a free item. The registry answers 401 for Pro items (they need a paid key), which this
 * script never sends: a Pro item, even one pulled in as a dependency, is reported and skipped.
 */
async function fetchItem(slug: string): Promise<RegistryItem | undefined> {
  const url = manifest.registry.replace("{name}", slug);
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (res.ok) return (await res.json()) as RegistryItem;
  failures.push(
    res.status === 401
      ? `${slug}: paid registry item, not allowed in this repository; write our own instead`
      : `${slug}: HTTP ${res.status}`,
  );
  return undefined;
}

const seen = new Set<string>();
while (queue.length > 0) {
  const slug = queue.shift() as string;
  if (seen.has(slug)) continue;
  seen.add(slug);
  const item = await fetchItem(slug);
  if (!item) continue;
  const entry: LockEntry = {
    tier: "free",
    files: [],
    dependencies: item.dependencies ?? [],
    registryDependencies: (item.registryDependencies ?? []).map(slugOf),
  };
  for (const file of item.files) {
    const content = file.content;
    const rel = join(manifest.outDir, basename(file.target ?? file.path));
    await mkdir(join(root, dirname(rel)), { recursive: true });
    await writeFile(join(root, rel), content);
    entry.files.push({ path: rel, sha256: createHash("sha256").update(content).digest("hex") });
  }
  for (const dep of entry.dependencies) npmDeps.add(dep);
  for (const dep of entry.registryDependencies) if (!seen.has(dep)) queue.push(dep);
  lock[slug] = entry;
  console.log(
    `${entry.tier.padEnd(4)} ${slug} (${entry.files.length} file${entry.files.length === 1 ? "" : "s"})`,
  );
}

const lockPath = join(root, "affectui.lock.json");
const previous = await readFile(lockPath, "utf8").then(
  (s) => JSON.parse(s) as Record<string, LockEntry>,
  () => ({}) as Record<string, LockEntry>,
);
const merged = Object.fromEntries(
  Object.entries({ ...previous, ...lock }).sort(([a], [b]) => a.localeCompare(b)),
);
await writeFile(lockPath, `${JSON.stringify(merged, null, 2)}\n`);

if (npmDeps.size > 0)
  console.log(`\nnpm dependencies to install: ${[...npmDeps].sort().join(" ")}`);
if (failures.length > 0) {
  console.error(`\nFailed:\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
