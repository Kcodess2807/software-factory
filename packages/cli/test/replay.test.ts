/**
 * `factory replay` on event stores the workflow engine wrote: a SQLite file (what `factory up`
 * keeps in its state directory) and the in-memory store. A store whose projections match its log
 * passes; one with a tampered projection fails with the first difference; the file is never
 * written; a store another connection holds (a running `factory up`) is refused.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coreSource } from "@agentrail/server";
import { type EventStore, openSqlite, type SqliteOpenOptions } from "@agentrail/store";
import { memoryStore } from "@agentrail/workflow";
import { afterEach, describe, expect, it } from "vitest";
import { sqliteOpen } from "../../core/test/stores.ts";
import { setup } from "../../workflow/test/fixture.ts";
import { parseArgs } from "../src/args.ts";
import { runAsync } from "../src/main.ts";
import { firstDifference, type ReplayResult, replayOpenStore } from "../src/replay.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "factory-replay-test-"));
  dirs.push(dir);
  return dir;
}

const openStore = (path: string, options?: SqliteOpenOptions) =>
  openSqlite(sqliteOpen, path, options);

/** Two runs through the engine: one merged, one waiting for review. */
async function writeRuns(store: EventStore): Promise<string[]> {
  const t = await setup({ store });
  const merged = await t.submit({ title: "Fix the parser" });
  await t.drain();
  await t.decide(merged, "approve");
  await t.drain();
  const waiting = await t.submit({ title: "Add a flag", dedupeKey: "issue-2" });
  await t.drain();
  expect((await t.view(merged)).status).toBe("succeeded");
  expect((await t.view(waiting)).status).toBe("awaiting_approval");
  return [merged, waiting];
}

/** Sets one run's stored projection to `change(row)`, as a tampered store would have it. */
async function tamper(
  store: EventStore,
  runId: string,
  change: (row: Record<string, unknown>) => void,
) {
  const key = JSON.stringify(["run", `run:${runId}`]);
  await store.transaction(async (tx) => {
    const row = JSON.parse((await tx.get("projection", key)) as string);
    change(row);
    await tx.put("projection", key, JSON.stringify(row));
  });
}

const replay = (dir: string, ...flags: string[]) =>
  runAsync(["replay", "--state-dir", dir, ...flags], { cwd: dir, openStore });

const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

