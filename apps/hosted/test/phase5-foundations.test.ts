import { spawn } from "node:child_process";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  ACCESS_TOKEN_TYPE,
  CLIENT_ASSERTION_TYPE,
  createBroker,
  createRunRegistry,
  generateSigningKey,
  keyResolver,
  mintRunToken,
  publicJwks,
  secret,
  signClientAssertion,
  TOKEN_EXCHANGE_GRANT,
} from "@agentrail/broker";
import {
  createSimulatedAuthorizationServer,
  verifyUpstreamAccessToken,
} from "@agentrail/broker/testing";
import {
  MOBILE_WORKSPACE_HEADER,
  type MobileAuthResponse,
  HOSTED_MOBILE_ROUTES as mobile,
  type RunDetailResponse,
} from "@agentrail/contracts";
import { memoryScimStore } from "@agentrail/directory";
import { createAzureDevOpsEffectors, createForgejoEffectors } from "@agentrail/effectors";
import { factoryMcpHandler, factorySessions } from "@agentrail/factory-mcp";
import {
  createAzureDevOpsClient,
  createForgejoAdapter,
  type ForgeBinding,
  statusKey,
} from "@agentrail/forges";
import {
  createAzureDevOpsWebhook,
  createForgejoIntake,
  type InboundDelivery,
} from "@agentrail/intake";
import { createMemoryMobileDeviceTokenStore } from "@agentrail/notify";
import { createPlacementGuard, createPlacementRegistry } from "@agentrail/residency";
import { KubernetesSandboxProvider } from "@agentrail/sandbox-kubernetes";
import { openSqlite } from "@agentrail/store";
import {
  deviceFingerprint,
  deviceVerifier,
  httpsAuthenticator,
  signDeviceRequest,
} from "@agentrail/sync";
import { createNoticeNotifier, noticeSubject } from "@agentrail/transport-nats";
import { type Effector, type EffectRequest, runStream } from "@agentrail/workflow";
import { afterEach, expect, it, vi } from "vitest";
import { simulatedExecutor } from "../src/executor.ts";
import {
  type HostedOptions,
  ownerBrokerRuns,
  ownerDeviceMembership,
  ownerGrantActive,
  ownerMcpSessions,
} from "../src/index.ts";
import { eligiblePushTokens } from "../src/push.ts";
import { byoExecutor, type Fixture, fixture, model, repo } from "./fixture.ts";

const email = "owner@example.test",
  password = "test-password",
  prefix = "/api/hosted/scim/v2";
const token = "test-token-scim",
  headers = { authorization: "Bearer " + token };
