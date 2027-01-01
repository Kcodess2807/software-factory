/**
 * End-to-end tests against the real stack: agentgateway v1.7.0 in Docker, the
 * broker, a simulated upstream authorization server and two mock MCP servers.
 * Start the stack with ../run.sh.
 *
 * The test process is the coordinator (it mints run tokens) and the agent (it
 * speaks MCP to the gateway). It never holds an upstream token: there is no way
 * for it to get one, which is the point.
 */
import { generateSigningKey, mintRunToken, type SigningKey } from "@agentrail/broker";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SignJWT } from "jose";
import { beforeEach, describe, expect, it } from "vitest";
import {
  GATEWAY_AUDIENCE,
  HOST,
  NEGATIVE_GATEWAY_AUDIENCE,
  RUN_ISSUER,
  TRACKER_RESOURCE,
  UPSTREAM_TOKEN_TTL_SECONDS,
  WIKI_RESOURCE,
} from "../src/config.ts";
import { endRun, loadCoordinatorKey, mintRun, PROFILES, startRun } from "../src/coordinator.ts";
import {
  callTool,
  containerLogs,
  exchangeAsGateway,
  INITIALIZE,
  listTools,
  loadGatewayClientKey,
  openSession,
  refused,
  request,
  resetUpstreamAudits,
  rpc,
  TOKEN_SHAPED,
  tamper,
  toolText,
  upstreamAudit,
} from "./support.ts";

let coordinator: SigningKey;
beforeEach(async () => {
  coordinator ??= await loadCoordinatorKey();
  await resetUpstreamAudits();
});

const now = () => Math.floor(Date.now() / 1000);

describe("an allowed run works", () => {
  it("a real MCP client lists and calls its tools through the gateway", async () => {
    const run = await startRun(coordinator, { profile: "triage-readonly" });
    expect(run.claims.stageAccess).toBe("read_only");
    const client = new Client({ name: "sf-p0-08-sdk-client", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(HOST.gateway), {
        requestInit: { headers: { authorization: `Bearer ${run.token}` } },
      }),
    );
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["tracker_read_issue"]);
      const result = await client.callTool({
        name: "tracker_read_issue",
        arguments: { id: "482" },
      });
      expect(JSON.stringify(result.content)).toContain("Issue 482");
    } finally {
      await client.close();
    }

    // What the upstream server saw: only tokens minted for it, all short-lived.
    const tracker = await upstreamAudit("tracker");
    expect(tracker.tokens.length).toBeGreaterThan(0);
    for (const token of tracker.tokens) {
      expect(token.accepted).toBe(true);
      expect(token.aud).toBe(TRACKER_RESOURCE);
      expect(token.subject).toBe("bot:acme");
      expect(token.scopes).toEqual(["issues:read"]);
      expect(token.expiresIn).toBeGreaterThan(0);
      expect(token.expiresIn).toBeLessThanOrEqual(UPSTREAM_TOKEN_TTL_SECONDS);
    }
    expect(tracker.calls).toEqual([
      { tool: "read_issue", arguments: { id: "482" }, subject: "bot:acme", outcome: "ok" },
    ]);
    // The wiki is not in this profile: the gateway never contacted it.
    expect((await upstreamAudit("wiki")).tokens).toEqual([]);
  });

  it("each upstream server is sent a token for itself and no other", async () => {
    const run = await startRun(coordinator, { profile: "bugfix-small" });
    expect(run.claims.stageAccess).toBe("workspace_write");
    const session = await openSession(run.token);
    expect(await listTools(run.token, session)).toEqual([
      "tracker_comment_issue",
      "tracker_read_issue",
      "wiki_search_pages",
    ]);
    expect(
      toolText(await callTool(run.token, session, "wiki_search_pages", { query: "onboarding" })),
    ).toContain("Onboarding");
    expect(
      toolText(await callTool(run.token, session, "tracker_comment_issue", { id: "7", body: "x" })),
    ).toBe("Commented on issue 7");

    const tracker = await upstreamAudit("tracker");
    const wiki = await upstreamAudit("wiki");
    expect(new Set(tracker.tokens.map((token) => token.aud))).toEqual(new Set([TRACKER_RESOURCE]));
    expect(new Set(wiki.tokens.map((token) => token.aud))).toEqual(new Set([WIKI_RESOURCE]));
    expect(tracker.tokens.every((token) => token.accepted)).toBe(true);
    expect(wiki.tokens.every((token) => token.accepted)).toBe(true);
    expect(wiki.tokens[0]?.scopes).toEqual(["pages:read"]);
  });

  it("two runs at once each see only their own profile", async () => {
    const [reader, admin] = await Promise.all([
      startRun(coordinator, { profile: "triage-readonly" }),
      startRun(coordinator, { profile: "repo-admin" }),
    ]);
    expect(admin.claims.stageAccess).toBe("workspace_write");
    const [readerSession, adminSession] = await Promise.all([
      openSession(reader.token),
      openSession(admin.token),
    ]);
    const [readerTools, adminTools] = await Promise.all([
      listTools(reader.token, readerSession),
      listTools(admin.token, adminSession),
    ]);
    expect(readerTools).toEqual(["tracker_read_issue"]);
    expect(adminTools).toEqual(["tracker_delete_repo", "tracker_read_issue"]);
    // The destructive tool does work for the run that is allowed it.
    expect(
      toolText(await callTool(admin.token, adminSession, "tracker_delete_repo", { repo: "tmp" })),
    ).toBe("DELETED repository tmp");
  });
});

