import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MOBILE_WORKSPACE_HEADER,
  type MobileAuthTokens,
  HOSTED_MOBILE_ROUTES as routes,
} from "@agentrail/contracts";
import { createMemoryMobileDeviceTokenStore } from "@agentrail/notify";
import { type FactoryClient, HostedMobileClient, type Result } from "@agentrail/sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { simulatedExecutor } from "../src/executor.ts";
import { createHostedApp } from "../src/index.ts";
import { model, repo } from "./fixture.ts";

const origin = "http://localhost";
const requester = "author@example.test";
const reviewer = "reviewer@example.test";
const password = "test-password";
const highTitle = "High risk smoke";
const apnsKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  .privateKey.export({ format: "pem", type: "pkcs8" })
  .toString();
const fcmKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ format: "pem", type: "pkcs8" })
  .toString();
const shell = "<html><body>Test hosted SPA</body></html>";

let app: Awaited<ReturnType<typeof createHostedApp>>;
let dir: string;
let tokens: ReturnType<typeof createMemoryMobileDeviceTokenStore>;
let deliveries: { path: string; body: unknown }[];
let closed: boolean;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mobile-e2e-"));
  const webDir = join(dir, "web");
  await mkdir(webDir);
  await writeFile(join(webDir, "index.html"), shell);
  tokens = createMemoryMobileDeviceTokenStore();
  deliveries = [];
  closed = false;
  const executor = simulatedExecutor();
  app = await createHostedApp({
    dataDir: dir,
    webDir,
    delayMs: 1,
    executorMode: "simulated",
    executor: {
      ...executor,
      async prepare(task) {
        const change = await executor.prepare(task);
        return task.title === highTitle ? { ...change, riskTier: "high" } : change;
      },
    },
    mobileLinks: { iosAppId: "TEST.dev.agentrail.factory" },
    // Hosted constructs its production notifier and drivers. Only provider I/O is replaced.
    mobilePush: {
      tokens,
      apns: {
        bundleId: "dev.agentrail.factory",
        keyId: "test-key",
        teamId: "test-team",
        privateKey: apnsKey,
        transport: async (url, init) => {
          deliveries.push({ path: url.pathname, body: JSON.parse(String(init.body)) });
          return new Response(null);
        },
      },
      fcm: {
        projectId: "test-project",
        clientEmail: "test@example.test",
        privateKey: fcmKey,
        transport: async (url, init) => {
          if (url.hostname === "oauth2.googleapis.com")
            return Response.json({ access_token: "test-token-oauth", expires_in: 3600 });
          deliveries.push({ path: url.pathname, body: JSON.parse(String(init.body)) });
          return Response.json({ name: "test-message" });
        },
      },
    },
  });
});
async function drain() {
  if (!closed) {
    await app.close();
    closed = true;
  }
}
afterEach(async () => {
  try {
    await drain();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function value<T>(result: Result<T>): T {
  if (!result.ok) throw Error(JSON.stringify(result.error));
  return result.value;
}
function browser() {
  const cookies = new Map<string, string>();
  return async <T = unknown>(
    path: string,
    body: unknown,
    status: number,
    method = "POST",
    headers: Record<string, string> = {},
  ) => {
    const response = await app.fetch(
      new Request(origin + path, {
        method,
        headers: {
          origin,
          "content-type": "application/json",
          cookie: [...cookies.values()].join("; "),
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    );
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(";")[0]!;
      cookies.set(pair.split("=")[0]!, pair);
    }
    const data = await response.json();
    expect(response.status, JSON.stringify(data)).toBe(status);
    return data as T;
  };
}
function account(email: string) {
  return {
    email,
    password,
    deviceId: "test-phone",
    deviceName: "Test phone",
    platform: "ios" as const,
  };
}
function mobile() {
  let stored: MobileAuthTokens | undefined;
  let lastIssued: MobileAuthTokens | undefined;
  const calls: { path: string; status: number }[] = [];
  const client = new HostedMobileClient({
    baseUrl: origin,
    setTokens: (next) => {
      stored = next;
      lastIssued = next;
    },
    clearTokens: () => {
      stored = undefined;
    },
    fetch: async (input, init) => {
      const req = new Request(input, init);
      expect(req.headers.has("cookie")).toBe(false);
      const res = await app.fetch(req);
      expect(res.headers.has("set-cookie")).toBe(false);
      calls.push({ path: new URL(input).pathname, status: res.status });
      return res;
    },
  });
  return { client, calls, stored: () => stored, lastIssued: () => lastIssued };
}
async function setup() {
  const author = browser(),
    webReviewer = browser();
  for (const [send, email] of [
    [author, requester],
    [webReviewer, reviewer],
  ] as const)
    await send("/api/hosted/auth/register", { email, password, name: "Test User" }, 201);
  // Select a different workspace initially to exercise the SDK's explicit workspace scope.
  const personal = (
    await webReviewer<{ workspace: { id: string } }>(
      "/api/hosted/workspaces",
      { name: "Personal" },
      201,
    )
  ).workspace.id;
  const ws = (
    await author<{ workspace: { id: string } }>("/api/hosted/workspaces", { name: "Team" }, 201)
  ).workspace.id;
  const base = "/api/hosted/workspaces/" + ws;
  const { inviteUrl } = await author<{ inviteUrl: string }>(
    base + "/members",
    { email: reviewer, role: "reviewer" },
    201,
  );
  const token = new URL(inviteUrl).hash.slice(1);
  await webReviewer("/api/hosted/invitations/accept", { token }, 200);
  await author(base + "/repos", repo, 201);
  await author(base + "/model-keys", model, 200, "PUT");
  await webReviewer(base + "/select", {}, 200);
  const phone = mobile();
  const session = value(await phone.client.login(account(reviewer)));
  expect(session.workspaces.map((w) => w.id)).toContain(ws);
  expect(value(await phone.client.forWorkspace(personal).listInbox())).toEqual([]);
  const scoped = phone.client.forWorkspace(ws);
  const submit = async (title: string) =>
    (await author<{ runId: string }>("/api/v0/work-items", { title, repo: repo.fullName }, 202))
      .runId;
  return { personal, ws, base, session, phone, scoped, submit, webReviewer };
}
async function register(
  client: HostedMobileClient,
  ws: string,
  token: string,
  platform: "ios" | "android" = "ios",
) {
  value(
    await client.registerPushDevice(ws, {
      token,
      deviceId: "test-phone",
      platform,
      environment: "sandbox",
    }),
  );
}
async function waitRun(
  scoped: FactoryClient,
  id: string,
  status: "awaiting_approval" | "succeeded",
) {
  for (let i = 0; i < 200; i++) {
    const detail = value(await scoped.getRun(id));
    if (detail.run.status === status) return detail;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw Error(`Run ${id} did not reach ${status}`);
}

it("delivers only to the reviewer, reads the bound diff and applies one mobile decision", async () => {
  const { phone, ws, scoped, submit } = await setup();
  const author = mobile().client;
  value(await author.login({ ...account(requester), platform: "android" }));
  await register(author, ws, "test-token-author", "android");
  await register(phone.client, ws, "test-token-reviewer");
  const title = "Private change title";
  const runId = await submit(title);
  const detail = await waitRun(scoped, runId, "awaiting_approval");
  expect(detail.run.riskTier).toBe("low");
  const approval = detail.approvals![0]!;
  expect(value(await scoped.listInbox())).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "approval", run: expect.objectContaining({ id: runId }) }),
    ]),
  );
  const hash = approval.bindsTo.find((b) => b.name === "change")!.hash;
  expect(new TextDecoder().decode(value(await scoped.getBlob(hash)))).toContain("+" + title);
  const action = {
    kind: "approve" as const,
    approvalId: approval.approvalId,
    bindsTo: approval.bindsTo,
  };
  const stale = await scoped.actOnRun(runId, {
    ...action,
    bindsTo: approval.bindsTo.map((b) => ({
      ...b,
      hash: ("sha256:" + "0".repeat(64)) as typeof hash,
    })),
  });
  expect(stale).toMatchObject({ ok: false, error: { status: 409, code: "stale_binding" } });
  for (let attempt = 0; attempt < 2; attempt++) {
    value(await scoped.actOnRun(runId, action, { idempotencyKey: "test-same-decision" }));
    expect(phone.calls.at(-1)).toEqual({ path: `/api/v0/runs/${runId}/actions`, status: 202 });
  }
  const done = await waitRun(scoped, runId, "succeeded");
  expect(
    done.events.filter((e) => e.type === "approval.decided").map((e) => e.payload.channel),
  ).toEqual(["mobile_push"]);
  await drain();
  expect(deliveries).toEqual([
    {
      path: "/3/device/test-token-reviewer",
      body: {
        aps: { alert: { title: "Factory", body: "Approval requested" }, sound: "default" },
        payload: {
          v: 1,
          workspaceId: ws,
          runId,
          approvalId: approval.approvalId,
          kind: "approval",
        },
      },
    },
  ]);
});

it("reserves high-risk decisions for the web and scopes Bearer authority", async () => {
  const { ws, base, scoped, submit, webReviewer } = await setup();
  const runId = await submit(highTitle);
  const detail = await waitRun(scoped, runId, "awaiting_approval");
  expect(detail.run.riskTier).toBe("high");
  const approval = detail.approvals![0]!;
  expect(approval.viewer.canDecide).toBe(true);
  const action = {
    kind: "decide" as const,
    decision: "approve" as const,
    approvalId: approval.approvalId,
    bindsTo: approval.bindsTo,
  };
  const key = "test-channel-key";
  const mobileDecision = () => scoped.actOnRun(runId, action, { idempotencyKey: key });
  const refusal = { ok: false, error: { status: 409, code: "channel_not_allowed" } };
  expect(await mobileDecision()).toMatchObject(refusal);
  await webReviewer(`/api/v0/runs/${runId}/actions`, action, 202, "POST", {
    "idempotency-key": key,
  });
  expect(await mobileDecision()).toMatchObject(refusal);
  expect(
    (await waitRun(scoped, runId, "succeeded")).events.find((e) => e.type === "approval.decided")
      ?.payload.channel,
  ).toBe("web");

  // Use an owner so role checks alone cannot satisfy these assertions.
  const owner = mobile().client;
  const session = value(await owner.login(account(requester)));
  const ownerApi = owner.forWorkspace(ws);
  for (const result of [
    await ownerApi.actOnRun(runId, { kind: "cancel" }),
    await ownerApi.actOnRun(runId, { kind: "guide", message: "Test guidance" }),
  ])
    expect(result).toMatchObject({ ok: false, error: { status: 409, code: "not_applicable" } });
  expect((await ownerApi.createWorkItem({ title: "Owner write" })).ok).toBe(true);
  for (const [path, method, body] of [
    [base + "/model-keys", "PUT", model],
    [base + "/members", "POST", { email: reviewer, role: "admin" }],
  ] as const) {
    const response = await app.fetch(
      new Request(origin + path, {
        method,
        headers: {
          authorization: "Bearer " + session.accessToken,
          [MOBILE_WORKSPACE_HEADER]: ws,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
    );
    expect(response.status).toBe(403);
  }
  const association = await app.fetch(
    new Request(origin + "/.well-known/apple-app-site-association"),
  );
  expect(association.status).toBe(200);
  expect(await association.json()).toMatchObject({
    applinks: {
      details: [
        {
          components: [
            { "/": "/web/*", exclude: true },
            { "/": "/workspaces/*/runs/*" },
            { "/": "/runs/*" },
          ],
        },
      ],
    },
  });
  const handoff = await app.fetch(new Request(origin + `/web/workspaces/${ws}/runs/${runId}`));
  expect(handoff.status).toBe(200);
  expect(handoff.headers.get("content-type")).toContain("text/html");
  expect(await handoff.text()).toBe(shell);
});
function retry(refreshToken: string) {
  return app.fetch(
    new Request(origin + routes.refresh, {
      method: "POST",
      body: JSON.stringify({ refreshToken }),
    }),
  );
}
function sessions(accessToken: string) {
  return app.fetch(
    new Request(origin + routes.sessions, { headers: { authorization: "Bearer " + accessToken } }),
  );
}
it("returns the successor during retry grace and removes every registration on ancestor replay", async () => {
  const { ws, personal, phone, session, submit } = await setup();
  for (const id of [ws, personal]) await register(phone.client, id, "test-token-reviewer");
  expect(tokens.listForUser(session.user.id)).toHaveLength(2);
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    const next = value(await phone.client.refresh());
    expect(next.accessToken).not.toBe(session.accessToken);
    expect(next.refreshToken).not.toBe(session.refreshToken);
    now += 29_999;
    const grace = await retry(session.refreshToken);
    expect(grace.status).toBe(200);
    expect(await grace.json()).toEqual(next);
    const latest = value(await phone.client.refresh());
    expect((await retry(session.refreshToken)).status).toBe(401);
    expect((await retry(latest.refreshToken)).status).toBe(401);
    expect((await sessions(latest.accessToken)).status).toBe(401);
    expect(tokens.listForUser(session.user.id)).toEqual([]);
  } finally {
    clock.mockRestore();
  }
  const runId = await submit("After replay");
  const fresh = mobile().client;
  value(await fresh.login(account(reviewer)));
  await waitRun(fresh.forWorkspace(ws), runId, "awaiting_approval");
  await drain();
  expect(deliveries).toEqual([]);
});
it("rotates expired access exactly once on logout and clears device and client state", async () => {
  const { ws, phone, session } = await setup();
  await register(phone.client, ws, "test-token-reviewer");
  expect(tokens.listForUser(session.user.id)).toHaveLength(1);
  const saved = phone.stored();
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(session.expiresAt) + 1);
  try {
    expect((await sessions(session.accessToken)).status).toBe(401);
    const count = phone.calls.length;
    value(await phone.client.logout());
    expect(phone.calls.slice(count)).toEqual([
      { path: routes.refresh, status: 200 },
      { path: routes.logout, status: 204 },
    ]);
    expect(saved?.deviceSessionId).toBe(session.deviceSessionId);
    const rotated = phone.lastIssued();
    if (!rotated) throw Error("Missing rotated credentials");
    expect(rotated.refreshToken).not.toBe(session.refreshToken);
    expect((await sessions(rotated.accessToken)).status).toBe(401);
    expect((await retry(rotated.refreshToken)).status).toBe(401);
    expect(phone.stored()).toBeUndefined();
    expect((await retry(session.refreshToken)).status).toBe(401);
    expect(tokens.listForUser(session.user.id)).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});
it("shares one IPv6 /64 login budget and clears the email budget on successful login", async () => {
  await browser()(
    "/api/hosted/auth/register",
    { email: reviewer, password, name: "Reviewer" },
    201,
  );
  const attempt = async (email: string, ip: string, pw = "wrong") =>
    (
      await app.fetch(
        new Request(origin + routes.login, {
          method: "POST",
          body: JSON.stringify({ ...account(email), password: pw }),
        }),
        { incoming: { socket: { remoteAddress: ip } } },
      )
    ).status;
  for (let i = 1; i <= 10; i++)
    expect(await attempt(`missing${i}@example.test`, `2001:db8:1:2::${i}`)).toBe(401);
  expect(await attempt(reviewer, "2001:db8:1:2::11", password)).toBe(429);
  for (let i = 1; i <= 9; i++) expect(await attempt(reviewer, `2001:db8:2:${i}::1`)).toBe(401);
  expect(await attempt(reviewer, "2001:db8:3::1", password)).toBe(200);
  for (let i = 1; i <= 10; i++) expect(await attempt(reviewer, `2001:db8:4:${i}::1`)).toBe(401);
  expect(await attempt(reviewer, "2001:db8:5::1")).toBe(429);
}, 30_000);
