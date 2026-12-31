import { spawn as spawnProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_ROUTES } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  type ChildLike,
  ENGINE_START_TIMEOUT_MS,
  type EngineStatus,
  parseReady,
  replaceableEngine,
  type Spawn,
  superviseEngine,
} from "../src/supervisor.ts";

describe("replacing the desktop engine", () => {
  it("coalesces overlapping reconnects and starts only the latest configuration", async () => {
    const events: string[] = [];
    let project = "one";
    const engine = replaceableEngine(() => {
      const name = project;
      return {
        start() {
          events.push(`start ${name}`);
        },
        async stop() {
          events.push(`stop ${name}`);
        },
      };
    });
    engine.start();
    project = "two";
    const first = engine.reconnect();
    project = "three";
    await Promise.all([first, engine.reconnect()]);
    await engine.stop();
    expect(events).toEqual(["start one", "stop one", "start three", "stop three"]);
  });

  it("does not launch a replacement if the app quits during the stop", async () => {
    let starts = 0;
    let stops = 0;
    const engine = replaceableEngine(() => ({
      start() {
        starts++;
      },
      async stop() {
        stops++;
      },
    }));
    engine.start();
    await Promise.all([engine.reconnect(), engine.stop()]);
    await engine.reconnect();
    expect([starts, stops]).toEqual([1, 1]);
  });
});

