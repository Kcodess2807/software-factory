import { generateKeyPairSync } from "node:crypto";
import {
  MOBILE_WORKSPACE_HEADER,
  type MobileAuthResponse,
  type MobileWidgetTokenResponse,
  parseWidgetSnapshotV1,
  HOSTED_MOBILE_ROUTES as routes,
  WIDGET_SNAPSHOT_MAX_BYTES,
} from "@agentrail/contracts";
import { createMemoryMobileDeviceTokenStore } from "@agentrail/notify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHostedApp } from "../src/index.ts";
import type { Catalog } from "../src/model.ts";
import { digest, openStorage } from "../src/storage.ts";
import { type Fixture, fixture, model, repo } from "./fixture.ts";

const account = {
  email: "owner@example.test",
  password: "test-password",
  deviceId: "phone",
  platform: "ios",
  deviceName: "Test phone",
};
const tokens = createMemoryMobileDeviceTokenStore();
let f: Fixture;
let owner: ReturnType<Fixture["client"]>;
let workspaceId: string;
let session: MobileAuthResponse;
const sends: { path: string; body: unknown }[] = [];
const privateKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  .privateKey.export({ format: "pem", type: "pkcs8" })
  .toString();
const login = (fields = {}) =>
  f.client().json<MobileAuthResponse>("POST", routes.login, { ...account, ...fields });
const headers = (token = session.accessToken, workspace = workspaceId) => ({
  authorization: "Bearer " + token,
  [MOBILE_WORKSPACE_HEADER]: workspace,
});
const request = (
  method: string,
  path: string,
  input?: unknown,
  auth: Record<string, string> = headers(),
) => f.client().request(method, path, input, auth);
const activity = (activityId = "test-activity", runId = "r_test") => ({
  activityId,
  runId,
  workspaceId,
  pushToken: "test-token-activity",
  environment: "sandbox",
});
const issue = async () => {
  const response = await request("POST", routes.widgetToken);
  expect(response.status).toBe(200);
  return (await response.json()) as MobileWidgetTokenResponse;
};
async function persisted() {
  await f.stop();
  const storage = await openStorage(f.dir);
  try {
    return await storage.catalog.transaction(
      async (tx) => JSON.parse((await tx.get("checkpoint", "hosted-catalog")) ?? "{}") as Catalog,
    );
  } finally {
    await storage.catalog.close();
    await storage.close();
  }
}
beforeEach(async () => {
  sends.length = 0;
  f = await fixture({
    mobilePush: {
      tokens,
      apns: {
        privateKey,
        keyId: "test-key",
        teamId: "test-team",
        bundleId: "test.bundle",
        transport: async (url, init) => {
          sends.push({ path: url.pathname, body: JSON.parse(String(init.body)) });
          return url.pathname.endsWith("bounce")
            ? Response.json({ reason: "Unregistered" }, { status: 410 })
            : new Response(null);
        },
      },
    },
  });
  owner = f.client();
  await owner.register();
  workspaceId = (await owner.workspace()).id;
  session = await login();
});
afterEach(async () => {
  await f.close();
});

it("isolates widget credentials by route, method, workspace, rotation and lifetime", async () => {
  const other = (await owner.workspace("Other")).id;
  expect(
    (await request("POST", routes.widgetToken, undefined, headers(session.accessToken, ""))).status,
  ).toBe(403);
  const first = await issue();
  expect(Date.parse(first.expiresAt) - Date.now()).toBeGreaterThan(86390000);
  const auth = headers(first.token);
  for (const [method, path] of [
    ["GET", "/healthz"],
    ["GET", "/api/v0/inbox"],
    ["HEAD", routes.widgetSnapshot],
    ["GET", routes.sessions],
    ["GET", "/api/hosted/session"],
    ["POST", routes.widgetToken],
    ["POST", routes.liveActivities],
    ["DELETE", routes.accountDelete],
    ["POST", routes.refresh],
    ["POST", routes.logout],
    ["POST", "/api/v0/work-items"],
  ] as const)
    expect((await request(method, path, undefined, auth)).status).toBe(403);
  expect(
    (
      await request("GET", routes.widgetSnapshot, undefined, {
        ...auth,
        cookie: "sf_hosted_other=1",
      })
    ).status,
  ).toBe(400);
  expect(
    (await request("GET", routes.widgetSnapshot, undefined, headers(first.token, other))).status,
  ).toBe(403);
  expect((await request("GET", routes.widgetSnapshot, undefined, auth)).status).toBe(200);
  const second = await issue();
  expect((await request("GET", routes.widgetSnapshot, undefined, auth)).status).toBe(401);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3600000);
  try {
    expect((await request("GET", routes.widgetSnapshot)).status).toBe(401);
    expect(
      (await request("GET", routes.widgetSnapshot, undefined, headers(second.token))).status,
    ).toBe(200);
    clock.mockReturnValue(Date.parse(second.expiresAt));
    expect(
      (await request("GET", routes.widgetSnapshot, undefined, headers(second.token))).status,
    ).toBe(401);
  } finally {
    clock.mockRestore();
  }
  const state = await persisted();
  expect(state.deviceFamilies?.[0]?.widget?.hash).toBe(digest(second.token));
  expect(JSON.stringify(state)).not.toContain(second.token);
});

