/**
 * Hosted connection helpers for the Mac app: probing a hosted server, signing in with a macOS
 * device session (`POST /api/hosted/mobile/auth/login`), persisting tokens at mode 0600,
 * refreshing expiring access tokens in single flight, and attaching `Authorization: Bearer` plus
 * `x-factory-workspace` for `watchInbox`.
 *
 * Security invariant: access and refresh tokens must never appear in logs, `status.json`, or
 * thrown error messages.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  HOSTED_MOBILE_ROUTES,
  MOBILE_WORKSPACE_HEADER,
  MobileAuthResponse,
  MobileUserSummary,
  MobileWorkspaceSummary,
} from "@agentrail/contracts";
import type { Transport } from "./auth.ts";

// Copied from @agentrail/contracts (checked against it at compile time) so apps/mac avoids
// pulling the schema loader into the desktop bundle.
const LOGIN_ROUTE: (typeof HOSTED_MOBILE_ROUTES)["login"] = "/api/hosted/mobile/auth/login";
const REFRESH_ROUTE: (typeof HOSTED_MOBILE_ROUTES)["refresh"] = "/api/hosted/mobile/auth/refresh";
const LOGOUT_ROUTE: (typeof HOSTED_MOBILE_ROUTES)["logout"] = "/api/hosted/mobile/auth/logout";
const WEB_LOGIN_ROUTE = "/api/hosted/auth/login";
const WEB_LOGOUT_ROUTE = "/api/hosted/auth/logout";
const WORKSPACE_HEADER: typeof MOBILE_WORKSPACE_HEADER = "x-factory-workspace";
const SESSION_ROUTE = "/api/hosted/session";
const WORKSPACES_ROUTE = "/api/hosted/workspaces";

const REFRESH_SKEW_MS = 60_000;
const WORKSPACE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface HostedSession {
  origin: string;
  deviceId: string;
  deviceSessionId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  user: MobileUserSummary;
  workspaceId?: string;
  workspaces: MobileWorkspaceSummary[];
}

export interface HostedProbeResult {
  ok: true;
  origin: string;
  version: string;
  executorMode?: string;
  ssoProviders: Array<{ id: string; label: string; kind: string }>;
}

export interface HostedProbeFailure {
  ok: false;
  error: string;
}

export type FetchFn = (url: URL | string, init?: RequestInit) => Promise<Response>;

function isLoopbackHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
}

/** Validates and normalizes a hosted server origin (HTTPS, or HTTP on loopback only). */
export function normalizeHostedOrigin(raw: string): string {
  const trimmed = raw.trim().replace(/(^|[^/])\/+$/, "$1");
  if (!trimmed || !URL.canParse(trimmed)) {
    throw new Error("A valid hosted server URL is required");
  }
  const url = new URL(trimmed);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  ) {
    throw new Error("Hosted URL must be a plain origin such as https://factory.agentrail.co");
  }
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
    throw new Error("Hosted HTTP is only allowed on localhost; use HTTPS for remote servers.");
  }
  return url.origin;
}

/** Generates a stable opaque device identifier for a macOS installation. */
export function createMacDeviceId(): string {
  return `mac_${randomBytes(12).toString("hex")}`;
}

/** Checks that `origin` serves Software Factory's hosted API (`GET /api/hosted/session`). */
export async function probeHostedServer(
  rawOrigin: string,
  fetchFn: FetchFn = fetch,
): Promise<HostedProbeResult | HostedProbeFailure> {
  let origin: string;
  try {
    origin = normalizeHostedOrigin(rawOrigin);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Invalid hosted URL" };
  }
  try {
    const res = await fetchFn(new URL(SESSION_ROUTE, origin), {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    if (!res.ok) {
      await res.body?.cancel();
      return { ok: false, error: `Server responded with HTTP ${res.status}` };
    }
    const body = (await res.json()) as Record<string, unknown>;
    if (body.hosted !== true || typeof body.version !== "string") {
      return { ok: false, error: "URL does not look like a hosted Software Factory server" };
    }
    const ssoProviders = Array.isArray(body.ssoProviders)
      ? body.ssoProviders
          .filter(
            (p): p is { id: string; label: string; kind: string } =>
              typeof p === "object" &&
              p !== null &&
              typeof (p as Record<string, unknown>).id === "string" &&
              typeof (p as Record<string, unknown>).label === "string" &&
              typeof (p as Record<string, unknown>).kind === "string",
          )
          .map(({ id, label, kind }) => ({ id, label, kind }))
      : [];
    return {
      ok: true,
      origin,
      version: body.version,
      ...(typeof body.executorMode === "string" ? { executorMode: body.executorMode } : {}),
      ssoProviders,
    };
  } catch {
    return { ok: false, error: `Could not reach ${origin}` };
  }
}

function isWorkspaceSummary(value: unknown): value is MobileWorkspaceSummary {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.id === "string" &&
    WORKSPACE_ID.test(row.id) &&
    typeof row.name === "string" &&
    typeof row.slug === "string" &&
    typeof row.role === "string"
  );
}

function isUserSummary(value: unknown): value is MobileUserSummary {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.id === "string" &&
    typeof row.email === "string" &&
    typeof row.name === "string" &&
    typeof row.createdAt === "string"
  );
}

