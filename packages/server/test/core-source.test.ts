import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { API_ROUTES, validate } from "@agentrail/contracts";
import { engine } from "@agentrail/core";
import { type EventStore, openSqlite } from "@agentrail/store";
import { memoryStore } from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type CatalogFact,
  coreSource,
  createApp,
  demoData,
  memorySource,
  toEvents,
} from "../src/index.ts";
import { NOW, OWNER, PORT, readFrames } from "./helpers.ts";

// The test picks the SQLite driver for its runtime (ADR-0007); each import is lazy.
const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-p1-05-core-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const demo = () => demoData(NOW, OWNER);
const keyed = <T>(facts: T[], prefix: string) =>
  facts.map((f, i) => ({ ...f, key: `${prefix}:${i}` }));
/** Read models without the parts that depend on event ids. */
const strip = (value: unknown) =>
  JSON.parse(JSON.stringify(value), (k, v) =>
    k === "id" && /:\d+$/.test(v) ? "<id>" : k === "hlc" || k === "node" ? undefined : v,
  );

describe("coreSource over a SQLite event log", () => {
  it("appends catalog facts through the engine and projects them like the in-memory source", async () => {
    const store = await openSqlite(sqliteOpen, ":memory:");
    try {
      const source = await coreSource(store, { owner: OWNER, node: "demo" });
      const { seed } = demo();
      const ids = await source.append(keyed(seed, "demo"));
      expect(ids).toHaveLength(seed.length);
      expect(ids[0]).toBe("demo:1");
      const history = await store.transaction((tx) => tx.history());
      for (const e of history) expect(validate("Event", e).ok).toBe(true);
      // The same events in a memory source give the same read models.
      const memory = memorySource(history as never, { owner: OWNER });
      expect(await source.listRuns()).toEqual(await memory.listRuns());
      expect(await source.inbox()).toEqual(await memory.inbox());
      expect(await source.getRun("r_demo913")).toEqual(await memory.getRun("r_demo913"));
      // Recorded times are the facts' own times, not the time of the append.
      expect(history[0]?.occurredAt).toBe(new Date(seed[0]?.at ?? 0).toISOString());
      await source.close();
    } finally {
      await store.close();
    }
  });

  it("is idempotent per command key", async () => {
    const store = await openSqlite(sqliteOpen, ":memory:");
    try {
      const source = await coreSource(store, { owner: OWNER });
      const facts = keyed(demo().seed.slice(0, 10), "k");
      const first = await source.append(facts);
      const again = await source.append(facts);
      expect(again).toEqual(first);
      expect((await store.transaction((tx) => tx.history())).length).toBe(10);
      await source.close();
    } finally {
      await store.close();
    }
  });

  it("reports the code and key when different facts reuse a key", async () => {
    const store = await openSqlite(sqliteOpen, ":memory:");
    try {
      const source = await coreSource(store, { owner: OWNER });
      const [fact, other] = demo().seed as [CatalogFact, CatalogFact, ...CatalogFact[]];
      const key = "same-key";
      await source.append([{ ...fact, key }]);
      await expect(source.append([{ ...other, key }])).rejects.toMatchObject({
        code: "key-conflict",
        key,
        message: `append ${key}: key-conflict`,
      });
      expect((await store.transaction((tx) => tx.history())).length).toBe(1);
      await source.close();
    } finally {
      await store.close();
    }
  });

  it("refuses a fact that is not a valid catalog event", async () => {
    const store = await openSqlite(sqliteOpen, ":memory:");
    try {
      const source = await coreSource(store, { owner: OWNER });
      const fact = demo().seed[0] as CatalogFact;
      await expect(
        source.append([{ ...fact, payload: { nope: true }, key: "bad" }]),
      ).rejects.toThrow();
      expect((await store.transaction((tx) => tx.history())).length).toBe(0);
      await source.close();
    } finally {
      await store.close();
    }
  });

  it("rebuilds the read models from the file at reopen", async () => {
    const path = join(dir, "factory.sqlite");
    const { seed } = demo();
    let before: unknown;
    {
      const store = await openSqlite(sqliteOpen, path);
      const source = await coreSource(store, { owner: OWNER });
      await source.append(keyed(seed, "demo"));
      before = await source.getRun("r_demo913");
      await source.close();
      await store.close();
    }
    const store = await openSqlite(sqliteOpen, path);
    try {
      const source = await coreSource(store, { owner: OWNER });
      expect(await source.getRun("r_demo913")).toEqual(before);
      await source.close();
    } finally {
      await store.close();
    }
  }, 30_000);

  for (const backend of ["sqlite", "memory", "separate handle"] as const) {
    it(`observes committed events on ${backend}`, async () => {
      const store = backend === "sqlite" ? await openSqlite(sqliteOpen, ":memory:") : memoryStore();
      try {
        const source = await coreSource(store, {
          owner: OWNER,
          pollMs: backend === "separate handle" ? 20 : 0,
        });
        const other = engine(
          backend === "separate handle" ? { ...store } : store,
          "worker",
          {
            projections: {},
            decide: (c: { body: { type: string; typeVersion: number; payload: never } }) => [
              c.body,
            ],
            accepts: (e: unknown) => validate("Event", e).ok,
          } as never,
          () => NOW,
        );
        const [workItem, run] = demo().seed;
        for (const [i, fact] of [workItem, run].entries()) {
          const f = fact as NonNullable<typeof fact>;
          const result = await other.handle({
            key: `w:${i}`,
            stream: f.stream,
            actor: f.actor,
            body: { type: f.type, typeVersion: 1, payload: f.payload },
          } as never);
          expect(result.ok).toBe(true);
        }
        const deadline = Date.now() + 1000;
        while ((await source.listRuns()).length === 0 && Date.now() < deadline)
          await new Promise((r) => setTimeout(r, 10));
        const created = (run as NonNullable<typeof run>).payload as { runId: string };
        expect((await source.listRuns()).map((r) => r.id)).toEqual([created.runId]);
        await source.close();
      } finally {
        await store.close();
      }
    });
  }

  it("streams appends over SSE", async () => {
    const store = await openSqlite(sqliteOpen, ":memory:");
    try {
      const source = await coreSource(store, { owner: OWNER });
      const { seed, live } = demo();
      await source.append(keyed(seed, "demo"));
      const api = createApp({ source, version: "t", me: OWNER, port: () => PORT });
      const head = await source.head();
      const res = await api.fetch(
        new Request(`http://127.0.0.1:${PORT}${API_ROUTES.events}`, {
          headers: { host: `127.0.0.1:${PORT}`, "last-event-id": head as string },
        }),
      );
      const reading = readFrames(res.body as ReadableStream<Uint8Array>, live.length);
      await source.append(keyed(live, "live"));
      const got = await reading;
      expect(got.events.map((e) => e.data.type)).toEqual(live.map((f) => f.type));
      expect(strip(got.events.map((e) => e.data.payload))).toEqual(
        strip(live.map((f) => f.payload)),
      );
      api.closeStreams();
      await source.close();
    } finally {
      await store.close();
    }
  });
});

