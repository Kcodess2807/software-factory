import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SimulationError } from "./client.ts";
import { type LaunchRecord, launchRecord } from "./schemas.ts";

// The pass log reconstructs the key. Save the exact request before POST so recovery
// never needs to pick a new model, re-create a scenario, or pass a quota preflight.
export async function readLaunch(dir: string, key: string): Promise<LaunchRecord | undefined> {
  try {
    const data: unknown = JSON.parse(await readFile(join(dir, `${key}.json`), "utf8"));
    // Only restore persisted fields. Retry state such as pendingId is process-local.
    if (launchRecord(data) && data.key === key)
      return { key, passId: data.passId, target: data.target, id: data.id };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
  }
  throw new SimulationError(
    "Cannot recover the Agentrail launch record. Check the Factory state directory.",
  );
}

export async function saveLaunch(dir: string, record: LaunchRecord): Promise<LaunchRecord> {
  const temp = join(dir, `${randomUUID()}.tmp`);
  const path = join(dir, `${record.key}.json`);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(temp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
    if (record.id || record.target.previewLaunchKey) {
      // PR passes hold the per-run simulation lock. Replace an obsolete intent
      // atomically at the original path so even a restart finds the replacement.
      await rename(temp, path);
    } else {
      // Publish a complete intent without replacing one a concurrent process already used.
      try {
        await link(temp, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const saved = await readLaunch(dir, record.key);
        if (!saved) throw error;
        return saved;
      }
    }
    return record;
  } catch {
    throw new SimulationError(
      "Cannot save the Agentrail launch record. Check the Factory state directory.",
    );
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}