function isAuthResponse(value: unknown): value is MobileAuthResponse {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.accessToken === "string" &&
    row.accessToken.length > 0 &&
    typeof row.refreshToken === "string" &&
    row.refreshToken.length > 0 &&
    typeof row.expiresAt === "string" &&
    Number.isFinite(Date.parse(row.expiresAt)) &&
    typeof row.deviceSessionId === "string" &&
    isUserSummary(row.user) &&
    Array.isArray(row.workspaces) &&
    row.workspaces.every(isWorkspaceSummary)
  );
}

function pickWorkspaceId(
  workspaces: readonly MobileWorkspaceSummary[],
  preferred?: string,
  fallback?: MobileWorkspaceSummary | null,
): string | undefined {
  if (preferred && workspaces.some((w) => w.id === preferred)) return preferred;
  if (fallback && workspaces.some((w) => w.id === fallback.id)) return fallback.id;
  return workspaces[0]?.id;
}

/** Signs in to a hosted server and returns a macOS device session. */
export async function hostedLogin(
  options: {
    origin: string;
    email: string;
    password: string;
    deviceId: string;
    deviceName: string;
    workspaceId?: string;
  },
  fetchFn: FetchFn = fetch,
): Promise<{ ok: true; session: HostedSession } | { ok: false; error: string }> {
  let origin: string;
  try {
    origin = normalizeHostedOrigin(options.origin);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Invalid hosted URL" };
  }
  try {
    const res = await fetchFn(new URL(LOGIN_ROUTE, origin), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        email: options.email.trim(),
        password: options.password,
        deviceId: options.deviceId,
        deviceName: options.deviceName.trim() || "Agentrail Mac",
        platform: "macos",
      }),
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
    if (!res.ok) {
      let message = `Sign-in failed (HTTP ${res.status})`;
      try {
        const errBody = (await res.json()) as { error?: unknown };
        if (typeof errBody.error === "string" && errBody.error.length <= 160) {
          message = errBody.error;
        }
      } catch {
        // Ignore parse failure on error body.
      }
      return { ok: false, error: message };
    }
    const data: unknown = await res.json();
    if (!isAuthResponse(data)) {
      return { ok: false, error: "Unexpected sign-in response from hosted server" };
    }
    const workspaceId = pickWorkspaceId(data.workspaces, options.workspaceId, data.activeWorkspace);
    return {
      ok: true,
      session: {
        origin,
        deviceId: options.deviceId,
        deviceSessionId: data.deviceSessionId,
        accessToken: data.accessToken,
        refreshToken: data.refreshToken,
        expiresAt: data.expiresAt,
        user: data.user,
        ...(workspaceId ? { workspaceId } : {}),
        workspaces: data.workspaces,
      },
    };
  } catch {
    return { ok: false, error: `Could not reach ${origin}` };
  }
}

/** Rotates a hosted refresh token for a fresh access/refresh token pair. */
export async function hostedRefresh(
  session: HostedSession,
  fetchFn: FetchFn = fetch,
): Promise<HostedSession | null> {
  try {
    const res = await fetchFn(new URL(REFRESH_ROUTE, session.origin), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ refreshToken: session.refreshToken }),
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const data: unknown = await res.json();
    if (!isAuthResponse(data)) return null;
    const workspaceId = pickWorkspaceId(data.workspaces, session.workspaceId, data.activeWorkspace);
    return {
      origin: session.origin,
      deviceId: session.deviceId,
      deviceSessionId: data.deviceSessionId,
      accessToken: data.accessToken,
      refreshToken: data.refreshToken,
      expiresAt: data.expiresAt,
      user: data.user,
      ...(workspaceId ? { workspaceId } : {}),
      workspaces: data.workspaces,
    };
  } catch {
    return null;
  }
}

