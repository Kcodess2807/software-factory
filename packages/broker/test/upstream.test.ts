import { describe, expect, it } from "vitest";
import { assertPublicOnly, exportPrivateJwk, secret } from "../src/index.ts";
import {
  BOT,
  createWorld,
  holdFirstRefresh,
  payloadOf,
  READ_ONLY,
  TRACKER,
  UPSTREAM_AS,
  WIKI,
  WRITE_STAGE,
} from "./support.ts";

const TRACKER_GRANT = { issuer: UPSTREAM_AS, subject: BOT, resource: TRACKER };

describe("refresh tokens stay in the broker", () => {
  it("stores the rotated refresh token after every refresh", async () => {
    const world = await createWorld();
    const seen = new Set<string>();
    for (let index = 0; index < 4; index++) {
      const before = (await world.vault.get(TRACKER_GRANT))?.refreshToken.expose();
      const run = await world.startRun();
      expect((await world.exchange(run.token)).status).toBe(200);
      const after = (await world.vault.get(TRACKER_GRANT))?.refreshToken.expose();
      expect(after).not.toBe(before);
      seen.add(after ?? "");
    }
    expect(seen.size).toBe(4);
    expect(world.as.stats.refreshCalls).toBe(4);
    expect(world.as.stats.reuseDetected).toBe(0);
  });

  it("serializes concurrent refreshes so rotation never looks like theft", async () => {
    const world = await createWorld({ refreshDelayMs: 5 });
    const runs = await Promise.all(Array.from({ length: 6 }, () => world.startRun()));
    // 5 concurrent exchanges per run, all racing for one connection's refresh token.
    const results = await Promise.all(
      runs.flatMap((run) => Array.from({ length: 5 }, () => world.exchange(run.token))),
    );
    expect(results.map((result) => result.status)).toEqual(Array(30).fill(200));
    expect(world.as.stats.maxConcurrentRefreshes).toBe(1);
    expect(world.as.stats.reuseDetected).toBe(0);
    // One refresh per run: the token is cached per run, and never across runs.
    expect(world.as.stats.refreshCalls).toBe(6);
    const tokens = new Set(results.map((result) => result.body.access_token));
    expect(tokens.size).toBe(6);
  });

  it("gives each run its own upstream token and reuses it within the run", async () => {
    const world = await createWorld();
    const a = await world.startRun();
    const b = await world.startRun();
    const a1 = (await world.exchange(a.token)).body.access_token;
    const a2 = (await world.exchange(a.token)).body.access_token;
    const b1 = (await world.exchange(b.token)).body.access_token;
    expect(a2).toBe(a1);
    expect(b1).not.toBe(a1);
    expect(payloadOf(a1 as string).jti).not.toBe(payloadOf(b1 as string).jti);
  });

  it("refreshes instead of handing out a token that is about to expire", async () => {
    const world = await createWorld({ accessTokenTtlSeconds: 60 });
    const run = await world.startRun();
    const first = await world.exchange(run.token);
    world.advance(30);
    const stillCached = await world.exchange(run.token);
    expect(stillCached.body.access_token).toBe(first.body.access_token);
    expect(stillCached.body.expires_in).toBe(30);
    world.advance(20);
    const refreshed = await world.exchange(run.token);
    expect(refreshed.body.access_token).not.toBe(first.body.access_token);
    expect(refreshed.body.expires_in).toBe(60);
  });

  it("uses separate tokens for separate scopes and resources", async () => {
    const world = await createWorld();
    const run = await world.startRun({
      ...WRITE_STAGE,
      allowed: {
        tracker: { resource: TRACKER, tools: ["x"], scopes: ["issues:read", "issues:write"] },
        wiki: { resource: WIKI, tools: ["y"], scopes: ["pages:read"] },
      },
    });
    const full = (await world.exchange(run.token, TRACKER)).body.access_token as string;
    const narrow = (await world.exchange(run.token, TRACKER, { scope: "issues:read" })).body
      .access_token as string;
    const wiki = (await world.exchange(run.token, WIKI)).body.access_token as string;
    expect(new Set([full, narrow, wiki]).size).toBe(3);
    expect(payloadOf(narrow).scope).toBe("issues:read");
    expect(payloadOf(wiki).aud).toBe(WIKI);
    expect(world.as.stats.issued.map((token) => token.resource)).toEqual([TRACKER, TRACKER, WIKI]);
  });

  it("authenticates to the upstream server with a signed assertion, never a secret", async () => {
    const world = await createWorld();
    const run = await world.startRun();
    await world.exchange(run.token);
    expect(world.upstreamCalls).toEqual([`POST ${UPSTREAM_AS}/token`]);
    // Without the broker's key the same refresh token is worthless.
    const stolen = (await world.vault.get(TRACKER_GRANT))?.refreshToken.expose() ?? "";
    const response = await world.as.fetch(
      new Request(`${UPSTREAM_AS}/token`, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: stolen,
          resource: TRACKER,
        }),
      }),
    );
    expect(response.status).toBe(401);
  });
});