const phone = { deviceId: "phone", deviceName: "Phone", platform: "ios" as const };
const contexts: Fixture[] = [];
afterEach(async () => {
  for (const f of contexts.splice(0)) await f.close();
});
async function setup(options: HostedOptions = {}) {
  const links = new Map<string, { tenantId: string; scimId: string }>();
  const scim = {
    store: memoryScimStore(),
    authenticate: (value: string) =>
      value === token
        ? { tenantId: "one", connectionId: "idp" }
        : value === "test-token-other"
          ? { tenantId: "two", connectionId: "idp" }
          : undefined,
    principalFor: (id: string) => links.get(id),
  };
  const f = await fixture({ ...options, scim: { ...scim, ...options.scim } });
  contexts.push(f);
  const directory = f.app.directory!;
  const c = f.client(),
    idp = f.client();
  async function managed(user: typeof c, email: string) {
    const account = (await user.register(email)) as { user: { id: string } };
    const response = await idp.request("POST", prefix + "/Users", { userName: email }, headers);
    expect(response.status).toBe(201);
    const { id: scimId } = (await response.json()) as { id: string };
    links.set(account.user.id, { tenantId: "one", scimId });
    await user.json("POST", "/api/hosted/auth/login", { email, password });
    const disable = async () => {
      const res = await idp.request(
        "PUT",
        prefix + "/Users/" + scimId,
        { userName: email, active: false },
        headers,
      );
      expect(res.status).toBe(200);
    };
    return {
      userId: account.user.id,
      generation: directory.capture(account.user.id),
      scimId,
      disable,
    };
  }
  const owner = await managed(c, email);
  const workspace = await c.workspace(),
    root = "/api/hosted/workspaces/" + workspace.id;
  async function connect() {
    await c.json("PUT", root + "/model-keys", model);
    await c.json("POST", root + "/repos", repo, 201);
  }
  async function member(email: string, role = "reviewer") {
    const client = f.client();
    const account = await managed(client, email);
    await c.addMember(workspace.id, client, { email, role });
    await client.json("POST", root + "/select", {});
    return { ...account, client };
  }
  async function login(email: string, platform: "ios" | "android" = "ios") {
    return f
      .client()
      .json<MobileAuthResponse>("POST", mobile.login, { ...phone, platform, email, password });
  }
  async function submit(title: string) {
    const { runId } = await c.json<{ runId: string }>("POST", "/api/v0/work-items", { title }, 202);
    return "/api/v0/runs/" + runId;
  }
  return { f, c, root, owner, workspace, directory, connect, member, submit, login };
}
async function waitRun(c: ReturnType<Fixture["client"]>, path: string, status: string) {
  for (let i = 0; i < 250; i++) {
    const detail = await c.json<RunDetailResponse>("GET", path);
    if (detail.run.status === status) return detail;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw Error("Expected run status " + status);
}
function approve(client: ReturnType<Fixture["client"]>, path: string, detail: RunDetailResponse) {
  const a = detail.approvals!.at(-1)!;
  return client.json(
    "POST",
    path + "/actions",
    { kind: "decide", decision: "approve", bindsTo: a.bindsTo, approvalId: a.approvalId },
    202,
  );
}

it("scopes Users and Groups to the authenticated provisioning connection", async () => {
  const { f, owner } = await setup();
  const idp = f.client();
  const group = await idp.request(
    "POST",
    prefix + "/Groups",
    { displayName: "Developers", members: [{ value: owner.scimId }] },
    headers,
  );
  expect(group.status).toBe(201);
  const location = group.headers.get("location")!;
  expect((await idp.request("GET", location, undefined, headers)).status).toBe(200);
  expect(
    (await idp.request("DELETE", location, undefined, { authorization: "Bearer test-token-other" }))
      .status,
  ).toBe(404);
  await expect(
    (
      await idp.request("GET", prefix + "/Users?count=1", undefined, {
        authorization: "Bearer test-token-other",
      })
    ).json(),
  ).resolves.toMatchObject({ totalResults: 0 });
  expect(
    (await idp.request("DELETE", location, undefined, { ...headers, "if-match": '"stale"' }))
      .status,
  ).toBe(412);
  expect((await idp.request("GET", location)).status).toBe(401);
});
it("revokes an authenticated browser request and keeps the old cookie invalid after reactivation", async () => {
  const { c, owner, f } = await setup();
  expect((await c.request("GET", "/api/hosted/workspaces")).status).toBe(200);
  await owner.disable();
  expect((await c.request("GET", "/api/hosted/workspaces")).status).toBe(401);
  expect(
    (
      await f
        .client()
        .request(
          "PUT",
          prefix + "/Users/" + owner.scimId,
          { userName: email, active: true },
          headers,
        )
    ).status,
  ).toBe(200);
  expect((await c.request("GET", "/api/hosted/workspaces")).status).toBe(401);
  const fresh = f.client();
  await fresh.json("POST", "/api/hosted/auth/login", { email, password });
  const inventory = await fresh.json<{ sessions: { current: boolean }[] }>(
    "GET",
    "/api/hosted/sessions",
  );
  expect(inventory.sessions.map((s) => s.current)).toEqual([true]);
});
it("rejects existing mobile access and refresh tokens", async () => {
  const { f, owner, login } = await setup();
  const { accessToken, refreshToken } = await login(email);
  const client = f.client();
  const access = () =>
    client.request("GET", mobile.sessions, undefined, { authorization: "Bearer " + accessToken });
  expect((await access()).status).toBe(200);
  await owner.disable();
  expect((await access()).status).toBe(401);
  expect((await client.request("POST", mobile.refresh, { refreshToken })).status).toBe(401);
});
it("closes an open event stream on tombstone", async () => {
  const { owner, c, connect, submit } = await setup();
  await connect();
  const path = await submit("Stream");
  const detail = await waitRun(c, path, "awaiting_approval");
  const response = await c.request("GET", path + "/events?lastEventId=" + detail.events.at(-1)!.id);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response.body!.getReader();
  await reader.read();
  await owner.disable();
  expect((await reader.read()).done).toBe(true);
});
it("filters a registered notify device without deleting its pending cleanup record", async () => {
  const { owner, directory } = await setup();
  const raw = createMemoryMobileDeviceTokenStore(),
    tokens = eligiblePushTokens(raw, directory);
  tokens.register({
    ...phone,
    userId: owner.userId,
    workspaceId: "one",
    deviceSessionId: "session",
    environment: "sandbox",
    token: "test-token-device",
  });
  expect(tokens.listForUser(owner.userId)).toHaveLength(1);
  await owner.disable();
  expect(tokens.listForUser(owner.userId)).toHaveLength(0);
  expect(raw.listForUser(owner.userId)).toHaveLength(1);
});
it("delivers zero queued approval pushes to a deprovisioned reviewer", async () => {
  const calls = vi.fn(async () => new Response(null));
  const ready = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const { f, c, workspace, member, connect, submit, login } = await setup({
    mobilePush: {
      fcm: {
        projectId: "test-project",
        clientEmail: "test@example.test",
        privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
          .privateKey.export({ type: "pkcs8", format: "pem" })
          .toString(),
        async transport(url) {
          if (url.hostname !== "oauth2.googleapis.com") return calls();
          ready.resolve();
          await release.promise;
          return Response.json({ access_token: "test-token-fcm", expires_in: 3600 });
        },
      },
    },
  });
  const reviewer = await member("reviewer@example.test");
  const session = await login("reviewer@example.test", "android");
  const res = await f.client().request(
    "POST",
    mobile.pushDevices,
    {
      deviceId: "phone",
      platform: "android",
      environment: "sandbox",
      token: "test-token-push-device",
    },
    {
      authorization: "Bearer " + session.accessToken,
      [MOBILE_WORKSPACE_HEADER]: workspace.id,
    },
  );
  expect(res.status).toBe(200);
  await connect();
  const path = await submit("Queued review");
  try {
    await ready.promise;
    await reviewer.disable();
  } finally {
    release.resolve();
  }
  await waitRun(c, path, "awaiting_approval");
  await f.stop();
  expect(calls).not.toHaveBeenCalled();
});
it("refuses a signed peer request from a previously enrolled device", async () => {
  const { owner, directory } = await setup();
  const key = generateKeyPairSync("ed25519").privateKey;
  const fingerprint = deviceFingerprint(key);
  const auth = httpsAuthenticator(
    ownerDeviceMembership(directory, async (binding) =>
      binding.key === fingerprint && binding.node === "worker"
        ? { owner, grant: { role: "worker" } }
        : undefined,
    ),
  );
  const verifier = deviceVerifier();
  async function request() {
    const req = { method: "GET" as const, path: "/sync" };
    const proof = verifier.verifyHeaders({
      ...req,
      headers: signDeviceRequest(key, "worker", verifier.challenge, req),
    });
    if (!proof || !proof.acceptNonce()) throw Error("Invalid signature");
    return auth.authenticate(proof.caller);
  }
  expect((await request()).ok).toBe(true);
  await owner.disable();
  expect((await request()).ok).toBe(false);
});
it("rejects worker claims using an enrollment issued to a revoked owner", async () => {
  const { owner, c, root, f } = await setup();
  const { token } = await c.json<{ token: string }>(
    "POST",
    root + "/runners",
    { name: "worker" },
    201,
  );
  const claim = () =>
    f
      .client()
      .request("POST", "/api/hosted/runner/claim", {}, { authorization: "Bearer " + token });
  expect((await claim()).status).toBe(200);
  await owner.disable();
  expect((await claim()).status).toBe(401);
});
it("releases the scheduler hold and rejects the revoked MCP worker session", async () => {
  const { owner, directory } = await setup();
  const { open } = process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node");
  const store = await openSqlite(open, ":memory:");
  try {
    const runId = "r_foundations";
    await store.transaction((tx) =>
      tx.put(
        "projection",
        JSON.stringify(["run", runStream(runId)]),
        JSON.stringify({ status: "running" }),
      ),
    );
    const sessions = ownerMcpSessions(
      factorySessions(store, Date.now, async () => undefined),
      directory,
      (id) => (id === runId ? owner : undefined),
    );
    const hold = await sessions.issueHeld({
      runId,
      expiresAt: Date.now() + 60000,
      scopes: ["work.claim"],
    });
    if (!hold.ok) throw Error("Expected exclusive hold");
    const session = await sessions.authenticate(hold.token);
    expect(session?.scopes).toContain("work.claim");
    expect(await sessions.heldFor(runId)).toBe(session!.worker);
    await owner.disable();
    expect(await sessions.heldFor(runId)).toBeUndefined();
    expect(await sessions.authenticate(hold.token)).toBeUndefined();
    expect(await sessions.forWorker(session!.worker)).toBeUndefined();
    const origin = "http://127.0.0.1";
    const handle = factoryMcpHandler({
      origin,
      sessions,
      get context(): never {
        throw Error("Unauthorized context access");
      },
      get engine(): never {
        throw Error("Unauthorized engine access");
      },
      get dispatcher(): never {
        throw Error("Unauthorized scheduler claim");
      },
    });
    const claim = await handle(
      new Request(origin + "/mcp", {
        method: "POST",
        headers: { authorization: "Bearer " + hold.token, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "work.claim", arguments: { key: "retry" } },
        }),
      }),
    );
    expect(claim.status).toBe(401);
  } finally {
    await store.close();
  }
});
it("requires a fresh eligible approval on the same artifact immediately before apply", async () => {
  const base = simulatedExecutor(),
    apply = vi.fn(base.apply);
  const { c, connect, submit, member } = await setup({
    delayMs: 180,
    executor: { ...base, apply },
  });
  const first = await member("first@example.test"),
    second = await member("second@example.test");
  await connect();
  const path = await submit("Recheck approval");
  const original = await waitRun(c, path, "awaiting_approval");
  await approve(first.client, path, original);
  await first.disable();
  const fresh = await waitRun(c, path, "awaiting_approval");
  expect(fresh.approvals!.at(-1)!.bindsTo).toEqual(original.approvals!.at(-1)!.bindsTo);
  expect(apply).not.toHaveBeenCalled();
  await approve(second.client, path, fresh);
  await waitRun(c, path, "succeeded");
  expect(apply).toHaveBeenCalledTimes(1);
});
it("cancels queued and claimed runs and fences a late worker report", async () => {
  const { owner, c, member, connect, submit, root, f } = await setup({
    executor: byoExecutor,
    executorMode: "byo_worker",
  });
  const admin = await member("admin@example.test", "admin");
  const { token } = await admin.client.json<{ token: string }>(
    "POST",
    root + "/runners",
    { name: "node" },
    201,
  );
  const worker = (route: string, body: unknown) =>
    f
      .client()
      .request("POST", "/api/hosted/runner/" + route, body, { authorization: "Bearer " + token });
  await worker("heartbeat", { capabilities: { claude: true } });
  await connect();
  const paths = [await submit("First"), await submit("Second")];
  const { job } = (await (await worker("claim", {})).json()) as {
    job: { runId: string; revision: number };
  };
  expect(job).toBeTruthy();
  await owner.disable();
  expect((await worker("report", { ...job, outcome: "failed" })).status).toBe(409);
  expect(await (await worker("claim", {})).json()).toEqual({ job: null });
  for (const path of paths) await waitRun(admin.client, path, "canceled");
  expect((await c.request("GET", paths[0]!)).status).toBe(401);
});
it("reconciles a dispatched write after owner revocation and a dropped reply", async () => {
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let landed = false;
  const apply = vi.fn(async () => {
    started.resolve();
    await release.promise;
    landed = true;
    throw Error("Lost reply");
  });
  const reconcile = vi.fn(async () =>
    landed ? { headSha: "a".repeat(40), mergeSha: "b".repeat(40) } : undefined,
  );
  const { owner, c, connect, member, submit } = await setup({
    executor: { ...simulatedExecutor(), apply, reconcile },
  });
  const reviewer = await member("reviewer@example.test");
  await connect();
  const path = await submit("Dispatched change");
  await approve(reviewer.client, path, await waitRun(c, path, "awaiting_approval"));
  try {
    await started.promise;
    await owner.disable();
  } finally {
    release.resolve();
  }
  const result = await waitRun(reviewer.client, path, "succeeded");
  expect(result.events.at(-1)?.payload).toMatchObject({ reason: "reconciled_after_deprovision" });
  expect(result.events.filter((e) => e.type === "change.resolved")).toHaveLength(1);
  expect(reconcile).toHaveBeenCalled();
  expect(apply).toHaveBeenCalledTimes(1);
});

