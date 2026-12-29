import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { registerEndpoint, relayClient } from "@agentrail/relay";
import { serveBun } from "@agentrail/server/serve-bun";
import { serveNode } from "@agentrail/server/serve-node";
import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import { run } from "../src/main.ts";
import { relay } from "../src/relay.ts";

const token = "test-token-relay";
const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));

function serveArgs(...argv: string[]) {
  const result = parseArgs(["relay", "serve", ...argv]);
  if (result.command !== "relay") throw Error(JSON.stringify(result));
  return result.args;
}

async function roundTrip(origin: string, publicOrigin = origin) {
  const conn = { origin };
  const { endpoint, url } = await registerEndpoint(conn, "sentry_test", token);
  const path = `/h/${endpoint.endpointId}`;
  expect(url).toBe(`${publicOrigin}${path}`);
  const body = JSON.stringify({ action: "created", id: "test-event" });
  const result = await fetch(new URL(path, origin), {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-webhook": "synthetic" },
    body,
  });
  expect(result.status).toBe(200);
  const client = relayClient(conn, endpoint);
  const page = await client.pull(0);
  expect(page.deliveries).toHaveLength(1);
  expect(page.deliveries[0]).toMatchObject({
    seq: 1,
    delivery: { sourceId: "sentry_test", headers: { "x-test-webhook": "synthetic" } },
  });
  expect(page.deliveries[0]?.delivery.body.toString()).toBe(body);
  await client.ack(1);
  expect(await client.pull(1)).toEqual({ deliveries: [], missing: [], dropped: 0 });
  return endpoint;
}

function ready(line: string) {
  const value = JSON.parse(line) as { ready: boolean; url: string; host: string; port: number };
  expect(value.port).toBeGreaterThan(0);
  expect(value).toEqual({
    ready: true,
    url: `http://127.0.0.1:${value.port}`,
    host: "127.0.0.1",
    port: value.port,
  });
  return value;
}

