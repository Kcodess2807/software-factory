import { createHash, createHmac } from "node:crypto";
import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { connectQsh, createJiraWebhookVerifier } from "../../src/jira/auth.ts";

const binding = { siteId: "test-site", projectId: "10001", origin: "https://jira.example.com" };
const connect = {
  issuer: "test-client",
  secret: "test-token-connect",
  appBaseUrl: "https://factory.example.com/connect",
  webhookPath: "/hooks/jira",
};
const secret = "test-token-webhook";
const now = 1_800_000_000_000;
const verify = createJiraWebhookVerifier(binding, { hmacSecret: secret, connect });
const payload = {
  webhookEvent: "jira:issue_updated",
  issue: { id: "12500", fields: { project: { id: binding.projectId } } },
  siteId: binding.siteId,
};
const body = new TextEncoder().encode(JSON.stringify(payload));
const url = new URL(connect.appBaseUrl + connect.webhookPath + "?projectId=10001&issueId=12500");

async function jwt(claims: Record<string, unknown> = {}) {
  const qsh = createHash("sha256")
    .update("POST&/hooks/jira&issueId=12500&projectId=10001")
    .digest("hex");
  return new SignJWT({ qsh, iss: connect.issuer, exp: now / 1000 + 60, ...claims })
    .setProtectedHeader({ alg: "HS256" })
    .sign(new TextEncoder().encode(connect.secret));
}

describe("Jira webhook authentication", () => {
  it("matches Atlassian's official HMAC test vector", async () => {
    const officialSecret = "It's a Secret to Everybody";
    const officialBody = new TextEncoder().encode("Hello World!");
    const officialSignature =
      "sha256=a4771c39fbe90f317c7824e83ddef3caae9cb3d976c214ace1f2937e133263c9";
    expect(
      `sha256=${createHmac("sha256", officialSecret).update(officialBody).digest("hex")}`,
    ).toBe(officialSignature);
    const official = createJiraWebhookVerifier(binding, { hmacSecret: officialSecret });
    expect(
      await official(
        {
          method: "POST",
          url,
          body: officialBody,
          headers: new Headers({ "x-hub-signature": officialSignature }),
        },
        now,
      ),
    ).toMatchObject({ ok: false, code: "malformed" });
  });

  it("verifies HMAC over the raw bytes", async () => {
    const inbound = (key: string, bytes = body) => ({
      method: "POST",
      url,
      body: bytes,
      headers: new Headers({
        "x-hub-signature": `sha256=${createHmac("sha256", key).update(body).digest("hex")}`,
      }),
    });
    expect(await verify(inbound(secret), now)).toMatchObject({ ok: true, issueId: "12500" });
    expect(await verify(inbound("test-token-wrong"), now)).toMatchObject({
      ok: false,
      code: "bad_signature",
    });
    expect(
      await verify(
        inbound(secret, new TextEncoder().encode(JSON.stringify(payload, null, 2))),
        now,
      ),
    ).toMatchObject({ ok: false, code: "bad_signature" });
    expect(await verify({ ...inbound(secret), headers: new Headers() }, now)).toMatchObject({
      ok: false,
      code: "missing_signature",
    });
  });

  it("applies Connect context path, escaping, encoded ordering and repeated parameters", () => {
    const target = new URL(
      "https://factory.example.com/connect/hooks/a&b/?z=!&%C3%A9&jwt=ignored&a=x%2Cy&a=x+y&a=*",
    );
    const canonical = "POST&/hooks/a%26b&%C3%A9=&a=%2A,x%20y,x%2Cy&z=%21";
    expect(connectQsh("post", target, new URL(connect.appBaseUrl))).toBe(
      createHash("sha256").update(canonical).digest("hex"),
    );
  });

  it("binds JWT to the app URL and signed method, path, query and issue", async () => {
    const inbound = {
      method: "POST",
      url,
      body,
      headers: new Headers({ authorization: `JWT ${await jwt({ aud: connect.appBaseUrl })}` }),
    };
    expect(await verify(inbound, now)).toMatchObject({ ok: true, issueId: "12500" });
    for (const modified of [
      { method: "PUT" },
      { url: new URL(url.href.replace("/hooks/jira", "/hooks/other")) },
      { url: new URL(url.href + "&extra=1") },
      { url: new URL(url.href.replace("factory.example.com", "other.example.com")) },
      {
        body: new TextEncoder().encode(
          JSON.stringify({ ...payload, issue: { ...payload.issue, id: "12501" } }),
        ),
      },
    ]) {
      expect(await verify({ ...inbound, ...modified }, now)).toMatchObject({ ok: false });
    }
  });

  it("accepts native audience-less webhook JWTs and refuses invalid claims, site or project", async () => {
    const inbound = async (claims: Record<string, unknown>, value = payload) => ({
      method: "POST",
      url,
      body: new TextEncoder().encode(JSON.stringify(value)),
      headers: new Headers({ authorization: `JWT ${await jwt(claims)}` }),
    });
    expect(await verify(await inbound({}), now)).toMatchObject({ ok: true });
    for (const claims of [
      { exp: now / 1000 },
      { iss: "test-other-site" },
      { aud: "https://other.example.com/connect" },
      { qsh: "context-qsh" },
    ]) {
      expect(await verify(await inbound(claims), now)).toMatchObject({
        ok: false,
        code: "bad_signature",
      });
    }
    expect(
      await verify(await inbound({}, { ...payload, siteId: "test-other" }), now),
    ).toMatchObject({ ok: false, code: "scope_mismatch" });
    const issue = { ...payload.issue, fields: { project: { id: "10002" } } };
    expect(await verify(await inbound({}, { ...payload, issue }), now)).toMatchObject({
      ok: false,
      code: "scope_mismatch",
    });
  });
});