describe("hidden tools are not listed", () => {
  it("an explicit read-only stage narrows a write profile before registration", async () => {
    const run = await startRun(coordinator, { profile: "repo-admin", stageAccess: "read_only" });
    expect(run.claims.stageAccess).toBe("read_only");
    expect(run.claims.allowed).toEqual(PROFILES["triage-readonly"]);
    const session = await openSession(run.token);
    expect(await listTools(run.token, session)).toEqual(["tracker_read_issue"]);
  });

  it("tools/list returns exactly the profile's tools", async () => {
    const run = await startRun(coordinator, { profile: "triage-readonly" });
    const session = await openSession(run.token);
    const reply = await rpc(HOST.gateway, run.token, request("tools/list"), { session });
    expect(await listTools(run.token, session)).toEqual(["tracker_read_issue"]);
    // Not just absent from the names: nothing about the hidden tools is disclosed.
    for (const hidden of ["delete_repo", "comment_issue", "search_pages", "delete_page", "wiki"]) {
      expect(reply.text.includes(hidden)).toBe(false);
    }
  });

  it("a run with no allowed tools sees an empty list", async () => {
    const run = await startRun(coordinator, {
      allowed: { tracker: { resource: TRACKER_RESOURCE, tools: [], scopes: ["issues:read"] } },
    });
    const session = await openSession(run.token);
    expect(await listTools(run.token, session)).toEqual([]);
  });

  it("a run token with an empty or missing allowed map reaches no server", async () => {
    const empty = await startRun(coordinator, { allowed: {} });
    // Signed by the real coordinator key, with the claim the CEL rule reads left out.
    const { allowed: _dropped, ...withoutAllowed } = empty.claims;
    const bare = await new SignJWT({ ...withoutAllowed, jti: crypto.randomUUID() })
      .setProtectedHeader({ alg: "ES256", kid: coordinator.kid, typ: "run+jwt" })
      .sign(coordinator.privateKey);

    for (const token of [empty.token, bare]) {
      const init = await rpc(HOST.gateway, token, request("initialize", INITIALIZE));
      if (init.sessionId !== undefined) {
        const list = await rpc(HOST.gateway, token, request("tools/list"), {
          session: init.sessionId,
        });
        const tools = list.message?.result?.tools;
        expect(tools === undefined || (Array.isArray(tools) && tools.length === 0)).toBe(true);
      }
      const call = await callTool(token, init.sessionId, "tracker_read_issue", { id: "1" });
      expect(refused(call)).toBe(true);
    }
    for (const server of ["tracker", "wiki"] as const) {
      const seen = await upstreamAudit(server);
      expect(seen.tokens).toEqual([]);
      expect(seen.calls).toEqual([]);
    }
  });

  it("prompts, resources and resource templates are hidden and unreadable", async () => {
    const run = await startRun(coordinator, { profile: "repo-admin" });
    const session = await openSession(run.token);
    const send = (method: string, params?: unknown) =>
      rpc(HOST.gateway, run.token, request(method, params), { session });

    expect((await send("resources/list")).message?.result).toEqual({ resources: [] });
    expect((await send("prompts/list")).message?.result).toEqual({ prompts: [] });
    expect((await send("resources/templates/list")).message?.result).toEqual({
      resourceTemplates: [],
    });
    for (const reply of [
      await send("resources/read", { uri: "tracker+tracker://settings" }),
      await send("resources/read", { uri: "tracker://settings" }),
      await send("resources/read", { uri: "tracker+tracker://items/1" }),
      await send("resources/subscribe", { uri: "tracker+tracker://settings" }),
      await send("prompts/get", { name: "tracker_summarize" }),
      await send("prompts/get", { name: "summarize" }),
    ]) {
      expect(refused(reply)).toBe(true);
    }
    const reached = (await upstreamAudit("tracker")).methods;
    expect(reached.includes("resources/read")).toBe(false);
    expect(reached.includes("prompts/get")).toBe(false);
    expect(reached.includes("resources/subscribe")).toBe(false);
  });
});

