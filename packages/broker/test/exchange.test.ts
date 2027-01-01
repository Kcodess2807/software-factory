import fc from "fast-check";
import { beforeEach, describe, expect, it } from "vitest";
import {
  generateSigningKey,
  keyResolver,
  mintRunToken,
  signClientAssertion,
} from "../src/index.ts";
import { verifyUpstreamAccessToken } from "../src/testing/index.ts";
import {
  ACCESS_TOKEN_URN,
  BROKER,
  BROKER_CLIENT,
  COORDINATOR,
  createWorld,
  GATEWAY_AUDIENCE,
  GATEWAY_CLIENT,
  payloadOf,
  READ_ONLY,
  TRACKER,
  UPSTREAM_AS,
  WIKI,
  type World,
  WRITE_STAGE,
} from "./support.ts";

let world: World;
beforeEach(async () => {
  world = await createWorld();
});

function upstreamKeys() {
  return keyResolver({ jwks: world.as.jwks() });
}

describe("token exchange: the allowed path", () => {
  it("swaps a run token for an upstream token bound to one audience", async () => {
    const run = await world.startRun();
    const { status, body } = await world.exchange(run.token, TRACKER);

    expect(status).toBe(200);
    expect(Object.keys(body).sort()).toEqual([
      "access_token",
      "expires_in",
      "issued_token_type",
      "scope",
      "token_type",
    ]);
    expect(body.issued_token_type).toBe(ACCESS_TOKEN_URN);
    expect(body.token_type).toBe("Bearer");
    expect(body.scope).toBe("issues:read");

    const claims = payloadOf(body.access_token as string);
    expect(claims.aud).toBe(TRACKER);
    expect(claims.iss).toBe(UPSTREAM_AS);
    expect(claims.sub).toBe("bot:acme");
    expect(claims.client_id).toBe(BROKER_CLIENT);
    // Nothing of the run token is carried over.
    expect(claims.allowed).toBeUndefined();
    expect(claims.run_id).toBeUndefined();
  });

  it("issues a token the target accepts and every other server rejects", async () => {
    const run = await world.startRun({
      allowed: {
        ...READ_ONLY,
        wiki: { resource: WIKI, tools: ["search_pages"], scopes: ["pages:read"] },
      },
    });
    const forTracker = (await world.exchange(run.token, TRACKER)).body.access_token as string;
    const check = (token: string, audience: string) =>
      verifyUpstreamAccessToken(token, {
        issuer: UPSTREAM_AS,
        audience,
        keys: upstreamKeys(),
        now: world.now(),
        isActive: world.as.isActive,
      });

    expect((await check(forTracker, TRACKER)).ok).toBe(true);
    const atWiki = await check(forTracker, WIKI);
    expect(atWiki.ok).toBe(false);
    if (!atWiki.ok) expect(atWiki.error.reason).toBe("bad aud");

    // And the run token itself is useless at an upstream server.
    const passthrough = await check(run.token, TRACKER);
    expect(passthrough.ok).toBe(false);
  });

  it("never reports a lifetime beyond the run's, the upstream's or the cap", async () => {
    // Upstream tokens live 120 s here; the cap is 300 s.
    const long = await world.startRun({ ttlSeconds: 3600 });
    expect((await world.exchange(long.token)).body.expires_in).toBe(120);

    const short = await world.startRun({ ttlSeconds: 40 });
    expect((await world.exchange(short.token)).body.expires_in).toBe(40);

    const capped = await createWorld({
      accessTokenTtlSeconds: 3600,
      maxAccessTokenTtlSeconds: 3600,
      maxTokenTtlSeconds: 90,
    });
    const run = await capped.startRun({ ttlSeconds: 3600 });
    expect((await capped.exchange(run.token)).body.expires_in).toBe(90);
  });

  it("narrows scope on request and defaults to the run's maximum", async () => {
    const run = await world.startRun({
      ...WRITE_STAGE,
      allowed: {
        tracker: {
          resource: TRACKER,
          tools: ["read_issue", "comment_issue"],
          scopes: ["issues:read", "issues:write"],
        },
      },
    });
    expect((await world.exchange(run.token)).body.scope).toBe("issues:read issues:write");
    const narrowed = await world.exchange(run.token, TRACKER, { scope: "issues:read" });
    expect(narrowed.body.scope).toBe("issues:read");
    expect(payloadOf(narrowed.body.access_token as string).scope).toBe("issues:read");
  });

  it("marks every response as uncacheable", async () => {
    const run = await world.startRun();
    const response = await world.post(await world.form(run.token, TRACKER));
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});

describe("token exchange: who may ask", () => {
  async function expectClientRefused(form: URLSearchParams): Promise<void> {
    const response = await world.post(form);
    expect(response.status).toBe(401);
    expect(((await response.json()) as { error: string }).error).toBe("invalid_client");
  }

  it("refuses a run token presented with no client authentication", async () => {
    // The threat: an agent that somehow got its own run token calls the broker directly.
    const run = await world.startRun();
    const form = await world.form(run.token, TRACKER);
    form.delete("client_assertion");
    form.delete("client_assertion_type");
    await expectClientRefused(form);
  });

  it("refuses the run token used as the client assertion", async () => {
    const run = await world.startRun();
    const form = await world.form(run.token, TRACKER);
    form.set("client_assertion", run.token);
    await expectClientRefused(form);
  });

  it("refuses a client secret, an unknown client and a self-signed client", async () => {
    const run = await world.startRun();
    const withSecret = await world.form(run.token, TRACKER);
    withSecret.set("client_secret", "test-secret-not-real");
    await expectClientRefused(withSecret);

    const attacker = await generateSigningKey();
    const unknown = await world.form(run.token, TRACKER);
    unknown.set("client_id", "someone-else");
    unknown.set(
      "client_assertion",
      await signClientAssertion(attacker, {
        clientId: "someone-else",
        audience: BROKER,
        now: world.now(),
      }),
    );
    await expectClientRefused(unknown);

    const impersonation = await world.form(run.token, TRACKER);
    impersonation.set(
      "client_assertion",
      await signClientAssertion(attacker, {
        clientId: GATEWAY_CLIENT,
        audience: BROKER,
        now: world.now(),
      }),
    );
    await expectClientRefused(impersonation);
  });

  it("refuses a client assertion that was already used", async () => {
    const run = await world.startRun();
    const form = await world.form(run.token, TRACKER);
    expect((await world.post(form)).status).toBe(200);
    await expectClientRefused(form);
  });

  it("refuses a client assertion addressed to another server, expired or too long-lived", async () => {
    const run = await world.startRun();
    const sign = (audience: string, now: number, ttlSeconds?: number) =>
      signClientAssertion(world.keys.gateway, {
        clientId: GATEWAY_CLIENT,
        audience,
        now,
        ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
      });
    for (const assertion of [
      await sign(UPSTREAM_AS, world.now()),
      await sign(BROKER, world.now() - 3600),
      await sign(BROKER, world.now(), 86_400),
    ]) {
      const form = await world.form(run.token, TRACKER);
      form.set("client_assertion", assertion);
      await expectClientRefused(form);
    }
  });

  it("refuses credentials in the Authorization header", async () => {
    const run = await world.startRun();
    const response = await world.post(await world.form(run.token, TRACKER), {
      authorization: `Bearer ${run.token}`,
    });
    expect(response.status).toBe(401);
  });
});

describe("token exchange: which subject tokens are accepted", () => {
  it("refuses a run token that has expired", async () => {
    const run = await world.startRun({ ttlSeconds: 60 });
    expect((await world.exchange(run.token)).status).toBe(200);
    world.advance(60);
    const late = await world.exchange(run.token);
    expect(late.status).toBe(400);
    expect(late.body.error).toBe("invalid_grant");
    expect(world.audit.at(-1)?.reason).toBe("run token expired");
  });

  it("refuses a run token minted for a different gateway", async () => {
    const run = await world.startRun({ audience: "https://other-gateway.test/mcp" });
    const result = await world.exchange(run.token);
    expect(result.body.error).toBe("invalid_grant");
    expect(world.audit.at(-1)?.reason).toBe("run token wrong_audience");
  });

  it("refuses a run token minted for the upstream server itself", async () => {
    const run = await world.startRun({ audience: TRACKER });
    expect((await world.exchange(run.token)).body.error).toBe("invalid_grant");
  });

  it("refuses a validly signed token for a run that was never registered", async () => {
    const run = await world.mint();
    const result = await world.exchange(run.token);
    expect(result.body.error).toBe("invalid_grant");
    expect(world.audit.at(-1)?.reason).toBe("run unknown");
  });

  it("refuses a second token for a live run unless the coordinator registered it", async () => {
    const run = await world.startRun({ runId: "r_shared" });
    // Same run id, different jti: as if the signing key leaked and a token was forged.
    const forged = await world.mint({
      runId: "r_shared",
      ...WRITE_STAGE,
      allowed: {
        tracker: { resource: TRACKER, tools: ["delete_repo"], scopes: ["repo:admin"] },
      },
    });
    expect((await world.exchange(run.token)).status).toBe(200);
    const result = await world.exchange(forged.token);
    expect(result.body.error).toBe("invalid_grant");
    expect(world.audit.at(-1)?.reason).toBe("run jti_mismatch");
  });

  it("refuses a token signed by a key the coordinator does not publish", async () => {
    const attacker = await generateSigningKey();
    const run = await world.startRun({ runId: "r_victim" });
    const forged = await mintRunToken(
      { ...attacker, kid: world.keys.coordinator.kid },
      {
        issuer: COORDINATOR,
        audience: GATEWAY_AUDIENCE,
        runId: "r_victim",
        team: "acme",
        profile: "x",
        allowed: READ_ONLY,
        ttlSeconds: 600,
        now: world.now(),
        jti: run.claims.jti,
      },
    );
    const result = await world.exchange(forged.token);
    expect(result.body.error).toBe("invalid_grant");
    expect(world.audit.at(-1)?.reason).toBe("run token bad_signature");
  });

  it("refuses an upstream token offered back as a subject token", async () => {
    const run = await world.startRun();
    const upstream = (await world.exchange(run.token)).body.access_token as string;
    expect((await world.exchange(upstream)).body.error).toBe("invalid_grant");
  });
});

describe("token exchange: what a run may reach", () => {
  it("refuses a resource outside the run's allowed set", async () => {
    // The bot has a wiki connection, but this run's profile does not include the wiki.
    const run = await world.startRun();
    const result = await world.exchange(run.token, WIKI);
    expect(result.status).toBe(400);
    expect(result.body.error).toBe("invalid_target");
    expect(world.upstreamCalls).toEqual([]);
  });

  it("refuses a resource the broker has no configuration for", async () => {
    const elsewhere = "https://elsewhere.test/mcp";
    const run = await world.mint({
      ...WRITE_STAGE,
      allowed: { elsewhere: { resource: elsewhere, tools: ["x"], scopes: [] } },
    });
    // Registered directly: preflight would have refused to start this run.
    await world.broker.startRun({
      id: run.claims.run_id,
      jti: run.claims.jti,
      exp: run.claims.exp,
      actor: "bot:acme",
      resources: [],
    });
    expect((await world.exchange(run.token, elsewhere)).body.error).toBe("invalid_target");
  });

  it("refuses scope beyond the run's maximum, even when the connection has it", async () => {
    // A write-capable stage must still respect the run's narrower grant.
    for (const stage of [{}, WRITE_STAGE]) {
      const run = await world.startRun(stage);
      for (const scope of ["repo:admin", "issues:read repo:admin", "issues:write"]) {
        const result = await world.exchange(run.token, TRACKER, { scope });
        expect(result.body.error).toBe("invalid_scope");
      }
    }
    expect(world.upstreamCalls).toEqual([]);
  });

  it("refuses an empty scope, which upstream would read as 'everything'", async () => {
    for (const stage of [{}, WRITE_STAGE]) {
      const run = await world.startRun(stage);
      const result = await world.exchange(run.token, TRACKER, { scope: "" });
      expect(result.body.error).toBe("invalid_scope");
    }
    expect(world.as.stats.issued).toEqual([]);
  });

  it("refuses a scope the run claims but the connection never had", async () => {
    const run = await world.mint({
      ...WRITE_STAGE,
      allowed: { wiki: { resource: WIKI, tools: ["x"], scopes: ["pages:write"] } },
    });
    // Registered directly: preflight would have refused to start this run.
    await world.broker.startRun({
      id: run.claims.run_id,
      jti: run.claims.jti,
      exp: run.claims.exp,
      actor: "bot:acme",
      resources: [],
    });
    expect((await world.exchange(run.token, WIKI)).body.error).toBe("invalid_scope");
    expect(world.as.stats.issued).toEqual([]);
  });

  it("holds for any allowed set, target and scope request", async () => {
    const resources = [TRACKER, WIKI, "https://elsewhere.test/mcp"];
    const scopePool = ["issues:read", "issues:write", "repo:admin", "pages:read"];
    const granted: Record<string, string[]> = {
      [TRACKER]: ["issues:read", "issues:write", "repo:admin"],
      [WIKI]: ["pages:read"],
    };
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(
          fc.record({
            resource: fc.constantFrom(...resources),
            scopes: fc.uniqueArray(fc.constantFrom(...scopePool), { maxLength: 4 }),
          }),
          { selector: (entry) => entry.resource, maxLength: 3 },
        ),
        fc.constantFrom(...resources),
        fc.option(fc.uniqueArray(fc.constantFrom(...scopePool), { maxLength: 4 }), {
          nil: undefined,
        }),
        async (servers, target, requested) => {
          const allowed = Object.fromEntries(
            servers.map((server, index) => [`s${index}`, { ...server, tools: ["t"] }]),
          );
          const run = await world.mint({ ...WRITE_STAGE, allowed });
          await world.broker.startRun({
            id: run.claims.run_id,
            jti: run.claims.jti,
            exp: run.claims.exp,
            actor: "bot:acme",
            resources: [],
          });
          const result = await world.exchange(
            run.token,
            target,
            requested === undefined ? {} : { scope: requested.join(" ") },
          );

          const entry = servers.find((server) => server.resource === target);
          const effective = requested ?? entry?.scopes ?? [];
          const expected =
            entry !== undefined &&
            granted[target] !== undefined &&
            effective.length > 0 &&
            effective.every((scope) => entry.scopes.includes(scope)) &&
            effective.every((scope) => granted[target]?.includes(scope));

          expect(result.status === 200).toBe(expected);
          if (result.status === 200) {
            const claims = payloadOf(result.body.access_token as string);
            // The invariant: right audience, and never more scope than the run's maximum.
            expect(claims.aud).toBe(target);
            const issued = (claims.scope as string).split(" ");
            expect(issued.every((scope) => entry?.scopes.includes(scope))).toBe(true);
            expect(issued.sort()).toEqual([...effective].sort());
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});

describe("token exchange: malformed requests", () => {
  it("refuses anything that is not exactly one resource", async () => {
    const run = await world.startRun({
      allowed: {
        ...READ_ONLY,
        wiki: { resource: WIKI, tools: ["search_pages"], scopes: ["pages:read"] },
      },
    });
    const none = await world.post(await world.form(run.token, undefined));
    expect(((await none.json()) as { error: string }).error).toBe("invalid_target");

    const two = await world.form(run.token, TRACKER);
    two.append("resource", WIKI);
    expect(((await (await world.post(two)).json()) as { error: string }).error).toBe(
      "invalid_target",
    );

    const audience = await world.exchange(run.token, TRACKER, { audience: WIKI });
    expect(audience.body.error).toBe("invalid_target");
  });

  it("refuses repeated parameters, actor tokens and other grant types", async () => {
    const run = await world.startRun();
    const other = await world.mint();

    const repeated = await world.form(run.token, TRACKER);
    repeated.append("subject_token", other.token);
    expect((await world.post(repeated)).status).toBe(400);

    const actor = await world.exchange(run.token, TRACKER, {
      actor_token: other.token,
      actor_token_type: ACCESS_TOKEN_URN,
    });
    expect(actor.body.error).toBe("invalid_request");

    for (const grant of ["refresh_token", "client_credentials", "authorization_code", ""]) {
      const result = await world.exchange(run.token, TRACKER, { grant_type: grant });
      expect(result.body.error).toBe("unsupported_grant_type");
    }

    const idToken = await world.exchange(run.token, TRACKER, {
      requested_token_type: "urn:ietf:params:oauth:token-type:refresh_token",
    });
    expect(idToken.body.error).toBe("invalid_request");
  });

  it("refuses the wrong content type, an oversized body and unknown routes", async () => {
    const run = await world.startRun();
    const form = await world.form(run.token, TRACKER);
    const json = await world.broker.fetch(
      new Request(`${BROKER}/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(Object.fromEntries(form)),
      }),
    );
    expect(json.status).toBe(400);

    const huge = await world.form(run.token, TRACKER, { padding: "x".repeat(70_000) });
    expect((await world.post(huge)).status).toBe(400);

    const get = await world.broker.fetch(new Request(`${BROKER}/token?${form.toString()}`));
    expect(get.status).toBe(404);
    expect((await world.broker.fetch(new Request(`${BROKER}/admin/runs`))).status).toBe(404);
  });
});

describe("token exchange: what leaks", () => {
  it("tells the caller the error class and nothing else", async () => {
    const unknown = await world.mint();
    const ended = await world.startRun();
    await world.broker.endRun(ended.claims.run_id);
    const a = await world.exchange(unknown.token);
    const b = await world.exchange(ended.token);
    // An unknown run and an ended run are indistinguishable from outside.
    expect(a.body).toEqual(b.body);
    expect(Object.keys(a.body).sort()).toEqual(["error", "error_description"]);
  });

  it("never writes token material to the audit trail or returns a refresh token", async () => {
    const run = await world.startRun({
      allowed: {
        ...READ_ONLY,
        wiki: { resource: WIKI, tools: ["search_pages"], scopes: ["pages:read"] },
      },
    });
    const tracker = await world.exchange(run.token, TRACKER);
    const wiki = await world.exchange(run.token, WIKI);
    await world.exchange(run.token, TRACKER, { scope: "repo:admin" });
    await world.broker.endRun(run.claims.run_id);
    await world.exchange(run.token, TRACKER);

    const stored = [
      await world.vault.get({ issuer: UPSTREAM_AS, subject: "bot:acme", resource: TRACKER }),
      await world.vault.get({ issuer: UPSTREAM_AS, subject: "bot:acme", resource: WIKI }),
    ];
    const secrets = [
      run.token,
      tracker.body.access_token as string,
      wiki.body.access_token as string,
      ...stored.map((grant) => grant?.refreshToken.expose() ?? "missing"),
    ];
    expect(secrets.every((value) => value.length > 20)).toBe(true);

    const trail = JSON.stringify(world.audit);
    expect(world.audit.length).toBeGreaterThan(5);
    for (const value of secrets) expect(trail.includes(value)).toBe(false);
    expect(trail).not.toMatch(/eyJ[A-Za-z0-9_-]{8,}\./);
    expect(trail).not.toMatch(/sim_rt_/);

    for (const response of [tracker.body, wiki.body]) {
      expect(JSON.stringify(response)).not.toMatch(/sim_rt_|refresh/);
    }
    // A stored grant does not serialize its refresh token either.
    expect(JSON.stringify(stored)).not.toMatch(/sim_rt_/);
  });
});
