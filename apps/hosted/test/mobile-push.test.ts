import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MOBILE_WORKSPACE_HEADER,
  type MobileAuthResponse,
  type RunDetailResponse,
  HOSTED_MOBILE_ROUTES as routes,
} from "@agentrail/contracts";
import { createMemoryMobileDeviceTokenStore } from "@agentrail/notify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { simulatedExecutor } from "../src/executor.ts";
import { createHostedApp } from "../src/index.ts";
import { type Fixture, fixture, model, repo } from "./fixture.ts";

const ownerEmail = "owner@example.test";
const reviewerEmail = "reviewer@example.test";
const viewerEmail = "viewer@example.test";
const installation = {
  deviceId: "phone",
  platform: "ios",
  environment: "sandbox",
  token: "test-token-reviewer",
};
const iosAppId = "TEAMID.dev.agentrail.factory";
const fingerprint = Array(32).fill("AB").join(":");
const privateKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  .privateKey.export({ format: "pem", type: "pkcs8" })
  .toString();

const fcmKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ format: "pem", type: "pkcs8" })
  .toString();
let f: Fixture;
let owner: ReturnType<Fixture["client"]>;
let workspaceId: string;
let tokens: ReturnType<typeof createMemoryMobileDeviceTokenStore>;
let deliveries: { token: string; envelope: unknown }[];
let bounced: boolean;
let transient: Promise<void> | undefined;
let firstDelivery: ReturnType<typeof Promise.withResolvers<void>>;
beforeEach(async () => {
  tokens = createMemoryMobileDeviceTokenStore();
  deliveries = [];
  bounced = false;
  transient = undefined;
  firstDelivery = Promise.withResolvers<void>();
  const executor = simulatedExecutor();
  f = await fixture({
    executor: {
      ...executor,
      async prepare(task) {
        if (task.title === "failed job") throw Error("test executor unavailable");
        return executor.prepare(task);
      },
    },
    mobileLinks: {
      iosAppId,
      androidPackageName: "dev.agentrail.factory",
      androidSha256CertFingerprints: [fingerprint],
    },
    mobilePush: {
      tokens,
      fcm: {
        privateKey: fcmKey,
        clientEmail: "test@example.test",
        projectId: "test-project",
        transport: async (url, request) => {
          if (url.hostname === "oauth2.googleapis.com")
            return Response.json({ access_token: "test-token-fcm-oauth", expires_in: 3600 });
          const { message } = JSON.parse(String(request.body));
          deliveries.push({ token: message.token, envelope: message });
          return Response.json(
            { error: { details: [{ errorCode: "UNREGISTERED" }] } },
            { status: 404 },
          );
        },
      },
      apns: {
        keyId: "test-key",
        teamId: "test-team",
        bundleId: "dev.agentrail.factory",
        privateKey,
        transport: async (url, request) => {
          deliveries.push({
            token: url.pathname.slice("/3/device/".length),
            envelope: JSON.parse(String(request.body)),
          });
          firstDelivery.resolve();
          if (transient) {
            await transient;
            transient = undefined;
            return new Response(null, { status: 503 });
          }
          return bounced
            ? Response.json({ reason: "BadDeviceToken" }, { status: 400 })
            : new Response(null);
        },
      },
    },
  });
  owner = f.client();
  await owner.register();
  workspaceId = (await owner.workspace()).id;
});
afterEach(async () => {
  await f.close();
});

function call(
  method: string,
  path: string,
  body?: unknown,
  session?: MobileAuthResponse,
  ws?: string,
) {
  return f.client().request(method, path, body, {
    ...(session && { authorization: `Bearer ${session.accessToken}` }),
    ...(ws && { [MOBILE_WORKSPACE_HEADER]: ws }),
  });
}
async function login(email = ownerEmail, deviceId = "phone", platform = "ios") {
  const res = await call("POST", routes.login, {
    email,
    password: "test-password",
    deviceId,
    deviceName: "Test phone",
    platform,
  });
  expect(res.status).toBe(200);
  return (await res.json()) as MobileAuthResponse;
}
async function member(email: string, role: string) {
  const other = f.client();
  await other.register(email);
  await owner.addMember(workspaceId, other, { email, role });
  return login(email);
}
async function register(session: MobileAuthResponse, token = installation.token, ws = workspaceId) {
  const res = await call("POST", routes.pushDevices, { ...installation, token }, session, ws);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ deviceId: "phone" });
}
async function connect() {
  const root = `/api/hosted/workspaces/${workspaceId}`;
  await owner.json("PUT", `${root}/model-keys`, model);
  await owner.json("POST", `${root}/repos`, repo, 201);
}
const submit = (title: string) =>
  owner.json<{ runId: string; duplicate: boolean }>(
    "POST",
    "/api/v0/work-items",
    { title, repo: repo.fullName },
    202,
  );