it("denies a delegated tool exchange even when the broker previously issued a token", async () => {
  const { owner, directory } = await setup();
  const key = await generateSigningKey(),
    keys = keyResolver({ jwks: publicJwks(key) });
  const issuer = "https://broker.test",
    resource = "https://tools.test/mcp",
    runIssuer = "https://coordinator.test",
    audience = "https://gateway.test";
  const as = await createSimulatedAuthorizationServer({
    issuer: "https://idp.test",
    clients: [{ clientId: "broker", keys }],
  });
  const grant = await mintRunToken(key, {
    issuer: runIssuer,
    audience,
    runId: "r_scim",
    team: "one",
    profile: "read",
    actor: "user:" + owner.userId,
    ttlSeconds: 300,
    allowed: { tools: { resource, scopes: ["read"], tools: ["read"] } },
  });
  const runs = ownerBrokerRuns(createRunRegistry(), directory, (run, jti) =>
    run === grant.claims.run_id && jti === grant.claims.jti ? owner : undefined,
  );
  const broker = createBroker({
    issuer,
    runIssuer,
    runKeys: keys,
    clientKey: key,
    runs,
    gateways: [{ clientId: "gateway", keys, runTokenAudience: audience }],
    resources: [
      { resource, issuer: as.issuer, clientId: "broker", tokenEndpoint: as.issuer + "/token" },
    ],
    fetch: async (input, init) => as.fetch(new Request(input, init)),
  });
  const subject = grant.claims.act.sub;
  await broker.connect(
    { issuer: as.issuer, subject, resource },
    {
      scopes: ["read"],
      refreshToken: secret(
        as.issueGrant({ clientId: "broker", resource, subject, scopes: ["read"] }),
      ),
    },
  );
  expect(
    await broker.startRun({
      id: grant.claims.run_id,
      jti: grant.claims.jti,
      exp: grant.claims.exp,
      actor: subject,
      resources: [{ resource, scopes: ["read"] }],
    }),
  ).toMatchObject({ status: "registered" });
  async function exchange() {
    const form = new URLSearchParams({
      grant_type: TOKEN_EXCHANGE_GRANT,
      subject_token: grant.token,
      subject_token_type: ACCESS_TOKEN_TYPE,
      requested_token_type: ACCESS_TOKEN_TYPE,
      resource,
      client_id: "gateway",
      client_assertion_type: CLIENT_ASSERTION_TYPE,
      client_assertion: await signClientAssertion(key, {
        audience: issuer,
        clientId: "gateway",
        now: Math.floor(Date.now() / 1000),
      }),
    });
    return broker.fetch(new Request(issuer + "/token", { method: "POST", body: form }));
  }
  const issued = await exchange();
  expect(issued.status).toBe(200);
  const { access_token: accessToken } = (await issued.json()) as { access_token: string };
  const active = ownerGrantActive(directory, async (token) =>
    token === accessToken && as.isActive(token) ? owner : undefined,
  );
  const authorizeTool = () =>
    verifyUpstreamAccessToken(accessToken, {
      issuer: as.issuer,
      audience: resource,
      keys: keyResolver({ jwks: as.jwks() }),
      now: Math.floor(Date.now() / 1000),
      isActive: active,
    });
  expect((await authorizeTool()).ok).toBe(true);
  await owner.disable();
  expect(await (await exchange()).json()).toMatchObject({ error: "invalid_grant" });
  expect((await authorizeTool()).ok).toBe(false);
  expect(as.stats.refreshCalls).toBe(1);
});