/** A manual clock for the supervisor's timers. */
function fakeClock() {
  let now = 0;
  let next = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimer(fn: () => void, ms: number) {
      const id = next++;
      timers.set(id, { at: now + ms, fn });
      return () => timers.delete(id);
    },
    advance(ms: number) {
      const end = now + ms;
      while (true) {
        const due = [...timers.entries()]
          .filter(([, t]) => t.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
    pending: () => timers.size,
  };
}

interface FakeChild extends ChildLike {
  args: string[];
  signals: string[];
  print(text: string): void;
  printErr(text: string): void;
  exit(code: number | null, signal?: string | null): void;
}

function fakeSpawner() {
  const children: FakeChild[] = [];
  let pid = 100;
  const spawn: Spawn = (_command, args) => {
    const out: ((t: string) => void)[] = [];
    const err: ((t: string) => void)[] = [];
    const exit: ((c: number | null, s: string | null) => void)[] = [];
    const child: FakeChild = {
      pid: pid++,
      args,
      signals: [],
      onStdout: (l) => out.push(l),
      onStderr: (l) => err.push(l),
      onExit: (l) => exit.push(l),
      kill(signal) {
        child.signals.push(signal);
      },
      print: (t) => {
        for (const l of out) l(t);
      },
      printErr: (t) => {
        for (const l of err) l(t);
      },
      exit: (code, signal = null) => {
        for (const l of exit) l(code, signal);
      },
    };
    children.push(child);
    return child;
  };
  return { spawn, children };
}

function setup(extra: Partial<Parameters<typeof superviseEngine>[0]> = {}) {
  const clock = fakeClock();
  const { spawn, children } = fakeSpawner();
  const statuses: EngineStatus[] = [];
  const logs: string[] = [];
  const sup = superviseEngine({
    command: ["factory"],
    args: ["--demo"],
    parentPid: 4242,
    spawn,
    now: clock.now,
    setTimer: clock.setTimer,
    onStatus: (s) => statuses.push(s),
    log: (l) => logs.push(l),
    ...extra,
  });
  const last = () => statuses[statuses.length - 1] as EngineStatus;
  return { clock, children, statuses, logs, sup, last };
}

const NEW = ["--ready-json", "--parent-pid", "4242"];
const READY = (port: number, version = "0.4.0") =>
  `${JSON.stringify({ event: "ready", url: `http://127.0.0.1:${port}`, port, version })}\n`;

it("falls back once on Solo initialization failure and keeps the workspace supervised", () => {
  const failures: string[] = [];
  const { sup, children, clock, last } = setup({
    args: ["--agents", "--local"],
    startupFallback: {
      args: ["--state-dir", "/state"],
      cwd: "/support",
      onFailure: (reason) => failures.push(reason),
    },
  });
  sup.start();
  children[0]?.printErr("factory up: max_cost_usd is set without a fallback price\n");
  children[0]?.printErr(
    "factory up: cannot read .factory/factory.yaml: invalid sequence\n\ntest: [a,b\n\n^\n",
  );
  children[0]?.exit(1);
  expect(failures).toEqual(["factory up: cannot read .factory/factory.yaml: invalid sequence"]);
  expect(children[1]?.args).toEqual(["up", "--port", "0", ...NEW, "--state-dir", "/state"]);
  children[1]?.print(READY(5123));
  expect(last().state).toBe("running");
  children[1]?.exit(1);
  clock.advance(1000);
  expect(children[2]?.args).not.toContain("--agents");
  expect(failures).toHaveLength(1);
});

it("keeps retrying with agents if a restart fails after Solo was ready", () => {
  const failures: string[] = [];
  const { sup, children, clock, last } = setup({
    args: ["--agents", "--local"],
    startupFallback: {
      args: ["--state-dir", "/state"],
      cwd: "/support",
      onFailure: (reason) => failures.push(reason),
    },
  });
  sup.start();
  children[0]?.print(READY(5123));
  children[0]?.exit(1);
  clock.advance(1000);
  children[1]?.exit(1);
  expect(last()).toMatchObject({ state: "restarting", retryInMs: 2000 });
  clock.advance(2000);
  expect(children[2]?.args).toEqual(["up", "--port", "5123", ...NEW, "--agents", "--local"]);
  children[2]?.print(READY(5123));
  expect(last().state).toBe("running");
  expect(failures).toEqual([]);
});

describe("parseReady", () => {
  it("reads the JSON ready line and the old serving line", () => {
    expect(parseReady(READY(5123).trim())).toEqual({
      url: "http://127.0.0.1:5123",
      port: 5123,
      version: "0.4.0",
    });
    expect(parseReady('{"event":"ready","url":"http://127.0.0.1:9","port":9}')).toEqual({
      url: "http://127.0.0.1:9",
      port: 9,
    });
    expect(parseReady("factory up: serving http://127.0.0.1:7347")).toEqual({
      url: "http://127.0.0.1:7347",
      port: 7347,
    });
  });

  it("refuses anything else", () => {
    for (const line of [
      "",
      "{",
      "null",
      '"ready"',
      '{"event":"stopped","url":"http://127.0.0.1:9","port":9}',
      '{"event":"ready","url":"http://127.0.0.1:9","port":10}',
      '{"event":"ready","url":"http://0.0.0.0:9","port":9}',
      '{"event":"ready","url":"http://127.0.0.1:9/x","port":9}',
      '{"event":"ready","url":"http://127.0.0.1:9","port":"9"}',
      "factory up: serving http://example.com:80",
      "  store:   in memory",
    ])
      expect(parseReady(line), line).toBeUndefined();
  });
});

describe("superviseEngine", () => {
  it("passes --ready-json and --parent-pid, and learns URL and version from the JSON line", () => {
    const { children, sup, last } = setup();
    sup.start();
    expect(children[0]?.args).toEqual(["up", "--port", "0", ...NEW, "--demo"]);
    children[0]?.print(READY(51234));
    expect(last()).toMatchObject({
      state: "running",
      url: "http://127.0.0.1:51234",
      version: "0.4.0",
      protocol: "ready-json",
    });
    // The human line that follows changes nothing.
    children[0]?.print("factory up: serving http://127.0.0.1:51234\n");
    expect(last().state).toBe("running");
  });

  it("an older factory that refuses the new flags is started again at once without them", () => {
    const { children, sup, last, clock, logs } = setup();
    sup.start();
    children[0]?.printErr("factory: unknown option: --ready-json\n\nfactory: the CLI\n");
    children[0]?.exit(2);
    // No backoff: the second start is immediate, and isn't counted as a restart.
    expect(children).toHaveLength(2);
    expect(children[1]?.args).toEqual(["up", "--port", "0", "--demo"]);
    expect(last()).toMatchObject({ state: "starting", restarts: 0 });
    expect(logs.some((l) => l.includes("starting it without them"))).toBe(true);
    children[1]?.print("factory up: serving http://127.0.0.1:40001\n");
    expect(last()).toMatchObject({
      state: "running",
      url: "http://127.0.0.1:40001",
      protocol: "legacy",
    });
    expect(last().version).toBeUndefined();
    // Later restarts stay legacy.
    children[1]?.exit(1);
    clock.advance(1000);
    expect(children[2]?.args).toEqual(["up", "--port", "40001", "--demo"]);
  });

  it("an unknown --parent-pid alone also means an older factory", () => {
    const { children, sup } = setup();
    sup.start();
    children[0]?.printErr("factory: unknown option: --parent-pid\n");
    children[0]?.exit(2);
    expect(children[1]?.args).toEqual(["up", "--port", "0", "--demo"]);
  });

  it("an ordinary failed start keeps the new flags and backs off", () => {
    const { children, sup, clock } = setup();
    sup.start();
    children[0]?.printErr("factory up: unknown option: --bogus\n");
    children[0]?.exit(2);
    expect(children).toHaveLength(1);
    clock.advance(1000);
    expect(children[1]?.args).toEqual(["up", "--port", "0", ...NEW, "--demo"]);
  });

  it("legacy: true starts the old way from the first launch", () => {
    const { children, sup, last } = setup({ legacy: true });
    sup.start();
    expect(children[0]?.args).toEqual(["up", "--port", "0", "--demo"]);
    children[0]?.print("factory up: serving http://127.0.0.1:40002\n");
    expect(last().protocol).toBe("legacy");
  });

  it("starts on port 0 and learns the URL from the serving line, even split across chunks", () => {
    const { children, sup, last, logs } = setup();
    sup.start();
    expect(children[0]?.args).toEqual(["up", "--port", "0", ...NEW, "--demo"]);
    expect(last().state).toBe("starting");
    children[0]?.print("factory up: serving http://127.0");
    children[0]?.print(".0.1:51234\n  store:   in memory\n");
    expect(last()).toMatchObject({ state: "running", url: "http://127.0.0.1:51234", pid: 100 });
    expect(logs).toContain("[engine]   store:   in memory");
  });

  it("restarts a crashed engine on the same port, with growing backoff", () => {
    const { children, sup, last, clock } = setup();
    sup.start();
    children[0]?.print("factory up: serving http://127.0.0.1:51234\n");
    children[0]?.exit(1);
    expect(last()).toMatchObject({ state: "restarting", retryInMs: 1000, restarts: 1 });
    expect(last().lastExit).toMatchObject({ code: 1, signal: null });
    clock.advance(999);
    expect(children).toHaveLength(1);
    clock.advance(1);
    expect(children[1]?.args).toEqual(["up", "--port", "51234", ...NEW, "--demo"]);
    children[1]?.exit(1);
    expect(last().retryInMs).toBe(2000);
    clock.advance(2000);
    children[2]?.exit(null, "SIGKILL");
    expect(last().retryInMs).toBe(4000);
    expect(last().restarts).toBe(3);
  });

  it("caps the backoff and resets it after a stable run", () => {
    const { children, sup, last, clock } = setup({ maxBackoffMs: 3000, stableMs: 60_000 });
    sup.start();
    for (let i = 0; i < 4; i++) {
      children[i]?.exit(1);
      clock.advance(last().retryInMs ?? 0);
    }
    expect(last().state).toBe("starting");
    children[4]?.exit(1);
    expect(last().retryInMs).toBe(3000);
    clock.advance(3000);
    children[5]?.print("factory up: serving http://127.0.0.1:5000\n");
    clock.advance(60_000);
    children[5]?.exit(1);
    expect(last().retryInMs).toBe(1000);
  });

  it("takes any free port when its old one was taken", () => {
    const { children, sup, clock } = setup();
    sup.start();
    children[0]?.print("factory up: serving http://127.0.0.1:51234\n");
    children[0]?.exit(1);
    clock.advance(1000);
    children[1]?.printErr(
      "factory up: port 51234 on 127.0.0.1 is already in use. Stop whatever is using it\n",
    );
    children[1]?.exit(1);
    clock.advance(2000);
    expect(children[2]?.args).toEqual(["up", "--port", "0", ...NEW, "--demo"]);
  });

  it("kills a start that never says it is serving, then restarts", () => {
    const { children, sup, last, clock } = setup({ startTimeoutMs: 20_000 });
    sup.start();
    clock.advance(20_000);
    expect(children[0]?.signals).toEqual(["SIGKILL"]);
    children[0]?.exit(null, "SIGKILL");
    expect(last().state).toBe("restarting");
  });

  it("stops with SIGTERM, escalates to SIGKILL, and does not restart", async () => {
    const { children, sup, last, clock } = setup({ killTimeoutMs: 5000 });
    sup.start();
    children[0]?.print("factory up: serving http://127.0.0.1:51234\n");
    const stopped = sup.stop();
    expect(children[0]?.signals).toEqual(["SIGTERM"]);
    expect(last().state).toBe("stopping");
    clock.advance(5000);
    expect(children[0]?.signals).toEqual(["SIGTERM", "SIGKILL"]);
    children[0]?.exit(null, "SIGKILL");
    await stopped;
    expect(last().state).toBe("stopped");
    clock.advance(60_000);
    expect(children).toHaveLength(1);
  });

  it("stop during a backoff cancels the restart", async () => {
    const { children, sup, last, clock } = setup();
    sup.start();
    children[0]?.exit(1);
    await sup.stop();
    expect(last().state).toBe("stopped");
    clock.advance(60_000);
    expect(children).toHaveLength(1);
  });

  it("restart() stops and starts at once, without backoff", async () => {
    const { children, sup, last } = setup();
    sup.start();
    children[0]?.print("factory up: serving http://127.0.0.1:51234\n");
    const restarting = sup.restart();
    children[0]?.exit(0, null);
    await restarting;
    expect(children).toHaveLength(2);
    expect(children[1]?.args).toEqual(["up", "--port", "51234", ...NEW, "--demo"]);
    expect(last()).toMatchObject({ state: "starting", restarts: 0 });
  });

  it("a spawn that throws is retried like a crash", () => {
    const clock = fakeClock();
    const statuses: EngineStatus[] = [];
    let calls = 0;
    const sup = superviseEngine({
      command: ["missing"],
      spawn: () => {
        calls++;
        throw new Error("ENOENT");
      },
      now: clock.now,
      setTimer: clock.setTimer,
      onStatus: (s) => statuses.push(s),
    });
    sup.start();
    expect(statuses.at(-1)?.state).toBe("restarting");
    clock.advance(1000);
    expect(calls).toBe(2);
  });
});

// The real child process, through node:child_process on whichever runtime runs the tests.
describe("superviseEngine with a real process", () => {
  it("starts, restarts after a crash, and stops", async () => {
    const fixture = join(import.meta.dirname, "fixtures", "fake-up.mjs");
    const dir = mkdtempSync(join(tmpdir(), "sf-p1-16-sup-"));
    const statuses: EngineStatus[] = [];
    const logs: string[] = [];
    const sup = superviseEngine({
      command: [process.execPath, fixture],
      args: ["--crash-after-ms", "150", "--crash-marker", join(dir, "crashed")],
      minBackoffMs: 20,
      onStatus: (s) => statuses.push(s),
      log: (l) => logs.push(l),
    });
    const waitFor = (pred: () => boolean, ms = 5000) =>
      new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + ms;
        const tick = () =>
          pred()
            ? resolve()
            : Date.now() > deadline
              ? reject(new Error(`timed out; logs:\n${logs.join("\n")}`))
              : setTimeout(tick, 10);
        tick();
      });
    sup.start();
    await waitFor(() => statuses.some((s) => s.state === "running"));
    const first = statuses.find((s) => s.state === "running");
    expect(first?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    await waitFor(() => statuses.filter((s) => s.state === "running").length >= 2);
    const second = statuses.filter((s) => s.state === "running")[1];
    expect(second?.url).toBe(first?.url);
    await sup.stop();
    rmSync(dir, { recursive: true, force: true });
    expect(sup.status.state).toBe("stopped");
    expect(logs.some((l) => l.includes("[engine:err] fake-up: crashing"))).toBe(true);
    expect(statuses.find((s) => s.state === "running")).toMatchObject({
      protocol: "ready-json",
      version: "0.0.0-fake",
    });
  });

  it("falls back to an older factory's serving line", async () => {
    const fixture = join(import.meta.dirname, "fixtures", "fake-up.mjs");
    const statuses: EngineStatus[] = [];
    const logs: string[] = [];
    const sup = superviseEngine({
      command: [process.execPath, fixture],
      args: ["--legacy"],
      onStatus: (s) => statuses.push(s),
      log: (l) => logs.push(l),
    });
    sup.start();
    await waitUntil(() => statuses.some((s) => s.state === "running"), logs);
    expect(statuses.find((s) => s.state === "running")).toMatchObject({ protocol: "legacy" });
    expect(logs.some((l) => l.includes("unknown option: --ready-json"))).toBe(true);
    await sup.stop();
    expect(sup.status.state).toBe("stopped");
  });
});

/** Waits for `pred`, failing with the log after `ms`. */
function waitUntil(pred: () => boolean, logs: string[], ms = 15_000) {
  return new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + ms;
    const tick = () =>
      pred()
        ? resolve()
        : Date.now() > deadline
          ? reject(new Error(`timed out; logs:\n${logs.join("\n")}`))
          : setTimeout(tick, 20);
    tick();
  });
}

