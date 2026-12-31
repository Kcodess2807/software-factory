/**
 * The daemon's local control API: JSON requests and one event stream per terminal.
 *
 * A client can start programs as the user, so every request must come from this machine and from
 * our own pages: the socket is bound to 127.0.0.1, `Host` must name it (a rebound DNS name
 * doesn't), writes from another origin are refused, and a per-process token keeps out other
 * local accounts. Repositories are limited to the ones the user has added.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type DaemonPtySessionView,
  type DaemonRepoView,
  type DaemonSessionMode,
  isBoundedText,
  isClosedArray,
  isId,
  isPlainClosedRecord,
  isRepositoryRelativePath,
  isRunId,
  type PtyServerFrame,
  parsePtyClientFrame,
  parseWorktreeCommitRequest,
  parseWorktreeCreateRequest,
  type SessionVaultQuery,
  type WorktreeDraftPrRequest,
  type WorktreeGateRunRequest,
  type WorktreeGateRunResult,
  type WorktreePushRequest,
  type WorktreeStageRequest,
} from "@agentrail/contracts";
import type { DaemonResult, PtyCreateInput, PtyManager } from "./pty-manager.ts";
import { type SessionVault, vaultCursorOffset } from "./session-vault.ts";
import type { HostInput, HostRegistry } from "./ssh-hosts.ts";
import type { HookConsent, WorktreeManager } from "./worktree-manager.ts";

const PREFIX = "/api/daemon";
const MAX_BODY_BYTES = 1024 * 1024;
/** A client this far behind is dropped. It reconnects and resumes from the scrollback. */
const MAX_STREAM_BACKLOG_BYTES = 8 * 1024 * 1024;

export type RepoGrant = {
  /** Absolute path of the main checkout. */
  root: string;
  /** The user chose to let agents run here directly on this host (ADR-0030, section 3). */
  directLocal: boolean;
};

export type DaemonServerOptions = {
  version: string;
  /** Host-only provenance check. A bearer token or request body cannot establish ownership. */
  localOwner?: (request: IncomingMessage) => boolean;
  runGates?: (
    input: WorktreeGateRunRequest,
    root: string,
  ) => Promise<DaemonResult<WorktreeGateRunResult>>;
  pty: PtyManager;
  worktrees: WorktreeManager;
  vault: SessionVault;
  hosts: HostRegistry;
  /** The repositories the user has added. Read on every request, so it can change. */
  repos: () => readonly RepoGrant[];
  /**
   * The bearer token clients must send. Null turns the check off, which lets every account on
   * this machine start programs as the user.
   */
  token: string | null;
  /** The commands the user agreed to run for this repository. Default: none. */
  hookConsent?: (repoRoot: string) => HookConsent;
  /** Default 15 s. */
  keepaliveMs?: number;
  now?: () => number;
};

export interface DaemonServer {
  /** Binds 127.0.0.1. Port 0, the default, picks a free one. */
  listen(port?: number): Promise<{ port: number; url: string }>;
  /** Ends the streams and stops listening. Terminals keep running: they belong to the manager. */
  close(): Promise<void>;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function unwrap<T>(result: DaemonResult<T>, status = 409): T {
  if (!result.ok) throw new HttpError(status, result.error);
  return result.value;
}

function realPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  // A page elsewhere can send a form or plain text without asking first, but not JSON.
  if (!/^application\/json\s*(?:;|$)/i.test(req.headers["content-type"] ?? "")) {
    throw new HttpError(415, "the body must be application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    // Leaving early closes the connection, so the rest is read and dropped to be able to answer.
    else if (size > MAX_BODY_BYTES * 16) break;
  }
  if (size > MAX_BODY_BYTES) throw new HttpError(413, "the body is too large");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "the body is not valid JSON");
  }
}

const isText =
  (max: number) =>
  (value: unknown): value is string =>
    isBoundedText(value, max) && !value.includes("\0");
const isPath = isText(4096);
const isArgument = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 65_536 && !value.includes("\0");
const isDimension = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 1000;
const isMode = (value: unknown): value is DaemonSessionMode =>
  value === "sandbox" || value === "local_byos" || value === "ssh";