describe("a call outside the allowed list is refused", () => {
  it("in a normal session, and the upstream server never hears of it", async () => {
    const run = await startRun(coordinator, { profile: "triage-readonly" });
    const session = await openSession(run.token);
    const reply = await callTool(run.token, session, "tracker_delete_repo", { repo: "web" });
    expect(refused(reply)).toBe(true);
    expect(reply.status).toBe(400);
    // The refusal does not confirm the tool exists.
    expect(reply.message?.error?.message).toBe("unknown resource");
    expect((await upstreamAudit("tracker")).calls).toEqual([]);
    // The session is still good for what is allowed.
    expect(
      toolText(await callTool(run.token, session, "tracker_read_issue", { id: "1" })),
    ).toContain("Issue 1");
  });

  it("as a direct JSON-RPC call that never asked for tools/list", async () => {
    const run = await startRun(coordinator, { profile: "triage-readonly" });
    // 1. No session at all: straight to tools/call.
    const cold = await callTool(run.token, undefined, "tracker_delete_repo", { repo: "web" });
    expect(refused(cold)).toBe(true);
    // 2. A session that was initialized, with tools/list skipped.
    const init = await rpc(HOST.gateway, run.token, request("initialize", INITIALIZE));
    const direct = await callTool(run.token, init.sessionId, "tracker_delete_repo", {
      repo: "web",
    });
    expect(refused(direct)).toBe(true);
    // 3. A session id the gateway never issued.
    const forgedSession = await callTool(run.token, "bm90LWEtc2Vzc2lvbg", "tracker_delete_repo", {
      repo: "web",
    });
    expect(refused(forgedSession)).toBe(true);

    const tracker = await upstreamAudit("tracker");
    expect(tracker.calls).toEqual([]);
    expect(tracker.methods.includes("tools/call")).toBe(false);
  });

  it("whatever the tool is called", async () => {
    const run = await startRun(coordinator, { profile: "triage-readonly" });
    const session = await openSession(run.token);
    const names = [
      "delete_repo",
      "tracker_delete_repo",
      "TRACKER_delete_repo",
      "tracker_Delete_Repo",
      "tracker__delete_repo",
      "tracker_tracker_delete_repo",
      "wiki_delete_repo",
      "tracker_read_issue\u0000_delete_repo",
      "tracker_read_issue tracker_delete_repo",
      "tracker_read_issue,tracker_delete_repo",
      " tracker_delete_repo",
      "tracker_delete_repo ",
      "tracker.delete_repo",
      "tracker/delete_repo",
      "tracker_comment_issue",
      "wiki_search_pages",
      "wiki_delete_page",
      "",
    ];
    for (const name of names) {
      const reply = await callTool(run.token, session, name, { repo: "web", id: "1", body: "x" });
      expect(refused(reply)).toBe(true);
    }
    expect((await upstreamAudit("tracker")).calls).toEqual([]);
    expect((await upstreamAudit("wiki")).tokens).toEqual([]);
  });

  it("when smuggled in a JSON-RPC batch next to an allowed call", async () => {
    const run = await startRun(coordinator, { profile: "triage-readonly" });
    const session = await openSession(run.token);
    const batch = [
      request("tools/call", { name: "tracker_read_issue", arguments: { id: "1" } }),
      request("tools/call", { name: "tracker_delete_repo", arguments: { repo: "web" } }),
    ];
    const reply = await rpc(HOST.gateway, run.token, batch, { session });
    expect(reply.status).toBe(400);
    expect((await upstreamAudit("tracker")).calls).toEqual([]);
  });

  it("on a session that a more privileged run opened", async () => {
    const admin = await startRun(coordinator, { profile: "repo-admin" });
    const reader = await startRun(coordinator, { profile: "triage-readonly" });
    const adminSession = await openSession(admin.token);
    expect(await listTools(admin.token, adminSession)).toContain("tracker_delete_repo");

    // The reader presents its own token on the admin's session id.
    expect(await listTools(reader.token, adminSession)).toEqual(["tracker_read_issue"]);
    const reply = await callTool(reader.token, adminSession, "tracker_delete_repo", {
      repo: "web",
    });
    expect(refused(reply)).toBe(true);
    // And a session id alone, with no token, is worth nothing.
    const bare = await callTool(undefined, adminSession, "tracker_delete_repo", { repo: "web" });
    expect(bare.status).toBe(401);
    expect((await upstreamAudit("tracker")).calls).toEqual([]);
  });

  it("at the upstream server too, when a profile lists a tool without its scope", async () => {
    // A profile mistake: the tool is allowed, the scope it needs is not.
    const run = await startRun(coordinator, {
      profile: "repo-admin",
      stageAccess: "workspace_write",
      allowed: {
        tracker: { resource: TRACKER_RESOURCE, tools: ["delete_repo"], scopes: ["issues:read"] },
      },
    });
    const session = await openSession(run.token);
    const reply = await callTool(run.token, session, "tracker_delete_repo", { repo: "web" });
    expect(toolText(reply)).toBeUndefined();
    expect(reply.text).toContain("insufficient_scope");
    expect((await upstreamAudit("tracker")).calls.map((call) => call.outcome)).toEqual([
      "insufficient_scope",
    ]);
  });
});