// The real `factory up` from this checkout (packages/cli/src/bin.ts), on the test's runtime.
describe("superviseEngine with the real factory up", () => {
  const bin = join(import.meta.dirname, "..", "..", "..", "packages", "cli", "src", "bin.ts");

  it(
    "reads the JSON ready line, and the engine exits by itself when its parent dies",
    async () => {
      // Stands in for the app: the engine's --parent-pid. Killed without any cleanup.
      const parent = spawnProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      const dir = mkdtempSync(join(tmpdir(), "sf-p1-27-sup-"));
      const statuses: EngineStatus[] = [];
      const logs: string[] = [];
      const sup = superviseEngine({
        command: [process.execPath, bin],
        args: ["--demo"],
        cwd: dir,
        parentPid: parent.pid as number,
        // Long enough that the test sees the exit before any restart.
        minBackoffMs: 60_000,
        onStatus: (s) => statuses.push(s),
        log: (l) => logs.push(l),
      });
      try {
        sup.start();
        await waitUntil(() => sup.status.state === "running", logs, ENGINE_START_TIMEOUT_MS);
        expect(sup.status).toMatchObject({ protocol: "ready-json" });
        expect(sup.status.version).toMatch(/^\d+\.\d+\.\d+/);
        const res = await fetch(`${sup.status.url}${API_ROUTES.runs}`);
        expect(res.status).toBe(200);
        parent.kill("SIGKILL");
        await waitUntil(() => sup.status.state === "restarting", logs);
        expect(sup.status.lastExit).toMatchObject({ code: 0 });
        expect(logs.some((l) => l.includes(`parent process ${parent.pid} exited`))).toBe(true);
      } finally {
        parent.kill("SIGKILL");
        await sup.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    ENGINE_START_TIMEOUT_MS + 25_000,
  );
});