function launch(args: string[], env: Record<string, string | undefined>, cwd = process.cwd()) {
  const child = spawn(process.execPath, [bin, "relay", "serve", ...args], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const lines = createInterface({ input: child.stdout });
  const first = once(lines, "line", { signal: AbortSignal.timeout(15_000) }).then(
    ([line]) => String(line),
    () => "",
  );
  const done = once(child, "close").then(([code, signal]) => ({ code, signal, stdout, stderr }));
  return {
    child,
    done,
    async ready() {
      const line = await Promise.race([first, done.then(() => "")]);
      expect(line, stderr).not.toBe("");
      return ready(line);
    },
    async stop(signal: NodeJS.Signals) {
      child.kill(signal);
      const timeout = setTimeout(() => child.kill("SIGKILL"), 5_000);
      try {
        return await done;
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}

const testEnv = { ...process.env, FACTORY_RELAY_TOKEN: token };

describe("factory relay serve", () => {
  it("parses defaults, explicit values and both database modes", () => {
    expect(serveArgs("--memory")).toEqual({
      host: "127.0.0.1",
      port: 8080,
      database: { kind: "memory" },
      tokenEnv: "FACTORY_RELAY_TOKEN",
      readyJson: false,
    });
    expect(
      serveArgs(
        "--host=[::1]",
        "--port",
        "0",
        "--db",
        "relay.sqlite",
        "--token-env=RELAY_TEST_TOKEN",
        "--ready-json",
        "--public-origin",
        "https://relay.example.test/",
      ),
    ).toEqual({
      host: "::1",
      port: 0,
      database: { kind: "sqlite", path: "relay.sqlite" },
      tokenEnv: "RELAY_TEST_TOKEN",
      readyJson: true,
      publicOrigin: "https://relay.example.test",
    });
  });

  it("shows relay usage from both help forms", () => {
    for (const args of [["--help"], ["serve", "--help"]]) {
      const result = run(["relay", ...args], { cwd: "." });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("factory relay serve");
      expect(result.stdout).toContain("FACTORY_RELAY_TOKEN");
    }
    expect(run(["--help"], { cwd: "." }).stdout).toContain("factory relay serve");
  });

  it.each([
    [[], "--db"],
    [["--memory", "--db", "relay.sqlite"], "--db"],
    [["--db", "--ready-json"], "--db"],
    [["--db", ":memory:"], "--db"],
    [["--memory", "--port"], "--port"],
    [["--memory", "--port=-1"], "--port"],
    [["--memory", "--port=65536"], "--port"],
    [["--memory", "--port=1e3"], "--port"],
    [["--memory", "--host=0.0.0.0"], "--public-origin"],
    [["--memory", "--host=::"], "--public-origin"],
    [["--memory", "--host=http://localhost"], "--host"],
    [["--memory", "--host=localhost:80"], "--host"],
    [["--memory", "--host=127.1"], "--host"],
    [["--memory", "--host=host name"], "--host"],
    [["--memory", "--token-env=BAD-NAME"], "--token-env"],
    [["--memory", "--public-origin=http://relay.example.test"], "--public-origin"],
    [["--memory", "--wat"], "unknown"],
  ] as const)("rejects invalid arguments %j", (args, message) => {
    const result = parseArgs(["relay", "serve", ...args]);
    expect(result).toMatchObject({ command: "error", message: expect.stringContaining(message) });
  });

  it("refuses a raw token without echoing it", () => {
    for (const args of [["--token", token], [`--token=${token}`]]) {
      const result = run(["relay", "serve", "--memory", ...args], { cwd: "." });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("--token-env");
      expect(result.stderr).not.toContain(token);
    }
  });

  it("runs in process and advertises the HTTPS origin through registration", async () => {
    const args = serveArgs(
      "--memory",
      "--port=0",
      "--ready-json",
      "--token-env=RELAY_TEST_TOKEN",
      "--public-origin=https://relay.example.test",
    );
    const stopped = Promise.withResolvers<string>();
    const listening = Promise.withResolvers<string>();
    const errors: string[] = [];
    const running = relay(args, {
      cwd: process.cwd(),
      env: { RELAY_TEST_TOKEN: `  ${token}\n` },
      serve: process.versions.bun ? serveBun : serveNode,
      sqlite: () => {
        throw Error("memory mode must not load SQLite");
      },
      out: listening.resolve,
      err: (message) => errors.push(message),
      stop: stopped.promise,
    });
    try {
      const line = await Promise.race([listening.promise, running.then(() => errors.join(""))]);
      await roundTrip(ready(line).url, "https://relay.example.test");
    } finally {
      stopped.resolve("SIGTERM");
      expect(await running).toBe(0);
    }
    expect(errors).toEqual([]);
  });

  it("runs the memory relay from the binary and stops on SIGTERM", async () => {
    const proc = launch(["--port", "0", "--memory", "--ready-json"], testEnv);
    try {
      await roundTrip((await proc.ready()).url);
    } finally {
      expect(await proc.stop("SIGTERM")).toMatchObject({ code: 0, signal: null, stderr: "" });
    }
  }, 25_000);

  it("persists registrations, sequence and acknowledgements in a SQLite file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factory-relay-"));
    const args = ["--port", "0", "--db", "private/relay.sqlite", "--ready-json"];
    try {
      const first = launch(args, testEnv, dir);
      let endpoint: Awaited<ReturnType<typeof roundTrip>>;
      try {
        endpoint = await roundTrip((await first.ready()).url);
        expect(statSync(join(dir, "private", "relay.sqlite")).mode & 0o777).toBe(0o600);
        expect(statSync(join(dir, "private")).mode & 0o777).toBe(0o700);
      } finally {
        expect(await first.stop("SIGTERM")).toMatchObject({ code: 0, signal: null });
      }
      const second = launch(args, testEnv, dir);
      try {
        const origin = (await second.ready()).url;
        const client = relayClient({ origin }, endpoint);
        expect(await client.pull(1)).toMatchObject({ deliveries: [] });
        const response = await fetch(`${origin}/h/${endpoint.endpointId}`, {
          method: "POST",
          body: "after restart",
        });
        expect(response.status).toBe(200);
        expect((await client.pull(0)).deliveries.map(({ seq }) => seq)).toEqual([2]);
      } finally {
        expect(await second.stop("SIGINT")).toMatchObject({ code: 0, signal: null });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  it.each([undefined, "   ", " short-secret "])(
    "refuses an absent or short registration token",
    async (value) => {
      const proc = launch(["--port", "0", "--memory", "--ready-json"], {
        ...testEnv,
        FACTORY_RELAY_TOKEN: value,
      });
      const timeout = setTimeout(() => proc.child.kill("SIGKILL"), 15_000);
      try {
        const result = await proc.done;
        expect(result.stderr).not.toContain("short-secret");
        expect(result).toMatchObject({
          code: 1,
          signal: null,
          stdout: "",
          stderr: expect.stringContaining("FACTORY_RELAY_TOKEN"),
        });
      } finally {
        clearTimeout(timeout);
      }
    },
    20_000,
  );
});
