import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  API_ROUTES,
  type AwayModePolicy,
  isPlainClosedRecord,
  isRunId,
  type Principal,
  parsePatchSelectionRequest,
  type SourceResolveResponse,
} from "@agentrail/contracts";
import { canonical, sha256Hex } from "@agentrail/workflow";
import type { Context, Hono } from "hono";
import type {
  AppOptions,
  jsonBody as bodyFn,
  error as errorFn,
  isTimestamp as timestampFn,
} from "./app.ts";
import { createSteward, parseStewardAction, type StewardHost } from "./ci-steward.ts";
import { currentChange, type PatchHost, readPatchDiff, selectPatch } from "./patch-selection.ts";
import { actionRefusal, denied, type ServerEnv } from "./team.ts";
import { workspaceState } from "./workspace-state.ts";

export interface WorkspaceOptions {
  /** Private coordinator data directory. Give each hosted tenant a different root. */
  stateDir?: string;
  patch?: PatchHost;
  steward?: StewardHost;
  now?: () => number;
}

const repoName = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(v) &&
  !v.endsWith("/..") &&
  !v.endsWith("/.");
const channels = new Set(["web", "github_review", "slack", "teams", "mobile_push"]);
const tiers = new Set(["low", "medium", "high"]);
function policy(value: unknown, isTimestamp: typeof timestampFn): value is AwayModePolicy {
  if (
    !isPlainClosedRecord(value, [
      "version",
      "repo",
      "until",
      "enabled",
      "rules",
      "summary",
      "notifyChannels",
      "allowAutoProceedTiers",
      "holdProtectedPaths",
    ])
  )
    return false;
  return (
    typeof value.version === "string" &&
    repoName(value.repo) &&
    typeof value.enabled === "boolean" &&
    typeof value.holdProtectedPaths === "boolean" &&
    (value.until === null || (typeof value.until === "string" && isTimestamp(value.until))) &&
    Array.isArray(value.notifyChannels) &&
    value.notifyChannels.every((v) => channels.has(v)) &&
    Array.isArray(value.allowAutoProceedTiers) &&
    value.allowAutoProceedTiers.every((v) => tiers.has(v)) &&
    Array.isArray(value.summary) &&
    Array.isArray(value.rules) &&
    value.rules.every(
      (r) =>
        isPlainClosedRecord(r, ["label", "recipient", "effect", "locked"]) &&
        typeof r.label === "string" &&
        r.label.trim() &&
        typeof r.locked === "boolean" &&
        (r.effect === "hold" || r.effect === "notify" || r.effect === "delegate") &&
        (r.recipient === null || typeof r.recipient === "string"),
    )
  );
}

