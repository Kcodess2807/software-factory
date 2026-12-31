/**
 * The app's client for `factoryd`, used by the main process on behalf of its own pages.
 *
 * Pages never get the daemon's address or token. They name an operation from a closed list, the
 * main process checks it here and adds the token. A page can therefore work with terminals and
 * worktrees, but it can't choose a program to start, force-delete work or reach another route.
 */

import { request as httpRequest } from "node:http";
import type {
  DaemonPtySessionView,
  DaemonSessionMode,
  PtyClientFrame,
  PtyServerFrame,
  WorktreeCommitRequest,
  WorktreeCreateRequest,
  WorktreeDraftPrRequest,
  WorktreeGateRunRequest,
  WorktreePushRequest,
  WorktreeStageRequest,
} from "@agentrail/contracts";
import {
  isClosedArray,
  isPlainClosedRecord,
  isRepositoryRelativePath,
  parseWorktreeCommitRequest,
  parseWorktreeCreateRequest,
} from "@agentrail/contracts";
import type { DaemonConnection } from "./daemon-supervisor.ts";
import { sseParser } from "./sse.ts";

/** What a new terminal runs. The command behind each is the app's, not the page's. */
export type LaunchProfile = "shell" | "claude-code" | "codex" | "opencode" | "gemini";

const PROFILE_COMMANDS: Record<LaunchProfile, readonly string[]> = {
  shell: [], // The user's login shell; see `profileCommand`.
  "claude-code": ["claude"],
  codex: ["codex"],
  opencode: ["opencode"],
  gemini: ["gemini"],
};

export type DaemonCall =
  | { op: "health" }
  | { op: "sessions.list" }
  | {
      op: "sessions.create";
      profile: LaunchProfile;
      repoRoot: string;
      worktreePath?: string;
      mode?: DaemonSessionMode;
      title?: string;
      cols?: number;
      rows?: number;
      hostId?: string;
    }
  | { op: "sessions.remove"; sessionId: string }
  | { op: "sessions.frame"; frame: PtyClientFrame }
  | { op: "repos.list" }
  | { op: "worktrees.diff"; path: string; staged?: boolean }
  | { op: "worktrees.stage" | "worktrees.unstage"; request: WorktreeStageRequest }
  | { op: "worktrees.commit"; request: WorktreeCommitRequest }
  | { op: "worktrees.gates"; request: WorktreeGateRunRequest }
  | { op: "worktrees.push"; request: WorktreePushRequest }
  | { op: "worktrees.pr"; request: WorktreeDraftPrRequest }
  | { op: "worktrees.list"; repoRoot: string }
  | { op: "worktrees.status"; path: string }
  | { op: "worktrees.create"; request: WorktreeCreateRequest }
  /** The daemon refuses when work would be lost, and there is no way to force it from here. */
  | { op: "worktrees.remove"; path: string }
  | { op: "vault.search"; q: string; harness?: string; repo?: string; cursor?: string }
  | { op: "hosts.list" };

export type DaemonReply =
  | { ok: true; value: unknown }
  | { ok: false; error: string; status?: number };

type Fields = Record<string, unknown>;
type DaemonRequest = { method: "GET" | "POST" | "DELETE"; path: string; body?: unknown };

const text = (max: number) => (v: unknown) =>
  typeof v === "string" && v.trim().length > 0 && v.length <= max && !v.includes("\0");
