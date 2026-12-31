import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PtyServerFrame } from "@agentrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { scriptCommand, spawnSubprocessBackend } from "../src/pty-backend.ts";
import {
  createPtyManager,
  type PtyCreateInput,
  type PtyManager,
  type PtyManagerOptions,
} from "../src/pty-manager.ts";
import { detectPrompt, stripTerminal } from "../src/text.ts";
import { fakeSpawner, pause, tempDirs, until } from "./support.ts";

const temps = tempDirs();
const managers: PtyManager[] = [];
afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.close()));
  temps.clean();
});

function setup(options: Partial<PtyManagerOptions> = {}) {
  const stateDir = options.stateDir ?? temps.make();
  const spawner = fakeSpawner();
  const manager = createPtyManager({
    stateDir,
    spawners: { local_byos: spawner },
    settleMs: 10,
    idleAfterMs: 60,
    killGraceMs: 200,
    ...options,
  });
  managers.push(manager);
  const start = (input: Partial<PtyCreateInput> = {}) => {
    const result = manager.create({
      command: ["agent"],
      repoRoot: stateDir,
      worktreePath: stateDir,
      mode: "local_byos",
      ...input,
    });
    if (!result.ok) throw new Error(result.error);
    return result.value.id;
  };
  const status = (id: string) => manager.get(id)?.status;
  return { manager, spawner, stateDir, start, status };
}

const outputOf = (frames: PtyServerFrame[]) =>
  frames
    .map((frame) => (frame.kind === "output" || frame.kind === "snapshot" ? frame.data : ""))
    .join("");