// Parse locally. No DNS, redirects, provider credentials, remote content, query strings, or slugs.
function sourceInfo(value: unknown): SourceResolveResponse["sources"][number] | undefined {
  if (
    typeof value !== "string" ||
    !/^https:\/\/[a-z0-9.-]+\//i.test(value) ||
    /[\\\s\p{Cc}]/u.test(value)
  )
    return;
  const path = value.split(/[?#]/, 1)[0] ?? "";
  if (path.includes("%") || /\/\.{1,2}(?:\/|$)/.test(path)) return;
  let url: URL;
  try {
    url = new URL(path);
  } catch {
    return;
  }
  const { hostname, pathname, origin } = url;
  if (hostname === "github.com") {
    const m = /^\/([\w-]+\/[\w.-]+)\/(issues|pull)\/([1-9]\d*)\/?$/.exec(pathname);
    if (m && repoName(m[1]))
      return {
        service: "github",
        url: origin + pathname,
        title: `${m[1]} ${m[2] === "pull" ? "PR" : "issue"} #${m[3]}`,
        error: null,
      };
  }
  if (hostname === "linear.app") {
    const m = /^(\/[a-z0-9-]+\/issue\/([a-z][a-z0-9]*-[1-9]\d*))(?:\/[a-z0-9-]+)?\/?$/i.exec(
      pathname,
    );
    if (m)
      return { service: "linear", url: origin + m[1], title: `Linear issue ${m[2]}`, error: null };
  }
  if (/^(?:[a-z0-9][a-z0-9-]*\.)?sentry\.io$/.test(hostname)) {
    const m =
      /^\/(?:organizations\/[a-z0-9-]+\/)?issues\/([1-9]\d*)(?:\/events\/([a-f0-9]{32}))?\/?$/i.exec(
        pathname,
      );
    if (m)
      return {
        service: "sentry",
        url: origin + pathname,
        title: m[2] ? `Sentry event ${m[2]}` : `Sentry issue #${m[1]}`,
        error: null,
      };
  }
  return;
}

export function workspaceRoutes(
  app: Hono<ServerEnv>,
  options: AppOptions,
  {
    error,
    jsonBody,
    isTimestamp,
    replica,
    readRights,
  }: {
    error: typeof errorFn;
    jsonBody: typeof bodyFn;
    isTimestamp: typeof timestampFn;
    replica: boolean;
    readRights: (c: Context<ServerEnv>) => Promise<{ restricted: boolean } | null>;
  },
) {
  const { source, workspace, me } = options;
  const actor = (c: Context<ServerEnv>) => c.get("caller")?.actor ?? me;
  const root =
    workspace?.stateDir ??
    join(
      homedir(),
      ".factory-local",
      "workspace",
      sha256Hex(resolve(options.configStudio?.factoryDir ?? ".")),
    );
  // A hosted process serves multiple tenants from one cwd. Never use that as a tenant key.
  const missingTenantRoot = !!options.readRights && !workspace?.stateDir;
  const store = workspaceState(root);
  const steward = createSteward(
    replica || missingTenantRoot ? undefined : workspace?.steward,
    source,
    store,
    options.onError,
  );
  const now = workspace?.now ?? Date.now;
  const awayKey = (who: Principal, repo: string) =>
    JSON.stringify(["away", who.kind, who.id, repo.toLowerCase()]);
  function personal(who: Principal, repo: string): AwayModePolicy {
    const existing = store.read<AwayModePolicy>(awayKey(who, repo));
    if (!existing)
      return {
        repo,
        version: "0",
        enabled: false,
        until: null,
        rules: [],
        summary: [],
        notifyChannels: [],
        holdProtectedPaths: true,
        allowAutoProceedTiers: [],
      };
    if (existing.enabled && existing.until && Date.parse(existing.until) <= now())
      existing.enabled = false;
    return existing;
  }
  app.get(API_ROUTES.awayMode, async (c) => {
    if (missingTenantRoot || replica) return error(c, 404, "personal preferences unavailable");
    if (!(await readRights(c))) return denied(c, "unauthenticated");
    const repo = c.req.query("repo");
    if (!repoName(repo)) return error(c, 400, "invalid repo");
    return c.json(personal(actor(c), repo));
  });
  app.put(API_ROUTES.awayMode, async (c) => {
    if (missingTenantRoot) return error(c, 404, "personal preferences unavailable");
    if (replica) return denied(c, "read_only_replica");
    const body = await jsonBody(c);
    if (!body.ok) return body.response;
    const input = body.value;
    if (!policy(input, isTimestamp)) return error(c, 400, "invalid personal policy");
    if (!(await readRights(c))) return denied(c, "unauthenticated");
    const who = actor(c);
    const previous = personal(who, input.repo);
    if (input.version !== previous.version) return error(c, 409, "personal policy changed");
    // Locked conditions belong to the effective policy. A personal PUT cannot create,
    // remove or edit them, even if a modified client sends a different locked flag.
    if (
      canonical(previous.rules.filter((rule) => rule.locked)) !==
      canonical(input.rules.filter((rule) => rule.locked))
    )
      return error(c, 403, "locked policy rules cannot be changed");
    if (input.enabled && input.until && Date.parse(input.until) <= now())
      return error(c, 422, "expiry must be in the future");
    // Preferences never write team policy or approval grants. Activity counts are server-owned.
    const saved = { ...input, version: randomUUID(), summary: previous.summary };
    store.write(awayKey(who, input.repo), saved);
    return c.json(saved);
  });
  app.post(API_ROUTES.sourceResolve, async (c) => {
    const body = await jsonBody(c);
    if (!body.ok) return body.response;
    if (
      !isPlainClosedRecord(body.value, ["repo", "urls"]) ||
      !repoName(body.value.repo) ||
      !Array.isArray(body.value.urls) ||
      !body.value.urls.length
    )
      return error(c, 400, "repo and URLs required");
    const sources: SourceResolveResponse["sources"] = [];
    for (const url of body.value.urls) {
      const item = sourceInfo(url);
      // An unsupported host has no valid service discriminator. Reject the batch without
      // echoing any input URL. Per-source errors are for recognized provider lookups.
      if (!item) return error(c, 400, "unsupported source URL");
      sources.push(item);
    }
    return c.json({ sources } satisfies SourceResolveResponse);
  });

  async function accessible(c: Context<ServerEnv>, id: string, write: boolean) {
    if (write && replica) return denied(c, "read_only_replica");
    const run = isRunId(id) ? await source.getRun(id, actor(c)) : undefined;
    const rights = await readRights(c);
    if (!rights) return denied(c, "unauthenticated");
    const change = run && currentChange(run);
    if (
      !run ||
      !change ||
      (!rights.restricted &&
        (((await source.restrictedRun?.(id)) ?? true) ||
          ((await source.restrictedBlob?.(change.hash)) ?? true)))
    )
      return error(c, 404, "change unavailable");
    const caller = c.get("caller");
    if (write && caller) {
      const refusal = actionRefusal(c, caller, { kind: "retry" }, run);
      if (refusal) return refusal;
    }
    return { run, change };
  }
  app.get(API_ROUTES.patchSelection, async (c) => {
    const access = await accessible(c, c.req.param("id"), false);
    if (access instanceof Response) return access;
    if (!workspace?.patch) return error(c, 501, "patch diff unavailable");
    const result = await readPatchDiff(workspace.patch, access.run);
    return result.ok
      ? c.json({ revision: result.revision, diff: result.diff })
      : error(c, 404, result.error);
  });
  app.post(API_ROUTES.patchSelection, async (c) => {
    const body = await jsonBody(c, 512 * 1024);
    if (!body.ok) return body.response;
    const request = parsePatchSelectionRequest(body.value);
    if (!request) return error(c, 400, "invalid patch selection");
    const access = await accessible(c, c.req.param("id"), true);
    if (access instanceof Response) return access;
    if (!workspace?.patch) return error(c, 501, "patch selection unavailable");
    const result = await selectPatch(source, workspace.patch, access.run, actor(c), request);
    return c.json(result, result.ok ? 200 : result.code === "stale_binding" ? 409 : 422);
  });
  app.get(API_ROUTES.ciSteward, async (c) => {
    if (missingTenantRoot || replica) return error(c, 404, "CI Steward unavailable");
    const access = await accessible(c, c.req.param("id"), false);
    if (access instanceof Response) return access;
    const result = steward.status(access.change, access.run);
    return result ? c.json(result) : error(c, 404, "pull request unavailable");
  });
  app.post(API_ROUTES.ciSteward, async (c) => {
    const body = await jsonBody(c);
    if (!body.ok) return body.response;
    const request = parseStewardAction(body.value);
    if (!request) return error(c, 400, "invalid steward command");
    const access = await accessible(c, c.req.param("id"), true);
    if (access instanceof Response) return access;
    if (missingTenantRoot || !workspace?.steward) return error(c, 501, "CI Steward unavailable");
    const next = steward.command(access.run, access.change, actor(c), request);
    return next ? c.json(next) : error(c, 409, "stale or inapplicable steward command");
  });
  return steward.close;
}
