import { request as httpRequest } from "node:http";
import {
  MOBILE_WORKSPACE_HEADER,
  type MobileAuthResponse,
  type MobileSessionsResponse,
  type RunDetailResponse,
  HOSTED_MOBILE_ROUTES as routes,
} from "@agentrail/contracts";
import { coreSource } from "@agentrail/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { simulatedExecutor } from "../src/executor.ts";
import { createHostedApp } from "../src/index.ts";
import { createMobileLoginThrottle } from "../src/mobile-auth.ts";
import { openStorage } from "../src/storage.ts";
import { type Fixture, fixture, model, repo } from "./fixture.ts";

const account = {
  email: "owner@example.test",
  password: "test-password",
  deviceId: "phone",
  deviceName: "Test phone",
  platform: "ios",
};
let f: Fixture;
let browser: ReturnType<Fixture["client"]>;
beforeEach(async () => {
  const executor = simulatedExecutor();
  f = await fixture({
    delayMs: 180,
    executor: {
      ...executor,
      async prepare(task) {
        const change = await executor.prepare(task);
        if (task.title === "medium" || task.title === "high")
          return { ...change, riskTier: task.title };
        return change;
      },
    },
  });
  browser = f.client();
  await browser.register();
});
afterEach(async () => {
  await f.close();
});

function call(
  method: string,
  path: string,
  data?: unknown,
  headers: Record<string, string> | [string, string][] = {},
) {
  const outgoing = new Headers(headers);
  if (data !== undefined) outgoing.set("content-type", "application/json");
  return fetch(f.origin + path, {
    method,
    headers: outgoing,
    ...(data !== undefined && { body: JSON.stringify(data) }),
  });
}
async function login(fields = {}) {
  const res = await call("POST", routes.login, { ...account, ...fields });
  expect(res.status).toBe(200);
  expect(res.headers.has("set-cookie")).toBe(false);
  return (await res.json()) as MobileAuthResponse;
}
const bearer = (session: MobileAuthResponse) => ({
  authorization: "Bearer " + session.accessToken,
});
const refresh = (refreshToken: string) => call("POST", routes.refresh, { refreshToken });

it("rotates once under concurrent refresh, retries the last pair, and revokes on ancestor reuse", async () => {
  const w = await browser.workspace();
  const first = await login();
  expect(first.activeWorkspace?.id).toBe(w.id);
  expect(Date.parse(first.expiresAt) - Date.now()).toBeGreaterThan(890_000);
  const pair = await Promise.all([refresh(first.refreshToken), refresh(first.refreshToken)]);
  for (const res of pair) {
    expect(res.status).toBe(200);
    expect(res.headers.has("set-cookie")).toBe(false);
  }
  const next = (await pair[0]!.json()) as MobileAuthResponse;
  expect(await pair[1]!.json()).toEqual(next);
  expect(next.refreshToken).not.toBe(first.refreshToken);
  const latest = (await (await refresh(next.refreshToken)).json()) as MobileAuthResponse;
  expect((await refresh(first.refreshToken)).status).toBe(401);
  expect((await refresh(latest.refreshToken)).status).toBe(401);
  expect((await call("GET", routes.sessions, undefined, bearer(latest))).status).toBe(401);
});

it("ends retry grace at 30 seconds and enforces absolute family and access expiry", async () => {
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    const first = await login(),
      other = await login();
    await refresh(first.refreshToken);
    now += 29_999;
    expect((await refresh(first.refreshToken)).status).toBe(200);
    now++;
    expect((await refresh(first.refreshToken)).status).toBe(401);
    now += 15 * 60_000;
    expect((await call("GET", routes.sessions, undefined, bearer(other))).status).toBe(401);
    const next = (await (await refresh(other.refreshToken)).json()) as MobileAuthResponse;
    now += 30 * 86_400_000;
    expect((await refresh(next.refreshToken)).status).toBe(401);
  } finally {
    clock.mockRestore();
  }
});