it("the server writer shares the workflow coordinator's bound core identity", async () => {
  const store = await openSqlite(sqliteOpen, ":memory:");
  try {
    const identity = { coordinator: "factory", key: "test-key-factory" };
    const options = { node: "local", identity };
    const writer = await coreSource(store, options);
    await writer.append(keyed(demo().seed.slice(0, 1), "first"));
    const same = await coreSource(store, options);
    await same.append(keyed(demo().seed.slice(1, 2), "second"));
    const other = await coreSource(store, {
      ...options,
      identity: { ...identity, key: "test-key-other" },
    });
    await expect(other.append(keyed(demo().seed.slice(2, 3), "other"))).rejects.toThrow(
      "not-authority",
    );
    const app = createApp({ source: same, me: OWNER, port: () => PORT, version: "test" });
    const req = new Request(`http://localhost:${PORT}/api/v0/owner/snapshot`, {
      headers: { host: `localhost:${PORT}` },
    });
    expect((await app.fetch(req)).status).toBe(404);
    expect(await (await app.fetchOn("owner_socket")(req)).json()).toEqual(await same.snapshot());
    expect((await same.snapshot()).events).toHaveLength(2);
  } finally {
    await store.close();
  }
});

it("restores the durable checkpoint after an unclean close and folds only its tail", async () => {
  const path = join(dir, "restart.sqlite");
  const { seed, live } = demo();
  const events = toEvents([...seed, ...live], "local");
  const store = await openSqlite(sqliteOpen, path);
  // Start the journal before loading the fixture as already committed envelopes.
  await engine(store, "local", { projections: {}, accepts: () => false, decide: () => [] }).head();
  await store.transaction(async (tx) => {
    for (const event of events.slice(0, seed.length)) await tx.append(event);
  });
  await coreSource(store, { owner: OWNER });
  await store.transaction(async (tx) => {
    for (const event of events.slice(seed.length)) await tx.append(event);
    const sample = events[0];
    if (!sample) throw Error("empty demo");
    const nonCatalog = {
      ...sample,
      node: "other",
      id: "other:1" as const,
      seq: 1,
      payload: {},
    };
    await tx.append(nonCatalog);
  });
  // The source never gets to flush the tail. Open the file as a physically read-only consumer.
  await store.close();
  const reopened = await openSqlite(sqliteOpen, path, { readOnly: true });
  const reads: (number | string)[] = [];
  try {
    const source = await coreSource(tracePages(reopened, reads), { owner: OWNER });
    const full = memorySource(events, { owner: OWNER });
    const views = async (source: Pick<typeof full, "listRuns" | "inbox" | "ledger" | "getRun">) => {
      const runs = await source.listRuns();
      return JSON.stringify([
        runs,
        await source.inbox(),
        await source.ledger(),
        await Promise.all(runs.map((run) => source.getRun(run.id))),
      ]);
    };
    expect(await views(source)).toBe(await views(full));
    expect(await source.events({ limit: events.length })).toEqual(
      await full.events({ limit: events.length }),
    );
    expect(source.skipped()).toBe(1);
    expect(reads[0]).toBe(seed.length);
    await source.close();
  } finally {
    await reopened.close();
  }
});

