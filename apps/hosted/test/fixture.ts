import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { simulatedExecutor, type Verification } from "../src/executor.ts";
import { createHostedApp, type HostedLimits, type HostedOptions } from "../src/index.ts";
export async function fixture(options: HostedOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(), "sf-hosted-"));
  const app = await createHostedApp({ dataDir: dir, delayMs: 5, ...options });
  const serve = process.versions.bun
    ? (await import("@agentrail/server/serve-bun")).serveBun
    : (await import("@agentrail/server/serve-node")).serveNode;
  const server = await serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch }),
    origin = `http://127.0.0.1:${server.port}`;
  function client() {
    const jar = new Map<string, string>();
    async function request(
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) {
      const response = await fetch(origin + path, {
        method,
        headers: {
          origin,
          "content-type": "application/json",
          cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
          ...headers,
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      for (const c of response.headers.getSetCookie()) {
        const [k, v] = c.split(";")[0]!.split("=");
        if (v) jar.set(k!, v);
        else jar.delete(k!);
      }
      return response;
    }
    async function json<T = unknown>(method: string, path: string, body?: unknown, status = 200) {
      const r = await request(method, path, body),
        data = await r.json();
      expect(r.status, JSON.stringify(data)).toBe(status);
      return data as T;
    }
    const register = (email = "owner@example.test") =>
      json<{ user: { id: string } }>(
        "POST",
        "/api/hosted/auth/register",
        { email, name: "Test User", password: "test-password" },
        201,
      );
    const workspace = async (name = "Acme") =>
      (await json<{ workspace: { id: string } }>("POST", "/api/hosted/workspaces", { name }, 201))
        .workspace;
    /** Invites the other client's address and accepts the link as them. */
    async function addMember(
      workspaceId: string,
      other: { json: typeof json },
      member: { email: string; role: string },
    ) {
      const { inviteUrl } = await json<{ inviteUrl: string }>(
        "POST",
        `/api/hosted/workspaces/${workspaceId}/members`,
        member,
        201,
      );
      const token = new URL(inviteUrl).hash.slice(1);
      await other.json("POST", "/api/hosted/invitations/accept", { token });
    }
    return { request, json, register, workspace, addMember, jar };
  }
  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    await server.close();
    await app.close();
  }
  return {
    client,
    dir,
    origin,
    app,
    stop,
    async close() {
      await stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
export type Fixture = Awaited<ReturnType<typeof fixture>>;
const open = { burst: 1000, perMinute: 1000 };
/** For tests of something other than the work item throttle. */
export const unthrottled: Partial<HostedLimits> = {
  workItems: { user: open, workspace: open, global: open },
};
export const model = {
  provider: "anthropic",
  authKind: "api_key",
  label: "Work",
  secret: "sk-ant-test-hosted-credential",
};
export const repo = {
  forge: "github",
  fullName: "acme/service",
  authMode: "pat",
  token: "test-token-hosted-forge",
};

export const passing: Verification = {
  evidence: {
    protected_paths: "Paths checked",
    secret_scan: "Secrets checked",
    tests: "Tests passed",
    typecheck: "Types checked",
    lint: "Lint passed",
  },
  results: {
    protected_paths: "pass",
    secret_scan: "pass",
    tests: "pass",
    typecheck: "pass",
    lint: "pass",
  },
};
export const byoExecutor = { ...simulatedExecutor(), verify: async () => passing };