describe("factory replay", () => {
  it("passes a SQLite store the engine wrote, and never writes the file", async () => {
    const dir = stateDir();
    const file = join(dir, "factory.sqlite");
    const store = await openStore(file);
    const [merged, waiting] = await writeRuns(store);
    await store.close();
    const before = sha(file);

    const out = await replay(dir);
    expect(out.stderr).toBe("");
    expect(out.code).toBe(0);
    expect(out.stdout).toContain(`factory replay: ${file} (read-only)`);
    expect(out.stdout).toContain("2 runs: 2 match, 0 differ");
    expect(out.stdout).toContain("ok: every run's stored projection matches its log.");

    const json = await replay(dir, "--json");
    const result = JSON.parse(json.stdout) as ReplayResult;
    expect(result).toMatchObject({
      ok: true,
      store: file,
      runs: 2,
      matching: 2,
      differing: [],
      unprojected: [],
      active: { matches: true },
    });
    expect(result.events).toBeGreaterThan(50);
    expect(sha(file)).toBe(before);
    expect(merged).toMatch(/^r_/);
    expect(waiting).toMatch(/^r_/);
  });

  it("passes a fresh coreSource SQLite store without workflow projection markers", async () => {
    const dir = stateDir();
    const file = join(dir, "factory.sqlite");
    const store = await openStore(file);
    const source = await coreSource(store);
    await source.sync();
    await store.close();
    const before = sha(file);

    const out = await replay(dir);
    expect(out.stderr).toBe("");
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("0 events, 0 runs: 0 match, 0 differ");
    expect(out.stdout).toContain("ok: every run's stored projection matches its log.");

    const json = await replay(dir, "--json");
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout) as ReplayResult).toMatchObject({
      ok: true,
      store: file,
      events: 0,
      runs: 0,
      matching: 0,
      differing: [],
      unprojected: [],
      active: { matches: true },
    });
    expect(sha(file)).toBe(before);
  });

  it("fails a tampered SQLite store and names the run and the first difference", async () => {
    const dir = stateDir();
    const file = join(dir, "factory.sqlite");
    const store = await openStore(file);
    const [merged] = await writeRuns(store);
    await tamper(store, merged as string, (row) => {
      row.status = "failed";
    });
    await store.close();
    const before = sha(file);

    const out = await replay(dir);
    expect(out.code).toBe(1);
    expect(out.stdout).toContain("2 runs: 1 match, 1 differ");
    expect(out.stdout).toContain(
      `  ${merged}  differs at /status: stored "failed", replayed "succeeded"`,
    );
    expect(out.stdout).toContain("mismatch:");
    const result = JSON.parse((await replay(dir, "--json")).stdout) as ReplayResult;
    expect(result.ok).toBe(false);
    expect(result.differing).toEqual([
      { runId: merged, first: { pointer: "/status", stored: "failed", replayed: "succeeded" } },
    ]);
    expect(sha(file)).toBe(before);
  });

  it("replays the engine's in-memory store too: ok, then tampered", async () => {
    const store = memoryStore();
    const [, waiting] = await writeRuns(store);
    expect((await replayOpenStore(store, ":memory:")).ok).toBe(true);
    await tamper(store, waiting as string, (row) => {
      (row.current as Record<string, unknown>).kind = "running";
    });
    const result = await replayOpenStore(store, ":memory:");
    expect(result.ok).toBe(false);
    expect(result.differing).toEqual([
      {
        runId: waiting,
        first: { pointer: "/current/kind", stored: "running", replayed: "approval" },
      },
    ]);
  });

  it("reports a stored projection with no events behind it", async () => {
    const store = memoryStore();
    await writeRuns(store);
    await store.transaction((tx) =>
      tx.put("projection", JSON.stringify(["run", "run:r_ghost"]), JSON.stringify({ x: 1 })),
    );
    const result = await replayOpenStore(store, ":memory:");
    expect(result.ok).toBe(false);
    expect(result.differing).toEqual([
      { runId: "r_ghost", first: { pointer: "", stored: { x: 1 }, replayed: undefined } },
    ]);
  });

  it("finds the local store and reads a committed WAL snapshot during a write", async () => {
    const cwd = stateDir();
    const local = join(cwd, ".factory-local", "local");
    mkdirSync(local, { recursive: true });
    const path = join(local, "factory.sqlite");
    const store = await openStore(path);
    await writeRuns(store);
    await store.close();
    const writer = sqliteOpen(path);
    try {
      writer.prepare("pragma journal_mode=wal").all([]);
      writer.prepare("begin immediate").run([]);
      writer.prepare("delete from sf_state").run([]);
      const result = await runAsync(["replay", "--json"], { cwd, openStore });
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, store: path, matching: 2 });
      writer.prepare("rollback").run([]);
    } finally {
      writer.close();
    }
  });

  it("refuses a store that a running `factory up` holds, then reads it once it stops", async () => {
    const dir = stateDir();
    const file = join(dir, "factory.sqlite");
    // `factory up` keeps its store open, with SQLite's exclusive lock, until it stops.
    const store = await openStore(file);
    await writeRuns(store);
    const before = sha(file);
    try {
      for (const flags of [[], ["--json"]]) {
        const out = await replay(dir, ...flags);
        expect(out).toEqual({
          code: 3,
          stdout: "",
          stderr: `factory: the event store ${file} is held by a running \`factory up\`, so replay can't read it consistently; stop \`factory up\`, then run replay again\n`,
        });
      }
      // The refusal didn't disturb the holder.
      await store.transaction((tx) => tx.put("clock", "replay-test", "1"));
    } finally {
      await store.close();
    }
    expect(sha(file)).not.toBe(before);
    const after = sha(file);
    const out = await replay(dir);
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("2 runs: 2 match, 0 differ");
    expect(sha(file)).toBe(after);
  });

  it("exits 3 for a missing or unreadable store, and 2 for a bad command line", async () => {
    const dir = stateDir();
    const missing = await replay(dir);
    expect(missing.code).toBe(3);
    expect(missing.stderr).toContain("no event store in");

    const broken = stateDir();
    writeFileSync(join(broken, "factory.sqlite"), "this is not a SQLite database, just text\n");
    const unreadable = await replay(broken);
    expect(unreadable.code).toBe(3);
    expect(unreadable.stderr).toMatch(/cannot (read|replay) the event store/);

    const bad = await runAsync(["replay", "--nope"], { cwd: dir, openStore });
    expect(bad.code).toBe(2);
    expect(parseArgs(["replay", "--state-dir"])).toMatchObject({ command: "error" });
    expect(parseArgs(["replay", "a", "b"])).toMatchObject({ command: "error" });
    expect(parseArgs(["replay", "--state-dir=x", "--json"])).toEqual({
      command: "replay",
      args: { dir: undefined, stateDir: "x", json: true },
    });
  });
});

describe("firstDifference", () => {
  it("finds the first differing value, depth first, keys sorted", () => {
    expect(firstDifference({ a: 1, b: [1, 2] }, { a: 1, b: [1, 2] })).toBeUndefined();
    expect(firstDifference({ a: 1, b: [1, 2] }, { a: 1, b: [1, 3] })).toEqual({
      pointer: "/b/1",
      stored: 2,
      replayed: 3,
    });
    expect(firstDifference({ b: 1, a: 2 }, { b: 2, a: 3 })?.pointer).toBe("/a");
    expect(firstDifference([1], [1, 2])).toEqual({ pointer: "/1", stored: undefined, replayed: 2 });
    expect(firstDifference({ "x/y": 1 }, { "x/y": 2 })?.pointer).toBe("/x~1y");
    expect(firstDifference(null, {})).toEqual({ pointer: "", stored: null, replayed: {} });
  });
});