function tracePages(store: EventStore, reads: (number | string)[]): EventStore {
  return {
    ...store,
    transaction: (work) =>
      store.transaction((tx) =>
        work({
          ...tx,
          historyPage(after, limit) {
            reads.push(after);
            return tx.historyPage(after, limit);
          },
        }),
      ),
  };
}

it("reads a replica without writing any state, including on close", async () => {
  const store = memoryStore();
  const seed = toEvents(demo().seed);
  await store.transaction(async (tx) => {
    await tx.put(
      "authority",
      "role",
      JSON.stringify({ role: "replica", legacy: { events: 0, receipts: 0, rows: 0 } }),
    );
    for (const event of seed) await tx.append(event);
  });
  const reader: EventStore = {
    ...store,
    transaction: (work) =>
      store.transaction((tx) =>
        work({
          ...tx,
          async put() {
            throw Error("replica read attempted a write");
          },
        }),
      ),
  };
  const source = await coreSource(reader);
  expect(await source.head()).toBe(seed.at(-1)?.id);
  await source.close();
  await store.close();
});

it("resumes 2,000 committed catalog events with a single tail read", async () => {
  const store = await openSqlite(sqliteOpen, ":memory:");
  try {
    await engine(store, "local", {
      projections: {},
      accepts: () => false,
      decide: () => [],
    }).head();
    const [fact] = demo().seed;
    if (!fact) throw Error("empty demo");
    const events = toEvents(Array<CatalogFact>(2000).fill(fact));
    await store.transaction(async (tx) => {
      for (const event of events) await tx.append(event);
    });
    const coldStart = performance.now();
    const cold = await coreSource(store);
    const coldMs = performance.now() - coldStart;
    await cold.close();
    const raw = await store.transaction((tx) =>
      tx.get("checkpoint", JSON.stringify(["snapshot", "server-read-models/v7"])),
    );
    const payload = gunzipSync(Buffer.from(raw ?? "", "base64")).toString();
    const { projection } = JSON.parse(payload).state;
    expect(projection.ledger).toBeDefined();
    expect(projection.log).toBeUndefined();
    expect(projection.events).toBeUndefined();
    expect(payload).not.toContain('"typeVersion"');
    const reads: (number | string)[] = [];
    const start = performance.now();
    const warm = await coreSource(tracePages(store, reads));
    const ms = performance.now() - start;
    expect(reads).toEqual([2000]);
    expect(await warm.head()).toBe("demo:2000");
    expect(ms).toBeLessThan(2000);
    console.info(`2,000 events: cold ${coldMs.toFixed(1)} ms, checkpoint ${ms.toFixed(1)} ms`);
    await warm.close();
  } finally {
    await store.close();
  }
});