it("projects the demo inbox and running session with optional contract redaction", async () => {
  const email = "review@example.test";
  workspaceId = await f.app.seedAppReviewDemo({
    reviewerEmail: email,
    reviewerPassword: account.password,
  });
  session = await login({ email });
  const { token } = await issue();
  for (const flag of ["", "?redacted=1", "?redacted=true"]) {
    const response = await request(
      "GET",
      routes.widgetSnapshot + flag,
      undefined,
      headers(flag ? token : session.accessToken),
    );
    const bytes = await response.text();
    expect(response.status, bytes).toBe(200);
    expect(Buffer.byteLength(bytes)).toBeLessThan(WIDGET_SNAPSHOT_MAX_BYTES);
    const view = parseWidgetSnapshotV1(JSON.parse(bytes));
    expect(view?.counts).toEqual({ needsApproval: 3, runningSessions: 1, blocked: 0 });
    expect(view?.sessions).toMatchObject([{ runId: "r_demoreviewrunning", state: "running" }]);
    expect(view?.approvals.map((a) => a.riskTier).sort()).toEqual(["high", "low", "medium"]);
    expect(view?.privacyRedacted).toBe(!!flag);
    expect(bytes.includes("onboarding")).toBe(!flag);
  }
});

it("rotates registrations per family and removes all child credentials on replay", async () => {
  const { token } = await issue();
  const tablet = await login({ deviceId: "tablet" });
  expect(
    (await request("POST", routes.liveActivities, { ...activity(), extra: true })).status,
  ).toBe(400);
  expect(
    (await request("POST", routes.liveActivities, { ...activity(), workspaceId: "other" })).status,
  ).toBe(403);
  for (const access of [session.accessToken, tablet.accessToken]) {
    expect(
      await (await request("POST", routes.liveActivities, activity(), headers(access))).json(),
    ).toEqual({ activityId: "test-activity" });
    await request(
      "POST",
      routes.liveActivities,
      { ...activity(), pushToken: "test-token-renewed" },
      headers(access),
    );
  }
  expect((await request("DELETE", routes.liveActivities + "/test-activity")).status).toBe(204);
  await request("POST", routes.liveActivities, activity("replay"));
  const rotate = (refreshToken: string) =>
    f.client().json<MobileAuthResponse>("POST", routes.refresh, { refreshToken });
  await rotate((await rotate(session.refreshToken)).refreshToken);
  expect(
    (await f.client().request("POST", routes.refresh, { refreshToken: session.refreshToken }))
      .status,
  ).toBe(401);
  expect((await request("GET", routes.widgetSnapshot, undefined, headers(token))).status).toBe(401);
  const state = await persisted();
  expect(state.deviceFamilies).toHaveLength(1);
  expect(state.deviceFamilies?.[0]?.liveActivities).toMatchObject([
    { pushToken: "test-token-renewed" },
  ]);
});

it("checks the email and password, protects sole owners and leaves other accounts intact", async () => {
  const other = f.client();
  const email = "other@example.test";
  await other.register(email);
  const members = "/api/hosted/workspaces/" + workspaceId + "/members";
  await owner.addMember(workspaceId, other, { email, role: "maintainer" });
  const del = (input: unknown) => request("DELETE", routes.accountDelete, input);
  expect((await del({ confirmEmail: email })).status).toBe(400);
  expect((await del({ confirmEmail: account.email, password: "wrong" })).status).toBe(401);
  const denial = await del({ confirmEmail: account.email, password: account.password });
  expect(denial.status).toBe(409);
  expect(await denial.json()).toEqual({
    error: "Transfer workspace ownership before deleting your account",
    code: "sole_workspace_owner",
  });
  const member = await login({ email });
  expect(
    (
      await request(
        "DELETE",
        routes.accountDelete,
        { confirmEmail: email, password: account.password },
        headers(member.accessToken),
      )
    ).status,
  ).toBe(204);
  expect((await owner.json<{ members: unknown[] }>("GET", members)).members).toHaveLength(1);
});

it("deletes the account, its private workspace, browser session and every device", async () => {
  const base = "/api/hosted/workspaces/" + workspaceId;
  await owner.json("PUT", base + "/model-keys", model);
  await owner.json("POST", base + "/repos", repo, 201);
  const { token } = await issue();
  await request("GET", routes.widgetSnapshot);
  const tablet = await login({ deviceId: "tablet" });
  for (const [deviceId, access] of [
    ["phone", session.accessToken],
    ["tablet", tablet.accessToken],
  ] as const) {
    await request("POST", routes.liveActivities, activity(), headers(access));
    await request(
      "POST",
      routes.pushDevices,
      {
        deviceId,
        platform: "ios",
        environment: "sandbox",
        token: "test-token-" + deviceId + "-mobile",
      },
      headers(access),
    );
  }
  expect(tokens.listForUser(session.user.id)).toHaveLength(2);
  const response = await request(
    "DELETE",
    routes.accountDelete,
    { confirmEmail: account.email.toUpperCase(), password: account.password },
    { authorization: headers().authorization },
  );
  expect(response.status).toBe(204);
  expect(tokens.listForUser(session.user.id)).toHaveLength(0);
  expect((await request("GET", routes.widgetSnapshot, undefined, headers(token))).status).toBe(401);
  expect(
    (await request("GET", routes.sessions, undefined, headers(tablet.accessToken))).status,
  ).toBe(401);
  expect((await owner.json<{ user: unknown }>("GET", "/api/hosted/session")).user).toBeNull();
  expect((await f.client().request("POST", routes.login, account)).status).toBe(401);
  expect(await persisted()).toMatchObject({ users: [], workspaces: [], deviceFamilies: [] });
});