it("binds registration to the authenticated installation and selected workspace", async () => {
  const session = await login();
  const reviewer = f.client();
  await reviewer.register(reviewerEmail);
  const other = await login(reviewerEmail);
  expect((await call("POST", routes.pushDevices, installation)).status).toBe(401);
  expect((await call("POST", routes.pushDevices, installation, session)).status).toBe(403);
  expect((await call("POST", routes.pushDevices, installation, other, workspaceId)).status).toBe(
    403,
  );
  for (const fields of [{ deviceId: "other" }, { platform: "android" }]) {
    expect(
      (await call("POST", routes.pushDevices, { ...installation, ...fields }, session, workspaceId))
        .status,
    ).toBe(403);
  }
  expect(
    (
      await call(
        "POST",
        routes.pushDevices,
        { ...installation, token: "invalid" },
        session,
        workspaceId,
      )
    ).status,
  ).toBe(400);
  await register(session);
  expect(
    (await call("DELETE", `${routes.pushDevices}/other`, undefined, session, workspaceId)).status,
  ).toBe(403);
  await owner.addMember(workspaceId, reviewer, { email: reviewerEmail, role: "reviewer" });
  await register(other);
  expect(tokens.listForUser(session.user.id)).toEqual([]);
  expect(tokens.listForUser(other.user.id)).toMatchObject([
    { workspaceId, deviceSessionId: other.deviceSessionId },
  ]);
  expect(
    (await call("DELETE", `${routes.pushDevices}/phone`, undefined, session, workspaceId)).status,
  ).toBe(204);
  expect(tokens.listForUser(other.user.id)).toHaveLength(1);
  expect(
    (await call("DELETE", `${routes.pushDevices}/phone`, undefined, other, workspaceId)).status,
  ).toBe(204);
  expect(tokens.listForUser(other.user.id)).toEqual([]);
});

it("delivers opaque approvals and failures only to eligible reviewers and prunes permanent bounces", async () => {
  await register(await login(), "test-token-requester");
  const reviewer = await member(reviewerEmail, "reviewer");
  await register(reviewer);
  await register(await member(viewerEmail, "viewer"), "test-token-viewer");
  await connect();
  const title = "private issue title";
  const { runId } = await submit(title);
  expect((await submit(title)).duplicate).toBe(true);
  // Wait for the successful approval delivery before changing the provider response.
  await firstDelivery.promise;
  const detail = await owner.json<RunDetailResponse>("GET", `/api/v0/runs/${runId}`);
  expect(detail.run.status).toBe("awaiting_approval");
  expect(deliveries).toEqual([
    {
      token: installation.token,
      envelope: {
        aps: { alert: { title: "Factory", body: "Approval requested" }, sound: "default" },
        payload: {
          v: 1,
          workspaceId,
          runId,
          approvalId: detail.approvals?.[0]?.approvalId,
          kind: "approval",
        },
      },
    },
  ]);
  bounced = true;
  const failed = await submit("failed job");
  await f.stop();
  expect(deliveries.slice(1)).toEqual([
    {
      token: installation.token,
      envelope: {
        aps: { alert: { title: "Factory", body: "Run blocked — action needed" }, sound: "default" },
        payload: { v: 1, workspaceId, runId: failed.runId, kind: "blocked" },
      },
    },
  ]);
  expect(tokens.listForUser(reviewer.user.id)).toEqual([]);
});

it("prunes an unregistered FCM token after sending the opaque approval", async () => {
  const session = await login(ownerEmail, "phone", "android");
  const res = await call(
    "POST",
    routes.pushDevices,
    { ...installation, platform: "android" },
    session,
    workspaceId,
  );
  expect(res.status).toBe(200);
  await connect();
  const { runId } = await submit("private Android issue");
  await f.stop();
  expect(deliveries).toEqual([
    {
      token: installation.token,
      envelope: {
        token: installation.token,
        notification: { title: "Factory", body: "Approval requested" },
        data: { payload: expect.any(String) },
        android: { priority: "HIGH" },
      },
    },
  ]);
  const message = deliveries[0]?.envelope as { data: { payload: string } };
  expect(JSON.parse(message.data.payload)).toEqual({
    v: 1,
    workspaceId,
    runId,
    approvalId: `${runId}-review-1`,
    kind: "approval",
  });
  expect(tokens.listForUser(session.user.id)).toEqual([]);
});

it("rechecks token ownership before retrying a transient provider failure", async () => {
  const session = await login();
  await register(session);
  const failure = Promise.withResolvers<void>();
  transient = failure.promise;
  await connect();
  try {
    await submit("retry after revocation");
    await firstDelivery.promise;
    expect(deliveries).toHaveLength(1);
    expect((await call("POST", routes.logout, undefined, session)).status).toBe(204);
  } finally {
    failure.resolve();
  }
  await f.stop();
  expect(deliveries).toHaveLength(1);
});

it("revokes credentials when the token store fails and retries the cleanup", async () => {
  const session = await login();
  await register(session);
  const remove = vi.spyOn(tokens, "removeBySession").mockImplementationOnce(() => {
    throw Error("test storage failure");
  });
  try {
    expect((await call("POST", routes.logout, undefined, session)).status).toBe(204);
    expect((await call("GET", routes.sessions, undefined, session)).status).toBe(401);
    await connect();
    await submit("revoked family");
    const refresh = await call("POST", routes.refresh, { refreshToken: session.refreshToken });
    expect(refresh.status).toBe(401);
    expect(tokens.listForUser(session.user.id)).toEqual([]);
    await f.stop();
    expect(deliveries).toHaveLength(0);
  } finally {
    remove.mockRestore();
  }
});