it("lists only the owner's devices and revokes one family at a time", async () => {
  const owner = await login(),
    tablet = await login({ deviceId: "tablet" });
  await f.client().register("other@example.test");
  const other = await login({ email: "other@example.test" });
  const list = await call("GET", routes.sessions, undefined, bearer(owner));
  expect(
    ((await list.json()) as MobileSessionsResponse).sessions.map(
      (s: { deviceId: string }) => s.deviceId,
    ),
  ).toEqual(["phone", "tablet"]);
  for (const id of [other.deviceSessionId, "unknown"])
    expect(
      (await call("DELETE", routes.sessions + "/" + id, undefined, bearer(owner))).status,
    ).toBe(404);
  expect(
    (await call("DELETE", routes.sessions + "/" + tablet.deviceSessionId, undefined, bearer(owner)))
      .status,
  ).toBe(204);
  expect((await refresh(tablet.refreshToken)).status).toBe(401);
  expect((await call("POST", routes.logout, undefined, bearer(owner))).status).toBe(204);
  expect((await refresh(owner.refreshToken)).status).toBe(401);
  expect((await refresh(other.refreshToken)).status).toBe(200);
});

it("throttles normalized accounts across peers and peers across accounts", async () => {
  const attempt = (email: string, ip: string) =>
    f.app.fetch(
      new Request(f.origin + routes.login, {
        method: "POST",
        body: JSON.stringify({ ...account, email, password: "wrong" }),
      }),
      { incoming: { socket: { remoteAddress: ip } } },
    );
  const wrong = await attempt(account.email, "127.0.0.1"),
    missing = await attempt("missing@example.test", "127.0.0.2");
  expect(wrong.status).toBe(401);
  expect(missing.status).toBe(401);
  expect(await wrong.json()).toEqual(await missing.json());
  for (let i = 1; i < 10; i++) {
    expect((await attempt(" OWNER@example.test ", "192.0.2." + i)).status).toBe(401);
    expect((await attempt("user" + i + "@example.test", "127.0.0.2")).status).toBe(401);
  }
  expect((await attempt(account.email, "192.0.2.99")).status).toBe(429);
  expect((await attempt("fresh@example.test", "127.0.0.2")).status).toBe(429);
}, 30_000);

it("rejects mixed and malformed credentials and enforces workspace and method scope", async () => {
  const w = await browser.workspace(),
    session = await login();
  const headers = { ...bearer(session), [MOBILE_WORKSPACE_HEADER]: w.id };
  for (const cookie of [
    "sf_hosted_session=expired",
    "sf_hosted_workspace=invalid",
    "__Host-sf_hosted_session=expired",
    "__Host-sf_hosted_workspace=invalid",
    "x=1; sf_hosted_future=value",
  ])
    expect((await call("GET", routes.sessions, undefined, { ...headers, cookie })).status).toBe(
      400,
    );
  expect(
    (
      await call("GET", routes.sessions, undefined, [
        ["authorization", headers.authorization],
        ["authorization", headers.authorization],
      ])
    ).status,
  ).toBe(400);
  expect(
    (await call("GET", routes.sessions, undefined, { authorization: "Basic invalid" })).status,
  ).toBe(400);
  const duplicate = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(f.origin + routes.sessions, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.setHeader("authorization", [headers.authorization, headers.authorization]);
    request.on("error", reject).end();
  });
  expect(duplicate).toBe(400);
  expect((await call("GET", routes.sessions)).status).toBe(401);
  const runs = "/api/v0/runs",
    actions = runs + "/r_test/actions";
  expect((await call("GET", runs, undefined, bearer(session))).status).toBe(409);
  expect(
    (await call("GET", runs, undefined, { ...headers, [MOBILE_WORKSPACE_HEADER]: "unrelated" }))
      .status,
  ).toBe(403);
  for (const path of [runs, "/api/hosted/session", "/api/hosted/workspaces"])
    expect((await call("GET", path, undefined, headers)).status).toBe(200);
  expect((await call("HEAD", runs, undefined, headers)).status).toBe(200);
  const base = "/api/hosted/workspaces/" + w.id;
  for (const [method, path] of [
    ["GET", base + "/model-keys"],
    ["GET", base + "/members"],
    ["POST", base + "/select"],
    ["POST", "/api/hosted/auth/logout"],
    ["POST", "/api/v0/config/validate"],
    ["POST", "/api/v0/runs/r_test/session/control/unknown"],
  ] as const)
    expect((await call(method, path, undefined, headers)).status).toBe(403);
  for (const kind of ["guide", "rerun_gate", "cancel"])
    expect((await call("POST", actions, { kind }, headers)).status).toBe(400);
  const keyed = { ...headers, "idempotency-key": "test-key" };
  for (const path of ["/api/v0/work-items", "/api/v0/estimate"]) {
    expect((await call("POST", path, { title: "Work" }, headers)).status).toBe(400);
  }
  for (const suffix of [
    "previews",
    "session/control",
    "session/control/commands",
    "session/control/heartbeat",
    "session/control/release",
  ]) {
    const path = runs + "/r_test/" + suffix;
    expect((await call("POST", path, { key: "wrong" }, keyed)).status).toBe(400);
    expect([404, 405]).toContain((await call("POST", path, { key: "test-key" }, keyed)).status);
  }
  for (const path of ["/api/v0/context", "/api/v0/context/one", "/api/v0/resources/prune"]) {
    expect([404, 405]).toContain((await call("POST", path, {}, keyed)).status);
  }
  expect([404, 405]).toContain(
    (await call("DELETE", runs + "/r_test/previews/one", undefined, headers)).status,
  );
});

