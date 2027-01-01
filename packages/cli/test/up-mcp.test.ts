// Synthetic MCP deployment using ADR-0006's simulated authorization server.
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { egressAllowlist } from "@agentrail/agent-stage";
import {
  CLIENT_ASSERTION_TYPE,
  createMemoryVault,
  generateSigningKey,
  keyResolver,
  publicJwks,
  secret,
  serve,
  signClientAssertion,
  TOKEN_EXCHANGE_GRANT,
} from "@agentrail/broker";
import { createSimulatedAuthorizationServer } from "@agentrail/broker/testing";
import { isolatedLayout } from "@agentrail/harness";
import type { DockerGatewayLaunch } from "@agentrail/mcp-gateway";
import { gatewayRoutes } from "@agentrail/sandbox/gateway";
import type { AgentStageRequest } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { wireMcp } from "../src/up-mcp.ts";

const resource = "https://tracker.example/mcp";
const issuer = "https://authorization.example";
const clientId = "https://factory.example/client.json";
const actor = "bot:test-team";
const runId = "test-run";
const grants = [{ server: "tracker", tools: ["list_issues"] }];
const attempt: Pick<AgentStageRequest, "runId" | "profile"> = {
  runId,
  profile: { name: "triage", spec: { mcp: grants, context: { budget_tokens: 100 } } },
};