const isId = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const isSize = (v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 1000;
const isPath = text(4096);
const name = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(value);
const file = (value: unknown): value is string =>
  isRepositoryRelativePath(value) && !value.startsWith(":") && !/[\r\n]/.test(value);

const pick = (fields: Fields, ...names: string[]): Fields =>
  Object.fromEntries(names.flatMap((n) => (fields[n] === undefined ? [] : [[n, fields[n]]])));

export function profileCommand(
  profile: LaunchProfile,
  env: Record<string, string | undefined>,
): readonly string[] {
  if (profile !== "shell") return PROFILE_COMMANDS[profile];
  const shell = env.SHELL;
  return [shell && /^\/[\w./-]+$/.test(shell) ? shell : "/bin/zsh", "-l"];
}

/** Turns an operation from a page into a request, or undefined when it isn't one we allow. */
export function daemonRequest(
  call: unknown,
  env: Record<string, string | undefined> = {},
): DaemonRequest | undefined {
  if (typeof call !== "object" || call === null) return;
  const c = call as Fields;
  const when = (ok: boolean, request: DaemonRequest) => (ok ? request : undefined);
  const optional = (name: string, check: (v: unknown) => boolean) =>
    c[name] === undefined || check(c[name]);
  switch (c.op) {
    case "health":
      return { method: "GET", path: "/health" };
    case "hosts.list":
      return { method: "GET", path: "/hosts" };
    case "sessions.list":
      return { method: "GET", path: "/sessions" };
    case "sessions.create": {
      const profile = c.profile as LaunchProfile;
      const mode = c.mode === undefined ? "sandbox" : c.mode;
      return when(
        typeof profile === "string" &&
          Object.hasOwn(PROFILE_COMMANDS, profile) &&
          isPath(c.repoRoot) &&
          ["sandbox", "local_byos", "ssh"].includes(mode as string) &&
          optional("worktreePath", isPath) &&
          optional("title", text(512)) &&
          optional("hostId", text(253)) &&
          optional("cols", isSize) &&
          optional("rows", isSize),
        {
          method: "POST",
          path: "/sessions",
          body: {
            command: Object.hasOwn(PROFILE_COMMANDS, profile) ? profileCommand(profile, env) : [],
            mode,
            ...pick(c, "repoRoot", "worktreePath", "title", "hostId", "cols", "rows"),
            ...(profile === "shell" ? {} : { harness: profile }),
          },
        },
      );
    }
    case "sessions.remove":
      return when(isId(c.sessionId), { method: "DELETE", path: `/sessions/${c.sessionId}` });
    case "sessions.frame": {
      // The daemon checks the frame itself; here only where it goes.
      const frame = c.frame as Fields | null | undefined;
      const id = typeof frame === "object" ? frame?.sessionId : undefined;
      return when(isId(id), { method: "POST", path: `/sessions/${id}/frame`, body: frame });
    }
    case "repos.list":
      return { method: "GET", path: "/repos" };
    case "worktrees.diff": {
      if (!isPath(c.path) || !optional("staged", (v) => typeof v === "boolean")) return;
      const query = new URLSearchParams({ path: c.path as string });
      if (c.staged !== undefined) query.set("staged", String(c.staged));
      return { method: "GET", path: `/worktrees/diff?${query}` };
    }
    case "worktrees.stage":
    case "worktrees.unstage": {
      const body = c.request;
      if (
        !isPlainClosedRecord(body, ["path", "files"]) ||
        !isPath(body.path) ||
        !isClosedArray(body.files, Number.MAX_SAFE_INTEGER, file) ||
        !body.files.length
      )
        return;
      return {
        method: "POST",
        path: c.op === "worktrees.stage" ? "/worktrees/stage" : "/worktrees/unstage",
        body,
      };
    }
    case "worktrees.commit": {
      const body = parseWorktreeCommitRequest(c.request);
      if (body) return { method: "POST", path: "/worktrees/commit", body };
      return;
    }
    case "worktrees.gates": {
      const body = c.request;
      if (
        !isPlainClosedRecord(body, ["path"], ["gates"]) ||
        !isPath(body.path) ||
        ("gates" in body && !isClosedArray(body.gates, Number.MAX_SAFE_INTEGER, name))
      )
        return;
      return { method: "POST", path: "/worktrees/gates", body };
    }
    case "worktrees.push": {
      const body = c.request;
      if (
        !isPlainClosedRecord(body, ["path"], ["remote", "setUpstream"]) ||
        !isPath(body.path) ||
        ("remote" in body && !name(body.remote)) ||
        ("setUpstream" in body && typeof body.setUpstream !== "boolean")
      )
        return;
      return { method: "POST", path: "/worktrees/push", body };
    }
    case "worktrees.pr": {
      const body = c.request;
      if (
        !isPlainClosedRecord(body, ["path", "title"], ["body", "baseRef"]) ||
        !isPath(body.path) ||
        !text(65536)(body.title) ||
        ("body" in body && (typeof body.body !== "string" || body.body.includes("\0"))) ||
        ("baseRef" in body && !parseWorktreeCreateRequest({ repoRoot: "/", branch: body.baseRef }))
      )
        return;
      return { method: "POST", path: "/worktrees/pr", body };
    }
    case "worktrees.list":
      return when(isPath(c.repoRoot), {
        method: "GET",
        path: `/worktrees?${new URLSearchParams({ repoRoot: String(c.repoRoot) })}`,
      });
    case "worktrees.status":
      return when(isPath(c.path), {
        method: "GET",
        path: `/worktrees/status?${new URLSearchParams({ path: String(c.path) })}`,
      });
    case "worktrees.create":
      return when(typeof c.request === "object" && c.request !== null, {
        method: "POST",
        path: "/worktrees",
        body: c.request,
      });
    case "worktrees.remove":
      return when(isPath(c.path), { method: "DELETE", path: "/worktrees", body: { path: c.path } });
    case "vault.search": {
      const query = pick(c, "q", "harness", "repo", "cursor") as Record<string, string>;
      return when(Object.values(query).every(isPath) && query.q !== undefined, {
        method: "GET",
        path: `/vault?${new URLSearchParams(query)}`,
      });
    }
  }
  return undefined;
}

export type StreamState = "connecting" | "live" | "reconnecting" | "ended";

const SERVER_FRAMES: ReadonlySet<unknown> = new Set([
  "snapshot",
  "output",
  "status",
  "idle",
  "exit",
  "error",
  "pong",
]);

export interface DaemonClientOptions {
  connection: () => DaemonConnection | undefined;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  env?: Record<string, string | undefined>;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  random?: () => number;
}

// Node fetch also imposes a response-header deadline. A loopback Git or gate operation can
// exceed it. Use a dedicated HTTP socket with no timer and never follow redirects with a token.
function postLongOperation(url: URL, init: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      url,
      {
        method: "POST",
        agent: false,
        timeout: 0,
        headers: Object.fromEntries(new Headers(init.headers)),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          resolve(
            new Response(chunks.length ? Buffer.concat(chunks) : null, {
              status: res.statusCode ?? 500,
            }),
          );
        });
      },
    );
    req.on("error", reject);
    req.end(init.body);
  });
}