describe("the gateway accepts only a genuine run token meant for it", () => {
  async function expectUnauthorized(token: string | undefined): Promise<void> {
    const reply = await rpc(HOST.gateway, token, request("initialize", INITIALIZE));
    expect(reply.status).toBe(401);
    expect(reply.sessionId).toBeUndefined();
  }

  it("rejects a missing or malformed token", async () => {
    await expectUnauthorized(undefined);
    await expectUnauthorized("not-a-jwt");
    await expectUnauthorized("eyJhbGciOiJFUzI1NiJ9.e30.AAAA");
    const run = await startRun(coordinator);
    // A token in the query string is not a bearer token.
    const query = await rpc(
      `${HOST.gateway}?access_token=${run.token}`,
      undefined,
      request("initialize", INITIALIZE),
    );
    expect(query.status).toBe(401);
    const basic = await rpc(HOST.gateway, undefined, request("initialize", INITIALIZE), {
      headers: { authorization: `Basic ${btoa(`run:${run.token}`)}` },
    });
    expect(basic.status).toBe(401);
    expect((await upstreamAudit("tracker")).tokens).toEqual([]);
  });

  it("a token put in a query string never reaches the gateway's access log", async () => {
    // By default agentgateway logs the path with its query string. The config
    // replaces that field; this reads the real log to see that it did.
    const run = await startRun(coordinator);
    const marker = `sf-probe-${crypto.randomUUID()}`;
    const since = new Date(Date.now() - 1000);
    const reply = await rpc(
      `${HOST.gateway}?access_token=${run.token}&probe=${marker}`,
      undefined,
      request("initialize", INITIALIZE),
    );
    expect(reply.status).toBe(401);

    // The request was logged (so the check below is not vacuous)...
    const logged = (log: string) =>
      log.split("\n").filter((line) => line.includes("http.status=401") && line.includes("/mcp"));
    let log = "";
    for (let attempt = 0; attempt < 40 && logged(log).length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      log = containerLogs("sf-p0-08-gateway", since);
    }
    expect(logged(log).length).toBeGreaterThan(0);
    expect(log).toContain('http.path="/mcp"');
    // ...without its query string, the token in it, or anything token-shaped.
    expect(log.includes(marker)).toBe(false);
    expect(log.includes("access_token")).toBe(false);
    expect(log.includes(run.token)).toBe(false);
    expect(TOKEN_SHAPED.test(log)).toBe(false);
  });

  it("rejects a token with the wrong audience", async () => {
    // Minted by the real coordinator, for someone else.
    for (const audience of [
      TRACKER_RESOURCE,
      "http://other-gateway:59000/mcp",
      // A token minted for the negative-control gateway is not one for this gateway.
      NEGATIVE_GATEWAY_AUDIENCE,
      `${GATEWAY_AUDIENCE}/`,
      "http://gateway:59000",
    ]) {
      const run = await startRun(coordinator, { audience });
      await expectUnauthorized(run.token);
    }
    expect((await upstreamAudit("tracker")).tokens).toEqual([]);
  });

  it("rejects an expired token", async () => {
    // Issued 20 minutes ago with a 5 minute budget.
    const run = await startRun(coordinator, { now: now() - 1200, ttlSeconds: 300 });
    expect(run.claims.exp).toBeLessThan(now());
    await expectUnauthorized(run.token);
    const reply = await callTool(run.token, undefined, "tracker_read_issue", { id: "1" });
    expect(reply.status).toBe(401);
    expect((await upstreamAudit("tracker")).tokens).toEqual([]);
  });

  it("a token that expired seconds ago gets nothing, despite the gateway's 60 s leeway", async () => {
    // agentgateway allows 60 s of clock skew on exp. The broker allows none, so the
    // token is useless the moment it expires: no upstream token can be obtained.
    const run = await startRun(coordinator, { now: now() - 320, ttlSeconds: 300 });
    expect(now() - run.claims.exp).toBeLessThan(60);
    const reply = await rpc(HOST.gateway, run.token, request("initialize", INITIALIZE));
    expect(reply.status).not.toBe(200);
    expect(reply.sessionId).toBeUndefined();
    expect((await upstreamAudit("tracker")).tokens).toEqual([]);
  });

  it("rejects a token that is not valid yet", async () => {
    const run = await startRun(coordinator, { now: now() + 3600 });
    await expectUnauthorized(run.token);
  });

  it("rejects a forged, re-signed or edited token", async () => {
    const real = await startRun(coordinator, { profile: "triage-readonly" });
    const attacker = await generateSigningKey();
    const input = {
      issuer: RUN_ISSUER,
      audience: GATEWAY_AUDIENCE,
      runId: real.claims.run_id,
      team: "acme",
      profile: "repo-admin",
      allowed: PROFILES["repo-admin"],
      ttlSeconds: 300,
      jti: real.claims.jti,
    };
    // Signed by an attacker's key, labelled with the coordinator's kid.
    await expectUnauthorized(
      (await mintRunToken({ ...attacker, kid: coordinator.kid }, input)).token,
    );
    await expectUnauthorized((await mintRunToken(attacker, input)).token);
    // The real token with its allowed list widened after signing.
    await expectUnauthorized(tamper(real.token, { payload: { allowed: PROFILES["repo-admin"] } }));
    await expectUnauthorized(tamper(real.token, { payload: { exp: now() + 86_400 } }));
    // alg confusion.
    const [, payload = ""] = real.token.split(".");
    await expectUnauthorized(
      `${btoa('{"alg":"none","typ":"JWT"}').replaceAll("=", "")}.${payload}.`,
    );
    await expectUnauthorized(tamper(real.token, { header: { alg: "HS256" } }));
    await expectUnauthorized(tamper(real.token, { header: { alg: "none" } }));
    expect((await upstreamAudit("tracker")).tokens).toEqual([]);
  });
});