it("wires preflight, a private egress binding and per-lease exchange through one broker", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "sf-p2-30-mcp-"));
  const clientKey = await generateSigningKey();
  const gatewayKey = await generateSigningKey();
  let now = 1_000;
  const as = await createSimulatedAuthorizationServer({
    issuer,
    now: () => now,
    clients: [{ clientId, keys: keyResolver({ jwks: publicJwks(clientKey) }) }],
  });
  let launch: DockerGatewayLaunch | undefined;
  let removed = false;
  let fakeGateway: Awaited<ReturnType<typeof serve>> | undefined;
  let observed: unknown;
  let acceptedBearer: string | null = null;
  let upstreamBody = "";
  const mixedGrants = [{ server: "tracker", tools: ["list_issues", "update_issue"] }];
  let probeGrant: unknown;
  const large = "x".repeat(1536 * 1024);
  const mcp = await wireMcp({
    stateDir,
    team: "test-team",
    clientKey,
    gatewayKey,
    vault: createMemoryVault(),
    grants: mixedGrants,
    upstreams: [
      {
        server: "tracker",
        resource,
        issuer,
        tokenEndpoint: `${issuer}/token`,
        revocationEndpoint: `${issuer}/revoke`,
        revocationCascadesToRefreshToken: true,
        clientId,
        scopes: ["read", "write"],
      },
    ],
    now: () => now * 1_000,
    async transport(url, init) {
      switch (url.href) {
        case resource:
          return new Response(null, { status: 401 });
        case "https://tracker.example/.well-known/oauth-protected-resource/mcp":
          return Response.json({ resource, authorization_servers: [issuer] });
        case `${issuer}/.well-known/oauth-authorization-server`:
          return Response.json({
            issuer,
            client_id_metadata_document_supported: true,
            device_authorization_endpoint: `${issuer}/device`,
            token_endpoint: `${issuer}/token`,
            revocation_endpoint: `${issuer}/revoke`,
          });
        case `${issuer}/device`:
          return Response.json({
            device_code: "test-device",
            user_code: "TEST-CODE",
            verification_uri: `${issuer}/verify`,
            expires_in: 120,
            interval: 1,
          });
        case `${issuer}/token`: {
          const request = new Request(url.href, init);
          const form = new URLSearchParams(await request.clone().text());
          if (form.get("grant_type") === "urn:ietf:params:oauth:grant-type:device_code")
            return Response.json({
              token_type: "Bearer",
              access_token: "test-token-first-access",
              refresh_token: as.issueGrant({
                clientId,
                subject: actor,
                resource,
                scopes: ["read", "write"],
              }),
              scope: "read write",
            });
          return as.fetch(request);
        }
        default:
          return as.fetch(new Request(url.href, init));
      }
    },
    connections: {
      clientUrl: clientId,
      async authorize(request, permission) {
        expect(new URL(request.url).pathname).toBe("/api/v0/connections/tracker/team/device");
        return permission === "connections.manage" ? actor : undefined;
      },
    },
    connectionsChanged: async () => {
      observed = await mcp.preflight.check.check(check, new AbortController().signal);
    },
    gateway: {
      name: "sf-p2-30-fake",
      network: "sf-p2-30-fake-net",
      brokerHost: "127.0.0.1",
      docker: {
        async start(config) {
          launch = config;
          fakeGateway = await serve(
            async (request) => {
              acceptedBearer = request.headers.get("authorization");
              upstreamBody = await request.text();
              const rpc = upstreamBody && JSON.parse(upstreamBody);
              if (rpc.method === "initialize")
                return Response.json({ jsonrpc: "2.0", id: rpc.id, result: {} });
              if (rpc.method === "notifications/initialized")
                return new Response(null, { status: 202 });
              if (rpc.method === "tools/list") {
                const payload = acceptedBearer?.split(".")[1] ?? "";
                const { allowed } = JSON.parse(Buffer.from(payload, "base64url").toString());
                probeGrant = allowed;
                return Response.json({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  result: {
                    tools: allowed.tracker.tools.map((name: string) => ({
                      name: `tracker_${name}`,
                    })),
                  },
                });
              }
              if (rpc.id === 42)
                return new Response("[upstream unavailable] test@example.com", {
                  status: 503,
                  headers: { "content-type": "text/plain; charset=utf-8" },
                });
              if (upstreamBody)
                return new Response(
                  `data: {"jsonrpc":"2.0","id":1,"result":{"text":"test@example.com 123-45-6789","clientSecret":"test-value","password":"test-value","padding":"${large}"}}\n\n`,
                  {
                    headers: { "content-type": "text/event-stream" },
                  },
                );
              return acceptedBearer
                ? new Response("event: message\ndata: fixture\n\n", {
                    headers: {
                      "content-type": "text/event-stream",
                      "mcp-session-id": "test-session",
                    },
                  })
                : new Response(null, { status: 401 });
            },
            {
              port: config.publish.port,
            },
          );
          return "fake-id";
        },
        async wait(_id, signal) {
          if (!signal.aborted)
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            );
        },
        async remove() {
          await fakeGateway?.close();
          removed = true;
        },
      },
    },
  });
  const check = {
    runId,
    actor,
    stage: { id: "triage", attempt: 1 },
    needs: [{ resource, scopes: ["read"] }],
  };
  const signal = new AbortController().signal;
  try {
    expect(launch?.config.contents).toContain("maxEntries: 0");
    expect(launch?.config.contents).toContain("failureMode: failClosed");
    expect(mcp.preflight.server("tracker")).toEqual({ resource, scopes: ["read", "write"] });
    expect(await mcp.preflight.check.check(check, signal)).toMatchObject({
      ok: true,
      value: [{ reason: "needs_connection" }],
    });
    if (!mcp.connections) throw new Error("MCP connection handler unavailable");
    const connection = await mcp.connections(
      new Request("http://localhost/api/v0/connections/tracker/team/device", { method: "POST" }),
    );
    expect(await connection.text()).toContain('{"connected":true}');
    expect(observed).toEqual({ ok: true, value: [] });
    const probe = await mcp.probe(
      { server: "tracker", profile: "triage", tools: ["list_issues", "update_issue"] },
      signal,
    );
    expect(probe).toMatchObject({ ok: true, tools: [{ name: "list_issues" }] });
    expect(probeGrant).toEqual({ tracker: { resource, tools: ["list_issues"], scopes: ["read"] } });

    expect(
      await mcp.openAttempt({ runId }, { id: "unused", grantedAt: 0, expiresAt: 0, cap: 0 }),
    ).toBeUndefined();
    const lease = {
      id: "test-lease",
      grantedAt: now * 1_000,
      expiresAt: 1_010_999,
      cap: 1_030_000,
    };
    const stage = {
      ...attempt,
      profile: { name: "triage", spec: { mcp: mixedGrants, context: { budget_tokens: 100 } } },
      stage: check.stage,
      permissions: "workspace_write" as const,
      outputs: [],
      repo: {
        slug: "team/project",
        cloneUrl: "https://example.com/team/project",
        baseRef: "main",
        baseSha: "a".repeat(40),
      },
    };
    const lane = await mcp.openAttempt(stage, lease);
    if (!lane) throw new Error("MCP lane unavailable");
    const endpoint = new URL(lane.mcpServers.gateway ?? "");
    expect(endpoint.hostname).toBe("gateway.factory.internal");
    expect(endpoint.pathname).toBe("/mcp");
    const labels = {
      "io.agentrail.run": runId,
      "io.agentrail.stage": check.stage.id,
      "io.agentrail.attempt": "1",
      "io.agentrail.repo": stage.repo.slug,
      "io.agentrail.access": "read_only",
    };
    for (const label of Object.keys(labels)) {
      expect(() =>
        lane.bindSandbox({
          ttlMs: 10_000,
          labels: { ...labels, [label]: "other" },
          network: { mode: "allowlist", allow: [endpoint.host] },
        }),
      ).toThrow("MCP lease does not belong");
    }
    const box = lane.bindSandbox({
      labels,
      ttlMs: 10_000,
      network: {
        mode: "allowlist",
        allow: egressAllowlist(["http://127.0.0.1:20100", endpoint.href], {}),
      },
    });
    const { routes } = await gatewayRoutes(box, mcp.resolveSecret, mcp.gateway);
    const token = routes.find(({ host }) => host === endpoint.host)?.token;
    if (!token) throw new Error("MCP binding unavailable");
    expect(JSON.stringify(box).includes(token)).toBe(false);
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());
    expect(claims).toMatchObject({
      run_id: runId,
      allowed: probeGrant,
      stageAccess: "read_only",
      repo: stage.repo.slug,
      stageId: "triage",
      attempt: 1,
    });
    const discovery = await mcp.probe(
      { server: "tracker", profile: "publish", tools: ["update_issue"] },
      signal,
    );
    expect(discovery).toMatchObject({ ok: true, tools: [] });
    expect(probeGrant).toEqual({ tracker: { resource, tools: [], scopes: ["read"] } });
    const args = {
      email: "test@example.com",
      password: "test-value",
      client_secret: "test-value",
      key: "Bearer test-token-example",
      card: "4111111111111111",
    };
    const response = await gatewayResponse(
      mcp.gateway,
      token,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "tracker_list_issues", arguments: args },
      }),
    );
    expect(JSON.parse(upstreamBody).params.arguments).toEqual({
      email: "[REDACTED]",
      password: "[REDACTED]",
      client_secret: "[REDACTED]",
      key: "[REDACTED]",
      card: "[REDACTED]",
    });
    expect(response.body.includes(large)).toBe(true);
    expect(response.body).toContain('"text":"[REDACTED] [REDACTED]"');
    expect(response.body).toContain('"clientSecret":"[REDACTED]"');
    expect(response.body).toContain('"password":"[REDACTED]"');
    const unavailable = await gatewayResponse(
      mcp.gateway,
      token,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 42,
        method: "tools/call",
        params: { name: "tracker_list_issues" },
      }),
    );
    expect(unavailable).toMatchObject({ status: 503, body: "[upstream unavailable] [REDACTED]" });
    expect(acceptedBearer === `Bearer ${token}`).toBe(true);
    const layout = isolatedLayout("codex", {
      runDir: "/run/factory",
      cwd: "/repo",
      mcpServers: lane.mcpServers,
    });
    expect(layout.files[0]?.content).toContain(endpoint.href);
    expect(layout.files[0]?.content.includes(token)).toBe(false);
    await expect(gatewayResponse(mcp.gateway, token)).resolves.toEqual({
      status: 200,
      session: "test-session",
      body: "event: message\ndata: fixture\n\n",
    });
    expect(acceptedBearer === `Bearer ${token}`).toBe(true);
    const binding = box.secretBindings?.[0];
    if (!binding) throw new Error("MCP binding missing");
    expect(await mcp.resolveSecret({ ...binding, host: "127.0.0.1:20100" })).toBeUndefined();
    const tokenEndpoint = /host: ([^\s]+)\n\s+path: \/token/.exec(
      launch?.config.contents ?? "",
    )?.[1];
    if (!tokenEndpoint) throw new Error("MCP broker endpoint missing");
    async function exchange(subjectToken: string, target: Record<string, string> = {}) {
      const assertion = await signClientAssertion(gatewayKey, {
        clientId: "factory-mcp-gateway",
        audience: mcp.brokerIssuer,
        now,
      });
      return fetch(`http://${tokenEndpoint}/token`, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: TOKEN_EXCHANGE_GRANT,
          client_id: "factory-mcp-gateway",
          client_assertion_type: CLIENT_ASSERTION_TYPE,
          client_assertion: assertion,
          subject_token: subjectToken,
          ...target,
          subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
          resource,
        }),
      });
    }
    for (const target of [{ run_id: "other" }, { repo: "team/other" }, { scope: "write" }]) {
      expect((await exchange(token, target)).status).toBe(403);
    }
    expect(await (await exchange(token)).json()).toMatchObject({ expires_in: 10, scope: "read" });
    now = 1_008;
    expect(mcp.leaseAccess.renewLease(runId, lease.id, 1_100)).toEqual({
      status: "renewed",
      expiresAt: 1_030,
    });
    expect(await (await exchange(token)).json()).toMatchObject({ expires_in: 22 });
    expect(await mcp.leaseAccess.revokeLease(runId, lease.id)).toMatchObject({
      revoked: 0,
      failed: 0,
      pending: 1,
      pendingUntil: 1_120,
    });
    expect(as.stats.revocations).toBe(0);
    expect(await mcp.resolveSecret(binding)).toBeUndefined();
    expect((await exchange(token)).ok).toBe(false);
    const next = await mcp.openAttempt(attempt, { ...lease, id: "another-lease" });
    if (!next) throw new Error("Second MCP lease unavailable");
    const nextBinding = next.bindSandbox({
      ttlMs: 10_000,
      network: { mode: "allowlist", allow: [endpoint.host] },
    }).secretBindings?.[0];
    const nextToken = nextBinding && (await mcp.resolveSecret(nextBinding));
    if (!nextToken) throw new Error("Second MCP token unavailable");
    expect(nextToken !== token).toBe(true);
    expect(await (await exchange(nextToken)).json()).toMatchObject({ expires_in: 2 });
    now = 1_010;
    expect((await exchange(nextToken)).ok).toBe(false);
    expect(await mcp.resolveSecret(nextBinding)).toBeUndefined();
    next.close();
    lane.close();
  } finally {
    await mcp.close();
    await rm(stateDir, { force: true, recursive: true });
  }
  expect(removed).toBe(true);
}, 30_000);