for (const tier of ["low", "medium", "high"] as const) {
  it("enforces the trusted channel on " + tier + " reviews", async () => {
    const w = await browser.workspace(),
      session = await login();
    const root = "/api/hosted/workspaces/" + w.id;
    await browser.json("PUT", root + "/model-keys", model);
    await browser.json("POST", root + "/repos", repo, 201);
    const { runId } = await browser.json<{ runId: string }>(
      "POST",
      "/api/v0/work-items",
      { title: tier },
      202,
    );
    const path = "/api/v0/runs/" + runId;
    let detail = await browser.json<RunDetailResponse>("GET", path);
    for (let i = 0; i < 100 && !detail.approvals?.length; i++) {
      await new Promise((r) => setTimeout(r, 20));
      detail = await browser.json("GET", path);
    }
    expect(detail.run.riskTier).toBe(tier);
    const approval = detail.approvals![0]!;
    const action = {
      kind: "decide",
      decision: "approve",
      approvalId: approval.approvalId,
      bindsTo: approval.bindsTo,
    };
    const key = { "idempotency-key": "same-key" };
    const mobile = (extra = {}) =>
      call(
        "POST",
        path + "/actions",
        { ...action, channel: "web", ...extra },
        {
          ...bearer(session),
          ...key,
          [MOBILE_WORKSPACE_HEADER]: w.id,
        },
      );
    const hash = approval.bindsTo.find((b) => b.name === "change")?.hash;
    const diff = { path: "file.ts", side: "new", line: 2, body: "A note", artifactHash: hash };
    if (tier === "low") {
      for (const payload of [
        { kind: "answer", questionId: "test", text: "Test" },
        { kind: "retry" },
        { kind: "rerun_gate", gate: "tests" },
      ]) {
        const result = await call("POST", path + "/actions", payload, {
          ...bearer(session),
          [MOBILE_WORKSPACE_HEADER]: w.id,
          "idempotency-key": payload.kind,
        });
        if (payload.kind === "rerun_gate") expect(result.status, await result.text()).toBe(202);
        else expect(await result.json()).toMatchObject({ code: "not_applicable" });
      }
    }
    if (tier === "high") {
      for (const kind of ["waive_gate", "resolve_gate", "revert"]) {
        const payload = {
          kind,
          reason: "Test refusal",
          ...(kind !== "revert" && { gate: "tests", artifactHash: hash }),
          ...(kind === "resolve_gate" && { pass: true }),
        };
        const denied = await call("POST", path + "/actions", payload, {
          ...bearer(session),
          ...key,
          [MOBILE_WORKSPACE_HEADER]: w.id,
        });
        expect(await denied.json()).toMatchObject({ code: "channel_not_allowed" });
      }
      expect(await (await mobile()).json()).toMatchObject({ code: "channel_not_allowed" });
      expect((await browser.request("POST", path + "/actions", action, key)).status).toBe(202);
      expect(await (await mobile()).json()).toMatchObject({ code: "channel_not_allowed" });
    } else {
      if (tier === "medium") {
        expect(await (await mobile()).json()).toMatchObject({ code: "channel_not_allowed" });
        expect(
          (
            await call("GET", "/api/v0/blobs/" + encodeURIComponent(hash ?? ""), undefined, {
              ...bearer(session),
              [MOBILE_WORKSPACE_HEADER]: w.id,
            })
          ).status,
        ).toBe(200);
      }
      expect((await mobile({ diffComments: [{ ...diff, path: "../file" }] })).status).toBe(400);
      expect(
        (await mobile({ attachments: [{ mediaType: "text/markdown", dataBase64: "!" }] })).status,
      ).toBe(400);
      expect(
        await (
          await mobile({ diffComments: [{ ...diff, artifactHash: "sha256:" + "0".repeat(64) }] })
        ).json(),
      ).toMatchObject({ code: "stale_binding" });
      const response = await mobile({
        diffComments: [diff],
        attachments: [{ mediaType: "text/markdown", dataBase64: "aGk=" }],
      });
      expect(response.status, await response.text()).toBe(202);
    }
    detail = await browser.json("GET", path);
    if (tier !== "high") {
      const comment = detail.events.find((e) => e.type === "approval.decided")?.payload.comment;
      expect(comment).toContain("A note");
      expect(comment).toContain("aGk=");
    }
    expect(detail.events.find((e) => e.type === "approval.decided")?.payload.channel).toBe(
      tier === "high" ? "web" : "mobile_push",
    );
  }, 30_000);
}