it("fences the same foreign cell before broker publish or Kubernetes reservation", async () => {
  const home = {
    tenantId: "tenant",
    teamId: "team",
    cellId: "west",
    region: "west",
    generation: 1,
  };
  const foreign = { ...home, cellId: "east", region: "east" };
  const registry = createPlacementRegistry();
  registry.set({
    ...home,
    status: "active",
    updatedAt: new Date().toISOString(),
    allowedRegions: ["west"],
  });
  const placement = createPlacementGuard(registry);
  const publish = vi.fn(async () => "stored" as const);
  const reserve = vi.fn(async () => {
    throw Error("Unexpected allocation");
  });
  const notifier = createNoticeNotifier({
    scope: foreign,
    placement,
    stream: {
      discard: "new",
      subjects: [
        noticeSubject(foreign, "event_committed"),
        noticeSubject(foreign, "dispatch_wakeup"),
      ],
    },
    client: { binding: foreign, publish, pull: async () => undefined },
  });
  const provider = new KubernetesSandboxProvider({
    scope: home,
    placement,
    nextLease: async () => ({ ...foreign, runId: "run", leaseId: "lease" }),
    api: {
      template: {
        ...foreign,
        namespace: "east",
        image: "test/base",
        relayIp: "10.96.0.2",
        relayPort: 8443,
        runtimeClassName: "kata",
      },
      snapshotCloningQualified: false,
      isolation: "microvm",
      reserve,
      list: async () => [],
      reap: async () => {},
    },
  });
  await expect(
    notifier.deliver({ request: { id: "notice", kind: "dispatch_wakeup" } }),
  ).rejects.toThrow("cell_mismatch");
  await expect(provider.create({ ttlMs: 1000 })).rejects.toThrow("cell_mismatch");
  expect(publish).not.toHaveBeenCalled();
  expect(reserve).not.toHaveBeenCalled();
});
/** Stage just the CLI's production workspace closure. Copy workspace source so
 * Node and Bun resolve its imports in the isolated installation. */
