import { createServer } from "node:http";
import type { PtyServerFrame } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { daemonClient, daemonRequest, type StreamState } from "../src/daemon-client.ts";

const connection = { url: "http://127.0.0.1:41000", token: "test-token-daemon" };
const sse = (...frames: unknown[]) =>
  new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });

describe("daemonRequest", () => {
  it("chooses the program itself and never takes one from a page", () => {
    const create = {
      op: "sessions.create",
      profile: "codex",
      repoRoot: "/r",
      mode: "local_byos",
      command: ["rm", "-rf", "/"],
      env: { PATH: "/evil" },
    };
    expect(daemonRequest(create)).toEqual({
      method: "POST",
      path: "/sessions",
      body: { command: ["codex"], repoRoot: "/r", mode: "local_byos", harness: "codex" },
    });
    expect(daemonRequest({ ...create, profile: "shell" }, { SHELL: "/bin/bash" })?.body).toEqual({
      command: ["/bin/bash", "-l"],
      repoRoot: "/r",
      mode: "local_byos",
    });
    const odd = daemonRequest({ ...create, profile: "shell" }, { SHELL: "sh -c x" });
    expect(odd?.body).toMatchObject({ command: ["/bin/zsh", "-l"] });
    for (const profile of ["rm", "constructor", undefined, 1])
      expect(daemonRequest({ ...create, profile })).toBeUndefined();
  });

  it("can't force a worktree's removal", () => {
    expect(daemonRequest({ op: "worktrees.remove", path: "/w", force: true })).toEqual({
      method: "DELETE",
      path: "/worktrees",
      body: { path: "/w" },
    });
  });

  it("encodes paths and refuses ids that would change the route", () => {
    expect(daemonRequest({ op: "worktrees.list", repoRoot: "/a b&path=/c" })?.path).toBe(
      "/worktrees?repoRoot=%2Fa+b%26path%3D%2Fc",
    );
    expect(daemonRequest({ op: "sessions.remove", sessionId: "../worktrees" })).toBeUndefined();
    expect(
      daemonRequest({ op: "sessions.frame", frame: { kind: "input", sessionId: "a/b" } }),
    ).toBeUndefined();
    for (const bad of [null, "x", {}, { op: "worktrees.commit" }, { op: "toString" }])
      expect(daemonRequest(bad)).toBeUndefined();
  });
});