describe("upstream failures fail closed", () => {
  it("reports an unreachable authorization server as unavailable and keeps the grant", async () => {
    const world = await createWorld();
    const run = await world.startRun();
    world.setUpstreamDown(true);
    const down = await world.exchange(run.token);
    expect(down.status).toBe(503);
    expect(down.body.error).toBe("temporarily_unavailable");
    expect(await world.vault.get(TRACKER_GRANT)).not.toBeUndefined();
    world.setUpstreamDown(false);
    expect((await world.exchange(run.token)).status).toBe(200);
  });

  it("drops a grant the authorization server no longer honours, then asks for reconnection", async () => {
    const world = await createWorld();
    // Someone else used the refresh token: the server now treats the grant as stolen.
    await world.broker.connect(TRACKER_GRANT, {
      refreshToken: secret("sim_rt_not-the-current-token"),
      scopes: ["issues:read"],
    });
    const run = await world.startRun();
    const result = await world.exchange(run.token);
    expect(result.body.error).toBe("invalid_target");
    expect(world.audit.at(-1)?.reason).toBe("upstream grant_rejected");
    expect(await world.vault.get(TRACKER_GRANT)).toBeUndefined();
    expect(await world.broker.preflight(BOT, [{ resource: TRACKER, scopes: [] }])).toEqual([
      { resource: TRACKER, subject: BOT, reason: "needs_connection" },
    ]);
  });

  it("refuses an upstream response that widens scope or omits a lifetime", async () => {
    const world = await createWorld();
    const responses: Record<string, unknown>[] = [
      { access_token: "x".repeat(40), token_type: "Bearer", expires_in: 60, scope: "repo:admin" },
      { access_token: "x".repeat(40), token_type: "Bearer", scope: "issues:read" },
      { access_token: "x".repeat(40), token_type: "Bearer", expires_in: -5 },
      { access_token: "x".repeat(40), token_type: "mac", expires_in: 60 },
      { access_token: "", token_type: "Bearer", expires_in: 60 },
      { token_type: "Bearer", expires_in: 60 },
    ];
    for (const response of responses) {
      world.setUpstreamTokenResponse(response);
      const run = await world.startRun();
      const result = await world.exchange(run.token);
      expect(result.status).not.toBe(200);
      expect(result.body.access_token).toBeUndefined();
    }
  });

  it("does not hand out a token when the run ends while the refresh is in flight", async () => {
    const hold = holdFirstRefresh();
    const world = await createWorld({ refreshGate: hold.gate });
    const run = await world.startRun();
    const pending = world.exchange(run.token);
    await hold.entered;
    await world.broker.endRun(run.claims.run_id);
    hold.release();
    const result = await pending;
    expect(result.status).toBe(400);
    expect(result.body.access_token).toBeUndefined();
    // The token minted in that window was revoked, not left live.
    expect(world.as.stats.issued.length).toBe(1);
    expect(world.as.stats.revocations).toBe(1);
  });

  it("refuses to treat a private key as a public JWKS", async () => {
    const world = await createWorld();
    const privateJwk = await exportPrivateJwk(world.keys.coordinator);
    expect(() => assertPublicOnly({ keys: [privateJwk] })).toThrow(TypeError);
    expect(() => assertPublicOnly({ keys: [{ kty: "oct", k: "AAAA" }] })).toThrow(TypeError);
    expect(READ_ONLY.tracker?.resource).toBe(TRACKER);
  });
});