it("retains a pending approval without resending after restart and enforces the configured environment", async () => {
  const session = await login();
  await register(session);
  await connect();
  const { runId } = await submit("pending before restart");
  await f.stop();
  expect(deliveries).toHaveLength(1);
  const deliver = vi.fn(async () => ({ ok: true as const }));
  const saved = process.env.HOSTED_APNS_ALLOWED_ENVIRONMENTS;
  process.env.HOSTED_APNS_ALLOWED_ENVIRONMENTS = "production";
  const restarted = await (async () => {
    try {
      return await createHostedApp({
        dataDir: f.dir,
        mobilePush: { notifier: { channel: "mobile_push", guarantee: "at_least_once", deliver } },
      });
    } finally {
      if (saved === undefined) delete process.env.HOSTED_APNS_ALLOWED_ENVIRONMENTS;
      else process.env.HOSTED_APNS_ALLOWED_ENVIRONMENTS = saved;
    }
  })();
  try {
    const headers = {
      authorization: `Bearer ${session.accessToken}`,
      [MOBILE_WORKSPACE_HEADER]: workspaceId,
    };
    const run = await restarted.fetch(new Request(`${f.origin}/api/v0/runs/${runId}`, { headers }));
    expect(run.status).toBe(200);
    expect(((await run.json()) as RunDetailResponse).run.status).toBe("awaiting_approval");
    const post = (environment: string) =>
      restarted.fetch(
        new Request(f.origin + routes.pushDevices, {
          method: "POST",
          headers,
          body: JSON.stringify({ ...installation, environment }),
        }),
      );
    expect((await post("sandbox")).status).toBe(400);
    expect((await post("production")).status).toBe(200);
  } finally {
    await restarted.close();
  }
  expect(deliver).not.toHaveBeenCalled();
});

for (const reason of ["logout", "remote delete", "replay"]) {
  it(`removes registrations in every workspace on ${reason} before the next approval`, async () => {
    const session = await login();
    const second = (await owner.workspace("Second")).id;
    await register(session);
    await register(session, installation.token, second);
    expect(tokens.listForUser(session.user.id)).toHaveLength(2);
    if (reason === "logout")
      expect((await call("POST", routes.logout, undefined, session)).status).toBe(204);
    else if (reason === "remote delete") {
      const other = await login(ownerEmail, "tablet");
      expect(
        (await call("DELETE", `${routes.sessions}/${session.deviceSessionId}`, undefined, other))
          .status,
      ).toBe(204);
    } else {
      const refresh = (refreshToken: string) => call("POST", routes.refresh, { refreshToken });
      const next = (await (await refresh(session.refreshToken)).json()) as MobileAuthResponse;
      expect((await refresh(next.refreshToken)).status).toBe(200);
      expect((await refresh(session.refreshToken)).status).toBe(401);
    }
    expect(tokens.listForUser(session.user.id)).toEqual([]);
    await owner.json("POST", `/api/hosted/workspaces/${workspaceId}/select`, {});
    await connect();
    await submit(reason);
    await f.stop();
    expect(deliveries).toEqual([]);
  });
}

it("publishes app associations, excludes web handoffs, and serves the SPA at both handoff URLs", async () => {
  const apple = "/.well-known/apple-app-site-association";
  const android = "/.well-known/assetlinks.json";
  const res = await call("GET", apple);
  expect(res.headers.get("content-type")).toContain("application/json");
  expect(await res.json()).toEqual({
    applinks: {
      details: [
        {
          appIDs: [iosAppId],
          components: [
            { "/": "/web/*", exclude: true },
            { "/": "/workspaces/*/runs/*" },
            { "/": "/runs/*" },
          ],
        },
      ],
    },
  });
  expect(await (await call("GET", android)).json()).toEqual([
    {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: {
        namespace: "android_app",
        package_name: "dev.agentrail.factory",
        sha256_cert_fingerprints: [fingerprint],
      },
    },
  ]);
  const webDir = await mkdtemp(join(tmpdir(), "sf-web-"));
  const plain = await fixture({ webDir, mobileLinks: { iosAppId: "", androidPackageName: "" } });
  try {
    await writeFile(join(webDir, "index.html"), "<html>test shell</html>");
    for (const path of [apple, android])
      expect((await plain.client().request("GET", path)).status).toBe(404);
    for (const path of ["/web/workspaces/example/runs/r_abc", "/web/runs/r_abc"]) {
      const shell = await plain.client().request("GET", path);
      expect(shell.status).toBe(200);
      expect(shell.headers.get("content-type")).toContain("text/html");
      expect(await shell.text()).toBe("<html>test shell</html>");
    }
  } finally {
    await plain.close();
    await rm(webDir, { recursive: true, force: true });
  }
});
