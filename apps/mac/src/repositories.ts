import { closeSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { BridgeResult, RepoView } from "./bridge.ts";

/** Resolve aliases before granting access. A linked checkout has a .git file. */
export function repositoryRoot(input: unknown): BridgeResult<string> {
  if (typeof input !== "string" || /[\r\n]/.test(input) || input.includes("\0"))
    return { ok: false, error: "Enter a repository folder path" };
  const path = input.startsWith("~/") ? join(homedir(), input.slice(2)) : input;
  if (!isAbsolute(path)) return { ok: false, error: "Enter an absolute repository path" };
  try {
    const root = realpathSync.native(path);
    const git = join(root, ".git");
    const marker = lstatSync(git);
    if (marker.isDirectory()) return { ok: true, value: root };
    if (marker.isFile()) {
      // Never read a whole arbitrary file into Electron's main process.
      const fd = openSync(git, "r");
      try {
        const header = Buffer.alloc(9);
        if (readSync(fd, header) === header.length && /^gitdir: \S/.test(header.toString()))
          return { ok: true, value: root };
      } finally {
        closeSync(fd);
      }
    }
  } catch {
    // A missing or unreadable path is a picker error, not an exception across IPC.
  }
  return { ok: false, error: "Choose the top folder of an accessible Git repository or worktree" };
}

export function registerRepository(
  path: unknown,
  known: RepoView[],
  save: (next: RepoView[]) => boolean,
): BridgeResult<RepoView> {
  const root = repositoryRoot(path);
  if (!root.ok) return root;
  const found = known.find((r) => r.root === root.value);
  if (found) return { ok: true, value: found };
  const repo = { root: root.value, directLocal: false };
  return save([...known, repo])
    ? { ok: true, value: repo }
    : { ok: false, error: "Could not save the repository list" };
}

/** Only the bundled picker sees suggestions. Listing a worktree never grants access to it. */
export async function recentWorktrees(base = join(homedir(), ".t3", "worktrees")) {
  const results: { path: string; time: number }[] = [];
  const directories = async (path: string) =>
    (await readdir(path, { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(path, entry.name));
  for (const project of await directories(base)) {
    for (const path of await directories(project)) {
      const marker = await lstat(join(path, ".git")).catch(() => undefined);
      if (marker && repositoryRoot(path).ok) results.push({ path, time: marker.mtimeMs });
    }
  }
  return results.sort((a, b) => b.time - a.time).map(({ path }) => path);
}