export function daemonClient(options: DaemonClientOptions) {
  const doFetch = options.fetch ?? fetch;
  const random = options.random ?? Math.random;
  const minBackoff = options.minBackoffMs ?? 250;
  const maxBackoff = options.maxBackoffMs ?? 10_000;

  function open(
    to: DaemonConnection,
    request: DaemonRequest,
    init: RequestInit = {},
    send = doFetch,
  ) {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${to.token}`);
    if (request.body !== undefined) headers.set("content-type", "application/json");
    return send(new URL(`/api/daemon${request.path}`, to.url), {
      ...init,
      method: request.method,
      headers,
      redirect: "error",
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
    });
  }

  async function call(input: unknown): Promise<DaemonReply> {
    const request = daemonRequest(input, options.env);
    if (!request) return { ok: false, error: "not an operation of the workspace daemon" };
    const to = options.connection();
    if (!to) return { ok: false, error: "The workspace daemon is not running" };
    // A gate or Git hook can take minutes. Aborting fetch would not cancel the operation.
    const longRunning =
      request.method === "POST" && /^\/worktrees\/(commit|gates|push|pr)$/.test(request.path);
    try {
      const res = await open(
        to,
        request,
        longRunning ? {} : { signal: AbortSignal.timeout(60_000) },
        longRunning ? (options.fetch ?? postLongOperation) : doFetch,
      );
      const body = (await res.json()) as { error?: unknown } | null;
      if (res.ok) return { ok: true, value: body };
      const error = typeof body?.error === "string" ? body.error : `HTTP ${res.status}`;
      return { ok: false, error, status: res.status };
    } catch {
      return {
        ok: false,
        error: longRunning
          ? "Lost contact with the workspace daemon. Check the operation's outcome before retrying."
          : "The workspace daemon did not answer",
      };
    }
  }

  return {
    call,
    async sessions(): Promise<DaemonPtySessionView[]> {
      const reply = await call({ op: "sessions.list" });
      const value = reply.ok ? (reply.value as { sessions?: unknown }).sessions : undefined;
      return Array.isArray(value) ? (value as DaemonPtySessionView[]) : [];
    },
    /**
     * Follows one terminal. After a break it resumes from the last sequence number it saw, so
     * the page misses nothing that is still in the daemon's buffer and sees nothing twice.
     */
    stream(
      sessionId: string,
      listener: { onFrame(frame: PtyServerFrame): void; onState?(state: StreamState): void },
      sinceSeq = 0,
    ): () => void {
      if (!isId(sessionId)) throw new Error("invalid session id");
      const abort = new AbortController();
      let seq = Number.isSafeInteger(sinceSeq) && sinceSeq > 0 ? sinceSeq : 0;
      let attempt = 0;
      let from = "";
      const state = (next: StreamState) => {
        if (!abort.signal.aborted) listener.onState?.(next);
      };

      /** Returns true when there is nothing more to follow. */
      async function follow(): Promise<boolean> {
        const to = options.connection();
        if (!to) return false;
        // Another daemon numbers its output from the start.
        if (from && from !== to.token) seq = 0;
        from = to.token;
        const path = `/sessions/${sessionId}/stream${seq > 0 ? `?sinceSeq=${seq}` : ""}`;
        const res = await open(to, { method: "GET", path }, { signal: abort.signal });
        if (!res.ok || !res.body) {
          await res.body?.cancel();
          return res.status === 404;
        }
        attempt = 0;
        state("live");
        const parser = sseParser();
        const decoder = new TextDecoder();
        const reader = res.body.getReader();
        const cancel = () => void reader.cancel().catch(() => {});
        abort.signal.addEventListener("abort", cancel, { once: true });
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done || abort.signal.aborted) return false;
            for (const message of parser.feed(decoder.decode(value, { stream: true }))) {
              const frame = JSON.parse(message.data) as PtyServerFrame;
              if (!SERVER_FRAMES.has(frame.kind)) continue;
              if ("seq" in frame) seq = frame.seq;
              listener.onFrame(frame);
              if (
                frame.kind === "exit" ||
                (frame.kind === "snapshot" && frame.session.status === "exited")
              )
                return true;
            }
          }
        } finally {
          abort.signal.removeEventListener("abort", cancel);
          cancel();
        }
      }

      (async () => {
        state("connecting");
        while (!abort.signal.aborted) {
          if (await follow().catch(() => false)) break;
          if (abort.signal.aborted) return;
          state("reconnecting");
          const wait = Math.min(maxBackoff, minBackoff * 2 ** attempt++) * (0.8 + 0.4 * random());
          await new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(timer);
              abort.signal.removeEventListener("abort", done);
              resolve();
            };
            const timer = setTimeout(done, wait);
            abort.signal.addEventListener("abort", done, { once: true });
          });
        }
        state("ended");
      })();
      return () => abort.abort();
    },
  };
}

export type DaemonClient = ReturnType<typeof daemonClient>;