describe("pty manager", () => {
  it("reports quiet jobs after idle, redacts the tail and clears on activity or exit", async () => {
    const { manager, spawner, start } = setup({ stallAfterMs: 45, idleAfterMs: 20 });
    const id = start();
    const proc = spawner.last();
    proc.output("checking sk-abcdefghijklmnopqrst\n");
    await until("stall", () => !!manager.get(id)?.stall);
    expect(manager.get(id)?.stall).toEqual({
      since: manager.get(id)?.lastActivityAt,
      tail: "checking [redacted]\n",
    });
    expect(proc.signals).toEqual([]);
    manager.write(id, "go");
    expect(manager.get(id)?.stall).toBeUndefined();
    await until("stall after input", () => !!manager.get(id)?.stall);
    proc.output("continue? ");
    expect(manager.get(id)?.stall).toBeUndefined();
    await pause(80);
    expect(manager.get(id)?.stall).toBeUndefined();
    proc.output("working\n");
    await until("stall before exit", () => !!manager.get(id)?.stall);
    proc.exit(1);
    expect(manager.get(id)?.stall).toBeUndefined();
  });

  it("keeps interactive agents alive across interrupted turns and escalates back-to-back interrupts", async () => {
    const { manager, start, status } = setup({ spawners: {} });
    // Directly launched interactive program that handles Ctrl-C and keeps accepting turns.
    // Avoids /bin/sh `while read` because Debian/Ubuntu dash exits the loop on EINTR (130).
    const agent = start({
      command: [
        process.execPath,
        "-e",
        [
          'process.on("SIGINT", () => process.stdout.write("turn-cancelled\\n"));',
          'process.stdin.setEncoding("utf8");',
          'let buf = "";',
          'process.stdin.on("data", (c) => {',
          "  buf += c;",
          "  for (;;) {",
          '    const n = buf.indexOf("\\n");',
          '    const r = buf.indexOf("\\r");',
          "    const i = n >= 0 && r >= 0 ? Math.min(n, r) : Math.max(n, r);",
          "    if (i < 0) break;",
          "    const line = buf.slice(0, i).trim();",
          "    buf = buf.slice(i + 1);",
          '    if (line) process.stdout.write("got:" + line + "\\n");',
          "  }",
          "});",
          'process.stdout.write("agent-ready\\n");',
        ].join("\n"),
      ],
    });
    await until("agent ready", () => !!manager.scrollback(agent)?.includes("agent-ready"));
    manager.interrupt(agent);
    await until("turn cancelled", () => !!manager.scrollback(agent)?.includes("turn-cancelled"));
    manager.write(agent, "next-turn\r");
    await until("follow-up turn", () => !!manager.scrollback(agent)?.includes("got:next-turn"));
    // A second interrupt right after submitting new input must NOT escalate to SIGTERM.
    manager.interrupt(agent);
    await until(
      "second cancel",
      () => (manager.scrollback(agent)?.match(/turn-cancelled/g)?.length ?? 0) >= 2,
    );
    await pause(500);
    expect(status(agent)).not.toBe("exited");
    manager.write(agent, "third-turn\r");
    await until("third turn", () => !!manager.scrollback(agent)?.includes("got:third-turn"));
    await manager.terminate(agent);

    // Back-to-back interrupts (0 ms gap) escalate to SIGTERM while leaving the shell alive.
    const id = start({ command: ["/bin/sh", "-i"] });
    manager.write(id, `/bin/sh -c 'trap "" INT; echo "ready"123; exec sleep 60'\r`);
    await until("foreground child", () => !!manager.scrollback(id)?.includes("ready123"));
    manager.interrupt(id);
    manager.interrupt(id);
    await pause(400);
    manager.write(id, "echo done'123'\r");
    await until("shell prompt", () => !!manager.scrollback(id)?.includes("done123"));
    expect(status(id)).not.toBe("exited");
  }, 15000);

  it("creates a session and reports its view", () => {
    const { manager, spawner, start, stateDir } = setup({ env: { BASE: "1" } });
    const id = start({
      title: "Fix CI",
      harness: "agent",
      cols: 100,
      rows: 30,
      env: { EXTRA: "2" },
    });
    expect(manager.get(id)).toMatchObject({
      title: "Fix CI",
      harness: "agent",
      mode: "local_byos",
      trustTier: "direct_local",
      status: "starting",
      unreadCount: 0,
      cols: 100,
      rows: 30,
      queuedPrompts: 0,
    });
    expect(spawner.last().options).toEqual({
      command: ["agent"],
      cwd: stateDir,
      env: { BASE: "1", EXTRA: "2", TERM: "xterm-256color" },
      cols: 100,
      rows: 30,
    });
  });

  it("refuses a mode it has no spawner for, so a host process is never labelled sandboxed", () => {
    const { manager, spawner, stateDir } = setup();
    const mode = "ssh";
    const base = { command: ["agent"], repoRoot: stateDir, worktreePath: stateDir };
    expect(manager.create({ ...base, mode })).toEqual({
      ok: false,
      error: `this daemon can't start ${mode} sessions`,
    });
    expect(spawner.processes).toHaveLength(0);
  });

  it("replays scrollback to each client, then fans live output out to all of them", () => {
    const { manager, spawner, start } = setup();
    const id = start();
    spawner.last().output("before\n");
    expect(manager.get(id)?.unreadCount).toBe(1);

    const first: PtyServerFrame[] = [];
    const second: PtyServerFrame[] = [];
    const detach = manager.subscribe(id, (frame) => first.push(frame));
    expect(manager.get(id)?.unreadCount).toBe(0);
    spawner.last().output("during\n");
    manager.subscribe(id, (frame) => second.push(frame));
    spawner.last().output("after\n");

    expect(first[0]).toMatchObject({ kind: "snapshot", seq: 1, data: "before\n" });
    expect(first.slice(1)).toEqual([
      { kind: "output", sessionId: id, seq: 2, data: "during\n" },
      { kind: "output", sessionId: id, seq: 3, data: "after\n" },
    ]);
    expect(second[0]).toMatchObject({ kind: "snapshot", seq: 2, data: "before\nduring\n" });
    expect(outputOf(second)).toBe("before\nduring\nafter\n");
    expect(manager.get(id)?.unreadCount).toBe(0);

    if (detach.ok) detach.value();
    spawner.last().output("more\n");
    expect(outputOf(first)).not.toContain("more");
    expect(outputOf(second)).toContain("more");
  });

  it("resumes from a sequence number without repeating or losing output", () => {
    const { manager, spawner, start } = setup();
    const id = start();
    for (const text of ["a", "b", "c"]) spawner.last().output(text);
    const resumed: PtyServerFrame[] = [];
    manager.subscribe(id, (frame) => resumed.push(frame), { sinceSeq: 1 });
    expect(resumed).toEqual([
      { kind: "output", sessionId: id, seq: 2, data: "b" },
      { kind: "output", sessionId: id, seq: 3, data: "c" },
      { kind: "status", sessionId: id, status: "running" },
    ]);

    // Output too old to resume from, and a number from another run of the daemon.
    for (let i = 0; i < 40; i++) spawner.last().output("x".repeat(10_000));
    for (const sinceSeq of [1, 9_999]) {
      const frames: PtyServerFrame[] = [];
      manager.subscribe(id, (frame) => frames.push(frame), { sinceSeq });
      expect(frames[0]?.kind).toBe("snapshot");
    }
  });

  it("keeps serving other clients when one throws", () => {
    const { manager, spawner, start } = setup();
    const id = start();
    const frames: PtyServerFrame[] = [];
    manager.subscribe(id, () => {
      throw new Error("broken client");
    });
    manager.subscribe(id, (frame) => frames.push(frame));
    spawner.last().output("still here");
    expect(outputOf(frames)).toBe("still here");
  });

  it("goes idle after silence and runs again on output", async () => {
    const { manager, spawner, start, status } = setup();
    const id = start();
    const frames: PtyServerFrame[] = [];
    manager.subscribe(id, (frame) => frames.push(frame));
    spawner.last().output("working\n");
    expect(status(id)).toBe("running");
    await until("idle", () => status(id) === "idle");
    expect(frames.slice(-2)).toEqual([
      { kind: "status", sessionId: id, status: "idle" },
      { kind: "idle", sessionId: id },
    ]);
    spawner.last().output("again\n");
    expect(status(id)).toBe("running");
  });

  it("queues prompts while busy and sends one each time the session is ready", async () => {
    const { manager, spawner, start, status } = setup({ idleAfterMs: 5_000 });
    const id = start();
    const process = spawner.last();
    process.output("working\n");
    expect(manager.queuePrompt(id, "first")).toEqual({ ok: true, value: { sent: false } });
    expect(manager.queuePrompt(id, "second")).toEqual({ ok: true, value: { sent: false } });
    expect(manager.get(id)?.queuedPrompts).toBe(2);
    expect(process.written).toEqual([]);

    process.output("done\n> ");
    await until("the first prompt", () => process.written.length > 0);
    expect(process.written).toEqual(["first\r"]);
    expect(manager.get(id)).toMatchObject({ status: "running", queuedPrompts: 1 });

    process.output("first\nworking\n> ");
    await until("the second prompt", () => process.written.length > 1);
    expect(process.written).toEqual(["first\r", "second\r"]);

    process.output("second\n> ");
    await until("the prompt", () => status(id) === "waiting_input");
    expect(manager.queuePrompt(id, "third")).toEqual({ ok: true, value: { sent: true } });
    expect(process.written.at(-1)).toBe("third\r");
  });

  it("flushes the queue when a silent session goes idle", async () => {
    const { manager, spawner, start } = setup();
    const id = start();
    manager.queuePrompt(id, "next");
    expect(spawner.last().written).toEqual([]);
    await until("the prompt", () => spawner.last().written.length > 0);
    expect(spawner.last().written).toEqual(["next\r"]);
  });

  it("never answers a question with a queued prompt", async () => {
    const { manager, spawner, start, status } = setup();
    const id = start();
    const process = spawner.last();
    process.output("working\n");
    manager.queuePrompt(id, "then fix the tests");
    process.output("Delete 14 files? [y/N] ");
    await until("the question", () => status(id) === "waiting_input");
    manager.queuePrompt(id, "and the docs");
    await pause(120);
    expect(process.written).toEqual([]);
    expect(manager.get(id)).toMatchObject({ status: "waiting_input", queuedPrompts: 2 });

    manager.write(id, "n\r");
    process.output("n\r\nKept.\r\n> ");
    await until("the queued prompt", () => process.written.length > 1);
    expect(process.written).toEqual(["n\r", "then fix the tests\r"]);
  });

  it("interrupts, then sends the next queued prompt at once", () => {
    const { manager, spawner, start } = setup();
    const id = start();
    spawner.last().output("working\n");
    manager.queuePrompt(id, "do this instead");
    manager.interrupt(id, { flush: false });
    expect(spawner.last().written).toEqual(["\u0003"]);
    manager.interrupt(id);
    expect(spawner.last().written).toEqual(["\u0003", "\u0003", "do this instead\r"]);
    expect(manager.get(id)?.queuedPrompts).toBe(0);
  });

  it("pastes a multi-line prompt as one when the program supports it, without its escapes", async () => {
    const { manager, spawner, start, status } = setup();
    const id = start();
    spawner.last().output("\u001b[?2004h> ");
    await until("the prompt", () => status(id) === "waiting_input");
    manager.queuePrompt(id, "one\ntwo\u001b[201~\u0003 rm");
    expect(spawner.last().written).toEqual(["\u001b[200~one\ntwo[201~ rm\u001b[201~\r"]);
  });

  it("handles client frames over one connection, and reports bad ones", () => {
    const { manager, spawner, start } = setup();
    const [a, b] = [start(), start()];
    const frames: PtyServerFrame[] = [];
    const client = manager.connect((frame) => frames.push(frame));
    const take = () => frames.splice(0);

    client.handle({ kind: "ping" });
    expect(take()).toEqual([{ kind: "pong" }]);
    client.handle({ kind: "attach", sessionId: a });
    client.handle({ kind: "attach", sessionId: b });
    expect(take().map((frame) => frame.kind)).toEqual(["snapshot", "snapshot"]);

    client.handle({ kind: "input", sessionId: b, data: "ls\r" });
    client.handle({ kind: "resize", sessionId: b, cols: 132, rows: 43 });
    client.handle({ kind: "queue_prompt", sessionId: b, prompt: "later" });
    expect(spawner.last().written).toEqual(["ls\r"]);
    expect(spawner.last().sizes).toEqual([[132, 43]]);
    expect(manager.get(b)).toMatchObject({ cols: 132, rows: 43, queuedPrompts: 1 });
    take();

    client.handle({ kind: "detach", sessionId: b });
    spawner.last().output("unseen");
    expect(take()).toEqual([]);

    client.handle({ kind: "resize", sessionId: a, cols: 0, rows: 5 });
    client.handle("nonsense");
    client.handle({ kind: "input", sessionId: "missing", data: "x" });
    expect(take()).toEqual([
      { kind: "error", message: "invalid frame" },
      { kind: "error", message: "invalid frame" },
      { kind: "error", sessionId: "missing", message: "no such session" },
    ]);
    client.close();
    spawner.processes[0]?.output("unseen");
    expect(take()).toEqual([]);
  });

  it("keeps ended sessions and their scrollback across a restart", async () => {
    const { manager, spawner, start, stateDir } = setup();
    const ended = start({ title: "Ended", runId: "r_1" });
    spawner.last().output("finished é\n");
    spawner.last().exit(3);
    const lost = start({ title: "Lost" });
    spawner.last().output("cut short\n");
    expect(manager.write(ended, "x")).toEqual({ ok: false, error: "the session has ended" });
    // The daemon dies here: nothing gets to shut down.
    await until("the scrollback", () => {
      try {
        return readFileSync(join(stateDir, "scrollback", `${lost}.log`), "utf8") !== "";
      } catch {
        return false;
      }
    });
    for (const path of ["sessions.json", join("scrollback", `${ended}.log`)]) {
      expect(statSync(join(stateDir, path)).mode & 0o777).toBe(0o600);
    }

    const next = setup({ stateDir });
    expect(next.manager.get(ended)).toMatchObject({
      title: "Ended",
      runId: "r_1",
      status: "exited",
      exitCode: 3,
    });
    expect(next.manager.get(lost)).toMatchObject({ title: "Lost", status: "exited" });
    expect(next.manager.scrollback(lost)).toBe("cut short\n");
    const frames: PtyServerFrame[] = [];
    next.manager.subscribe(ended, (frame) => frames.push(frame));
    expect(frames[0]).toMatchObject({ kind: "snapshot", data: "finished é\n" });
    expect(frames[1]).toEqual({ kind: "exit", sessionId: ended, exitCode: 3 });

    expect(await next.manager.remove(ended)).toEqual({ ok: true, value: null });
    expect(next.manager.get(ended)).toBeUndefined();
    expect(setup({ stateDir }).manager.get(ended)).toBeUndefined();
  });

  it("starts with no history from a damaged index, and ignores unsafe entries", () => {
    const stateDir = temps.make();
    writeFileSync(join(stateDir, "sessions.json"), "{ not json");
    expect(setup({ stateDir }).manager.list()).toEqual([]);
    expect(readFileSync(join(stateDir, "sessions.json.corrupt"), "utf8")).toBe("{ not json");
    const entry = {
      title: "t",
      repoRoot: "/r",
      worktreePath: "/r",
      mode: "ssh",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastActivityAt: "2026-01-01T00:00:00.000Z",
    };
    writeFileSync(
      join(stateDir, "sessions.json"),
      JSON.stringify({ sessions: [{ ...entry, id: "../../etc" }, { ...entry, id: "s_ok" }, null] }),
    );
    expect(
      setup({ stateDir })
        .manager.list()
        .map((view) => view.id),
    ).toEqual(["s_ok"]);
  });

  it("bounds the scrollback file", async () => {
    const { manager, spawner, start, stateDir } = setup({ maxBytes: 1_000 });
    const id = start();
    for (let i = 0; i < 5; i++) {
      spawner.last().output(`${"x".repeat(899)}\n`);
      await pause(220);
    }
    const log = join(stateDir, "scrollback", `${id}.log`);
    expect(statSync(log).size).toBeLessThanOrEqual(2_000);
    spawner.last().exit(0);
    expect(manager.scrollback(id)).toBe(`${"x".repeat(899)}\n`);
  });
});

