import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CSP } from "@agentrail/server";
import { StoreUnavailable } from "@agentrail/store";
import { getCurrentScope, SDK_VERSION } from "@sentry/core";
import { afterEach, expect, it, vi } from "vitest";
import { createHostedApp } from "../src/index.ts";
import { captureError, routeLabel } from "../src/report.ts";
import { parseDsn, sentryOptions } from "../src/sentry.ts";
import { fixture, model } from "./fixture.ts";

const webDir = fileURLToPath(new URL("../../web/", import.meta.url));
const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
const dsn = "https://test_token_public@o1.ingest.us.sentry.io/2";
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

it("stays off without a DSN and refuses one that isn't public", () => {
  expect(sentryOptions({})).toBeUndefined();
  expect(sentryOptions({ HOSTED_SENTRY_DSN: " " })).toBeUndefined();
  for (const bad of [
    "test-token-org",
    "https://o1.ingest.us.sentry.io/2",
    "https://test-token-dashed@o1.ingest.us.sentry.io/2",
    "https://test_token_public:test_token_secret@o1.ingest.us.sentry.io/2",
    "http://test_token_public@o1.ingest.us.sentry.io/2",
    "https://test_token_public@o1.ingest.us.sentry.io/project",
  ])
    expect(() => parseDsn("HOSTED_SENTRY_DSN", bad)).toThrow("HOSTED_SENTRY_DSN");
});

it("samples a tenth of production traces and never the polling routes", () => {
  const sample = (env: string, path: string) =>
    sentryOptions({ HOSTED_SENTRY_DSN: dsn, NODE_ENV: env })?.tracesSampler?.({
      name: "GET",
      attributes: { "url.path": path },
      inheritOrSampleWith: (rate: number) => rate,
    });
  expect(sample("production", "/api/v0/runs")).toBe(0.1);
  expect(sample("development", "/api/v0/runs")).toBe(1);
  for (const path of ["/healthz", "/api/hosted/runner/claim", "/api/v0/events"])
    expect(sample("development", path)).toBe(0);
});

it("redacts credentials from error text", () => {
  const scrubbed = sentryOptions({ HOSTED_SENTRY_DSN: dsn })?.beforeSend?.(
    {
      type: undefined,
      message: "Bearer test-token-a",
      exception: { values: [{ type: "Error", value: "clone https://me:test-token-b@host/x" }] },
      breadcrumbs: [{ message: "used ghp_testtokenc" }],
    },
    {},
  );
  expect(JSON.stringify(scrubbed)).not.toMatch(/test-?token/);
});

it("groups routes by shape", () => {
  expect(routeLabel("/api/v0/runs/r_1a2b/actions")).toBe("/api/v0/runs/:id/actions");
  expect(routeLabel("/api/v0/blobs/sha256:0f")).toBe("/api/v0/blobs/:id");
  expect(routeLabel("/")).toBe("/");
});

it("gives the browser its DSN and allows only that connection", async () => {
  const f = await fixture({ webDir, webSentry: { dsn, environment: "test", release: "abc123" } });
  cleanup.push(() => f.close());
  const c = f.client();
  expect((await c.json<{ sentry?: unknown }>("GET", "/api/hosted/session")).sentry).toEqual({
    dsn,
    environment: "test",
    release: "abc123",
  });
  expect((await c.request("GET", "/")).headers.get("content-security-policy")).toBe(
    CSP.replace("connect-src 'self'", "connect-src 'self' https://o1.ingest.us.sentry.io"),
  );
  await expect(
    createHostedApp({ webSentry: { dsn: "test-token-org", environment: "test" } }),
  ).rejects.toThrow("HOSTED_SENTRY_WEB_DSN");
});

function captures() {
  const captured = vi.fn();
  const scope = getCurrentScope();
  const previous = scope.getClient();
  scope.setClient({ captureException: captured } as never);
  cleanup.push(() => scope.setClient(previous));
  return captured;
}