async function soloInstallation(dir: string) {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  await symlink(join(root, "schemas"), join(dir, "schemas"), "dir");
  const pending = new Set(["@agentrail/cli"]);
  const forbidden =
    /^(@agentrail\/(transport-nats|sandbox-kubernetes|orchestrator-temporal)|nats|@kubernetes\/client-node)$|^@(temporalio|nats-io)\//;
  for (const name of pending) {
    expect(name).not.toMatch(forbidden);
    const installed = join(dir, "node_modules", name);
    await mkdir(dirname(installed), { recursive: true });
    if (!name.startsWith("@agentrail/")) {
      await symlink(join(root, "node_modules", name), installed, "dir");
      continue;
    }
    const target = join(dir, "packages", basename(name));
    const original = join(root, "node_modules", name);
    await cp(original, target, {
      recursive: true,
      dereference: true,
      filter: (path) => !["test", "node_modules", "dist"].includes(basename(path)),
    });
    await symlink(target, installed, "dir");
    const manifest = JSON.parse(await readFile(join(target, "package.json"), "utf8"));
    for (const dependency of Object.keys(manifest.dependencies ?? {})) pending.add(dependency);
  }
  return join(dir, "packages/cli/src/bin.ts");
}
it("boots the solo CLI on a fresh SQLite store in an installation without enterprise adapters", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-p5-i1-solo-"));
  try {
    const bin = await soloInstallation(dir);
    const child = spawn(
      process.execPath,
      [bin, "up", "--port", "0", "--ready-json", "--state-dir", dir],
      {
        cwd: dir,
        stdio: ["ignore", "pipe", "pipe"],
        env: { PATH: process.env.PATH, HOME: dir },
      },
    );
    const closed = once(child, "close");
    const lines = createInterface({ input: child.stdout });
    try {
      const [line] = await once(lines, "line", { signal: AbortSignal.timeout(15000) });
      const ready = JSON.parse(line);
      expect(ready.event).toBe("ready");
      const response = await fetch(ready.url + "/api/v0/runs");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([]);
      expect((await readFile(join(dir, "factory.sqlite"))).subarray(0, 15).toString()).toBe(
        "SQLite format 3",
      );
    } finally {
      lines.close();
      child.kill("SIGTERM");
      await closed;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);

const head = "a".repeat(40),
  base = "b".repeat(40),
  advanced = "c".repeat(40);
const forgeScope = {
  tenantId: "tenant",
  teamId: "team",
  projectId: "project",
  sourceId: "source",
  repo: "acme/widget",
};
const hookSecret = "test-token-webhook-secret-for-local-fixtures";
function delivery(data: unknown, auth: Record<string, string>): InboundDelivery {
  return {
    sourceId: forgeScope.sourceId,
    transport: "webhook",
    headers: auth,
    receivedAt: 1,
    body: new TextEncoder().encode(JSON.stringify(data)),
  };
}
const secrets = { sourceId: forgeScope.sourceId, secrets: [hookSecret] };
async function exerciseEffects(
  kind: "azure_devops" | "forgejo",
  effects: Effector[],
  observedHead: unknown,
  binding: ForgeBinding,
  onStatus: () => void,
) {
  if (observedHead !== head) throw Error("Expected canonical head");
  const hash = `sha256:${"d".repeat(64)}` as const;
  const request: EffectRequest = {
    effect: "",
    runId: "r_integration",
    stage: { id: "apply", attempt: 1 },
    idempotencyKey: "merge",
    params: { number: 7 },
    approval: { approvalId: "approval", bindsTo: [{ name: "change", hash }] },
    change: {
      name: "change",
      type: "git/change",
      hash,
      git: {
        repo: binding.repo,
        ref: "refs/heads/topic",
        baseRef: "refs/heads/main",
        headSha: observedHead,
        baseSha: base,
      },
    },
    workItem: {
      id: "w_integration",
      title: "Change",
      repo: binding.repo,
      domain: "software",
      requester: { kind: "user", id: "requester" },
      source: { type: "web" },
      createdAt: new Date().toISOString(),
    },
  };
  function apply(operation: string, params: EffectRequest["params"] = {}) {
    const effect = kind + "." + operation;
    const adapter = effects.find((item) => item.name === effect)!;
    return adapter.apply(
      { ...request, idempotencyKey: operation, effect, params: { ...request.params, ...params } },
      new AbortController().signal,
    );
  }
  expect(
    await apply(kind === "forgejo" ? "publish_status" : "status", {
      state: "passed",
      name: "Build",
      url: "https://ci.example.test/check",
    }),
  ).toMatchObject({ ok: true });
  onStatus();
  // The transport loses the reply and the destination advances. Canonical PR evidence survives.
  for (let i = 0; i < 2; i++)
    expect(await apply("merge_pull_request")).toMatchObject({
      ok: true,
      result: { mergeSha: head },
    });
}
it("integrates a signed Forgejo webhook, canonical read, exact-SHA status and ambiguous merge", async () => {
  const binding = { ...forgeScope, origin: "https://forge.example.test", repoId: "17" };
  const prefix = "/api/v1/repos/" + binding.repo;
  let merged = false,
    writes = 0;
  const statuses: Record<string, unknown>[] = [];
  const adapter = createForgejoAdapter({
    binding,
    transport: {
      kind: "byo_worker_relay",
      async send(req) {
        const path = req.path.split("?")[0]!;
        if (path === prefix) return Response.json({ id: 17 });
        if (path === prefix + "/pulls/7")
          return Response.json({
            number: 7,
            title: "Canonical",
            state: merged ? "closed" : "open",
            draft: false,
            merged,
            merge_commit_sha: merged ? head : undefined,
            head: { repo_id: 17, sha: head, ref: "topic" },
            base: { repo_id: 17, sha: base, ref: "main" },
          });
        if (path === prefix + "/pulls/7/reviews") return Response.json([]);
        if (path === prefix + "/statuses/" + head) {
          if (req.method === "GET") return Response.json(statuses);
          const row = { ...req.body, id: 1, status: req.body?.state };
          statuses.push(row);
          return Response.json(row);
        }
        if (path.startsWith(prefix + "/branches/")) {
          const name = path.split("/").at(-1);
          return Response.json({
            name,
            commit: { id: name === "main" ? (merged ? advanced : base) : head },
          });
        }
        if (path === prefix + "/pulls/7/merge" && req.method === "POST") {
          expect(req.body?.head_commit_id).toBe(head);
          writes++;
          merged = true;
          throw Error("Reply lost");
        }
        throw Error("Unexpected fixture request " + path);
      },
    },
  });
  const inbound = delivery(
    { repository: { id: 17 }, pull_request: { number: 7, title: "Hint" } },
    {},
  );
  const signed = {
    ...inbound,
    headers: {
      "x-forgejo-signature": createHmac("sha256", hookSecret).update(inbound.body).digest("hex"),
    },
  };
  const intake = createForgejoIntake(adapter);
  const verified = intake.verify(signed, secrets);
  if (!verified.ok) throw Error(verified.message);
  const result = await intake.parse(verified.delivery);
  if (!result.ok) throw Error(result.message);
  expect(result.observations[0]?.title).toBe("Canonical");
  const reserved = new Set<string>();
  const effects = createForgejoEffectors(adapter, {
    bot: { kind: "forgejo", origin: binding.origin, userId: "1", login: "factory" },
    authorizeMerge: async () => ({ base: "provider_fenced" }),
    mergeJournal: {
      has: async (intent) => reserved.has(intent.key),
      reserve: async (intent) => {
        if (reserved.has(intent.key)) return false;
        reserved.add(intent.key);
        return true;
      },
    },
  });
  await exerciseEffects("forgejo", effects, result.observations[0]?.fields?.head, binding, () =>
    expect(statuses).toHaveLength(1),
  );
  expect(writes).toBe(1);
});
it("integrates an Azure subscription webhook, canonical read, iteration status and lost completion reply", async () => {
  const binding = {
    ...forgeScope,
    origin: "https://dev.azure.com",
    repoId: "33333333-3333-3333-3333-333333333333",
  };
  const scope = {
    organization: "acme",
    organizationId: "11111111-1111-1111-1111-111111111111",
    projectId: "22222222-2222-2222-2222-222222222222",
  };
  const publisherId = "44444444-4444-4444-4444-444444444444";
  let writes = 0,
    merged = false;
  const statuses: Record<string, unknown>[] = [];
  function respond(url: URL, method: string, payload: Record<string, unknown>) {
    const path = url.pathname;
    if (path.endsWith("/iterations/1/statuses")) {
      if (method === "GET") return statuses;
      const row = { ...payload, id: 1, createdBy: { id: publisherId } };
      statuses.push(row);
      return row;
    }
    if (path.endsWith("/iterations"))
      return [
        {
          id: 1,
          sourceRefCommit: { commitId: head },
          targetRefCommit: { commitId: base },
          commonRefCommit: { commitId: base },
        },
      ];
    if (path.endsWith("/refs")) {
      const name = "refs/" + url.searchParams.get("filter");
      return [{ name, objectId: name === "refs/heads/main" ? (merged ? advanced : base) : head }];
    }
    if (!path.endsWith("/pullRequests/7")) throw Error("Unexpected Azure fixture request " + path);
    if (method === "PATCH") {
      expect(payload.lastMergeSourceCommit).toEqual({ commitId: head });
      merged = true;
      writes++;
      throw Error("Lost completion reply");
    }
    return {
      repository: { id: binding.repoId, project: { id: scope.projectId } },
      pullRequestId: 7,
      status: merged ? "completed" : "active",
      mergeStatus: merged ? "succeeded" : undefined,
      lastMergeCommit: merged ? { commitId: head } : undefined,
      title: "Canonical",
      sourceRefName: "refs/heads/topic",
      targetRefName: "refs/heads/main",
      lastMergeSourceCommit: { commitId: head },
      lastMergeTargetCommit: { commitId: base },
    };
  }
  const adapter = createAzureDevOpsClient(
    {
      binding,
      scope,
      credential: () => "test-token-azure",
      requiredStatuses: [
        { genre: "agentrail", name: statusKey("r_integration", "apply"), publisherId },
      ],
      mergeFence: (_change, complete) => complete(),
    },
    {
      lookup: async () => [{ address: "8.8.8.8" }],
      request(options, receive) {
        const chunks: Buffer[] = [];
        return new Writable({
          write(chunk, _encoding, done) {
            chunks.push(chunk);
            done();
          },
          final(done) {
            try {
              const value = respond(
                new URL(options.path!, binding.origin),
                options.method ?? "GET",
                chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {},
              );
              receive(
                Object.assign(Readable.from([Buffer.from(JSON.stringify(value))]), {
                  statusCode: 200,
                  headers: {},
                }) as IncomingMessage,
              );
              done();
            } catch (err) {
              done(err as Error);
            }
          },
        }) as unknown as ClientRequest;
      },
    },
  );
  const intake = createAzureDevOpsWebhook(adapter);
  const inbound = delivery(
    {
      id: "55555555-5555-5555-5555-555555555555",
      eventType: "git.pullrequest.updated",
      resourceContainers: {
        account: { id: scope.organizationId },
        project: { id: scope.projectId },
      },
      resource: {
        title: "Hint",
        pullRequestId: 7,
        repository: { id: binding.repoId, project: { id: scope.projectId } },
      },
    },
    { "x-azure-devops-webhook-secret": hookSecret },
  );
  const verified = intake.verify(inbound, secrets);
  if (!verified.ok) throw Error(verified.message);
  const result = await intake.parse(verified.delivery);
  if (!result.ok) throw Error(result.message);
  expect(result.observations[0]?.title).toBe("Canonical");
  const reservations = new Set<string>();
  const mergeJournal = {
    has: async ({ key }: { key: string }) => reservations.has(key),
    reserve: async ({ key }: { key: string }) => {
      if (reservations.has(key)) return false;
      reservations.add(key);
      return true;
    },
  };
  const effects = createAzureDevOpsEffectors(adapter, {
    ...{ mergeJournal },
    bot: { kind: "azure_devops", origin: binding.origin, userId: publisherId, login: "factory" },
    authorizeMerge: async () => ({
      base: "provider_fenced",
      source: "durably_fenced_factory_only",
    }),
  });
  await exerciseEffects(
    "azure_devops",
    effects,
    result.observations[0]?.fields?.head,
    binding,
    () => expect(statuses).toMatchObject([{ iterationId: 1, state: "succeeded" }]),
  );
  expect(writes).toBe(1);
});

it("aborts an active preparation and fences its late result", async () => {
  const started = Promise.withResolvers<AbortSignal>(),
    release = Promise.withResolvers<void>();
  const base = simulatedExecutor();
  const { owner, c, connect, submit, member } = await setup({
    executor: {
      ...base,
      async prepare(task, signal) {
        if (!signal) throw Error("Expected cancellation signal");
        started.resolve(signal);
        await release.promise;
        return base.prepare(task);
      },
    },
  });
  const reviewer = await member("reviewer@example.test");
  await connect();
  const path = await submit("Active preparation");
  try {
    const signal = await started.promise;
    await owner.disable();
    expect(signal.aborted).toBe(true);
    await waitRun(reviewer.client, path, "canceled");
  } finally {
    release.resolve();
  }
  expect((await reviewer.client.json<RunDetailResponse>("GET", path)).approvals ?? []).toHaveLength(
    0,
  );
  expect((await c.request("GET", path)).status).toBe(401);
});

it("fails a definite refusal with SCIM enabled and no receipt lookup", async () => {
  const { ApplyRefused } = await import("../src/executor.ts");
  const apply = vi.fn(async () => {
    throw new ApplyRefused("Merge conflict");
  });
  const { c, connect, member, submit } = await setup({
    executor: { ...simulatedExecutor(), apply },
  });
  const reviewer = await member("refusal@example.test");
  await connect();
  const path = await submit("Refused apply");
  await approve(reviewer.client, path, await waitRun(c, path, "awaiting_approval"));
  await waitRun(c, path, "failed");
  expect(apply).toHaveBeenCalledTimes(1);
});

it("reconciles after a pending lookup with scheduled backoff", async () => {
  let calls = 0;
  const apply = vi.fn(async () => {
    throw Error("Reply unavailable");
  });
  const reconcile = vi.fn(async () =>
    ++calls === 1 ? undefined : { headSha: "a".repeat(40), mergeSha: "b".repeat(40) },
  );
  const { c, connect, member, submit } = await setup({
    executor: { ...simulatedExecutor(), apply, reconcile },
  });
  const reviewer = await member("retry@example.test");
  await connect();
  const path = await submit("Unknown apply");
  await approve(reviewer.client, path, await waitRun(c, path, "awaiting_approval"));
  const result = await waitRun(c, path, "succeeded");
  expect(
    result.events.some(
      (e) => e.type === "run.status_changed" && e.payload.reason === "apply_outcome_unknown",
    ),
  ).toBe(true);
  expect(reconcile).toHaveBeenCalledTimes(2);
  expect(apply).toHaveBeenCalledTimes(1);
});

it("resumes a crash snapshot at applying with no lookup and SCIM disabled", async () => {
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const base = simulatedExecutor();
  const apply: typeof base.apply = async (...args) => {
    started.resolve();
    await release.promise;
    return base.apply(...args);
  };
  const f = await fixture({ executor: { ...base, apply } });
  contexts.push(f);
  const c = f.client(),
    reviewer = f.client();
  await c.register();
  await reviewer.register("crash@example.test");
  const w = await c.workspace(),
    root = "/api/hosted/workspaces/" + w.id;
  await c.addMember(w.id, reviewer, { email: "crash@example.test", role: "reviewer" });
  await reviewer.json("POST", root + "/select", {});
  await c.json("PUT", root + "/model-keys", model);
  await c.json("POST", root + "/repos", repo, 201);
  const { runId } = await c.json<{ runId: string }>(
    "POST",
    "/api/v0/work-items",
    { title: "Crash snapshot" },
    202,
  );
  const path = "/api/v0/runs/" + runId;
  const copy = await mkdtemp(join(tmpdir(), "sf-crash-"));
  try {
    await approve(reviewer, path, await waitRun(c, path, "awaiting_approval"));
    await started.promise;
    await cp(f.dir, copy, { recursive: true });
    const replay = vi.fn(base.apply);
    const restarted = await fixture({ dataDir: copy, executor: { ...base, apply: replay } });
    try {
      const fresh = restarted.client();
      await fresh.json("POST", "/api/hosted/auth/login", { email, password });
      await waitRun(fresh, path, "succeeded");
      expect(replay).toHaveBeenCalledTimes(1);
    } finally {
      await restarted.close();
    }
  } finally {
    release.resolve();
    await rm(copy, { recursive: true, force: true });
  }
});

it("retries settlement from the landed receipt when recording change.resolved throws", async () => {
  const base = simulatedExecutor(),
    apply = vi.fn(base.apply);
  const { c, f, member, submit, connect } = await setup({ executor: { ...base, apply } });
  const reviewer = await member("settlement@example.test");
  await connect();
  const { activeWorkspace: w } = await c.json<{
    activeWorkspace: { tenantId: string; teamId: string };
  }>("GET", "/api/hosted/session");
  const { open } = process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node");
  const file = join(f.dir, "workspaces", w.tenantId, w.teamId, "factory.sqlite");
  const before = open(file);
  try {
    before
      .prepare(
        "CREATE TRIGGER fail_settlement BEFORE INSERT ON sf_event WHEN json_extract(NEW.body,'$.type')='change.resolved' BEGIN SELECT RAISE(ABORT,'temporary write failure'); END",
      )
      .run([]);
  } finally {
    before.close();
  }
  const path = await submit("Settlement interrupted");
  const detail = await waitRun(c, path, "awaiting_approval");
  await approve(reviewer.client, path, detail);
  await waitRun(c, path, "applying");
  await f.stop();
  const db = open(file);
  try {
    expect(
      db.prepare("SELECT value FROM sf_state WHERE key=?").all(["applied/" + detail.run.id]),
    ).toHaveLength(1);
    db.prepare("DROP TRIGGER fail_settlement").run([]);
  } finally {
    db.close();
  }
  const restarted = await fixture({ dataDir: f.dir, executor: { ...base, apply } });
  try {
    const fresh = restarted.client();
    await fresh.json("POST", "/api/hosted/auth/login", { email, password });
    const done = await waitRun(fresh, path, "succeeded");
    expect(
      done.events.some((e) => e.type === "run.status_changed" && e.payload.to === "failed"),
    ).toBe(false);
    expect(apply).toHaveBeenCalledTimes(1);
  } finally {
    await restarted.close();
  }
});

it("drains a durable revocation on IdP retry after a listener fails and the app restarts", async () => {
  const scim = {
    authenticate: (t: string) =>
      t === token ? { tenantId: "one", connectionId: "idp" } : undefined,
    principalFor: () => undefined,
  };
  const f = await fixture({ scim });
  contexts.push(f);
  const idp = f.client();
  const created = await idp.request("POST", prefix + "/Users", { userName: "durable" }, headers);
  const { id } = (await created.json()) as { id: string };
  const path = prefix + "/Users/" + id;
  const disable = { userName: "durable", active: false };
  f.app.directory!.subscribe(() => {
    throw Error("temporarily unavailable");
  });
  expect((await idp.request("PUT", path, disable, headers)).status).toBe(500);
  await f.stop();
  const restarted = await fixture({ dataDir: f.dir, scim });
  try {
    const listener = vi.fn();
    restarted.app.directory!.subscribe(listener);
    const retry = restarted.client();
    for (let i = 0; i < 2; i++)
      expect((await retry.request("PUT", path, disable, headers)).status).toBe(200);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0]?.[0]).toMatchObject({ userId: id, revocationGeneration: 1 });
  } finally {
    await restarted.close();
  }
});

