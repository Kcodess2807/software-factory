import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalKmsProvider } from "@agentrail/blobs";
import { afterEach, expect, it, vi } from "vitest";
import {
  customerRelayClient,
  openCustomerEnvelope,
  sealCustomerEnvelope,
} from "../src/customer.ts";
import { createHostedRelay } from "../src/hosted.ts";
import { generateRelayKeys, signedHeaders } from "../src/signing.ts";
import { retention } from "../src/storage.ts";

const { open } = process.versions.bun
  ? await import("@agentrail/store/sqlite-bun")
  : await import("@agentrail/store/sqlite-node");
const origin = "https://relay.test";
const marker = "provider-body-secret-marker";
const proof = (body: Uint8Array | string) =>
  createHmac("sha256", "test-token-provider").update(body).digest("hex");
const signature = proof(marker);
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

function fixture(durable = false) {
  let t = 1_000_000;
  const now = () => t;
  let path = ":memory:";
  if (durable) {
    const dir = mkdtempSync(join(tmpdir(), "sf-p3-34-relay-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    path = join(dir, "relay.sqlite");
  }
  const kms = createLocalKmsProvider(new Map([["kek", new Uint8Array(32).fill(1)]]));
  const generate = vi.spyOn(kms, "generateDataKey");
  const decrypt = vi.spyOn(kms, "decryptDataKey");
  const start = () =>
    createHostedRelay({
      open,
      path,
      kms,
      publicOrigin: origin,
      now,
      keyTtlMs: 100,
      maxPacketsPerKey: 3,
    });
  let relay = start();
  cleanup.push(() => relay.close());
  const scope = (tenantId = "a", teamId = "team") => ({ tenantId, teamId, endpointId: "events" });
  function register(tenantId?: string, teamId?: string) {
    const keys = generateRelayKeys();
    return {
      ...keys,
      ...relay.register({
        ...scope(tenantId, teamId),
        auth: "hmac",
        mode: "hosted",
        pullPublicKey: keys.publicKey,
      }),
    };
  }
  type Endpoint = { handle: string; privateKey: string };
  function signed(e: Endpoint, method: string, path: string, body?: string) {
    const url = new URL(path, origin);
    return new Request(url.href, {
      method,
      headers: signedHeaders(method, url, Buffer.from(body ?? ""), e.handle, e.privateKey, now()),
      ...(body === undefined ? {} : { body }),
    });
  }
  return {
    get relay() {
      return relay;
    },
    restart() {
      relay.close();
      relay = start();
    },
    register,
    scope,
    signed,
    generate,
    decrypt,
    path,
    advance: (ms: number) => {
      t += ms;
    },
    now,
    fetch: (req: Request) => relay.app.fetch(req),
    post: (url: string, body = marker) =>
      relay.app.request(url, {
        method: "POST",
        body,
        headers: { "x-hub-signature-256": signature },
      }),
    pull: (e: Endpoint, after = 0) =>
      relay.app.fetch(signed(e, "GET", `/v1/endpoints/${e.handle}/deliveries?after=${after}`)),
    ack: (e: Endpoint) => signed(e, "POST", `/v1/endpoints/${e.handle}/ack`, '{"through":1}'),
  };
}

it("isolates matching endpoint IDs and sequences across tenants and sibling teams", async () => {
  const f = fixture();
  const a = f.register();
  for (const b of [f.register("b"), f.register("a", "other-team")]) {
    expect((await f.post(b.url, "foreign")).status).toBe(200);
    const foreign = { ...b, privateKey: a.privateKey };
    expect((await f.pull(foreign)).status).toBe(401);
    expect((await f.fetch(f.ack(foreign))).status).toBe(401);
    expect(await (await f.pull(b)).json()).toMatchObject({
      deliveries: [{ seq: 1, body: Buffer.from("foreign").toString("base64") }],
    });
  }
  expect((await f.post(a.url)).status).toBe(200);
  expect(await (await f.pull(a)).json()).toMatchObject({ deliveries: [{ seq: 1 }] });
});

it("seals persisted bytes, rotates cached DEKs and opens old revisions after restart", async () => {
  const f = fixture(true);
  const a = f.register();
  expect(
    (await Promise.all(Array.from({ length: 3 }, () => f.post(a.url)))).map((r) => r.status),
  ).toEqual([200, 200, 200]);
  expect(f.generate).toHaveBeenCalledTimes(1);
  expect((await f.post(a.url)).status).toBe(200);
  expect(f.generate).toHaveBeenCalledTimes(2);
  f.advance(100);
  expect((await f.post(a.url)).status).toBe(200);
  expect(f.generate).toHaveBeenCalledTimes(3);
  f.restart();
  const bytes = readFileSync(f.path);
  expect(bytes.includes(marker)).toBe(false);
  expect(bytes.includes(signature)).toBe(false);
  const page = (await (await f.pull(a)).json()) as {
    deliveries: { seq: number; body: string; headers: Record<string, string> }[];
  };
  expect(page.deliveries.map((d: { seq: number }) => d.seq)).toEqual([1, 2, 3, 4, 5]);
  expect(f.decrypt).toHaveBeenCalledTimes(3);
  for (const delivery of page.deliveries) {
    expect(proof(Buffer.from(delivery.body, "base64"))).toBe(
      delivery.headers["x-hub-signature-256"],
    );
  }
  const request = f.ack(a);
  const replay = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: '{"through":1}',
  });
  expect((await f.fetch(request)).status).toBe(204);
  f.restart();
  expect((await f.fetch(replay)).status).toBe(401);
  expect((await f.fetch(f.ack(a))).status).toBe(204);
  expect(await (await f.pull(a)).json()).toMatchObject({
    deliveries: [{ seq: 2 }, { seq: 3 }, { seq: 4 }, { seq: 5 }],
    missing: [{ from: 1, through: 1 }],
  });
  f.advance(retention.ageMs);
  expect(await (await f.pull(a)).json()).toMatchObject({
    deliveries: [],
    head: 5,
    missing: [
      { from: 1, through: 1 },
      { from: 2, through: 5 },
    ],
    dropped: 4,
  });
  const db = open(f.path);
  expect(db.prepare("SELECT * FROM hosted_relay_key").all([])).toEqual([]);
  db.close();
});