describe("prompt detection", () => {
  it("tells a question from a prompt that takes the next instruction", () => {
    const questions = [
      "Overwrite? [Y/n] ",
      "Continue connecting (yes/no/[fingerprint])? ",
      "Password: ",
      "\u001b[1mDo you want to proceed?\u001b[0m\n❯ 1. Yes\n  2. No\n",
      "Press any key to continue . . . ",
      "Which branch?\n",
    ];
    for (const text of questions) expect([text, detectPrompt(text)]).toEqual([text, "question"]);
    const prompts = [
      "$ ",
      "user@host dir % ",
      "done\n> ",
      ">>> ",
      "\u001b[32m❯\u001b[0m ",
      "a\r$ ",
    ];
    for (const text of prompts) expect([text, detectPrompt(text)]).toEqual([text, "ready"]);
    const neither = ["", "Compiling 50% ", "ok\n", "<div>", "Overwrite? [Y/n] y\n", "Total: $5\n"];
    for (const text of neither) expect([text, detectPrompt(text)]).toEqual([text, undefined]);
  });

  it("strips escape sequences", () => {
    const text = "\u001b]0;title\u0007\u001b[1;31mred\u001b[0m\r\n\u001b(Bplain\u0008\u001b[?25h";
    expect(stripTerminal(text)).toBe("red\nplain");
  });
});