it("closes a revoked Bearer stream before sending new workspace events", async () => {
  const w = await browser.workspace(),
    session = await login();
  const root = `/api/hosted/workspaces/${w.id}`;
  await browser.json("PUT", `${root}/model-keys`, model);
  await browser.json("POST", `${root}/repos`, repo, 201);
  const response = await f.app.fetch(
    new Request(f.origin + "/api/v0/events", {
      headers: { ...bearer(session), [MOBILE_WORKSPACE_HEADER]: w.id },
    }),
  );
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response.body!.getReader();
  try {
    expect((await reader.read()).done).toBe(false);
    expect((await call("POST", routes.logout, undefined, bearer(session))).status).toBe(204);
    await browser.json("POST", "/api/v0/work-items", { title: "After logout" }, 202);
    expect((await reader.read()).done).toBe(true);
  } finally {
    await reader.cancel();
  }
}, 30_000);

it("refuses mobile decisions for a legacy run without a classification", async () => {
  const w = await browser.workspace(),
    session = await login();
  const scoped = await browser.json<{ activeWorkspace: { tenantId: string; teamId: string } }>(
    "GET",
    "/api/hosted/session",
  );
  await f.stop();
  const storage = await openStorage(f.dir),
    store = await storage.open(scoped.activeWorkspace);
  const source = await coreSource(store);
  const runId = "r_legacy",
    hash = "sha256:" + "0".repeat(64);
  try {
    await source.append([
      {
        key: "legacy",
        stream: "run:" + runId,
        type: "run.created",
        typeVersion: 1,
        actor: { kind: "system", component: "coordinator" },
        payload: {
          runId,
          workItemId: "w_legacy",
          template: { name: "test", version: 1, digest: hash },
          configDigest: hash,
          initiator: { kind: "user", id: session.user.id },
        },
      },
    ]);
  } finally {
    await source.close();
    await store.close();
    await storage.catalog.close();
    await storage.close();
  }
  const app = await createHostedApp({ dataDir: f.dir });
  try {
    const response = await app.fetch(
      new Request(f.origin + "/api/v0/runs/" + runId + "/actions", {
        method: "POST",
        headers: {
          ...bearer(session),
          [MOBILE_WORKSPACE_HEADER]: w.id,
          "idempotency-key": "legacy-test",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "decide",
          decision: "approve",
          approvalId: "legacy-review",
          bindsTo: [{ name: "change", hash }],
        }),
      }),
    );
    expect(await response.json()).toMatchObject({ code: "channel_not_allowed" });
  } finally {
    await app.close();
  }
});