it("refuses sealed bytes transplanted to another sequence", async () => {
  const f = fixture(true);
  const a = f.register();
  await f.post(a.url);
  await f.post(a.url, "second");
  const db = open(f.path);
  db.prepare(
    "UPDATE hosted_relay_delivery SET packet=(SELECT CAST(json_set(CAST(packet AS TEXT), '$.deliveryId', 2) AS BLOB) FROM hosted_relay_delivery WHERE seq=1) WHERE seq=2",
  ).run([]);
  db.close();
  expect((await f.pull(a)).status).toBe(503);
});

it("refuses wrapped key revisions transplanted across tenant scopes", async () => {
  const f = fixture(true);
  const a = f.register();
  const b = f.register("foreign");
  await f.post(a.url);
  await f.post(b.url);
  const db = open(f.path);
  db.prepare(
    "UPDATE hosted_relay_key SET wrapped=(SELECT wrapped FROM hosted_relay_key WHERE handle=?) WHERE handle=?",
  ).run([a.handle, b.handle]);
  db.close();
  expect((await f.pull(a)).status).toBe(200);
  expect((await f.pull(b)).status).toBe(503);
});

it("refuses token-auth registration in both modes", () => {
  const f = fixture();
  const base = { ...f.scope(), pullPublicKey: generateRelayKeys().publicKey };
  expect(() => f.relay.register({ ...base, auth: "token", mode: "hosted" })).toThrow(/token-auth/);
  expect(() =>
    f.relay.register({
      ...base,
      auth: "token",
      mode: "customer",
      coordinator: "customer",
      uploadPublicKey: generateRelayKeys().publicKey,
      recipientKeyId: "recipient",
    }),
  ).toThrow(/token-auth/);
});