describe("subprocess backend", () => {
  it("builds the script(1) command for each platform and quotes what a shell will read", () => {
    const options = { command: ["echo", "it's; $HOME"], cols: 90, rows: 20 };
    const linux = scriptCommand(options, "linux");
    expect(linux?.slice(0, 2)).toEqual(["/usr/bin/script", "-qefc"]);
    expect(linux?.[2]).toContain(`'echo' 'it'\\''s; $HOME'`);
    expect(scriptCommand(options, "darwin")?.slice(-2)).toEqual(["echo", "it's; $HOME"]);
    expect(scriptCommand(options, "win32")).toBeUndefined();
  });

  it("runs a command over pipes, with its input, exit code and Ctrl-C", async () => {
    const { manager, start, status } = setup({
      spawners: { local_byos: spawnSubprocessBackend({ pty: false }) },
    });
    const echo = start({ command: ["/bin/sh", "-c", 'read x; echo "got $x"; exit 7'] });
    manager.write(echo, "héllo\r");
    await until("exit", () => status(echo) === "exited");
    expect(manager.scrollback(echo)).toBe("got héllo\n");
    expect(manager.get(echo)?.exitCode).toBe(7);

    const sleeper = start({ command: ["/bin/sh", "-c", "echo up; sleep 30"] });
    await until("output", () => manager.scrollback(sleeper) === "up\n");
    manager.interrupt(sleeper);
    await until("exit", () => status(sleeper) === "exited");
    expect(manager.get(sleeper)?.exitCode).toBe(130);

    const missing = start({ command: ["/no/such/program"] });
    await until("exit", () => status(missing) === "exited");
    expect(manager.get(missing)?.exitCode).toBe(127);
  });

  it("gives the command a real terminal with a size, resize and Ctrl-C", async () => {
    const script = `trap 'echo "now $(stty size)"' WINCH; trap 'exit 42' INT; tty; stty size; while :; do sleep 0.05; done`;
    const { manager, start, status } = setup({ spawners: {} });
    const id = start({ command: ["/bin/sh", "-c", script], cols: 101, rows: 33 });
    await until("the size", () => /33 101/.test(manager.scrollback(id) ?? ""));
    expect(manager.scrollback(id)).toMatch(/^\/dev\/(?:tty|pts\/)/);
    manager.resize(id, 120, 40);
    await until("the new size", () => /now 40 120/.test(manager.scrollback(id) ?? ""));
    manager.interrupt(id);
    await until("exit", () => status(id) === "exited");
    expect(manager.get(id)?.exitCode).toBe(42);
  });

  it("lets a command finish its cleanup on hangup, and kills one that ignores it", async () => {
    const { manager, start, status } = setup({ spawners: {}, killGraceMs: 1_000 });
    const tidy = start({
      command: ["/bin/sh", "-c", "trap 'sleep 0.2; echo saved; exit 5' HUP; echo up; read x"],
    });
    const stubborn = start({
      command: ["/bin/sh", "-c", "trap '' HUP TERM; echo pid $$; while :; do sleep 0.1; done"],
    });
    const text = (id: string) => manager.scrollback(id) ?? "";
    await until("output", () => text(tidy).includes("up") && /pid \d+/.test(text(stubborn)));
    const pid = Number(/pid (\d+)/.exec(text(stubborn))?.[1]);
    await Promise.all([manager.terminate(tidy), manager.terminate(stubborn)]);
    expect([status(tidy), status(stubborn)]).toEqual(["exited", "exited"]);
    expect(text(tidy)).toContain("saved");
    expect(manager.get(tidy)?.exitCode).toBe(5);
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