it("checks hosted database, blob, KMS and push adapters before starting a sink call", async () => {
  const { hostedSinks } = await import("../src/placement.ts");
  const { hostedPush } = await import("../src/push.ts");
  const scope = { tenantId: "tenant", teamId: "team" };
  const registry = createPlacementRegistry();
  const checker = createPlacementGuard(registry);
  const sinks = hostedSinks({ checker, cellId: "home", region: "west" });
  const io = vi.fn(async (): Promise<never> => {
    throw Error("Unexpected I/O");
  });
  const db = sinks.store(scope, { transaction: io, close: async () => {} });
  const blobs = sinks.blobs(scope, { get: io, put: io });
  const kms = sinks.kms(() => ({
    wrap: io,
    unwrap: io,
    rewrap: io,
    generateDataKey: io,
    decryptDataKey: io,
  }));
  const notifier = hostedPush(
    db,
    { notifier: { channel: "mobile_push", guarantee: "at_least_once", deliver: io } },
    async () => true,
    undefined,
    (payload, send) => sinks.call(scope, { sink: "push_delivery", payload }, send),
  ).notifier!;
  for (const [generation, cellId, status, reason] of [
    [1, "foreign", "active", "cell_mismatch"],
    [2, "home", "suspended", "cell_suspended"],
  ] as const) {
    registry.set({
      ...scope,
      cellId,
      status,
      region: "west",
      allowedRegions: ["west"],
      generation,
      updatedAt: new Date().toISOString(),
    });
    await expect(db.transaction(io)).rejects.toThrow(reason);
    await expect(blobs.put("some bytes", "text/plain")).rejects.toThrow(reason);
    await expect(
      kms.generateDataKey({ ...scope, keyId: "key", purpose: "vault", revision: 1 }),
    ).rejects.toThrow(reason);
    await expect(
      notifier.deliver({
        workspaceId: "ws",
        runId: "r_test",
        kind: "approval",
        itemId: "item",
        userId: "user",
      }),
    ).rejects.toThrow(reason);
  }
  expect(io).not.toHaveBeenCalled();
});