it("forwards only authenticated, deduplicated customer envelopes and leaves decryption to the recipient", async () => {
  const f = fixture();
  const scope = f.scope();
  const pull = generateRelayKeys();
  const upload = generateRelayKeys();
  const { handle, url } = f.relay.register({
    ...scope,
    mode: "customer",
    coordinator: "customer",
    auth: "hmac",
    pullPublicKey: pull.publicKey,
    uploadPublicKey: upload.publicKey,
    recipientKeyId: "recipient",
  });
  const pair = await crypto.subtle.generateKey("X25519", true, ["deriveBits"]);
  if (!("privateKey" in pair)) throw Error("Expected key pair");
  const other = await crypto.subtle.generateKey("X25519", true, ["deriveBits"]);
  if (!("privateKey" in other)) throw Error("Expected key pair");
  const body = await sealCustomerEnvelope(scope, "recipient", pair.publicKey, {
    receivedAt: 123,
    headers: { "x-hub-signature-256": signature },
    body: Buffer.from(marker),
  });
  expect((await f.post(url, body)).status).toBe(401);
  const request = (privateKey: string) =>
    f.signed({ handle, privateKey }, "POST", new URL(url).pathname, body);
  expect((await f.fetch(request(pull.privateKey))).status).toBe(401);
  expect((await f.fetch(request(upload.privateKey))).status).toBe(200);
  expect((await f.fetch(request(upload.privateKey))).status).toBe(200);
  const page = (await (await f.pull({ handle, privateKey: pull.privateKey })).json()) as {
    deliveries: { packet: unknown }[];
  };
  expect(page).toMatchObject({
    head: 1,
    deliveries: [
      { seq: 1, packet: { v: 1, mode: "customer", endpointId: "events", deliveryId: 1 } },
    ],
  });
  expect(JSON.stringify(page)).not.toContain(signature);
  const packet = page.deliveries[0]?.packet;
  const opened = await openCustomerEnvelope(scope, "recipient", pair.privateKey, packet);
  expect(proof(opened.body)).toBe(opened.headers["x-hub-signature-256"]);
  expect(Buffer.from(opened.body).toString()).toBe(marker);
  await expect(
    openCustomerEnvelope(scope, "recipient", other.privateKey, packet),
  ).rejects.toThrow();
  await expect(
    openCustomerEnvelope({ ...scope, teamId: "other" }, "recipient", pair.privateKey, packet),
  ).rejects.toThrow();
  expect(f.generate).not.toHaveBeenCalled();
  expect(f.decrypt).not.toHaveBeenCalled();
});

it("acks customer deliveries only after the existing relay client durably accepts the decrypted bytes", async () => {
  const f = fixture();
  const scope = f.scope();
  const pull = generateRelayKeys();
  const upload = generateRelayKeys();
  const { handle, url } = f.relay.register({
    ...scope,
    mode: "customer",
    coordinator: "customer",
    auth: "hmac",
    pullPublicKey: pull.publicKey,
    uploadPublicKey: upload.publicKey,
    recipientKeyId: "recipient",
  });
  const pair = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]);
  if (!("privateKey" in pair)) throw Error("Expected key pair");
  const body = await sealCustomerEnvelope(scope, "recipient", pair.publicKey, {
    receivedAt: 123,
    headers: { "x-hub-signature-256": signature },
    body: Buffer.from(marker),
  });
  expect(
    (
      await f.fetch(
        f.signed({ handle, privateKey: upload.privateKey }, "POST", new URL(url).pathname, body),
      )
    ).status,
  ).toBe(200);
  const conn = { origin, now: f.now, fetch: f.fetch };
  const endpoint = { endpointId: handle, privateKey: pull.privateKey, sourceId: "test-source" };
  const client = customerRelayClient(conn, endpoint, scope, (id) =>
    id === "recipient" ? pair : undefined,
  );
  expect(await client.process(0, async () => false)).toMatchObject({ through: 0 });
  expect(
    await client.process(0, async (delivery, seq) => {
      expect(seq).toBe(1);
      expect(delivery.sourceId).toBe("test-source");
      expect(proof(delivery.body)).toBe(delivery.headers["x-hub-signature-256"]);
      return true;
    }),
  ).toMatchObject({ through: 1 });
  expect(await client.pull(0)).toMatchObject({
    deliveries: [],
    missing: [{ from: 1, through: 1 }],
  });
});