it("skips all checkpoint writes for a read-only source on a writable coordinator", async () => {
  const store = memoryStore();
  const writer = await coreSource(store);
  await writer.append(keyed(demo().seed.slice(0, 1), "setup"));
  await writer.close();
  const [event] = toEvents(demo().live, "other");
  if (!event) throw Error("empty fixture");
  await store.transaction((tx) => tx.append(event));
  let writes = 0;
  const reader: EventStore = {
    ...store,
    transaction: (work) =>
      store.transaction((tx) =>
        work({
          ...tx,
          put(bucket, key, value) {
            if (bucket === "checkpoint") writes++;
            return tx.put(bucket, key, value);
          },
        }),
      ),
  };
  const source = await coreSource(reader, { readOnly: true });
  expect(await source.head()).toBe(event.id);
  await source.close();
  expect(writes).toBe(0);
  await store.close();
});

it("keeps finding ids when the only checkpoint predates finding events", async () => {
  const store = memoryStore();
  const key = (version: number) => JSON.stringify(["snapshot", `server-read-models/v${version}`]);
  const findingIds = async (source: Pick<ReturnType<typeof memorySource>, "listRuns" | "getRun">) =>
    (await Promise.all((await source.listRuns()).map((run) => source.getRun(run.id))))
      .flatMap(
        (run) => run?.evidence.flatMap((c) => c.gates.flatMap((g) => g.findings ?? [])) ?? [],
      )
      .map((f) => f.findingId);
  const { seed, live } = demo();
  const writer = await coreSource(store, { owner: OWNER });
  await writer.append(keyed([...seed, ...live], "setup"));
  const expected = await findingIds(writer);
  expect(expected.length).toBeGreaterThan(0);
  await writer.close();
  // What an earlier build left behind: its own key, and cards without finding events.
  await store.transaction(async (tx) => {
    const raw = await tx.get("checkpoint", key(7));
    if (raw === undefined) throw Error("missing checkpoint");
    const old = JSON.stringify(
      JSON.parse(gunzipSync(Buffer.from(raw, "base64")).toString()),
      (k, v) => (k === "findingEvents" ? undefined : v),
    );
    await tx.put("checkpoint", key(6), gzipSync(old).toString("base64"));
  });
  const upgraded: EventStore = {
    ...store,
    transaction: (work) =>
      store.transaction((tx) =>
        work({
          ...tx,
          get: async (bucket, name) =>
            bucket === "checkpoint" && name === key(7) ? undefined : tx.get(bucket, name),
        }),
      ),
  };
  const source = await coreSource(upgraded, { owner: OWNER });
  expect(await findingIds(source)).toEqual(expected);
  await source.close();
  await store.close();
});

it("can start from durable events when a checkpoint cannot be decoded or saved", async () => {
  const store = memoryStore();
  const writer = await coreSource(store);
  await writer.append(keyed(demo().seed.slice(0, 1), "setup"));
  await writer.close();
  const warnings: unknown[] = [];
  const broken: EventStore = {
    ...store,
    transaction: (work) =>
      store.transaction((tx) =>
        work({
          ...tx,
          async get(bucket, key) {
            if (bucket === "checkpoint" && key.includes("snapshot")) return "invalid-gzip";
            if (bucket === "checkpoint") return undefined;
            return tx.get(bucket, key);
          },
          async put(bucket, key, value) {
            if (bucket === "checkpoint") throw new Error("checkpoint write failed");
            return tx.put(bucket, key, value);
          },
        }),
      ),
  };
  const source = await coreSource(broken, { onError: (error) => warnings.push(error) });
  expect(await source.head()).toBe(await writer.head());
  expect(warnings).toHaveLength(2);
  await source.close();
  await store.close();
});
