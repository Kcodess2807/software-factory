import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  createPreviewIngress,
  mintPreviewGrant,
  verifyPreviewGrant,
} from "@agentrail/sandbox/preview";
import { expect, it } from "vitest";

const key = { runId: "run-1", headSha: "a".repeat(40), port: 3000, secret: "test-token-grant" };
const other = "b".repeat(40);

it("accepts only the exact signed binding strictly before expiry", () => {
  const token = mintPreviewGrant({ ...key, ttlMs: 30_000 });
  const expiry = Number(token.split(".")[0]);
  expect(verifyPreviewGrant(token, { ...key, now: expiry - 1 })).toBe(true);
  expect(verifyPreviewGrant(token, { ...key, now: expiry })).toBe(false);
  for (const changed of [
    { port: 3001 },
    { runId: "run-2" },
    { headSha: other },
    { secret: "test-token-other" },
  ])
    expect(verifyPreviewGrant(token, { ...key, ...changed })).toBe(false);
  for (const forged of [
    "",
    `${token}=`,
    `${token}.`,
    `0${token}`,
    token.replace(String(expiry), String(expiry + 1)),
  ])
    expect(verifyPreviewGrant(forged, key)).toBe(false);
  for (const invalid of [{ ttlMs: 0 }, { secret: "" }, { port: 65536 }, { headSha: "bad" }])
    expect(() => mintPreviewGrant({ ...key, ttlMs: 10, ...invalid })).toThrow();
});

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  return new URL(`http://127.0.0.1:${address.port}`);
}

it("rejects missing, expired, stale and forged credentials before connecting to the workload", async () => {
  const requests: unknown[] = [];
  const app = createServer((req, res) => {
    requests.push([req.url, req.headers.authorization]);
    res.end("ok");
  });
  const upstream = await listen(app);
  const { server, token } = createPreviewIngress({ ...key, ttlMs: 30_000, upstream });
  try {
    const url = new URL("/check", await listen(server));
    const send = (value: string) => fetch(url, { headers: { Authorization: `Bearer ${value}` } });
    const expired = mintPreviewGrant({ ...key, ttlMs: 1 });
    await delay(5);
    expect((await fetch(url)).status).toBe(401);
    for (const bad of [
      expired,
      mintPreviewGrant({ ...key, headSha: other, ttlMs: 30_000 }),
      `${token}x`,
    ])
      expect((await send(bad)).status).toBe(403);
    expect(requests).toEqual([]);
    expect(await (await send(token)).text()).toBe("ok");
    expect(requests).toEqual([["/check", undefined]]);
  } finally {
    server.close();
    app.close();
  }
});