describe("daemonClient", () => {
  it("uses an authenticated loopback POST for long operations without following redirects", async () => {
    const calls: string[] = [];
    const server = createServer(async (req, res) => {
      let text = "";
      for await (const chunk of req) text += chunk;
      calls.push(`${req.method} ${req.url} ${req.headers.authorization} ${text}`);
      if (req.url?.endsWith("/push")) res.writeHead(307, { location: "/elsewhere" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected a loopback port");
      const url = `http://127.0.0.1:${address.port}`;
      const client = daemonClient({ connection: () => ({ url, token: connection.token }) });
      const request = { path: "/w" };
      expect(await client.call({ op: "worktrees.gates", request })).toEqual({
        ok: true,
        value: { ok: true },
      });
      expect(await client.call({ op: "worktrees.push", request })).toMatchObject({
        ok: false,
        status: 307,
      });
      expect(calls).toEqual(
        ["gates", "push"].map(
          (op) => `POST /api/daemon/worktrees/${op} Bearer test-token-daemon {"path":"/w"}`,
        ),
      );
    } finally {
      server.close();
    }
  });

  it("lets the daemon finish gates and Git hooks beyond the ordinary request timeout", async () => {
    const timed: boolean[] = [];
    const client = daemonClient({
      connection: () => connection,
      fetch: async (_url, init) => {
        timed.push(!!init.signal);
        return Response.json({});
      },
    });
    await client.call({ op: "repos.list" });
    for (const [op, request] of Object.entries({
      gates: { path: "/w" },
      push: { path: "/w" },
      pr: { path: "/w", title: "Change" },
      commit: { path: "/w", message: "Change", signoff: true },
    }))
      await client.call({ op: `worktrees.${op}`, request });
    expect(timed).toEqual([true, false, false, false, false]);
  });

  it("adds the token and passes on the daemon's answer or reason", async () => {
    const seen: [string, string | null][] = [];
    const client = daemonClient({
      connection: () => connection,
      fetch: async (url, init) => {
        seen.push([url.href, new Headers(init.headers).get("authorization")]);
        return url.pathname.endsWith("/sessions")
          ? Response.json({ sessions: [{ id: "s_1" }] })
          : Response.json(
              { error: "a session is still running in this worktree" },
              { status: 409 },
            );
      },
    });
    expect((await client.sessions()).map((s) => s.id)).toEqual(["s_1"]);
    expect(await client.call({ op: "worktrees.remove", path: "/w" })).toEqual({
      ok: false,
      error: "a session is still running in this worktree",
      status: 409,
    });
    expect(seen[0]).toEqual([
      "http://127.0.0.1:41000/api/daemon/sessions",
      "Bearer test-token-daemon",
    ]);
  });

  it("says so when there is no daemon", async () => {
    const client = daemonClient({ connection: () => undefined });
    expect((await client.call({ op: "hosts.list" })).ok).toBe(false);
    expect(await client.sessions()).toEqual([]);
  });

  it("resumes a broken stream after the last output it saw", async () => {
    const urls: string[] = [];
    const answers = [
      sse(
        { kind: "snapshot", session: { id: "s_1" }, seq: 4, data: "a" },
        { kind: "output", sessionId: "s_1", seq: 5, data: "b" },
        { kind: "from-the-future" },
      ),
      new Response("{}", { status: 503 }),
      sse(
        { kind: "output", sessionId: "s_1", seq: 6, data: "c" },
        { kind: "exit", sessionId: "s_1", exitCode: 0 },
      ),
    ];
    const client = daemonClient({
      connection: () => connection,
      fetch: async (url) => {
        urls.push(url.pathname + url.search);
        return answers.shift() as Response;
      },
      minBackoffMs: 1,
      maxBackoffMs: 2,
    });
    const frames: PtyServerFrame[] = [];
    const states: StreamState[] = [];
    await new Promise<void>((resolve) => {
      client.stream("s_1", {
        onFrame: (f) => frames.push(f),
        onState: (s) => {
          states.push(s);
          if (s === "ended") resolve();
        },
      });
    });
    const base = "/api/daemon/sessions/s_1/stream";
    expect(urls).toEqual([base, `${base}?sinceSeq=5`, `${base}?sinceSeq=5`]);
    expect(frames.map((f) => f.kind)).toEqual(["snapshot", "output", "output", "exit"]);
    expect(states).toEqual(["connecting", "live", "reconnecting", "reconnecting", "live", "ended"]);
  });

  it("stops at once when told to", async () => {
    let signal: AbortSignal | undefined;
    const client = daemonClient({
      connection: () => connection,
      fetch: async (_url, init) => {
        signal = init.signal ?? undefined;
        return new Response(new ReadableStream({ start() {} }));
      },
    });
    const stop = client.stream("s_1", { onFrame: () => {} });
    await new Promise((resolve) => setTimeout(resolve, 5));
    stop();
    expect(signal?.aborted).toBe(true);
  });
});

describe("workspace operations", () => {
  it("defaults to the sandbox and never treats a trust label as a launch mode", () => {
    const call = { op: "sessions.create", repoRoot: "/r", profile: "codex" };
    expect(daemonRequest(call)?.body).toMatchObject({ mode: "sandbox" });
    expect(daemonRequest({ ...call, mode: "direct_local" })).toBeUndefined();
    expect(daemonRequest({ ...call, mode: "sandbox", trustTier: "direct_local" })?.body).toEqual({
      repoRoot: "/r",
      mode: "sandbox",
      command: ["codex"],
      harness: "codex",
    });
  });

  it("maps only the fixed routes and preserves signoff and optional fields", () => {
    expect(daemonRequest({ op: "repos.list" })).toEqual({ method: "GET", path: "/repos" });
    expect(daemonRequest({ op: "worktrees.diff", path: "/a b&x", staged: true })).toEqual({
      method: "GET",
      path: "/worktrees/diff?path=%2Fa+b%26x&staged=true",
    });
    for (const [op, request] of Object.entries({
      stage: { path: "/w", files: ["dir/a b"] },
      unstage: { path: "/w", files: ["a"] },
      commit: { path: "/w", message: "Change", all: false, signoff: true },
      push: { path: "/w", remote: "origin", setUpstream: true },
      pr: { path: "/w", title: "Change", body: "", baseRef: "release/test" },
      gates: { path: "/w", gates: ["unit-tests"] },
    })) {
      expect(daemonRequest({ op: `worktrees.${op}`, request })).toEqual({
        method: "POST",
        path: `/worktrees/${op}`,
        body: request,
      });
    }
  });

  it("rejects malformed requests, options outside the contract, and non-repository files", () => {
    expect(daemonRequest({ op: "worktrees.diff", path: "/w", staged: "yes" })).toBeUndefined();
    for (const [op, fields] of [
      ["stage", { files: ["../other"] }],
      ["stage", { files: [] }],
      ["unstage", { files: ["/root"] }],
      ["stage", { files: [":(glob)*"] }],
      ["commit", { message: "change", signoff: 1 }],
      ["commit", { message: "change", allowHooks: true }],
      ["gates", { gates: [1] }],
      ["push", { remote: "--mirror" }],
      ["push", { force: true }],
      ["push", { setUpstream: 1 }],
      ["pr", { title: "ok", baseRef: "--bad" }],
      ["pr", { title: "", body: "test" }],
    ] as const)
      expect(
        daemonRequest({ op: `worktrees.${op}`, request: { path: "/w", ...fields } }),
      ).toBeUndefined();
  });

  it("ends an already exited session without reconnecting", async () => {
    let requests = 0;
    const client = daemonClient({
      connection: () => connection,
      fetch: async () =>
        ++requests === 1
          ? sse({ kind: "snapshot", session: { status: "exited" }, seq: 1, data: "done" })
          : new Response(null, { status: 404 }),
    });
    await new Promise<void>((resolve) => {
      client.stream("s_1", {
        onFrame: () => {},
        onState: (state) => {
          if (state === "ended") resolve();
        },
      });
    });
    expect(requests).toBe(1);
  });
});