it("captures a database outage once a minute and every other error", () => {
  const captured = captures();
  let now = Date.now() + 3_600_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  cleanup.push(() => clock.mockRestore());
  const outage = () => captureError(new StoreUnavailable("no connection"));
  outage();
  outage();
  captureError(new Error("not started", { cause: new StoreUnavailable("no answer") }));
  expect(captured).toHaveBeenCalledTimes(1);
  captureError(Error("first"));
  captureError(Error("second"));
  expect(captured).toHaveBeenCalledTimes(3);
  now += 60_000;
  outage();
  expect(captured).toHaveBeenCalledTimes(4);
});

it("captures unexpected errors and leaves refusals alone", async () => {
  const captured = captures();

  const f = await fixture({
    verifyCredential: async () => {
      throw Error("provider unavailable");
    },
  });
  cleanup.push(() => f.close());
  const c = f.client();
  expect((await c.request("GET", "/api/hosted/workspaces")).status).toBe(401);
  expect(captured).not.toHaveBeenCalled();
  await c.register();
  const keys = `/api/hosted/workspaces/${(await c.workspace()).id}/model-keys`;
  const { key } = await c.json<{ key: { id: string } }>("PUT", keys, model);
  expect((await c.request("POST", `${keys}/${key.id}/verify`, {})).status).toBe(500);
  expect(captured).toHaveBeenCalledTimes(1);
  expect(captured.mock.calls[0]?.[0]).toMatchObject({ message: "provider unavailable" });
});

/** Runs the real entry point against a local endpoint that records what Sentry would receive. */
async function runServer(env: Record<string, string>) {
  let received = "";
  const ingest = createServer((req, res) => {
    req.on("data", (chunk) => {
      received += chunk;
    });
    req.on("end", () => res.end("{}"));
  });
  await new Promise<void>((done) => ingest.listen(0, "127.0.0.1", done));
  const dir = await mkdtemp(join(tmpdir(), "sf-hosted-sentry-"));
  const child = spawn(process.execPath, [bin], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      HOST: "127.0.0.1",
      PORT: "0",
      HOSTED_DATA_DIR: dir,
      HOSTED_SENTRY_DSN: `http://test_token_public@127.0.0.1:${(ingest.address() as AddressInfo).port}/1`,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      output += chunk;
    });
  const exit = new Promise<number | null>((done) => child.on("exit", done));
  cleanup.push(async () => {
    child.kill("SIGKILL");
    ingest.closeAllConnections();
    ingest.close();
    await rm(dir, { recursive: true, force: true });
  });
  const until = async <T>(read: () => T | undefined | null | false) => {
    for (let i = 0; i < 200; i++) {
      const value = read();
      if (value) return value;
      await new Promise((done) => setTimeout(done, 50));
    }
    throw Error(`Timed out. Server output:\n${output}`);
  };
  return { child, exit, until, output: () => output, received: () => received };
}

it("reports a failed start and still exits with an error", async () => {
  const server = await runServer({ HOSTED_EXECUTOR: "e2b" });
  expect(await server.exit).not.toBe(0);
  expect(server.received()).toContain("Missing credentials for hosted executor");
}, 20_000);

it("sends traces without request data and flushes on shutdown", async () => {
  const server = await runServer({});
  const port = await server.until(() => /listening on port (\d+)/.exec(server.output())?.[1]);
  const origin = `http://127.0.0.1:${port}`;
  const response = await fetch(`${origin}/api/hosted/auth/register?code=planted-query`, {
    method: "POST",
    headers: {
      origin,
      "content-type": "application/json",
      "x-planted": "planted-header",
      cookie: "other=planted-cookie",
    },
    body: JSON.stringify({
      email: "planted-email@example.test",
      password: "planted-password",
      name: "planted-name",
    }),
  });
  expect(response.status).toBe(201);
  server.child.kill("SIGTERM");
  expect(await server.exit).toBe(0);
  expect(server.received()).toContain("POST /api/hosted/auth/register");
  expect(server.received()).not.toContain("planted");
}, 20_000);

it("shares one SDK version between the app and the runtime SDKs", async () => {
  // Each version keeps its own client, so a mismatch would drop every captureError call.
  expect((await import("@sentry/node")).SDK_VERSION).toBe(SDK_VERSION);
  expect((await import("@sentry/bun")).SDK_VERSION).toBe(SDK_VERSION);
});
