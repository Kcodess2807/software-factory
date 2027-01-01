import fc from "fast-check";
import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import {
  claimsProblem,
  generateSigningKey,
  keyResolver,
  mintRunToken,
  publicJwks,
  type RunTokenErrorCode,
  signAdminCommand,
  verifyRunToken,
} from "../src/index.ts";
import {
  BROKER,
  COORDINATOR,
  GATEWAY_AUDIENCE,
  payloadOf,
  READ_ONLY,
  TRACKER,
  tamper,
  WRITE_STAGE,
} from "./support.ts";

const NOW = 1_800_000_000;

async function setup() {
  const key = await generateSigningKey();
  const keys = keyResolver({ jwks: publicJwks(key) });
  const minted = await mintRunToken(key, {
    issuer: COORDINATOR,
    audience: GATEWAY_AUDIENCE,
    runId: "r_8f2c",
    team: "acme",
    profile: "triage-readonly",
    onBehalfOf: "user:dana",
    allowed: READ_ONLY,
    ttlSeconds: 600,
    now: NOW,
  });
  const verify = (token: string, now = NOW + 1, audience = GATEWAY_AUDIENCE) =>
    verifyRunToken(token, { issuer: COORDINATOR, audience, keys, now });
  return { key, keys, minted, verify };
}

async function expectRejected(
  result: ReturnType<typeof verifyRunToken>,
  code: RunTokenErrorCode,
): Promise<void> {
  const outcome = await result;
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) expect(outcome.error.code).toBe(code);
}

