import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { KmsProvider } from "@agentrail/blobs";
import {
  API_ROUTES,
  HOSTED_MOBILE_ROUTES,
  MOBILE_WORKSPACE_HEADER,
  type MobileLiveActivityRegistrationRequest,
  parseMobileLoginRequest,
} from "@agentrail/contracts";
import { CSP, HSTS_HEADER, SECURITY_HEADERS, serveStatic, statusRoutes } from "@agentrail/server";
import { readBytes } from "@agentrail/server/body";
import { type StoreTransaction, StoreUnavailable } from "@agentrail/store";
import { Hono } from "hono";
import {
  acceptInvitation,
  auth,
  createWorkspace,
  findInvitation,
  type Identity,
  identify,
  members,
  removeAccount,
  separateInvitations,
} from "./accounts.ts";
import { credentials, type Verifier, vaultFor } from "./credentials.ts";
import { type DemoOptions, seedAppReviewDemo } from "./demo-seed.ts";
import type { ReviewChange } from "./events.ts";
import {
  type HostedExecutor as BaseExecutor,
  executorMode,
  type Mode,
  type PoolDriver,
  simulatedExecutor,
  type Task,
} from "./executor.ts";
import { authenticateDelivery } from "./ingress.ts";
import { executionSlots, type HostedLimits, hostedLimits, workItemThrottle } from "./limits.ts";
import { endLiveActivities, watchActivities } from "./live-activities.ts";
import { sessionStream } from "./live-session.ts";
import {
  bearerAllowed,
  createMobileLoginThrottle,
  credentialExchange,
  issueWidgetToken,
  mobileAuth,
  mobileIdentity,
  verifyMobileLoginPassword,
  widgetPrefix,
} from "./mobile-auth.ts";
import { actionContext, authorizeWrite } from "./mobile-scope.ts";
import {
  callbackPath,
  completeMobileSsoTransaction,
  exchangeMobileSso,
  launchMobileSso,
  launchPath,
  type MobileSsoOptions,
  mobileSsoCookie,
  pendingMobileSso,
  readMobileSsoCookie,
  startMobileSso,
} from "./mobile-sso.ts";
import {
  body,
  type Catalog,
  fail,
  HttpError,
  now,
  publicUser,
  summary,
  type Workspace,
} from "./model.ts";
import {
  type HostedCoordinationOptions,
  handleWorkspaceCoordination,
} from "./phase5-coordination.ts";
import {
  type HostedGovernanceOptions,
  handleGovernanceExternal,
  handleWorkspaceGovernance,
  isGovernanceExternalRoute,
} from "./phase5-governance.ts";
import { type HostedPlacement, hostedSinks } from "./placement.ts";
import { hostedPush, importLegacyPushDevices, type MobilePushOptions } from "./push.ts";
import { captureError, nameRequest, reportError } from "./report.ts";
import {
  approveRunnerDevice,
  enrollRunner,
  failureThrottle,
  logoutRunner,
  pollRunnerDevice,
  previewRunnerDevice,
  runnerPublicRoute,
  startRunnerDevice,
} from "./runner-enrollment.ts";
import { identifyRunner, manageRunners, updateCapabilities } from "./runners.ts";
import { runtime } from "./runtime.ts";
import { catalogScimStore, type HostedScimOptions, hostedDirectory } from "./scim.ts";
import {
  bearerCredential,
  clientIp,
  security,
  sessionName,
  type TransportPeer,
  workspaceName,
} from "./security.ts";
import { parseDsn } from "./sentry.ts";
import { listSessions, revokePresented, revokeSession } from "./sessions.ts";
import { catalogScope, kmsProvider, openStorage } from "./storage.ts";
import { type MobileLinks, wellKnown } from "./well-known.ts";
import { widgetSnapshot } from "./widget.ts";

