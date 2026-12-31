import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "@agentrail/workflow";

/** Private to one coordinator. Synchronous read/compare/write (no await) serializes requests
 * for the same key. No tree scan or global rewrite as other people and PRs accumulate. */
export function workspaceState(root: string) {
  function file(key: string) {
    return join(root, `${sha256Hex(key)}.json`);
  }
  return {
    read<T>(key: string): T | undefined {
      const path = file(key);
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info) return;
      if (!info.isFile()) throw new Error("invalid workspace state file");
      return JSON.parse(readFileSync(path, "utf8")) as T;
    },
    write(key: string, value: unknown) {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const path = file(key);
      const temp = path + "." + randomUUID();
      try {
        writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
        renameSync(temp, path);
      } finally {
        rmSync(temp, { force: true });
      }
    },
  };
}
export type WorkspaceState = ReturnType<typeof workspaceState>;