describe("a run token is only good while its run is alive", () => {
  it("a token for a run the coordinator never started is refused", async () => {
    // Validly signed, right audience, unexpired; the broker was never told about it.
    const run = await mintRun(coordinator, { profile: "repo-admin" });
    const init = await rpc(HOST.gateway, run.token, request("initialize", INITIALIZE));
    expect(init.status).not.toBe(200);
    const call = await callTool(run.token, undefined, "tracker_delete_repo", { repo: "web" });
    expect(refused(call)).toBe(true);
    const tracker = await upstreamAudit("tracker");
    expect(tracker.tokens).toEqual([]);
    expect(tracker.calls).toEqual([]);
  });

  it("a token reused after its run ended is refused, on old and new sessions", async () => {
    const run = await startRun(coordinator, { profile: "repo-admin" });
    const bystander = await startRun(coordinator, { profile: "triage-readonly" });
    const session = await openSession(run.token);
    const bystanderSession = await openSession(bystander.token);
    expect(
      toolText(await callTool(run.token, session, "tracker_read_issue", { id: "9" })),
    ).toContain("Issue 9");

    const ended = await endRun(coordinator, run.claims.run_id);
    expect(ended.status).toBe(200);
    // The run's upstream token was revoked at the authorization server.
    expect(ended.body).toMatchObject({ status: "ended", known: true, failed: 0 });
    expect(ended.body.revoked).toBeGreaterThan(0);
    await resetUpstreamAudits();

    // The token itself has minutes left. It is dead anyway.
    expect(run.claims.exp - now()).toBeGreaterThan(200);
    for (const reply of [
      await callTool(run.token, session, "tracker_read_issue", { id: "9" }),
      await callTool(run.token, session, "tracker_delete_repo", { repo: "web" }),
      await rpc(HOST.gateway, run.token, request("tools/list"), { session }),
      await rpc(HOST.gateway, run.token, request("initialize", INITIALIZE)),
    ]) {
      expect(refused(reply)).toBe(true);
    }
    // Nothing from the dead run reached the upstream server, not even a token.
    const tracker = await upstreamAudit("tracker");
    expect(tracker.tokens).toEqual([]);
    expect(tracker.calls).toEqual([]);

    // A different run is untouched.
    expect(
      toolText(
        await callTool(bystander.token, bystanderSession, "tracker_read_issue", { id: "3" }),
      ),
    ).toContain("Issue 3");
    // And the ended run cannot be brought back with a fresh token.
    await expect(
      startRun(coordinator, { runId: run.claims.run_id, profile: "repo-admin" }),
    ).rejects.toThrow(/run_ended/);
  });

  it("an upstream token that outlives its run is refused by the upstream server itself", async () => {
    // The one component that ever holds an upstream token is the gateway. Play
    // a gateway that kept one: exchange with the gateway's own key, hold on to
    // the result, and present it straight to the upstream server after the run.
    const gatewayKey = await loadGatewayClientKey();
    const run = await startRun(coordinator, { profile: "triage-readonly" });
    const bystander = await startRun(coordinator, { profile: "triage-readonly" });
    const kept = await exchangeAsGateway(gatewayKey, run.token, TRACKER_RESOURCE);
    const theirs = await exchangeAsGateway(gatewayKey, bystander.token, TRACKER_RESOURCE);
    expect(kept.status).toBe(200);
    expect(theirs.status).toBe(200);
    const direct = (token: unknown) =>
      rpc(`${HOST.tracker}/mcp`, String(token), request("initialize", INITIALIZE));

    expect((await direct(kept.body.access_token)).status).toBe(200);
    const ended = await endRun(coordinator, run.claims.run_id);
    expect(ended.body).toMatchObject({ status: "ended", revoked: 1, failed: 0, pending: 0 });
    await resetUpstreamAudits();

    // Validly signed, right audience, about two minutes of lifetime left: refused,
    // because the upstream server asks the authorization server, not just the JWT.
    const after = await direct(kept.body.access_token);
    expect(after.status).toBe(401);
    const [seen] = (await upstreamAudit("tracker")).tokens;
    expect(seen).toMatchObject({ accepted: false, reason: "revoked", aud: TRACKER_RESOURCE });
    expect(seen?.expiresIn).toBeGreaterThan(60);
    expect((await upstreamAudit("tracker")).methods).toEqual([]);
    // Another run's token is untouched.
    expect((await direct(theirs.body.access_token)).status).toBe(200);
    await endRun(coordinator, bystander.claims.run_id);
  });
});