export { ApplyRefused, type PoolDriver } from "./executor.ts";
export type { HostedLimits } from "./limits.ts";
export * from "./owner-authority.ts";
export type {
  HostedChangeGroups,
  HostedCoordinationOptions,
  HostedCoordinationScope,
  HostedWorkspaceCoordination,
} from "./phase5-coordination.ts";
export {
  createHostedJiraAdapter,
  createHostedTeamsCallbacks,
  type HostedGovernanceOptions,
} from "./phase5-governance.ts";
export { type HostedDirectory, type HostedScimOptions, hostedDirectory } from "./scim.ts";
export interface HostedExecutor extends BaseExecutor {
  prepare(task: Task, signal?: AbortSignal): Promise<ReviewChange>;
}
export interface HostedOptions {
  posthogProjectToken?: string | undefined;
  posthogRegion?: string | undefined;
  /** Error reporting from the browser. Off without a DSN. */
  webSentry?: { dsn: string | undefined; environment: string; release?: string | undefined };
  placement?: HostedPlacement;
  dataDir?: string;
  webDir?: string;
  mobileLinks?: MobileLinks;
  mobileSso?: MobileSsoOptions;
  scim?: HostedScimOptions;
  mobilePush?: MobilePushOptions;
  governance?: HostedGovernanceOptions;
  coordination?: HostedCoordinationOptions;
  delayMs?: number;
  limits?: Partial<HostedLimits>;
  executorMode?: Mode;
  executor?: HostedExecutor;
  poolDriver?: PoolDriver;
  kms?: KmsProvider;
  verifyCredential?: Verifier;
}
export async function createHostedApp(options: HostedOptions = {}) {
  // Regional cells must not export recordings to an unapproved destination.
  const projectToken = !options.placement && options.posthogProjectToken?.trim();
  const region = options.posthogRegion ?? "us";
  if (
    projectToken &&
    (!/^phc_[a-zA-Z0-9_-]+$/.test(projectToken) || (region !== "us" && region !== "eu"))
  )
    throw Error("Expected a public PostHog project token and region us or eu");
  const replay = projectToken
    ? { token: projectToken, host: `https://${region}.i.posthog.com` }
    : undefined;
  const webSentry = options.placement
    ? undefined
    : parseDsn("HOSTED_SENTRY_WEB_DSN", options.webSentry?.dsn);
  // The browser may connect only to the services this deployment turned on.
  const connect = [
    ...(replay ? [replay.host, `https://${region}-assets.i.posthog.com`] : []),
    ...(webSentry ? [webSentry.origin] : []),
  ];
  const version = "0.2.0",
    dir = resolve(options.dataDir ?? process.env.HOSTED_DATA_DIR ?? ".factory-local/hosted"),
    webDir =
      options.webDir ??
      process.env.HOSTED_WEB_DIR ??
      fileURLToPath(new URL("../../web/dist/", import.meta.url));
  const guard = security(),
    mode = options.executorMode ?? executorMode();
  if (
    (mode === "e2b" && !process.env.E2B_API_KEY) ||
    (mode === "vercel" &&
      !(process.env.VERCEL_TOKEN && process.env.VERCEL_PROJECT_ID && process.env.VERCEL_TEAM_ID))
  )
    throw Error("Missing credentials for hosted executor");
  const delay = options.delayMs ?? Number(process.env.HOSTED_SIMULATION_DELAY_MS ?? 400);
  if (!Number.isFinite(delay) || delay < 0) throw Error("Invalid run delay");

  const limits = hostedLimits(options.limits);
  const slots = executionSlots(limits.executing);
  const newWork = workItemThrottle(limits.workItems);
  const loginThrottle = createMobileLoginThrottle();
  const deleteThrottle = createMobileLoginThrottle();
  const ssoThrottle = createMobileLoginThrottle();
  const runnerLoginThrottle = createMobileLoginThrottle();
  const enrollFailures = failureThrottle();
  const pollFailures = failureThrottle(100);
  const approveFailures = failureThrottle();
  const pendingCleanup = new Set<Promise<void>>();
  const trackCleanup = (work: Promise<void>) => {
    const tracked = work
      .catch((err) => {
        console.error("Hosted background cleanup failed", err);
        captureError(err);
      })
      .finally(() => {
        pendingCleanup.delete(tracked);
      });
    pendingCleanup.add(tracked);
  };
  const sinks = hostedSinks(options.placement);
  if (!options.placement) mkdirSync(dir, { recursive: true, mode: 0o700 });
  let provider = options.kms ?? (options.placement ? undefined : kmsProvider(dir));
  const kms = sinks.kms(() => (provider ??= kmsProvider(dir)));
  const db = await sinks.call(catalogScope, { sink: "database" }, () => openStorage(dir));
  const storage = {
    ...db,
    blobs: (scope: import("@agentrail/store").TeamScope) => sinks.blobs(scope, db.blobs(scope)),
    catalog: sinks.store(catalogScope, db.catalog),
    open: async (scope: import("@agentrail/store").TeamScope) =>
      sinks.store(scope, await sinks.call(scope, { sink: "database" }, () => db.open(scope))),
    provision: (scope: import("@agentrail/store").TeamScope) =>
      sinks.call(scope, { sink: "database" }, () => db.provision(scope)),
  };
  const directory =
    options.scim && hostedDirectory(options.scim, catalogScimStore(storage.catalog, sinks));
  const sso: MobileSsoOptions = {
    ...(process.env.HOSTED_MOBILE_HTTPS_CALLBACK && {
      httpsCallback: process.env.HOSTED_MOBILE_HTTPS_CALLBACK,
    }),
    ...options.mobileSso,
  };
  if (!options.mobilePush?.tokens) await importLegacyPushDevices(dir, storage.catalog);
  const push = hostedPush(
    storage.catalog,
    options.mobilePush,
    (device) =>
      catalog(
        false,
        async (s) =>
          !!s.deviceFamilies?.some(
            (f) =>
              f.userId === device.userId &&
              (!directory || directory.eligible(f.userId, f.generation)) &&
              f.device.deviceSessionId === device.deviceSessionId &&
              f.until > Date.now(),
          ) &&
          s.workspaces.some(
            (w) =>
              w.id === device.workspaceId &&
              w.members.some(
                (m) =>
                  m.userId === device.userId &&
                  (directory?.role(w, m.userId, m.role) ?? m.role) !== "viewer",
              ),
          ),
      ),
    directory,
    options.placement
      ? async (payload, work) => {
          const w = await catalog(false, async (s) =>
            s.workspaces.find((w) => w.id === payload.workspaceId),
          );
          if (!w) fail(404, "Workspace unavailable");
          return sinks.call(w, { sink: "push_delivery", payload }, work);
        }
      : undefined,
  );
  async function catalog<T>(write: boolean, fn: (s: Catalog, tx: StoreTransaction) => Promise<T>) {
    return storage.catalog.transaction(async (tx) => {
      const raw = await tx.get("checkpoint", "hosted-catalog"),
        s: Catalog = raw ? JSON.parse(raw) : { users: [], workspaces: [] };
      await directory?.refresh(tx, s.users);
      // The account catalog is cell-scoped. Workspace mutations also carry the
      // affected tenant fence until the catalog write starts.
      const previous =
        write && options.placement
          ? new Map(s.workspaces.map((w) => [w.id, JSON.stringify(w)]))
          : undefined;
      separateInvitations(s);
      const result = await fn(s, tx);
      if (write) {
        const next = JSON.stringify(s);
        if (raw !== next) {
          let writer = tx;
          if (previous)
            for (const w of s.workspaces) {
              if (previous.get(w.id) !== JSON.stringify(w)) writer = sinks.transaction(w, writer);
            }
          await writer.put("checkpoint", "hosted-catalog", next);
        }
      }
      return result;
    });
  }
  const session = (s: Catalog, who: Identity) => {
    const workspaces = s.workspaces.flatMap((w) => {
      const m = w.members.find((m) => m.userId === who.user?.id);
      return m ? [summary(w, directory?.role(w, m.userId, m.role) ?? m.role)] : [];
    });
    return {
      hosted: true,
      version,
      executorMode: mode,
      storageMode: storage.mode,
      ...(who.user && replay && { replay }),
      ...(webSentry && {
        sentry: {
          dsn: webSentry.dsn,
          environment: options.webSentry?.environment,
          release: options.webSentry?.release,
        },
      }),
      user: who.user ? publicUser(who.user) : null,
      activeWorkspace: workspaces.find((w) => w.id === who.activeId) ?? null,
      workspaces,
      ssoProviders:
        sso.providers?.map(({ id, label, kind }) => ({
          id,
          label,
          kind,
          surface: "mobile" as const,
        })) ?? [],
    };
  };
  const runtimes = new Map<string, ReturnType<typeof runtime>>();
  function activeRuntime(w: Workspace) {
    let value = runtimes.get(w.id);
    if (!value) {
      const live = push.liveDriver;
      value = runtime(
        w,
        storage,
        () =>
          catalog(false, async (s) => {
            const current = s.workspaces.find((row) => row.id === w.id);
            if (!current) fail(404, "Workspace unavailable");
            return directory
              ? {
                  ...current,
                  members: current.members.map((m) => ({
                    ...m,
                    role: directory.role(current, m.userId, m.role),
                  })),
                }
              : current;
          }),
        w.appReviewDemo ? { ...options, executor: simulatedExecutor() } : options,
        w.appReviewDemo ? "simulated" : mode,
        delay,
        { slots, unfinishedRuns: limits.unfinishedRuns },
        version,
        push.notifier,
        directory,
        sinks,
        live && ((source) => watchActivities(w.id, source, catalog, live, directory)),
      );
      runtimes.set(w.id, value);
      value.catch(() => runtimes.delete(w.id));
    }
    return value;
  }
  const status = new Hono();
  statusRoutes(status, {
    readStatus: async () => ({
      region: process.env.RENDER_REGION ?? "local",
      observedAt: Date.now(),
      observations: [],
    }),
    authorizeOperator: async () => false,
    readOperator: async () => ({ queueDepths: {}, incidents: [] }),
  });
  async function route(req: Request, path: string, peer?: TransportPeer) {
    const authHeader = req.headers.get("authorization");
    const exchange = credentialExchange(req.method, path);
    const hostedCookie = /(?:^|[;,])\s*(?:__Host-)?sf_hosted_[^=;,\s]*\s*=/.test(
      req.headers.get("cookie") ?? "",
    );
    const widget = authHeader?.slice(7).startsWith(widgetPrefix);
    // External integrations and runners have separate credential formats.
    // Reject device credentials before even those routes or public health checks.
    if (hostedCookie && (exchange || widget || /^Bearer [a-z0-9_-]{43}$/i.test(authHeader ?? "")))
      fail(400, "Hosted cookies and mobile credentials cannot be combined");
    if (widget && !bearerAllowed(req.method, path, "widget"))
      fail(403, "Widget credentials may only read a snapshot");
    if (path === "/healthz" && req.method === "GET") {
      return Response.json({ ok: true, version, storageMode: storage.mode, executorMode: mode });
    }

    const hook =
      req.method === "POST"
        ? /^\/api\/hosted\/hooks\/([a-f0-9-]{36})\/([a-f0-9-]{36})$/.exec(path)
        : null;
    const protocol = /^\/api\/hosted\/runner\/(heartbeat|claim|progress|report)$/.exec(path)?.[1];
    // Called by the CLI, which sends no Origin header: the host check still applies.
    const enrollment = runnerPublicRoute(req.method, path);
    const hasAuth = req.headers.has("authorization");
    const scimRoute = directory && path.startsWith("/api/hosted/scim/v2/");
    const govExternal = Boolean(options.governance) && isGovernanceExternalRoute(req.method, path);
    const origin = guard.origin(
      req,
      Boolean(protocol) ||
        Boolean(enrollment) ||
        Boolean(scimRoute) ||
        govExternal ||
        hasAuth ||
        exchange ||
        Boolean(hook) ||
        path === "/api/v0/sso/saml/acs",
    );
    if (scimRoute) return directory.route(req, path);
    if (govExternal) {
      const handled = await handleGovernanceExternal(options.governance, req, path);
      if (handled) return handled;
    }
    if (protocol) {
      const auth = req.headers.get("authorization");
      await catalog(false, async (s) => identifyRunner(s, auth, directory));
      if (req.method !== "POST") fail(405, "Unsupported method");
      const b = await body(req, protocol === "report" ? 16 * 1024 * 1024 : 65536);
      const { w, runner } = await catalog(protocol !== "report", async (s) => {
        const identity = identifyRunner(s, auth, directory);
        if (protocol !== "report") {
          if (protocol === "heartbeat") updateCapabilities(identity.runner, b.capabilities);
          identity.runner.lastSeenAt = now();
        }
        return identity;
      });
      if (protocol === "heartbeat")
        return Response.json({
          ok: true,
          workspaceName: w.name,
          repos: w.repos.map((r) => r.fullName),
          claimByRepo: true,
        });
      const rt = await activeRuntime(w);
      if (protocol === "claim") {
        const repos = b.repos;
        if (
          repos !== undefined &&
          (!Array.isArray(repos) ||
            !repos.every(
              (repo) =>
                typeof repo === "string" &&
                repo.length <= 256 &&
                /^[a-z\d_-][a-z\d._-]*\/[a-z\d_-][a-z\d._-]*$/i.test(repo),
            ))
        )
          fail(400, "Invalid runner repositories");
        return Response.json({ job: await rt.claim(w, runner.id, b.agent, repos) });
      }
      if (protocol === "progress") await rt.progress(w, runner.id, b);
      else await rt.report(w, runner.id, b);
      return Response.json({ ok: true });
    }
    if (enrollment) {
      if (enrollment === "logout") {
        const auth = req.headers.get("authorization");
        return catalog(true, async (s) => logoutRunner(s, auth, directory));
      }
      const ip = clientIp(req, peer);
      const tooMany = () => Response.json({ error: "Too many attempts" }, { status: 429 });
      if (enrollment === "device/start") {
        if (runnerLoginThrottle.checkAndCountIp(ip)) return tooMany();
        const b = await body(req, 4096);
        return catalog(true, async (s) => startRunnerDevice(s, b, origin));
      }
      const failures = enrollment === "enroll" ? enrollFailures : pollFailures;
      if (failures.blocked(ip)) return tooMany();
      const b = await body(req, 4096);
      const res = await catalog(true, async (s) =>
        enrollment === "enroll" ? enrollRunner(s, b, directory) : pollRunnerDevice(s, b, directory),
      );
      if (res.status === 401 || res.status === 404) failures.fail(ip);
      return res;
    }
    const bearer = bearerCredential(req, peer);
    if (bearer && hostedCookie)
      fail(400, "Hosted cookies and mobile credentials cannot be combined");
    if (bearer && !bearerAllowed(req.method, path))
      fail(403, "Route unavailable to device sessions");
    if (hook) {
      const bytes = await readBytes(req, 1024 * 1024);
      if (!bytes) fail(413, "Webhook too large");
      const { workspace, forge, deliveryId } = await catalog(false, async (s, tx) => {
        const workspace = s.workspaces.find((w) => w.id === hook[1]),
          repo = workspace?.repos.find((r) => r.id === hook[2]);
        if (!workspace || !repo) fail(404, "Unknown webhook");
        return {
          workspace,
          forge: repo.forge,
          deliveryId: await authenticateDelivery(
            req.headers,
            bytes,
            repo,
            vaultFor(workspace, kms, sinks.transaction(workspace, tx)),
          ),
        };
      });
      await (await activeRuntime(workspace)).receipt(forge, deliveryId);
      return Response.json({ ok: true }, { status: 202 });
    }
    if (path === "/status" && req.method === "GET") return status.fetch(req);
    if (!path.startsWith("/api/")) {
      if (!["GET", "HEAD"].includes(req.method)) fail(405, "Unsupported method");
      const association = wellKnown(path, options.mobileLinks);
      if (association) return req.method === "HEAD" ? new Response(null, association) : association;
      const file = await serveStatic(webDir, path);
      if (connect.length && file.headers["content-type"]?.startsWith("text/html")) {
        file.headers["content-security-policy"] = CSP.replace(
          "connect-src 'self'",
          `connect-src 'self' ${connect.join(" ")}`,
        );
      }
      return new Response(req.method === "HEAD" ? null : (file.body as Uint8Array<ArrayBuffer>), {
        status: file.status,
        headers: file.headers,
      });
    }
    const prefixed = guard.read(req, sessionName, true);
    const bare = guard.read(req, sessionName);
    const presented = [...new Set([prefixed, bare].filter((v): v is string => !!v))];
    // The bare copy of a host-marked nonce supports old servers during rollback.
    // On this version only a signed prefixed cookie may authenticate that nonce.
    const candidates = presented.filter((v) => v === prefixed || !v.startsWith("host-"));
    // Every version writes the bare workspace selection, including when clearing it, so the bare
    // value is the one a rolling deployment keeps current and it decides. The prefixed copy this
    // version also emits is the fallback, so a browser that holds only that one keeps its
    // selection. Membership is re-checked against the identified user either way, so a planted
    // selection can only name a workspace that user already belongs to.
    const selected = guard.read(req, workspaceName) ?? guard.read(req, workspaceName, true);
    const workspaceHeader = req.headers.get(MOBILE_WORKSPACE_HEADER);
    const who = (s: Catalog, tx: StoreTransaction) =>
      bearer
        ? mobileIdentity(s, bearer, workspaceHeader, directory)
        : identify(s, tx, candidates, selected, directory);
    if (path === launchPath && req.method === "GET") {
      const url = new URL(req.url);
      const transactionId = url.searchParams.get("transactionId");
      const launchToken = url.searchParams.get("token");
      if (!transactionId || !launchToken) fail(401, "Invalid SSO transaction");
      return storage.catalog.transaction((tx) =>
        launchMobileSso(tx, transactionId, launchToken, origin, sso),
      );
    }
    if (path === callbackPath && req.method === "GET") {
      const transactionId = new URL(req.url).searchParams.get("transactionId");
      if (!transactionId) fail(401, "Provider authentication required");
      const binding = readMobileSsoCookie(req, origin);
      if (!binding) fail(401, "Invalid SSO transaction");
      const pending = await storage.catalog.transaction((tx) =>
        pendingMobileSso(tx, transactionId, binding),
      );
      const denyRedirect = () => {
        const redirect = new URL(pending.input.redirectUri);
        redirect.searchParams.set("error", "access_denied");
        redirect.searchParams.set("state", pending.input.state);
        return new Response(null, {
          status: 302,
          headers: {
            location: redirect.href,
            "referrer-policy": "no-referrer",
            "cache-control": "no-store",
            "set-cookie": mobileSsoCookie("", origin),
          },
        });
      };
      const provider = sso.providers?.find((p) => p.id === pending.input.providerId);
      if (!provider) return denyRedirect();
      const userId = await provider.authenticate(req, transactionId);
      if (!userId) return denyRedirect();
      return catalog(true, (s, tx) =>
        completeMobileSsoTransaction(
          tx,
          s,
          transactionId,
          userId,
          provider.id,
          directory,
          binding,
          origin,
        ),
      );
    }
    if (path.startsWith("/api/hosted/mobile/")) {
      if (!exchange && !bearer) fail(401, "Device session required");
      const pushRoute =
        path === HOSTED_MOBILE_ROUTES.pushDevices ||
        path.startsWith(`${HOSTED_MOBILE_ROUTES.pushDevices}/`);
      if (path === HOSTED_MOBILE_ROUTES.widgetSnapshot && bearer) {
        const { w, user } = await catalog(false, async (s) => {
          const { user, activeId } = mobileIdentity(s, bearer, workspaceHeader, directory);
          if (!user) fail(401, "Invalid device session");
          const w = s.workspaces.find((w) => w.id === activeId);
          if (!w) fail(403, "Workspace membership required");
          return { w, user };
        });
        const rt = await activeRuntime(w);
        await rt.governance.sync();
        const redacted = new URL(req.url).searchParams
          .getAll("redacted")
          .some((v) => v === "1" || v === "true");
        return widgetSnapshot(
          w,
          async (path) => rt.forward(new Request(new URL(path, req.url).href), user, "mobile_push"),
          redacted,
        );
      }
      const deleted: Workspace[] = [];
      const droppedActivities: MobileLiveActivityRegistrationRequest[] = [];
      let follow: Workspace | undefined;
      const input =
        exchange ||
        (pushRoute && req.method === "POST") ||
        path === HOSTED_MOBILE_ROUTES.liveActivities ||
        path === HOSTED_MOBILE_ROUTES.accountDelete
          ? await body(req)
          : undefined;
      let verifiedLogin: ReturnType<typeof verifyMobileLoginPassword>;
      if (path === HOSTED_MOBILE_ROUTES.login && req.method === "POST") {
        const parsedLogin = parseMobileLoginRequest(input);
        if (!parsedLogin) fail(400, "Invalid login request");
        if (loginThrottle.checkAndCount(parsedLogin.email, clientIp(req, peer))) {
          return Response.json({ error: "Too many login attempts" }, { status: 429 });
        }
        const users = await catalog(false, async (s) => s.users);
        verifiedLogin = verifyMobileLoginPassword(parsedLogin, users);
        if (!verifiedLogin) return Response.json({ error: "Invalid credentials" }, { status: 401 });
      }
      const result = await catalog(req.method !== "GET", async (s, tx) => {
        const identity = bearer ? mobileIdentity(s, bearer, workspaceHeader, directory) : undefined;
        if (bearer && !identity?.user) fail(401, "Invalid device session");
        if (identity?.family) {
          if (path === HOSTED_MOBILE_ROUTES.widgetToken) {
            if (!identity.activeId) fail(403, "Workspace membership required");
            return issueWidgetToken(identity.family, identity.activeId);
          }
          if (
            path === HOSTED_MOBILE_ROUTES.liveActivities ||
            path.startsWith(HOSTED_MOBILE_ROUTES.liveActivities + "/")
          ) {
            if (path === HOSTED_MOBILE_ROUTES.liveActivities && push.liveDriver)
              follow = s.workspaces.find((w) => w.id === identity.activeId);
            return push.activity(path, input, identity.family, identity.activeId, workspaceHeader);
          }
        }
        let handleSso: (() => Promise<Response>) | undefined;
        if (exchange && path === HOSTED_MOBILE_ROUTES.ssoStart)
          handleSso = async () => {
            if (ssoThrottle.checkAndCountIp(clientIp(req, peer))) {
              return Response.json({ error: "Too many SSO attempts" }, { status: 429 });
            }
            return startMobileSso(tx, input, origin, sso);
          };
        if (exchange && path === HOSTED_MOBILE_ROUTES.ssoExchange)
          handleSso = () => exchangeMobileSso(tx, s, input, directory);
        return push.withTokens(tx, async (tokens) => {
          if (pushRoute) {
            if (!identity?.family) fail(401, "Device session required");
            if (!identity.activeId) fail(403, "Workspace membership required");
            return push.device(tokens, req.method, path, input, identity.family, identity.activeId);
          }
          return mobileAuth(
            s,
            tx,
            req,
            path,
            input,
            clientIp(req, peer),
            tokens,
            path === HOSTED_MOBILE_ROUTES.accountDelete ? deleteThrottle : loginThrottle,
            identity?.family,
            verifiedLogin,
            handleSso,
            directory,
            (user) =>
              removeAccount(s, tx, user, async (w) => {
                const scoped = sinks.transaction(w, tx);
                const vault = vaultFor(w, kms, scoped);
                for (const key of w.keys)
                  await vault.deleteSecret("provider-account", `model_key/${key.id}`);
                for (const repo of w.repos)
                  for (const prefix of ["webhook_secret/", "forge_token/"])
                    await vault.deleteSecret("integration", prefix + repo.id);
                await scoped.put("checkpoint", `workspace-deleted/${w.id}`, "1");
                deleted.push(w);
              }),
            (rows) => droppedActivities.push(...rows),
          );
        });
      });
      if (droppedActivities.length > 0 && push.liveDriver) {
        trackCleanup(endLiveActivities(droppedActivities, push.liveDriver));
      }
      if (follow) (await activeRuntime(follow)).activities?.wake();
      for (const w of deleted) {
        const rt = runtimes.get(w.id);
        runtimes.delete(w.id);
        trackCleanup(
          (async () => {
            if (rt) await (await rt).close();
            if (storage.mode === "sqlite") {
              await rm(storage.path(w), { recursive: true, force: true });
            }
          })(),
        );
      }
      return result;
    }
    if (path.startsWith("/api/v0/")) {
      const { user, w, role, viewed } = await catalog(false, async (s, tx) => {
        const identity = await who(s, tx);
        const { user, activeId } = identity;
        const viewed =
          "family" in identity
            ? identity.family?.viewed?.filter((v) => v.workspaceId === activeId).map((v) => v.hash)
            : undefined;
        if (!user) fail(401, "Sign in first");
        const w = s.workspaces.find((v) => v.id === activeId),
          role = w?.members.find((m) => m.userId === user.id)?.role;
        return {
          user,
          w,
          viewed,
          role: role && w && directory ? directory.role(w, user.id, role) : role,
        };
      });
      if (bearer && workspaceHeader && !role) fail(403, "Workspace membership required");
      if (!w || !role)
        return Response.json(
          { code: "no_workspace", error: "Create or select a workspace first" },
          { status: 409 },
        );
      // A browser shares the selection cookie across tabs. The tab's workspace is a
      // precondition only, never authority to select one. EventSource cannot set headers.
      if (
        !bearer &&
        ((workspaceHeader !== null && workspaceHeader !== w.id) ||
          new URL(req.url).searchParams.getAll("expectedWorkspace").some((id) => id !== w.id))
      )
        return Response.json(
          {
            ok: false,
            code: "workspace_changed",
            error: "The active workspace changed. Switch back in the other tab before retrying.",
          },
          { status: 409 },
        );
      const write = ["GET", "HEAD"].includes(req.method)
        ? undefined
        : await authorizeWrite(req, path, role, !!bearer);
      if (path === API_ROUTES.workItems && write) {
        const seconds = newWork(user.id, w.id);
        if (seconds)
          return Response.json(
            {
              ok: false,
              code: "rate_limited",
              error: `Too many new work items. Try again in ${seconds} seconds.`,
            },
            { status: 429, headers: { "retry-after": String(seconds) } },
          );
      }
      const rt = await activeRuntime(w);
      const response = await actionContext.run(
        { viewed, ...(write?.feedback && { feedback: write.feedback }) },
        () => rt.forward(write?.req ?? req, user, bearer ? "mobile_push" : "web"),
      );
      if (
        bearer &&
        req.method === "GET" &&
        response.status === 200 &&
        path.startsWith("/api/v0/blobs/")
      ) {
        const hash = decodeURIComponent(path.slice("/api/v0/blobs/".length));
        await catalog(true, async (s) => {
          const { family, activeId } = mobileIdentity(s, bearer, workspaceHeader, directory);
          if (!family || activeId !== w.id) fail(401, "Device session expired");
          family.viewed = [...(family.viewed ?? []).slice(-31), { workspaceId: w.id, hash }];
        });
      }
      if (response.headers.get("content-type")?.startsWith("text/event-stream")) {
        return sessionStream(
          response,
          () => catalog(false, async (s, tx) => (await who(s, tx)).activeId === w.id),
          directory && ((close) => directory.onRevoked(user.id, close)),
        );
      }
      return response;
    }
    if (!path.startsWith("/api/hosted/")) fail(404, "Unknown API route");
    const p = path.slice("/api/hosted/".length).split("/"),
      method = req.method;
    const b = ["POST", "PUT", "PATCH"].includes(method) ? await body(req) : {};
    const cookies: string[] = [],
      cookie = (name: string, v: string) => cookies.push(...guard.cookie(name, v, origin));
    if (p[0] === "workspaces" && p[2] === "governance") {
      const { w, u, role } = await catalog(false, async (s, tx) => {
        const { user: u } = await who(s, tx);
        if (!u) fail(401, "Sign in first");
        const w = s.workspaces.find((row) => row.id === p[1]);
        const member = w?.members.find((row) => row.userId === u.id);
        if (!w || !member) fail(404, "Workspace unavailable");
        return { w, u, role: directory?.role(w, u.id, member.role) ?? member.role };
      });
      if (!options.governance) fail(404, "Governance disabled");
      return sinks.call(w, { sink: "database" }, async () =>
        handleWorkspaceGovernance(
          options.governance,
          w,
          u.id,
          role,
          p.slice(3),
          method,
          b,
          directory,
          req.signal,
          (await activeRuntime(w)).governance,
          storage.catalog,
          async () => {
            const rows = await catalog(false, async (s) => s.workspaces);
            return Promise.all(rows.map(async (row) => (await activeRuntime(row)).governance));
          },
        ),
      );
    }
    if (p[0] === "workspaces" && p[2] === "coordination") {
      const { w, u, role } = await catalog(false, async (s, tx) => {
        const { user: u } = await who(s, tx);
        if (!u) fail(401, "Sign in first");
        const w = s.workspaces.find((row) => row.id === p[1]);
        const member = w?.members.find((row) => row.userId === u.id);
        if (!w || !member) fail(404, "Workspace unavailable");
        return { w, u, role: directory?.role(w, u.id, member.role) ?? member.role };
      });
      if (!options.coordination) fail(404, "Coordination disabled");
      return sinks.call(w, { sink: "database" }, async () =>
        handleWorkspaceCoordination(
          options.coordination,
          w,
          u.id,
          role,
          p.slice(3),
          method,
          b,
          directory,
          (await activeRuntime(w)).governance.worker.store,
        ),
      );
    }
    let addedReviewer: string | undefined;
    const response = await catalog(method !== "GET", async (s, tx) => {
      const whoAmI = await who(s, tx);
      if (bearer && !whoAmI.user) fail(401, "Invalid device session");
      if (path === "/api/hosted/session" && method === "GET")
        return Response.json(session(s, whoAmI));
      if (p[0] === "auth" && p.length === 2 && method === "POST")
        return auth(
          p[1]!,
          b,
          s,
          tx,
          presented,
          cookie,
          session,
          directory,
          loginThrottle,
          clientIp(req, peer),
          req.headers.get("user-agent") ?? undefined,
          guard.secureCookie(origin),
        );
      const u = whoAmI.user;
      if (!u) fail(401, "Sign in first");
      if (p[0] === "sessions") {
        const active = "sessionKey" in whoAmI ? whoAmI.sessionKey : undefined;
        if (p.length === 1 && method === "GET") {
          const list = await listSessions(tx, u.id, Date.now(), directory);
          return Response.json({
            sessions: list.map((v) => ({
              id: v.id,
              createdAt: v.createdAt,
              lastSeenAt: v.lastSeenAt,
              userAgent: v.userAgent,
              ip: v.ip,
              current: active !== undefined && v.recordKey === active,
            })),
          });
        }
        if (p.length === 2 && method === "DELETE") {
          const result = await revokeSession(tx, u.id, p[1]!, {
            activeRecordKey: active,
            directory,
          });
          if (!result.found) fail(404, "Unknown session");
          if (result.wasActive) {
            // Revoking the session the caller is signed in on also clears their cookie. A browser
            // served by a mixed-version deployment can carry a second live nonce under the other
            // cookie name, so revoke every presented credential this account owns rather than
            // dropping a still-usable one from the browser alone.
            await revokePresented(tx, u.id, presented);
            cookie(sessionName, "");
            cookie(workspaceName, "");
          }
          return new Response(null, { status: 204 });
        }
        fail(405, "Unsupported method");
      }
      if (path === "/api/hosted/invitations/accept" && method === "POST") {
        const { w, invitation } = findInvitation(s, u, b);
        return sinks.call(w, { sink: "database" }, async () => {
          acceptInvitation(w, u, invitation);
          if (invitation.role !== "viewer") addedReviewer = w.id;
          cookie(workspaceName, w.id);
          const role = directory?.role(w, u.id, invitation.role) ?? invitation.role;
          return Response.json({ workspace: summary(w, role) });
        });
      }
      if (p[0] !== "workspaces") fail(404, "Unknown route");
      if (p.length === 1) {
        if (method === "POST") return createWorkspace(s, u, b, cookie, storage.provision);
        if (method === "GET")
          return Response.json({
            workspaces: session(s, whoAmI).workspaces,
            activeWorkspaceId: whoAmI.activeId ?? null,
          });
      }
      const w = s.workspaces.find((v) => v.id === p[1]),
        member = w?.members.find((m) => m.userId === u.id);
      if (!w || !member) fail(404, "Workspace unavailable");
      return sinks.call(w, { sink: "database" }, async () => {
        const role = directory?.role(w, u.id, member.role) ?? member.role;
        if (p.length === 3 && p[2] === "select" && method === "POST") {
          cookie(workspaceName, w.id);
          return Response.json({ workspace: summary(w, role) });
        }
        if (p.length === 3 && p[2] === "members")
          return members(
            s,
            w,
            b,
            method,
            origin,
            ["owner", "admin"].includes(role),
            role === "owner",
          );
        if (p[2] === "runners" && p[3] === "device" && p[4] === "preview" && p.length === 5) {
          if (method !== "GET") fail(405, "Unsupported method");
          return previewRunnerDevice(s, role, new URL(req.url).searchParams.get("userCode"));
        }
        if (p[2] === "runners" && p[3] === "device" && p[4] === "approve" && p.length === 5) {
          if (method !== "POST") fail(405, "Unsupported method");
          if (!["owner", "admin", "maintainer"].includes(role)) fail(403, "Role required");
          const ipKey = `ip/${clientIp(req, peer)}`;
          const userKey = `user/${u.id}`;
          if (approveFailures.blocked(ipKey) || approveFailures.blocked(userKey))
            fail(429, "Too many attempts");
          try {
            return approveRunnerDevice(s, w, role, b, u.id, directory);
          } catch (err) {
            if (err instanceof HttpError && (err.status === 400 || err.status === 404)) {
              approveFailures.fail(ipKey);
              approveFailures.fail(userKey);
            }
            throw err;
          }
        }
        if (p[2] === "runners")
          return manageRunners(w, role, p.slice(3), method, b, origin, u.id, directory);
        return credentials(
          w,
          role,
          sinks.transaction(w, tx),
          kms,
          p.slice(2),
          method,
          b,
          origin,
          options.verifyCredential,
        );
      });
    });
    // Never start a workspace transaction while holding the account catalog lock.
    // A cold runtime performs the same recovery on startup.
    if (addedReviewer) {
      const rt = await runtimes.get(addedReviewer);
      if (rt) await rt.governance.worker.reassignUnstaffedReviews();
    }
    for (const cookie of cookies) response.headers.append("set-cookie", cookie);
    return response;
  }
  const seedDemo = (options: DemoOptions) => seedAppReviewDemo({ catalog, storage }, options);
  if (process.env.HOSTED_SEED_DEMO_WORKSPACE === "1") {
    try {
      await seedDemo({
        reviewerEmail: process.env.HOSTED_DEMO_REVIEWER_EMAIL ?? "",
        reviewerPassword: process.env.HOSTED_DEMO_REVIEWER_PASSWORD ?? "",
      });
    } catch (err) {
      await storage.catalog.close();
      await storage.close();
      throw err;
    }
  }
  return {
    directory,
    async governanceWorkspace(scope: Pick<Workspace, "tenantId" | "teamId">) {
      const w = await catalog(false, async (s) =>
        s.workspaces.find((row) => row.tenantId === scope.tenantId && row.teamId === scope.teamId),
      );
      if (!w) fail(404, "Unknown governance workspace");
      return (await activeRuntime(w)).governance;
    },
    seedAppReviewDemo: seedDemo,
    completeMobileSsoTransaction(transactionId: string, authenticatedUserId: string) {
      return catalog(true, (s, tx) =>
        completeMobileSsoTransaction(
          tx,
          s,
          transactionId,
          authenticatedUserId,
          undefined,
          directory,
        ),
      );
    },
    async fetch(req: Request, peer?: TransportPeer) {
      const path = new URL(req.url).pathname;
      let res: Response;
      nameRequest(req.method, path);
      try {
        res = await route(req, path, peer);
      } catch (err) {
        if (!(err instanceof HttpError) || err.status >= 500)
          reportError("Hosted request failed", err);
        res =
          err instanceof StoreUnavailable
            ? Response.json(
                { error: "The service is busy. Try again shortly." },
                { status: 503, headers: { "retry-after": "5" } },
              )
            : Response.json(
                { error: err instanceof HttpError ? err.message : "Internal error" },
                { status: err instanceof HttpError ? err.status : 500 },
              );
      }
      for (const [k, v] of Object.entries(SECURITY_HEADERS))
        if (!res.headers.has(k)) res.headers.set(k, v);
      if (guard.isHttps(req) && !res.headers.has("strict-transport-security"))
        res.headers.set("strict-transport-security", HSTS_HEADER);
      if (path.startsWith("/api/")) res.headers.set("cache-control", "no-store");
      return res;
    },
    async close() {
      await Promise.all([...runtimes.values()].map(async (r) => (await r).close()));
      await Promise.allSettled([...pendingCleanup]);
      await storage.catalog.close();
      await storage.close();
    },
  };
}
