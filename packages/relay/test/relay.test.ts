import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRelayApp,
  generateRelayKeys,
  memoryRelayStore,
  type RelayStore,
  registerEndpoint,
  relayClient,
  retention,
  serveRelay,
  signedHeaders,
  sqliteRelayStore,
  windowMs,
} from "../src/index.ts";

const open = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;
const origin = "https://relay.test",
  accountToken = "test-token-relay";
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanup.splice(0)) clean();
});
for (const kind of ["memory", "sqlite"]) {
  function store(): RelayStore {
    if (kind === "memory") return memoryRelayStore();
    const db = sqliteRelayStore(open, ":memory:");
    cleanup.push(db.close);
    return db;
  }
  async function world(requestsPerMinute = 120) {
    const storage = store(),
      clock = { t: 1000000 },
      now = () => clock.t;
    const { app, sweep } = createRelayApp({
      store: storage,
      publicOrigin: origin,
      accountToken,
      now,
      requestsPerMinute,
    });
    const conn = { origin, fetch: app.fetch, now };
    const { endpoint, url } = await registerEndpoint(conn, "sentry-project", accountToken);
    const post = (body: Uint8Array<ArrayBuffer> | string, headers: Record<string, string> = {}) =>
      app.request(url, { method: "POST", body, headers });
    return { app, sweep, conn, clock, post, endpoint, url, client: relayClient(conn, endpoint) };
  }
  describe(kind, () => {
    it("stops when the durable cursor exceeds the relay head", async () => {
      const w = await world();
      await expect(w.client.pull(1)).rejects.toThrow("ahead");
    });
    it("round trips original bytes, source and provider headers through a long poll", async () => {
      const w = await world(),
        bytes = Uint8Array.from([0, 255, 128, 13, 10]);
      const pull = w.client.pull(0, 2000);
      const res = await w.post(bytes, {
        "SeNtRy-Hook-Signature": "test-signature",
        Connection: "X-Remove",
        "X-Remove": "hop",
        "X-Extra": "preserved",
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("");
      const d = (await pull).deliveries[0];
      expect(d?.delivery).toMatchObject({
        transport: "relay",
        sourceId: "sentry-project",
        receivedAt: w.clock.t,
        headers: { "sentry-hook-signature": "test-signature", "x-extra": "preserved" },
      });
      expect(d?.delivery.headers.connection).toBeUndefined();
      expect(d?.delivery.headers["x-remove"]).toBeUndefined();
      expect(Array.from(d?.delivery.body ?? [])).toEqual(Array.from(bytes));
    });
    it("requires authorized registration and enforces a per-endpoint ingress limit and byte cap", async () => {
      const w = await world(2);
      await expect(registerEndpoint(w.conn, "other", "test-token-invalid")).rejects.toThrow("401");
      expect((await w.post(new Uint8Array(1024 * 1024 + 1))).status).toBe(413);
      expect((await w.post(new Uint8Array(1024 * 1024))).status).toBe(200);
      expect((await w.post("limited")).status).toBe(429);
      const other = await registerEndpoint(w.conn, "pagerduty", accountToken);
      expect((await relayClient(w.conn, other.endpoint).pull(0)).deliveries).toEqual([]);
      expect((await w.app.request(other.url, { method: "POST", body: "other" })).status).toBe(200);
      w.clock.t += 60000;
      expect((await w.post("reset")).status).toBe(200);
    });
    for (const op of ["pull", "ack"]) {
      it(`verifies key, timestamp, signed parameters and single-use nonce for ${op}`, async () => {
        const w = await world(),
          { endpointId, privateKey } = w.endpoint;
        await w.post("one");
        const method = op === "pull" ? "GET" : "POST",
          body = op === "pull" ? undefined : '{"through":0}';
        const url = new URL(
          `/v1/endpoints/${endpointId}/${op === "pull" ? "deliveries?waitMs=0&after=0" : "ack"}`,
          origin,
        );
        const sign = (key = privateKey, time = w.clock.t) =>
          signedHeaders(method, url, Buffer.from(body ?? ""), endpointId, key, time);
        const send = (headers: Record<string, string>, target = url.href, data = body) =>
          w.app.request(target, { method, headers, ...(data === undefined ? {} : { body: data }) });
        expect((await send(sign(generateRelayKeys().privateKey))).status).toBe(401);
        for (const delta of [-windowMs - 1, windowMs + 1])
          expect((await send(sign(privateKey, w.clock.t + delta))).status).toBe(401);
        if (op === "pull")
          expect((await send(sign(), url.href.replace("after=0", "after=1"))).status).toBe(401);
        else expect((await send(sign(), url.href, '{"through":1}')).status).toBe(401);
        const signed = sign(privateKey, w.clock.t + windowMs);
        expect(
          (await send(signed, url.href.replace("waitMs=0&after=0", "after=0&waitMs=0"))).ok,
        ).toBe(true);
        w.clock.t += windowMs + 1;
        w.sweep();
        expect((await send(signed)).status).toBe(401);
        expect((await w.client.pull(0)).deliveries.length).toBe(1);
      });
    }
    it("acks only the durable prefix and stops at retention gaps", async () => {
      const w = await world();
      for (let i = 0; i < 3; i++) await w.post("event");
      const visited: number[] = [];
      expect(
        (
          await w.client.process(0, async (_, seq) => {
            visited.push(seq);
            return seq === 1;
          })
        ).through,
      ).toBe(1);
      expect(visited).toEqual([1, 2]);
      expect((await w.client.pull(0)).deliveries.map((d) => d.seq)).toEqual([2, 3]);
      await expect(
        w.client.process(1, async () => {
          throw Error("commit failed");
        }),
      ).rejects.toThrow("commit failed");
      w.clock.t += retention.ageMs;
      await w.post("later");
      expect(
        await w.client.process(1, async () => {
          throw Error("past gap");
        }),
      ).toEqual({ through: 1, gap: 2, dropped: 2 });
      const calls: string[] = [];
      const result = await w.client.process(
        1,
        async (_, seq) => {
          calls.push(`commit ${seq}`);
          return true;
        },
        {
          commitLoss: async (loss) => {
            expect(loss).toEqual({
              from: 2,
              through: 3,
              sourceId: "sentry-project",
              endpointId: w.endpoint.endpointId,
            });
            calls.push("record loss");
            return true;
          },
        },
      );
      expect(calls).toEqual(["record loss", "commit 4"]);
      expect(result.through).toBe(4);
      expect(await w.client.pull(0)).toEqual({
        deliveries: [],
        dropped: 2,
        missing: [{ from: 1, through: 4 }],
      });
    });
    it("reports acked deliveries as lost when the durable cursor falls behind (#483)", async () => {
      const w = await world();
      for (let i = 0; i < 3; i++) await w.post("event");
      expect((await w.client.process(0, async () => true)).through).toBe(3);
      await w.post("after reset");
      // A reset state dir restarts the coordinator's cursor at 0.
      expect(await w.client.process(0, async () => true)).toMatchObject({ through: 0, gap: 1 });
      const events: string[] = [];
      const result = await w.client.process(
        0,
        async (_, seq) => {
          events.push(`delivery ${seq}`);
          return true;
        },
        {
          commitLoss: async (loss) => {
            events.push(`loss ${loss.from}-${loss.through}`);
            return true;
          },
        },
      );
      expect(events).toEqual(["loss 1-3", "delivery 4"]);
      expect(result).toMatchObject({ through: 4, gap: undefined });
      expect(await w.client.pull(4)).toMatchObject({ deliveries: [], missing: [] });
    });
    it("records a middle loss separately before processing the next retained delivery", async () => {
      const w = await world();
      await w.post("first");
      w.clock.t -= 100;
      await w.post("earlier relay clock");
      w.clock.t += retention.ageMs;
      await w.post("third");
      const page = await w.client.pull(0);
      expect(page.deliveries.map((d) => d.seq)).toEqual([1, 3]);
      expect(page.missing).toEqual([{ from: 2, through: 2 }]);
      const partial = await w.client.process(0, async () => true, {
        commitLoss: async () => false,
      });
      expect(partial.through).toBe(1);
      const events: string[] = [];
      const resumed = await w.client.process(
        1,
        async (_, seq) => {
          events.push(`delivery ${seq}`);
          return true;
        },
        {
          commitLoss: async (loss) => {
            events.push(`loss ${loss.from}`);
            return true;
          },
        },
      );
      expect(resumed.through).toBe(3);
      expect(events).toEqual(["loss 2", "delivery 3"]);
    });
    it("keeps retained deliveries beyond a page boundary out of the missing ranges", () => {
      const s = store();
      s.register("a", "key");
      const payload = { receivedAt: 2, headers: {}, body: new Uint8Array() };
      for (let seq = 1; seq <= 18; seq++)
        s.append("a", { ...payload, receivedAt: seq === 18 ? 1 : 2 });
      expect(s.pull("a", 0, retention.ageMs + 1).missing).toEqual([]);
      expect(s.pull("a", 16, retention.ageMs + 1)).toMatchObject({
        deliveries: [{ seq: 17 }],
        missing: [{ from: 18, through: 18 }],
      });
    });
    it("evicts the oldest by count and bytes independently", () => {
      const s = store();
      s.register("a", "key");
      const p = { receivedAt: 1, headers: {}, body: new Uint8Array() };
      for (let n = 0; n <= retention.count; n++) s.append("a", p);
      expect(s.pull("a", 0, 1).deliveries[0]?.seq).toBe(2);
      s.ack("a", 1001);
      const large = { ...p, body: new Uint8Array(1024 * 1024) };
      for (let n = 0; n < 50; n++) s.append("a", large);
      expect(s.pull("a", 0, 1).dropped).toBe(2);
      s.sweep(1 + retention.ageMs);
      expect(s.pull("a", 0, 1 + retention.ageMs)).toEqual({
        deliveries: [],
        head: 1051,
        dropped: 51,
        missing: [
          { from: 1, through: 1001 },
          { from: 1002, through: 1051 },
        ],
      });
    });
  });
}
it("SQLite keeps endpoint sequences, deliveries, drops and replay protection across restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-test-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "relay.sqlite");
  const db = sqliteRelayStore(open, path);
  const p = { receivedAt: 0, headers: {}, body: new Uint8Array([255]) };
  const endpointId = "a".repeat(32);
  const keys = generateRelayKeys();
  db.register(endpointId, keys.publicKey);
  db.append(endpointId, p);
  db.append(endpointId, { ...p, receivedAt: retention.ageMs });
  expect(db.claimNonce(endpointId, "nonce", 20, 10)).toBe(true);
  db.close();
  const next = sqliteRelayStore(open, path);
  try {
    expect(next.key(endpointId)).toBe(keys.publicKey);
    expect(next.pull(endpointId, 0, retention.ageMs)).toMatchObject({
      dropped: 1,
      missing: [{ from: 1, through: 1 }],
      deliveries: [{ seq: 2 }],
    });
    expect(next.claimNonce(endpointId, "nonce", 30, 20)).toBe(false);
    const now = () => retention.ageMs;
    const { app } = createRelayApp({ store: next, now, publicOrigin: origin, accountToken });
    const client = relayClient(
      { origin, fetch: app.fetch, now },
      { endpointId, sourceId: "pagerduty", privateKey: keys.privateKey },
    );
    const events: string[] = [];
    expect(
      (
        await client.process(
          0,
          async (_, seq) => {
            events.push(`delivery ${seq}`);
            return true;
          },
          {
            commitLoss: async (loss) => {
              events.push(`loss ${loss.from}-${loss.through}`);
              return true;
            },
          },
        )
      ).through,
    ).toBe(2);
    expect(events).toEqual(["loss 1-1", "delivery 2"]);
    expect(next.pull(endpointId, 0, now())).toEqual({
      head: 2,
      deliveries: [],
      missing: [{ from: 1, through: 2 }],
      dropped: 1,
    });
    next.append(endpointId, p);
    expect(next.pull(endpointId, 0, 0).deliveries[0]?.seq).toBe(3);
  } finally {
    next.close();
  }
});
it("serves registration through the runtime's loopback listener", async () => {
  const serve = process.versions.bun
    ? (await import("@agentrail/server/serve-bun")).serveBun
    : (await import("@agentrail/server/serve-node")).serveNode;
  const server = await serveRelay({
    serve,
    port: 0,
    store: memoryRelayStore(),
    accountToken,
    publicOrigin: origin,
  });
  try {
    expect(
      (
        await registerEndpoint(
          { origin: `http://127.0.0.1:${server.port}` },
          "source",
          accountToken,
        )
      ).url,
    ).toMatch(/^https:\/\/relay\.test\/h\/[a-f0-9]{32}$/);
  } finally {
    await server.close();
  }
});

it("halts at a gap inside a page even if the relay advertises a larger next cursor", async () => {
  const endpoint = {
    sourceId: "pagerduty",
    endpointId: "1".repeat(32),
    privateKey: generateRelayKeys().privateKey,
  };
  const acks: unknown[] = [];
  const client = relayClient(
    {
      origin,
      async fetch(req) {
        if (req.method === "POST") {
          acks.push(await req.json());
          return new Response(null, { status: 204 });
        }
        return Response.json({
          deliveries: [1, 3].map((seq) => ({ seq, receivedAt: 0, headers: {}, body: "" })),
          head: 3,
          next: 99,
          missing: [],
          dropped: 0,
        });
      },
    },
    endpoint,
  );
  const committed: number[] = [];
  expect(
    await client.process(0, async (_, seq) => {
      committed.push(seq);
      return true;
    }),
  ).toEqual({ through: 1, gap: 2, dropped: 0 });
  expect(committed).toEqual([1]);
  expect(acks).toEqual([{ through: 1 }]);
});

it("refuses non-loopback HTTP before sending a registration credential", async () => {
  let sent = false;
  await expect(
    registerEndpoint(
      {
        origin: "http://127.0.0.1.example.test",
        fetch: () => {
          sent = true;
          return Response.json({});
        },
      },
      "source",
      accountToken,
    ),
  ).rejects.toThrow("HTTPS");
  expect(sent).toBe(false);
});
it("limits a streamed page before attempting JSON parsing", async () => {
  let cancelled = false,
    chunks = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      if (++chunks > 40) c.close();
      else c.enqueue(new Uint8Array(1024 * 1024));
    },
    cancel() {
      cancelled = true;
    },
  });
  const client = relayClient(
    { origin, fetch: () => new Response(stream) },
    { endpointId: "1".repeat(32), sourceId: "source", privateKey: generateRelayKeys().privateKey },
  );
  await expect(client.pull(0)).rejects.toThrow("too large");
  expect(cancelled).toBe(true);
});
