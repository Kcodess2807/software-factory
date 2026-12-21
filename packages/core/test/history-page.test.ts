import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openSqlite } from "@agentrail/store";
import { describe, expect, it, vi } from "vitest";
import { engine } from "../src/index.ts";
import { backends, sqliteOpen, withStores } from "./stores.ts";
import { command, toy } from "./toy.ts";

for (const backend of backends) {
  describe(`committed history on ${backend}`, () => {
    it("pages across engine restarts and wakes peers only after a successful commit", async () => {
      await withStores(backend, async (open) => {
        const store = await open();
        try {
          const writer = engine(store, "local", toy);
          const reader = engine(store, "local", toy);
          reader.subscribe(() => {
            throw Error("subscriber failed");
          });
          const observed = vi.fn(() => reader.historyPage());
          const off = reader.subscribe(observed);
          const failing = engine(store, "local", {
            ...toy,
            intents() {
              throw Error("roll back");
            },
          });
          await expect(failing.handle(command("first", 1))).rejects.toThrow("roll back");
          expect(await reader.historyPage()).toEqual([]);
          expect(observed).toHaveBeenCalledTimes(0);
          await writer.handle(command("first", 1));
          await writer.handle(command("first", 1));
          expect(observed).toHaveBeenCalledTimes(1);
          const first = await observed.mock.results[0]?.value;
          expect(first?.[0]?.event.id).toBe("local:1");
          off();
          await writer.handle(command("second", 1));
          const restarted = engine(store, "local", toy);
          const page = await restarted.historyPage(String(first?.[0]?.position), 1);
          expect(page.map((row) => row.event.id)).toEqual(["local:2"]);
          expect(await restarted.historyPage(page[0]?.position)).toEqual([]);
          expect(observed).toHaveBeenCalledTimes(1);
        } finally {
          await store.close();
        }
      });
    });
  });
}

it("pages the committed event after the writer dies inside its notification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-p3-09-history-"));
  const path = join(dir, "factory.sqlite");
  try {
    const worker = fileURLToPath(new URL("./history-crash-worker.ts", import.meta.url));
    const stopped = spawnSync(process.execPath, [worker, path], {
      timeout: 15000,
      encoding: "utf8",
    });
    expect(stopped.error).toBeUndefined();
    // Windows has no signals: a process that kills itself exits with status 1.
    if (process.platform === "win32") expect(stopped.status, stopped.stderr).toBe(1);
    else expect(stopped.signal, stopped.stderr).toBe("SIGKILL");
    const db = await openSqlite(sqliteOpen, path);
    try {
      const reader = engine(db, "local", toy);
      const page = await reader.historyPage();
      expect(page.map((row) => row.event.id)).toEqual(["local:1"]);
      expect(await reader.handle(command("first", 1))).toEqual({ ok: true, ids: ["local:1"] });
      expect(await reader.historyPage(page[0]?.position)).toEqual([]);
    } finally {
      await db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 25000);