it("derives a hosted member's role from a live group without persisting the grant", async () => {
  const links = new Map<string, { tenantId: string; scimId: string }>();
  const bindings = new Map<string, "admin">();
  const f = await fixture({
    scim: {
      authenticate: (t) => (t === token ? { tenantId: "one", connectionId: "idp" } : undefined),
      principalFor: (id) => links.get(id),
      groupBindings: () => bindings,
    },
  });
  contexts.push(f);
  const owner = f.client(),
    user = f.client(),
    idp = f.client();
  await owner.register();
  const { user: account } = (await user.register("group@example.test")) as { user: { id: string } };
  const w = await owner.workspace(),
    root = "/api/hosted/workspaces/" + w.id;
  await owner.addMember(w.id, user, { email: "group@example.test", role: "viewer" });
  const provisioned = await idp.request("POST", prefix + "/Users", { userName: "group" }, headers);
  const { id } = (await provisioned.json()) as { id: string };
  links.set(account.id, { tenantId: "one", scimId: id });
  await user.json("POST", "/api/hosted/auth/login", { email: "group@example.test", password });
  const group = await idp.request(
    "POST",
    prefix + "/Groups",
    { displayName: "admins", members: [{ value: id }] },
    headers,
  );
  const { id: groupId } = (await group.json()) as { id: string };
  bindings.set(groupId, "admin");
  await user.json("PUT", root + "/model-keys", model);
  const session = () =>
    user.json<{ activeWorkspace: { role: string } }>("GET", "/api/hosted/session");
  expect((await session()).activeWorkspace.role).toBe("admin");
  await idp.request(
    "PUT",
    prefix + "/Groups/" + groupId,
    { displayName: "admins", members: [] },
    headers,
  );
  expect((await session()).activeWorkspace.role).toBe("viewer");
  expect((await user.request("PUT", root + "/model-keys", model)).status).toBe(403);
});