/** Fields a body may have, each with its check. Anything else in the body is refused. */
function parseBody(
  body: unknown,
  required: Record<string, (value: unknown) => boolean>,
  optional: Record<string, (value: unknown) => boolean> = {},
): Record<string, unknown> {
  if (!isPlainClosedRecord(body, Object.keys(required), Object.keys(optional))) {
    throw new HttpError(400, `expected ${Object.keys(required).join(", ")}`);
  }
  for (const [key, value] of Object.entries(body)) {
    if (!(required[key] ?? optional[key])?.(value)) throw new HttpError(400, `invalid ${key}`);
  }
  return body;
}

export function createDaemonServer(options: DaemonServerOptions): DaemonServer {
  const { pty, worktrees, vault, hosts } = options;
  const now = options.now ?? Date.now;
  const startedAt = now();
  const digest = (text: string) => createHash("sha256").update(text).digest();
  const expected = options.token === null ? undefined : digest(`Bearer ${options.token}`);
  if (options.token !== null && options.token.length < 16) {
    throw new Error("the daemon token must have at least 16 characters");
  }
  const streams = new Set<() => void>();
  let port = 0;

  /** Throws unless the request may come in at all. */
  function admit(req: IncomingMessage): void {
    const names = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!names.includes((req.headers.host ?? "").toLowerCase())) {
      throw new HttpError(403, "unexpected Host");
    }
    const { origin } = req.headers;
    const reads = req.method === "GET" || req.method === "HEAD";
    if (!reads && origin !== undefined && !names.some((name) => origin === `http://${name}`)) {
      throw new HttpError(403, "cross-origin request refused");
    }
    if (expected && !timingSafeEqual(expected, digest(req.headers.authorization ?? ""))) {
      throw new HttpError(401, "missing or wrong token");
    }
  }

  function grantFor(path: unknown): RepoGrant {
    const real = isPath(path) ? realPath(path) : undefined;
    for (const grant of options.repos()) {
      const root = realPath(grant.root);
      if (real && root === real) return { ...grant, root };
    }
    throw new HttpError(403, "this repository has not been added");
  }

  /** Looks the path up from the repositories the user added, so Git never runs anywhere else. */
  async function worktreeAt(path: unknown) {
    if (isPath(path)) {
      for (const grant of options.repos()) {
        const root = realPath(grant.root);
        const worktree = root && (await worktrees.findWorktree(root, path));
        if (root && worktree) return { ...worktree, grant: { ...grant, root } };
      }
    }
    throw new HttpError(403, "not a worktree of a repository that has been added");
  }

  function indexSession(session: DaemonPtySessionView) {
    vault.indexDocument({
      id: `pty_${session.id}`,
      source: "pty",
      title: session.title,
      text: pty.scrollback(session.id) ?? "",
      repo: session.repoRoot,
      sessionId: session.id,
      updatedAt: session.lastActivityAt,
      ...(session.harness === undefined ? {} : { harness: session.harness }),
      ...(session.runId === undefined ? {} : { runId: session.runId }),
    });
  }

  function sessionOr404(id: string): DaemonPtySessionView {
    const session = pty.get(id);
    if (!session) throw new HttpError(404, "no such session");
    return session;
  }

  function ownerOrigin(req: IncomingMessage) {
    return expected && options.localOwner?.(req) === true ? "owner" : undefined;
  }

  async function createSession(body: unknown, req: IncomingMessage) {
    const input = parseBody(
      body,
      {
        command: (value) => isClosedArray(value, 1024, isArgument) && isText(4096)(value[0]),
        repoRoot: isPath,
        mode: isMode,
      },
      {
        worktreePath: isPath,
        title: isText(512),
        branch: isText(512),
        harness: isText(128),
        cols: isDimension,
        rows: isDimension,
        runId: isRunId,
        hostId: isText(253),
      },
    ) as Omit<PtyCreateInput, "env" | "worktreePath"> & { worktreePath?: string };
    const grant = grantFor(input.repoRoot);
    const worktree = await worktreeAt(input.worktreePath ?? input.repoRoot);
    if (worktree.grant.root !== grant.root) {
      throw new HttpError(403, "the worktree belongs to another repository");
    }
    if (input.mode === "local_byos" && !grant.directLocal) {
      throw new HttpError(403, "Direct Local has not been turned on for this repository");
    }
    if (input.mode === "ssh" && !hosts.get(input.hostId ?? "")) {
      throw new HttpError(400, "no such host");
    }
    const branch = input.branch ?? worktree.branch;
    return unwrap(
      pty.create({
        ...input,
        ...(input.mode === "sandbox" && ownerOrigin(req) ? { origin: "owner" } : {}),
        repoRoot: grant.root,
        worktreePath: worktree.path,
        ...(branch === undefined ? {} : { branch }),
      }),
    );
  }

  function stream(req: IncomingMessage, res: ServerResponse, url: URL, id: string) {
    const session = sessionOr404(id);
    // `Last-Event-ID` is what an EventSource sends when it reconnects.
    const since = Number(req.headers["last-event-id"] ?? url.searchParams.get("sinceSeq") ?? 0);
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    const write = (text: string) => {
      if (res.writableLength > MAX_STREAM_BACKLOG_BYTES) res.destroy();
      else res.write(text);
    };
    let unsubscribe: (() => void) | undefined;
    let ended = false;
    const keepalive = setInterval(() => write(": keepalive\n\n"), options.keepaliveMs ?? 15_000);
    const end = () => {
      if (ended) return;
      ended = true;
      clearInterval(keepalive);
      unsubscribe?.();
      streams.delete(end);
      res.end();
    };
    streams.add(end);
    res.once("close", end);
    const subscription = pty.subscribe(
      id,
      (frame) => {
        const seq = "seq" in frame ? `id: ${frame.seq}\n` : "";
        write(`${seq}data: ${JSON.stringify(frame)}\n\n`);
        if (frame.kind === "exit") end();
      },
      {
        sinceSeq:
          session.status !== "exited" && Number.isSafeInteger(since) && since > 0 ? since : 0,
      },
    );
    // subscribe replays synchronously, including exit. A restored session may lack an exit code.
    if (!subscription.ok) return end();
    unsubscribe = subscription.value;
    if (ended) unsubscribe();
    else if (session.status === "exited") end();
  }

  function vaultQuery(params: URLSearchParams): SessionVaultQuery {
    const q = params.get("q") ?? "";
    if (!isText(1024)(q)) throw new HttpError(400, "invalid q");
    const query: SessionVaultQuery = { q };
    for (const key of ["harness", "repo", "cursor"] as const) {
      const value = params.get(key);
      if (value === null) continue;
      if (!isPath(value)) throw new HttpError(400, `invalid ${key}`);
      query[key] = value;
    }
    const limit = params.get("limit");
    if (limit !== null) {
      query.limit = /^\d{1,3}$/.test(limit) ? Number(limit) : 0;
      if (query.limit < 1 || query.limit > 100) throw new HttpError(400, "invalid limit");
    }
    if (vaultCursorOffset(query) === undefined) throw new HttpError(400, "invalid cursor");
    return query;
  }

  type Handler = () => unknown;

  /** What the request asks for, or the methods this path does have. */
  function route(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Record<string, Handler> | undefined {
    const { searchParams } = url;
    if (!url.pathname.startsWith(`${PREFIX}/`)) return undefined;
    const [area, id, action, ...rest] = url.pathname.slice(PREFIX.length + 1).split("/");
    if (rest.length > 0) return undefined;

    if (area === "sessions" && id !== undefined) {
      if (!isId(id)) return undefined;
      if (action === undefined) {
        return {
          GET: () => ({ session: sessionOr404(id) }),
          DELETE: async () => {
            sessionOr404(id);
            unwrap(await pty.remove(id));
            vault.removeDocument(`pty_${id}`);
            return { ok: true };
          },
        };
      }
      if (action === "stream") return { GET: () => stream(req, res, url, id) };
      if (action !== "frame") return undefined;
      return {
        POST: async () => {
          const frame = parsePtyClientFrame(await readJson(req));
          if (!frame) throw new HttpError(400, "invalid frame");
          if ("sessionId" in frame && frame.sessionId !== id) {
            throw new HttpError(400, "the frame names another session");
          }
          sessionOr404(id);
          // Attached only for this request; a client that wants to watch opens the stream.
          const frames: PtyServerFrame[] = [];
          const connection = pty.connect((event) => frames.push(event), ownerOrigin(req));
          connection.handle(frame);
          connection.close();
          const error = frames.find((event) => event.kind === "error");
          if (error) throw new HttpError(409, error.message);
          return { ok: true, session: sessionOr404(id), frames };
        },
      };
    }

    if (area === "worktrees" || area === "repos") {
      const keys =
        req.method !== "GET" || area === "repos"
          ? []
          : id === undefined
            ? ["repoRoot"]
            : id === "diff"
              ? ["path", "staged"]
              : ["path"];
      const seen = new Set<string>();
      for (const key of searchParams.keys()) {
        if (seen.has(key) || !keys.includes(key)) throw new HttpError(400, "invalid query");
        seen.add(key);
      }
    }
    if (area === "worktrees" && id !== undefined && action === undefined) {
      if (id === "status" || id === "diff")
        return {
          GET: async () => {
            const staged = searchParams.get("staged") ?? "false";
            if (staged !== "true" && staged !== "false") throw new HttpError(400, "invalid staged");
            const { path } = await worktreeAt(searchParams.get("path"));
            if (id === "diff") return unwrap(await worktrees.diff(path, staged === "true"));
            return { path, status: unwrap(await worktrees.getGitStatus(path)) };
          },
        };
      if (!["stage", "unstage", "commit", "gates", "push", "pr"].includes(id)) return;
      return {
        POST: async () => {
          const raw = await readJson(req);
          const name = (v: unknown): v is string =>
            typeof v === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(v);
          if (id === "commit") {
            const body = parseWorktreeCommitRequest(raw);
            if (!body) throw new HttpError(400, "invalid commit request");
            const { path, grant } = await worktreeAt(body.path);
            const { allowHooks = false } = options.hookConsent?.(grant.root) ?? {};
            return unwrap(await worktrees.commitWorktree(path, { ...body, allowHooks }));
          }
          if (id === "stage" || id === "unstage") {
            const file = (v: unknown): v is string =>
              isRepositoryRelativePath(v) && !v.startsWith(":") && !/[\r\n]/.test(v);
            const body = parseBody(raw, {
              path: isPath,
              files: (v) => isClosedArray(v, 10000, file) && v.length > 0,
            }) as WorktreeStageRequest;
            const { path } = await worktreeAt(body.path);
            unwrap(
              await (id === "stage"
                ? worktrees.stageFiles(path, body.files)
                : worktrees.unstageFiles(path, body.files)),
            );
            return { path, status: unwrap(await worktrees.getGitStatus(path)) };
          }
          if (id === "gates") {
            const body = parseBody(
              raw,
              { path: isPath },
              { gates: (v) => isClosedArray(v, Number.MAX_SAFE_INTEGER, name) },
            ) as WorktreeGateRunRequest;
            const { path, grant } = await worktreeAt(body.path);
            if (!options.runGates) throw new HttpError(409, "local gate runner unavailable");
            return unwrap(await options.runGates({ ...body, path }, grant.root));
          }
          if (id === "push") {
            const body = parseBody(
              raw,
              { path: isPath },
              { remote: name, setUpstream: (v) => typeof v === "boolean" },
            ) as WorktreePushRequest;
            const { path } = await worktreeAt(body.path);
            return unwrap(await worktrees.push({ ...body, path }));
          }
          const body = parseBody(
            raw,
            { path: isPath, title: isText(65536) },
            {
              body: (v) => typeof v === "string" && !v.includes("\0"),
              baseRef: (branch) => !!parseWorktreeCreateRequest({ repoRoot: "/", branch }),
            },
          ) as WorktreeDraftPrRequest;
          const { path } = await worktreeAt(body.path);
          return unwrap(await worktrees.draftPr({ ...body, path }));
        },
      };
    }

    if (id !== undefined) return undefined;
    switch (area) {
      case "repos":
        return {
          GET: (): DaemonRepoView[] =>
            options.repos().map(({ root, directLocal }) => ({ root, directLocal })),
        };
      case "health":
        return {
          GET: () => ({
            ok: true,
            version: options.version,
            pid: process.pid,
            activeSessions: pty.list().filter((session) => session.status !== "exited").length,
            uptimeMs: now() - startedAt,
          }),
        };
      case "sessions":
        return {
          GET: () => ({ sessions: pty.list() }),
          POST: async () => {
            const session = await createSession(await readJson(req), req);
            res.statusCode = 201;
            return { session };
          },
        };
      case "worktrees":
        return {
          GET: async () => {
            const { root } = grantFor(searchParams.get("repoRoot"));
            return unwrap(await worktrees.listWorktrees(root));
          },
          POST: async () => {
            const body = await readJson(req);
            const { root } = grantFor((body as { repoRoot?: unknown } | null)?.repoRoot);
            const request = { ...(body as object), repoRoot: root };
            const consent = options.hookConsent?.(root) ?? {};
            const worktree = unwrap(await worktrees.createWorktree(request, consent), 400);
            res.statusCode = 201;
            return { worktree };
          },
          DELETE: async () => {
            const body = parseBody(
              await readJson(req),
              { path: isPath },
              { force: (value) => typeof value === "boolean" },
            );
            const { path, grant } = await worktreeAt(body.path);
            const busy = pty
              .list()
              .some((session) => session.status !== "exited" && session.worktreePath === path);
            // Not even with `force`: end the session first.
            if (busy) throw new HttpError(409, "a session is still running in this worktree");
            const consent = options.hookConsent?.(grant.root) ?? {};
            return unwrap(
              await worktrees.removeWorktree(path, { ...consent, force: body.force === true }),
            );
          },
        };
      case "vault":
        return { GET: () => vault.search(vaultQuery(searchParams)) };
      case "hosts":
        return {
          GET: () => ({ hosts: hosts.list() }),
          POST: async () => {
            const input = parseBody(
              await readJson(req),
              { alias: isText(253) },
              {
                kind: (value) => value === "ssh" || value === "headless",
                hostName: isText(253),
                user: isText(128),
                port: (value) => Number.isInteger(value),
              },
            ) as HostInput;
            const host = unwrap(hosts.add(input), hosts.get(input.alias) ? 409 : 400);
            res.statusCode = 201;
            return { host };
          },
        };
    }
    return undefined;
  }

  async function respond(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      admit(req);
      const target = req.url ?? "/";
      if (!URL.canParse(target, "http://daemon.invalid")) throw new HttpError(400, "invalid URL");
      const url = new URL(target, "http://daemon.invalid");
      const methods = route(req, res, url);
      if (!methods) throw new HttpError(404, "not found");
      const handler = Object.hasOwn(methods, req.method ?? "") && methods[req.method ?? ""];
      if (!handler) {
        res.setHeader("allow", Object.keys(methods).join(", "));
        throw new HttpError(405, "method not allowed");
      }
      const body = await handler();
      if (!res.headersSent) sendJson(res, res.statusCode, body);
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const known = error instanceof HttpError;
      // The rest of a refused body is never read, so the connection can't be used again.
      if (!req.complete) res.setHeader("connection", "close");
      sendJson(res, known ? error.status : 500, {
        error: known ? error.message : "internal error",
      });
    }
  }

  function sendJson(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(JSON.stringify(body));
  }

  const server = createServer((req, res) => void respond(req, res));
  let stopIndexing = () => {};

  return {
    listen(wanted = 0) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(wanted, "127.0.0.1", () => {
          server.off("error", reject);
          port = (server.address() as AddressInfo).port;
          stopIndexing = pty.onSettled(indexSession);
          resolve({ port, url: `http://127.0.0.1:${port}` });
        });
      });
    },
    async close() {
      stopIndexing();
      for (const end of [...streams]) end();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      vault.flush();
    },
  };
}