describe("run token", () => {
  it("carries the claims the plan names and verifies", async () => {
    const { minted, verify } = await setup();
    const result = await verify(minted.token);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual(minted.claims);
    expect(result.value.sub).toBe("run:r_8f2c");
    expect(result.value.act).toEqual({ sub: "bot:acme" });
    expect(result.value.obo).toBe("user:dana");
    expect(result.value.aud).toBe(GATEWAY_AUDIENCE);
    expect(result.value.exp - result.value.iat).toBe(600);
    expect(result.value.allowed.tracker?.tools).toEqual(["read_issue"]);
  });

  it("narrows mixed grants before signing and refuses an all-write profile", async () => {
    const { key, verify } = await setup();
    const mixed = {
      resource: TRACKER,
      tools: ["get_commit", "issue_read", "update_issue"],
      scopes: ["read", "write"],
    };
    const write = {
      resource: "https://example.com/write",
      tools: ["create_issue"],
      scopes: ["write"],
    };
    const { token, claims } = await mintRunToken(key, {
      ...baseInput(),
      allowed: { mixed, write },
    });
    expect(claims.allowed).toEqual({
      mixed: { resource: TRACKER, tools: ["get_commit", "issue_read"], scopes: ["read"] },
    });
    expect((await verify(token)).ok).toBe(true);
    expect(mixed.tools).toHaveLength(3);
    await expect(mintRunToken(key, { ...baseInput(), allowed: { write } })).rejects.toThrow(
      "read-only",
    );
    expect(claimsProblem({ ...claims, allowed: { mixed } })).toContain("read-only");
  });

  it("requires a complete write binding and refuses overrides of a scoped lease", async () => {
    const { key, keys } = await setup();
    const input = baseInput();
    const expected = { ...WRITE_STAGE, runId: input.runId };
    const lease = { ...expected, id: "implement-1", startedAt: NOW, expiresAt: NOW + 60 };
    const minted = await mintRunToken(key, { ...input, lease });
    expect(minted.claims).toMatchObject({ ...WRITE_STAGE, lease_id: lease.id });
    expect(
      (
        await verifyRunToken(minted.token, {
          issuer: input.issuer,
          audience: input.audience,
          now: NOW,
          keys,
          expected,
        })
      ).ok,
    ).toBe(true);
    for (const override of [
      { runId: "another" },
      { repo: "other/repo" },
      { attempt: 2 },
      { stageId: "other" },
      { stageAccess: "read_only" as const },
    ])
      await expect(mintRunToken(key, { ...input, lease, ...override })).rejects.toThrow(
        "differs from lease",
      );
    await expect(mintRunToken(key, { ...input, stageAccess: "workspace_write" })).rejects.toThrow(
      "incomplete stage binding",
    );
  });

  it("is rejected the second it expires, with no leeway", async () => {
    const { minted, verify } = await setup();
    expect((await verify(minted.token, NOW + 599)).ok).toBe(true);
    await expectRejected(verify(minted.token, NOW + 600), "expired");
    await expectRejected(verify(minted.token, NOW + 86_400), "expired");
  });

  it("is rejected before nbf", async () => {
    const { minted, verify } = await setup();
    await expectRejected(verify(minted.token, NOW - 1), "not_yet_valid");
  });

  it("is rejected for any audience but the one it was minted for", async () => {
    const { minted, verify } = await setup();
    await expectRejected(verify(minted.token, NOW + 1, TRACKER), "wrong_audience");
    await expectRejected(verify(minted.token, NOW + 1, `${GATEWAY_AUDIENCE}/`), "wrong_audience");
  });

  it("is rejected when aud is a list that merely includes the gateway", async () => {
    const { key, verify } = await setup();
    const token = await new SignJWT({
      ...payloadOf((await mintRunToken(key, baseInput())).token),
      aud: [GATEWAY_AUDIENCE, TRACKER],
    })
      .setProtectedHeader({ alg: "ES256", kid: key.kid, typ: "run+jwt" })
      .sign(key.privateKey);
    await expectRejected(verify(token), "wrong_audience");
  });

  it("is rejected from another issuer", async () => {
    const { key, verify } = await setup();
    const { token } = await mintRunToken(key, { ...baseInput(), issuer: "https://evil.test" });
    await expectRejected(verify(token), "wrong_issuer");
  });

  it("is rejected when signed by a key the coordinator does not publish", async () => {
    const { key, verify } = await setup();
    const attacker = await generateSigningKey();
    // Same kid as the real key, so the forgery is tried against the real public key.
    const forged = await mintRunToken({ ...attacker, kid: key.kid }, baseInput());
    await expectRejected(verify(forged.token), "bad_signature");
    const unknownKid = await mintRunToken(attacker, baseInput());
    await expectRejected(verify(unknownKid.token), "bad_signature");
  });

  it("is rejected when the payload was edited after signing", async () => {
    const { minted, verify } = await setup();
    const widened = tamper(minted.token, {
      payload: {
        allowed: { tracker: { resource: TRACKER, tools: ["delete_repo"], scopes: ["repo:admin"] } },
      },
    });
    await expectRejected(verify(widened), "bad_signature");
    await expectRejected(
      verify(tamper(minted.token, { payload: { exp: NOW + 10 ** 6 } })),
      "bad_signature",
    );
  });

  it("is rejected with alg none or a symmetric algorithm", async () => {
    const { key, minted, verify } = await setup();
    const [, payload = ""] = minted.token.split(".");
    const none = `${btoa(JSON.stringify({ alg: "none", typ: "run+jwt" })).replaceAll("=", "")}.${payload}.`;
    const noneResult = await verify(none);
    expect(noneResult.ok).toBe(false);

    // Key confusion: HS256 keyed with the public key's bytes.
    const hmacKey = new TextEncoder().encode(JSON.stringify(key.publicJwk));
    const hs256 = await new SignJWT(payloadOf(minted.token))
      .setProtectedHeader({ alg: "HS256", kid: key.kid, typ: "run+jwt" })
      .sign(hmacKey);
    const hsResult = await verify(hs256);
    expect(hsResult.ok).toBe(false);
  });

  it("is rejected when it is not a JWT at all", async () => {
    const { verify } = await setup();
    for (const junk of ["", "a.b.c", "not-a-token", "..", "eyJhbGciOiJFUzI1NiJ9.e30."]) {
      const result = await verify(junk);
      expect(result.ok).toBe(false);
    }
  });

  it("cannot be replaced by a coordinator-signed admin command", async () => {
    const { key, verify } = await setup();
    const adminJwt = await signAdminCommand(key, {
      issuer: COORDINATOR,
      brokerIssuer: BROKER,
      command: { cmd: "run.end", run: { id: "r_8f2c" } },
      now: NOW,
    });
    const result = await verify(adminJwt);
    expect(result.ok).toBe(false);
  });

  it("is rejected when a required claim is missing or malformed", async () => {
    const { key, verify } = await setup();
    const good = payloadOf((await mintRunToken(key, baseInput())).token);
    const broken: Record<string, unknown>[] = [
      { ...good, stageAccess: undefined },
      { ...good, stageAccess: "other" },
      { ...good, stageAccess: "workspace_write" },
      { ...good, stageId: "" },
      { ...good, stageId: "review", repo: "team/repo", attempt: 0 },
      {
        ...good,
        allowed: { tracker: { resource: TRACKER, tools: ["write_issue"], scopes: ["read"] } },
      },
      {
        ...good,
        allowed: { tracker: { resource: TRACKER, tools: ["read_issue"], scopes: ["repo:admin"] } },
      },
      { ...good, allowed: undefined },
      { ...good, allowed: [] },
      { ...good, allowed: { tracker: { resource: TRACKER, tools: "read_issue", scopes: [] } } },
      { ...good, allowed: { tracker: { resource: "not a uri", tools: [], scopes: [] } } },
      { ...good, allowed: { bad_name: { resource: TRACKER, tools: [], scopes: [] } } },
      { ...good, act: "bot:acme" },
      { ...good, sub: "run:someone-else" },
      { ...good, run_id: "" },
      { ...good, jti: undefined },
      { ...good, profile: 7 },
    ];
    for (const payload of broken) {
      const token = await new SignJWT(JSON.parse(JSON.stringify(payload)))
        .setProtectedHeader({ alg: "ES256", kid: key.kid, typ: "run+jwt" })
        .sign(key.privateKey);
      const result = await verify(token);
      expect(result.ok).toBe(false);
    }
  });

  it("refuses to mint a token that names two servers with one resource", async () => {
    const { key } = await setup();
    const allowed = {
      a: { resource: TRACKER, tools: ["read_issue"], scopes: [] },
      b: { resource: TRACKER, tools: ["delete_repo"], scopes: [] },
    };
    await expect(mintRunToken(key, { ...baseInput(), allowed })).rejects.toThrow(TypeError);
  });

  it("claimsProblem never throws, whatever it is given", () => {
    fc.assert(
      fc.property(fc.anything(), (value) => {
        const problem = claimsProblem(value);
        expect(problem === undefined || typeof problem === "string").toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  it("claimsProblem accepts only objects with a well-formed allowed map", () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.anything()), (allowed) => {
        const claims = { ...validClaims(), allowed };
        const wellFormed = Object.entries(allowed).every(
          ([name, server]) =>
            /^[a-z][a-z0-9-]{0,62}$/.test(name) &&
            typeof server === "object" &&
            server !== null &&
            claimsProblem({ ...validClaims(), allowed: { x: server } }) === undefined,
        );
        if (!wellFormed) expect(claimsProblem(claims)).not.toBeUndefined();
      }),
      { numRuns: 300 },
    );
  });
});

function baseInput() {
  return {
    issuer: COORDINATOR,
    audience: GATEWAY_AUDIENCE,
    runId: "r_8f2c",
    team: "acme",
    profile: "triage-readonly",
    allowed: READ_ONLY,
    ttlSeconds: 600,
    now: NOW,
  };
}

function validClaims() {
  return {
    iss: COORDINATOR,
    sub: "run:r_1",
    aud: GATEWAY_AUDIENCE,
    exp: NOW + 600,
    iat: NOW,
    nbf: NOW,
    jti: "j",
    run_id: "r_1",
    stageAccess: "read_only",
    team: "acme",
    profile: "p",
    act: { sub: "bot:acme" },
    allowed: READ_ONLY,
  };
}