it("keeps locked buckets at capacity and admits fresh pairs after expiry", () => {
  const throttle = createMobileLoginThrottle(2);
  for (let i = 0; i < 9; i++) expect(throttle.checkAndCount("email", "original", 0)).toBe(false);
  expect(throttle.checkAndCount("email", "new", 0)).toBe(false);
  expect(throttle.checkAndCount("email", "original", 0)).toBe(true);
  expect(throttle.checkAndCount("other", "another", 0)).toBe(true);
  expect(throttle.checkAndCount("email", "original", 0)).toBe(true);
  expect(throttle.checkAndCount("other", "another", 900_000)).toBe(false);
});

it("prunes spent digests and shares registration cleanup across catalog instances", async () => {
  const w = await browser.workspace();
  const session = await login();
  const rotated = (await (await refresh(session.refreshToken)).json()) as MobileAuthResponse;
  const headers = { ...bearer(rotated), [MOBILE_WORKSPACE_HEADER]: w.id };
  expect(
    (
      await call(
        "POST",
        routes.pushDevices,
        {
          deviceId: "phone",
          platform: "ios",
          environment: "sandbox",
          token: "test-token-registration",
        },
        headers,
      )
    ).status,
  ).toBe(200);
  // A SQLite instance holds an exclusive lock until it closes. PostgreSQL supports overlapping replicas.
  if (process.env.HOSTED_STORAGE !== "postgres") await f.stop();
  async function checkpoints() {
    const storage = await openStorage(f.dir);
    try {
      return await storage.catalog.transaction(async (tx) => ({
        spent: JSON.parse((await tx.get("checkpoint", "mobile-spent-index")) ?? "{}"),
        devices: JSON.parse((await tx.get("checkpoint", "mobile-push-devices")) ?? "[]"),
      }));
    } finally {
      await storage.catalog.close();
      await storage.close();
    }
  }
  const before = await checkpoints();
  expect(Object.keys(before.spent)).toHaveLength(1);
  expect(before.devices).toMatchObject([{ deviceSessionId: session.deviceSessionId }]);
  const second = await createHostedApp({ dataDir: f.dir });
  try {
    expect(
      (await second.fetch(new Request(f.origin + routes.logout, { method: "POST", headers })))
        .status,
    ).toBe(204);
  } finally {
    await second.close();
  }
  expect(await checkpoints()).toEqual({ spent: {}, devices: [] });
});

it("scopes mobile work and steering by role and preserves quoted guidance", async () => {
  const w = await browser.workspace();
  const root = "/api/hosted/workspaces/" + w.id;
  await browser.json("PUT", root + "/model-keys", model);
  await browser.json("POST", root + "/repos", repo, 201);
  for (const role of ["viewer", "reviewer", "maintainer", "admin", "owner"]) {
    const email = role + "@example.test";
    if (role !== "owner") {
      const other = f.client();
      await other.register(email);
      await browser.addMember(w.id, other, { email, role });
    }
    const headers = {
      ...bearer(await login({ email })),
      [MOBILE_WORKSPACE_HEADER]: w.id,
      "idempotency-key": role,
    };
    const form = { title: "Work for " + role };
    const lowRole = role === "viewer" || role === "reviewer";
    expect((await call("POST", "/api/v0/estimate", form, headers)).status).toBe(
      lowRole ? 403 : 200,
    );
    const created = await call("POST", "/api/v0/work-items", form, headers);
    if (lowRole) {
      expect(created.status).toBe(403);
      continue;
    }
    expect(created.status).toBe(202);
    const { runId } = (await created.json()) as { runId: string };
    const path = "/api/v0/runs/" + runId;
    const action = (kind: string, fields = {}) =>
      call("POST", path + "/actions", { kind, ...fields }, { ...headers, "idempotency-key": kind });
    const guide = await action("guide", {
      message: "Review this",
      diffComments: [{ path: "file", line: 1, side: "old", body: "Test note" }],
      attachments: [{ mediaType: "text/markdown", dataBase64: "aGk=" }],
    });
    expect(guide.status, await guide.text()).toBe(202);
    const detail = await browser.json<RunDetailResponse>("GET", path);
    expect(
      detail.events.find((e) => e.type === "session.guidance_sent")?.payload.message,
    ).toContain("Test note");
    expect((await action("cancel")).status).toBe(202);
  }
}, 30000);
