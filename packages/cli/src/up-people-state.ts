// These files belong to the single coordinator writer. A checkpoint and the work it
// describes become visible together, before a code is returned or a delivery attempted.
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

export function privateState<T>(path: string, initial: () => T) {
  return {
    read(): T {
      try {
        return JSON.parse(readFileSync(path, "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return initial();
      }
    },
    write(state: T) {
      const tmp = `${path}.${crypto.randomUUID()}.tmp`;
      const fd = openSync(tmp, "wx", 0o600);
      try {
        try {
          writeFileSync(fd, JSON.stringify(state));
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        renameSync(tmp, path);
        const parent = openSync(dirname(path), "r");
        try {
          fsyncSync(parent);
        } catch (error) {
          // Windows refuses to sync a directory (EPERM). The file was synced and is in place.
          if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM")
            throw error;
        } finally {
          closeSync(parent);
        }
      } finally {
        rmSync(tmp, { force: true });
      }
    },
  };
}