/** Best-effort server-side revocation of a hosted device session. */
export async function hostedLogout(
  session: Pick<HostedSession, "origin" | "accessToken">,
  fetchFn: FetchFn = fetch,
): Promise<void> {
  try {
    const res = await fetchFn(new URL(LOGOUT_ROUTE, session.origin), {
      method: "POST",
      headers: { authorization: `Bearer ${session.accessToken}` },
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    await res.body?.cancel();
  } catch {
    // Local session is still cleared even if the server cannot be reached.
  }
}

/**
 * Establishes the hosted browser cookie session (`POST /api/hosted/auth/login`) using the caller's
 * cookie-aware `fetchFn` (e.g., Electron's `session.defaultSession.fetch`).
 */
export async function hostedWebLogin(
  options: { origin: string; email: string; password: string },
  fetchFn: FetchFn = fetch,
): Promise<{ ok: true } | { ok: false; error: string }> {
  let origin: string;
  try {
    origin = normalizeHostedOrigin(options.origin);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Invalid hosted URL" };
  }
  try {
    const res = await fetchFn(new URL(WEB_LOGIN_ROUTE, origin).href, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        origin,
      },
      body: JSON.stringify({ email: options.email.trim(), password: options.password }),
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
    if (!res.ok) {
      let message = `Browser sign-in failed (HTTP ${res.status})`;
      try {
        const errBody = (await res.json()) as { error?: unknown; message?: unknown };
        const text = typeof errBody.error === "string" ? errBody.error : errBody.message;
        if (typeof text === "string" && text.length <= 160) message = text;
      } catch {
        // Ignore parse failure on error body.
      }
      return { ok: false, error: message };
    }
    await res.body?.cancel();
    return { ok: true };
  } catch {
    return { ok: false, error: `Could not reach ${origin}` };
  }
}

/**
 * Revokes the hosted browser cookie session (`POST /api/hosted/auth/logout`).
 * Sends an explicit JSON `{}` body because `apps/hosted` parses every POST body as JSON.
 */
export async function hostedWebLogout(
  rawOrigin: string,
  fetchFn: FetchFn = fetch,
): Promise<{ ok: true } | { ok: false; error: string }> {
  let origin: string;
  try {
    origin = normalizeHostedOrigin(rawOrigin);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Invalid hosted URL" };
  }
  try {
    const res = await fetchFn(new URL(WEB_LOGOUT_ROUTE, origin).href, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        origin,
      },
      body: "{}",
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    await res.body?.cancel();
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true };
  } catch {
    return { ok: false, error: `Could not reach ${origin}` };
  }
}

/** Refreshes the user's hosted workspace memberships using the active transport. */
export async function hostedWorkspaces(
  origin: string,
  transport: Transport,
): Promise<MobileWorkspaceSummary[] | null> {
  try {
    const res = await transport(new URL(WORKSPACES_ROUTE, origin), {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const data = (await res.json()) as { workspaces?: unknown };
    if (!Array.isArray(data.workspaces) || !data.workspaces.every(isWorkspaceSummary)) return null;
    return data.workspaces;
  } catch {
    return null;
  }
}

/** Checks a persisted hosted session, and that it is for `expectedOrigin` (when given). */
export function parseHostedSession(value: unknown, expectedOrigin?: string): HostedSession | null {
  try {
    const raw = value as Record<string, unknown>;
    if (
      typeof raw.origin !== "string" ||
      typeof raw.deviceId !== "string" ||
      typeof raw.deviceSessionId !== "string" ||
      typeof raw.accessToken !== "string" ||
      typeof raw.refreshToken !== "string" ||
      typeof raw.expiresAt !== "string" ||
      !isUserSummary(raw.user) ||
      !Array.isArray(raw.workspaces) ||
      !raw.workspaces.every(isWorkspaceSummary)
    ) {
      return null;
    }
    const origin = normalizeHostedOrigin(raw.origin);
    if (expectedOrigin && origin !== expectedOrigin) return null;
    const workspaceId =
      typeof raw.workspaceId === "string" && WORKSPACE_ID.test(raw.workspaceId)
        ? raw.workspaceId
        : undefined;
    return {
      origin,
      deviceId: raw.deviceId,
      deviceSessionId: raw.deviceSessionId,
      accessToken: raw.accessToken,
      refreshToken: raw.refreshToken,
      expiresAt: raw.expiresAt,
      user: raw.user,
      ...(workspaceId ? { workspaceId } : {}),
      workspaces: raw.workspaces,
    };
  } catch {
    return null;
  }
}

/** Reads a hosted session from the plaintext file that `keychain-session.ts` replaces. */
export function readHostedSession(path: string, expectedOrigin?: string): HostedSession | null {
  try {
    return parseHostedSession(JSON.parse(readFileSync(path, "utf8")), expectedOrigin);
  } catch {
    return null;
  }
}

/** Atomically writes a hosted session file with 0600 permissions. */
export function writeHostedSession(path: string, session: HostedSession): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export function clearHostedSession(path: string): void {
  rmSync(path, { force: true });
}

export interface HostedTransportOptions {
  getSession: () => HostedSession | null;
  onSessionChange: (session: HostedSession) => void;
  onSessionExpired?: () => void;
  fetch?: FetchFn;
  now?: () => number;
}

/**
 * Authenticated HTTP transport for `watchInbox` against `apps/hosted`.
 *
 * - Attaches `Authorization: Bearer <accessToken>` and `x-factory-workspace: <workspaceId>`.
 * - Strips any `cookie` header (hosted rejects combining cookies and Bearer credentials).
 * - Refreshes tokens proactively before expiry and retries once on HTTP 401 using a single-flight
 *   refresh lock so concurrent requests never double-spend a rotating refresh token.
 */
export function hostedTransport(options: HostedTransportOptions): Transport {
  const fetchFn = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  let refreshing: Promise<HostedSession | null> | undefined;
  let refreshingKey: string | undefined;

  const sessionKey = (s: HostedSession) => `${new URL(s.origin).origin}::${s.deviceSessionId}`;

  const sameSession = (a: HostedSession | null | undefined, b: HostedSession) =>
    a != null && sessionKey(a) === sessionKey(b);

  async function refreshOnce(stale: HostedSession): Promise<HostedSession | null> {
    const current = options.getSession();
    // Never reuse or replace a session belonging to a different server or device session.
    if (!sameSession(current, stale)) return null;
    if (current && current.accessToken !== stale.accessToken) return current;
    const key = sessionKey(stale);
    if (!refreshing || refreshingKey !== key) {
      const pending = (async () => {
        const updated = await hostedRefresh(stale, fetchFn);
        if (!sameSession(options.getSession(), stale)) return null;
        if (updated) options.onSessionChange(updated);
        else options.onSessionExpired?.();
        return updated;
      })().finally(() => {
        if (refreshing === pending) {
          refreshing = undefined;
          refreshingKey = undefined;
        }
      });
      refreshing = pending;
      refreshingKey = key;
    }
    const result = await refreshing;
    return result && sameSession(result, stale) ? result : null;
  }

  function buildHeaders(base: RequestInit["headers"], session: HostedSession): Headers {
    const headers = new Headers(base);
    headers.delete("cookie");
    headers.set("authorization", `Bearer ${session.accessToken}`);
    if (session.workspaceId) headers.set(WORKSPACE_HEADER, session.workspaceId);
    else headers.delete(WORKSPACE_HEADER);
    return headers;
  }

  return async (url, init) => {
    let session = options.getSession();
    if (!session) {
      return new Response(JSON.stringify({ error: "Sign in first" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }
    const targetOrigin = new URL(url).origin;
    if (new URL(session.origin).origin !== targetOrigin) {
      return new Response(JSON.stringify({ error: "Session origin mismatch" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }
    if (Date.parse(session.expiresAt) <= now() + REFRESH_SKEW_MS) {
      session = await refreshOnce(session);
      if (!session || new URL(session.origin).origin !== targetOrigin) {
        return new Response(JSON.stringify({ error: "Session expired" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
    }
    const attempt = async (active: HostedSession) =>
      fetchFn(url, { ...init, headers: buildHeaders(init.headers, active) });

    let res = await attempt(session);
    if (res.status === 401) {
      await res.body?.cancel();
      const updated = await refreshOnce(session);
      if (
        !updated ||
        !sameSession(updated, session) ||
        new URL(updated.origin).origin !== targetOrigin
      ) {
        return new Response(JSON.stringify({ error: "Session expired" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      res = await attempt(updated);
    }
    return res;
  };
}

/**
 * Translates an app navigation path into a hosted web handoff path when a workspace is selected,
 * so `HostedGate` selects the matching workspace cookie before rendering the run.
 */
export function hostedWindowPath(path: string, workspaceId?: string): string {
  if (!workspaceId || !WORKSPACE_ID.test(workspaceId)) return path;
  const runMatch = /^\/runs\/(r_[A-Za-z0-9]{1,40})(\?[^#]*)?$/.exec(path);
  if (runMatch) {
    return `/web/workspaces/${workspaceId}/runs/${runMatch[1]}${runMatch[2] ?? ""}`;
  }
  return path;
}