it("lets the operator cancel recovery after checking an unknown apply outcome", async () => {
  const apply = vi.fn(async () => {
    throw Error("Reply lost");
  });
  const { c, connect, member, submit } = await setup({
    executor: { ...simulatedExecutor(), apply, reconcile: async () => undefined },
  });
  const reviewer = await member("operator-retry@example.test");
  await connect();
  const path = await submit("Cancel recovery");
  await approve(reviewer.client, path, await waitRun(c, path, "awaiting_approval"));
  await waitRun(c, path, "stalled");
  await c.json(
    "POST",
    path + "/actions",
    { kind: "cancel", reason: "Forge checked by operator" },
    202,
  );
  await waitRun(c, path, "canceled");
  expect(apply).toHaveBeenCalledTimes(1);
});

it("rejects an unavailable catalog placement before creating hosted storage", async () => {
  const { createHostedApp } = await import("../src/index.ts");
  const { catalogScope } = await import("../src/storage.ts");
  const { readdir } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "sf-placement-"));
  try {
    const registry = createPlacementRegistry();
    for (const [generation, cellId, status, reason] of [
      [1, "foreign", "active", "cell_mismatch"],
      [2, "home", "suspended", "cell_suspended"],
    ] as const) {
      registry.set({
        ...catalogScope,
        cellId,
        status,
        region: "west",
        allowedRegions: ["west"],
        generation,
        updatedAt: new Date().toISOString(),
      });
      await expect(
        createHostedApp({
          dataDir: join(root, "data"),
          placement: { checker: createPlacementGuard(registry), cellId: "home", region: "west" },
        }),
      ).rejects.toThrow(reason);
      expect(await readdir(root)).toEqual([]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("delivers a custom notification to an active reviewer without any registered device", async () => {
  const deliver = vi.fn(async () => ({ ok: true as const }));
  const { f, c, member, connect, submit } = await setup({
    mobilePush: { notifier: { channel: "mobile_push", guarantee: "at_least_once", deliver } },
  });
  const reviewer = await member("custom@example.test");
  await connect();
  const path = await submit("Custom notifier");
  await waitRun(c, path, "awaiting_approval");
  await f.stop();
  expect(deliver.mock.calls).toContainEqual([
    expect.objectContaining({ userId: reviewer.userId }),
    undefined,
  ]);
});

it("rechecks a live placement if the cell suspends after asynchronous verification", async () => {
  const { hostedSinks } = await import("../src/placement.ts");
  const registry = createPlacementRegistry(),
    scope = { tenantId: "tenant", teamId: "team" };
  registry.set({
    ...scope,
    cellId: "home",
    status: "active",
    region: "west",
    allowedRegions: ["west"],
    generation: 1,
    updatedAt: new Date().toISOString(),
  });
  const guard = createPlacementGuard(registry);
  const sinks = hostedSinks({
    cellId: "home",
    region: "west",
    checker: {
      ...guard,
      lookup: registry.lookup,
      async verify(input) {
        const decision = await guard.verify(input);
        registry.suspendCell("home");
        return decision;
      },
    },
  });
  const send = vi.fn(async () => {});
  await expect(sinks.call(scope, { sink: "database" }, send)).rejects.toThrow("cell_suspended");
  expect(send).not.toHaveBeenCalled();
});