it("throttles repeated failed password confirmations", async () => {
  for (let i = 0; i < 11; i++)
    expect(
      (
        await request("DELETE", routes.accountDelete, {
          confirmEmail: account.email,
          password: "wrong",
        })
      ).status,
    ).toBe(i === 10 ? 429 : 401);
});

it("sends only state to a followed run and prunes permanent activity bounces", async () => {
  const email = "follow@example.test";
  workspaceId = await f.app.seedAppReviewDemo({
    reviewerEmail: email,
    reviewerPassword: account.password,
  });
  session = await login({ email });
  const follow = activity("follow", "r_demoreviewrunning");
  expect((await request("POST", routes.liveActivities, follow)).status).toBe(200);
  expect(
    (
      await request("POST", routes.liveActivities, {
        ...follow,
        activityId: "bounce",
        pushToken: "test-token-bounce",
      })
    ).status,
  ).toBe(200);
  const state = await persisted();
  expect(sends.map((send) => send.path)).toEqual([
    "/3/device/test-token-activity",
    "/3/device/test-token-bounce",
  ]);
  expect(sends[0]?.body).toMatchObject({
    aps: {
      event: "update",
      "content-state": {
        stage: "code",
        status: "running",
        gatesPassed: 0,
        gatesTotal: 0,
        needsApproval: false,
      },
    },
  });
  const contentState = (
    sends[0]?.body as { aps?: { "content-state"?: Record<string, unknown> } } | undefined
  )?.aps?.["content-state"];
  expect(typeof contentState?.elapsedOrigin).toBe("number");
  expect(typeof contentState?.updatedAt).toBe("number");
  expect(JSON.stringify(sends)).not.toContain("onboarding");
  expect(
    state.deviceFamilies?.find((f) => f.userId === session.user.id)?.liveActivities,
  ).toMatchObject([{ activityId: "follow" }]);
});

it("allows passwordless account confirmation only with an authenticated device", async () => {
  await f.stop();
  const storage = await openStorage(f.dir);
  try {
    await storage.catalog.transaction(async (tx) => {
      const state = JSON.parse((await tx.get("checkpoint", "hosted-catalog")) ?? "{}") as Catalog;
      for (const user of state.users) delete user.passwordHash;
      await tx.put("checkpoint", "hosted-catalog", JSON.stringify(state));
    });
  } finally {
    await storage.catalog.close();
    await storage.close();
  }
  const app = await createHostedApp({ dataDir: f.dir });
  try {
    const confirm = (token: string) =>
      app.fetch(
        new Request(f.origin + routes.accountDelete, {
          method: "DELETE",
          headers: headers(token),
          body: JSON.stringify({ confirmEmail: account.email }),
        }),
      );
    expect((await confirm("test-token-invalid")).status).toBe(401);
    expect((await confirm(session.accessToken)).status).toBe(204);
  } finally {
    await app.close();
  }
  expect(await persisted()).toMatchObject({ users: [], workspaces: [], deviceFamilies: [] });
});

it("drops registrations and widgets on remote revocation and logout", async () => {
  const first = await issue();
  await request("POST", routes.liveActivities, activity());
  const tablet = await login({ deviceId: "tablet" });
  expect(
    (
      await request(
        "DELETE",
        routes.sessions + "/" + session.deviceSessionId,
        undefined,
        headers(tablet.accessToken),
      )
    ).status,
  ).toBe(204);
  expect(
    (await request("GET", routes.widgetSnapshot, undefined, headers(first.token))).status,
  ).toBe(401);
  session = tablet;
  const second = await issue();
  await request("POST", routes.liveActivities, activity());
  expect((await request("POST", routes.logout)).status).toBe(204);
  expect(
    (await request("GET", routes.widgetSnapshot, undefined, headers(second.token))).status,
  ).toBe(401);
  expect((await persisted()).deviceFamilies).toHaveLength(0);
  // Revocation and logout emit immediate Live Activity `end` pushes with Swift ContentState shape.
  await new Promise((r) => setTimeout(r, 30));
  const ends = sends.filter(
    (send) => (send.body as { aps?: { event?: string } }).aps?.event === "end",
  );
  expect(ends.length).toBeGreaterThanOrEqual(2);
  expect(ends[0]?.body).toMatchObject({
    aps: {
      event: "end",
      "content-state": {
        stage: "approve",
        status: "canceled",
        gatesPassed: 0,
        gatesTotal: 0,
        needsApproval: false,
      },
    },
  });
});