function gatewayResponse(
  gateway: { port: number; serverName: string; caPem: string },
  token?: string,
  body?: string,
) {
  return new Promise<{
    status: number | undefined;
    session: string | string[] | undefined;
    body: string;
  }>((resolve, reject) => {
    const outbound = httpsRequest(
      {
        hostname: "127.0.0.1",
        port: gateway.port,
        path: "/mcp",
        method: "POST",
        servername: gateway.serverName,
        ca: gateway.caPem,
        headers: {
          ...(token && { authorization: `Bearer ${token}` }),
          ...(body && {
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(body)),
          }),
        },
        signal: AbortSignal.timeout(10_000),
      },
      (response) => {
        response.on("error", reject);
        let body = "";
        response.setEncoding("utf8").on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () =>
          resolve({
            status: response.statusCode,
            session: response.headers["mcp-session-id"],
            body,
          }),
        );
      },
    );
    outbound.on("error", reject);
    outbound.end(body);
  });
}

const dockerTest = process.env.MCP_UP_SUITE === "1" ? it : it.skip;
dockerTest(
  "starts and cleans up the pinned Docker gateway behind the loopback TLS listener",
  async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "sf-p2-30-docker-"));
    try {
      const mcp = await wireMcp({
        stateDir,
        team: "test-team",
        gatewayPrefix: "sf-p2-f47-smoke",
        gatewayLookup: async () => [{ address: "1.1.1.1" }],
        clientKey: await generateSigningKey(),
        vault: createMemoryVault(),
        grants,
        upstreams: [
          {
            server: "tracker",
            resource,
            issuer,
            clientId,
            scopes: ["read"],
            tokenEndpoint: `${issuer}/token`,
          },
        ],
        transport: async () => {
          throw new Error("The unauthenticated check must not call upstream");
        },
      });
      try {
        const response = await gatewayResponse(mcp.gateway);
        expect(response.status).toBe(401);
        await mcp.connect(
          { issuer, subject: actor, resource },
          { refreshToken: secret("test-token-docker-refresh"), scopes: ["read"] },
        );
        const now = Date.now();
        const lane = await mcp.openAttempt(attempt, {
          id: "test-docker-lease",
          grantedAt: now,
          expiresAt: now + 30_000,
          cap: now + 600_000,
        });
        if (!lane) throw new Error("Docker MCP lane unavailable");
        try {
          const authority = new URL(lane.mcpServers.gateway ?? "").host;
          const sandbox = lane.bindSandbox({
            ttlMs: 30_000,
            network: { mode: "allowlist", allow: [authority] },
          });
          const binding = sandbox.secretBindings?.[0];
          const token = binding && (await mcp.resolveSecret(binding));
          if (!token) throw new Error("Docker MCP token unavailable");
          // With JWT auth satisfied, the missing Accept header reaches MCP content negotiation.
          expect((await gatewayResponse(mcp.gateway, token)).status).toBe(406);
        } finally {
          lane.close();
        }
      } finally {
        await mcp.close();
      }
    } finally {
      await rm(stateDir, { force: true, recursive: true });
    }
  },
  120_000,
);
