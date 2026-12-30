/**
 * MCP server setup and the live connection test, for the Connections screen.
 *
 * - `GET MCP_SETUP_ROUTES.servers`: the MCP servers `factory.yaml` declares
 *   (`spec.integrations.mcp.servers`), whether each is in the running gateway deployment, and every
 *   task profile's per-server tool allowlist (`spec.mcp`) with the workflows that list the profile.
 *   It also says whether this caller may change them here, and why not when they can't.
 * - `PUT MCP_SETUP_ROUTES.server`: adds or replaces one server entry and sets, per named profile,
 *   which of its tools that profile allows (an empty list removes the profile's grant). Every URL
 *   is checked the way `factory up` checks it before it deploys (`allowedOutboundUrl`), the merged
 *   `.factory/` tree is validated against the v1beta1 schemas, and the documents are applied
 *   atomically with Config Studio's writer. Only the values that differ are edited, so comments and
 *   everything the request doesn't change stay as they are written. The gateway deployment is fixed
 *   when `factory up` starts, so the answer says a restart is needed.
 * - `POST MCP_SETUP_ROUTES.test`: lists the tools a run-like identity scoped to a profile (or a
 *   workflow's profiles, or every profile) sees through the running gateway. The probe is
 *   injected (the CLI mints a short-lived run token for exactly that allowlist, registers it with
 *   the broker and ends it afterwards). The answer has the latency and a pass/fail check per step;
 *   nothing in it carries a token, and every probe message is redacted before it leaves.
 *
 * Who may: reading takes `read` (any authenticated caller; the owner in solo mode). Saving writes
 * `.factory/`, so it takes Config Studio's write rule (`team_policy.manage` or `nodes.manage`) and
 * `connections.manage`; a replica, a demo or a factory without a `.factory/` directory answers
 * read-only. Testing spends the team's grant the way a run does, so it takes `work_items.create`.
 */
import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { API_PREFIX, type Principal } from "@agentrail/contracts";
import { allowedOutboundUrl } from "@agentrail/net/outbound";
import type { Context, Hono } from "hono";
import {
  type Document,
  isCollection,
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  parseDocument,
  parse as parseYaml,
  type YAMLMap,
} from "yaml";
import type { error as errorFn, jsonBody as jsonBodyFn } from "./app.ts";
import {
  applyYamlEdits,
  confinedPath,
  listTree,
  mayWriteConfig,
  resolveFactoryRoot,
  validateOverlay,
} from "./config-routes.ts";
import { isRecord } from "./requests.ts";
import { type Caller, denied, type ServerEnv } from "./team.ts";

export const MCP_SETUP_ROUTES = {
  /** GET: `McpSetupResponse`. */
  servers: `${API_PREFIX}/mcp/servers`,
  /** PUT an `McpServerPut`: add or replace one server and its per-profile tool allowlists. */
  server: `${API_PREFIX}/mcp/servers/:server`,
  /** POST an `McpTestRequest`: the live scoped tool listing (`McpTestResponse`). */
  test: `${API_PREFIX}/connections/:server/test`,
} as const;

/** The server-name rule of `factory.schema.json` (`integrations.mcp.servers` property names). */
export const MCP_SERVER_NAME = /^[a-z][a-z0-9-]{0,62}$/;
/** The tool-name rule of `task-profile.schema.json#/$defs/McpGrant`. */
export const MCP_TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
/** The gateway config's own cap on a tool name (`packages/mcp-gateway/src/config.ts`). */
const MAX_TOOL_LENGTH = 128;
/** The common.schema.json `Name` rule, which profile and workflow names follow. */
const NAME = /^[a-z][a-z0-9-]{0,62}$/;
/** RFC 6749 §3.3 scope-token. */
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;
const MAX_URL = 2048;
const MAX_CLIENT_ID = 512;
const MAX_BODY = 64 * 1024;
/** The live test's bound on the probe (a timeout on an external call). */
const DEFAULT_TEST_TIMEOUT_MS = 15_000;
/** The name `wireMcp` reserves for its padding target; never a real server. */
const RESERVED_PREFIX = "factory-denied";

export type McpServerSetup = {
  id: string;
  resource: string;
  endpoint?: string;
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  clientId: string;
  scopes: string[];
  grant?: "team" | "requester";
  revocationCascades?: boolean;
  /** In factory.yaml: false for a server only the running deployment still has. */
  configured: boolean;
  /** In the gateway deployment `factory up` started with. */
  deployed: boolean;
};

export type McpProfileAllowlist = {
  profile: string;
  /** Workflows whose `spec.profiles` lists this profile. */
  workflows: string[];
  grants: { server: string; tools: string[] }[];
};

export type McpReadOnly = {
  code: "replica" | "demo" | "no_config" | "role";
  reason: string;
};

export type McpSetupResponse = {
  writable: boolean;
  readOnly?: McpReadOnly;
  /** Whether a live test can run here: the gateway is up and this caller may run one. */
  testable: boolean;
  servers: McpServerSetup[];
  profiles: McpProfileAllowlist[];
};

export type McpServerPut = {
  resource: string;
  endpoint?: string;
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  clientId: string;
  scopes: string[];
  grant?: "team" | "requester";
  revocationCascades?: boolean;
  /** Per profile, the tools it allows on this server. `[]` removes that profile's grant. */
  allow?: Record<string, string[]>;
};

export type McpServerPutResponse = {
  ok: true;
  server: string;
  created: boolean;
  changes: { path: string; action: "create" | "update" | "unchanged" }[];
  /** The gateway deployment is fixed at start: restart `factory up` to deploy this change. */
  restartRequired: boolean;
};

export type McpTestRequest = { workflow?: string; profile?: string };

export type McpTestCheck = {
  check: "configured" | "deployed" | "allowlist" | "handshake" | "scoped" | "coverage";
  status: "pass" | "fail" | "warn" | "skip";
  message: string;
};

export type McpTool = { name: string; description?: string };

export type McpTestResponse = {
  ok: boolean;
  server: string;
  profile?: string;
  workflow?: string;
  /** The scoped run-like identity the probe used. Never a token. */
  identity: { subject?: string; profile: string; tools: string[]; ttlSeconds?: number };
  latencyMs?: number;
  /** Tools the identity saw that its allowlist names. */
  tools: McpTool[];
  /** Allowlisted tools the server didn't list. */
  missing: string[];
  checks: McpTestCheck[];
  testedAt: string;
};

export type McpProbeInput = {
  server: string;
  /** The profile claim of the test's run token. */
  profile: string;
  /** Exactly the tools the test's run token allows. */
  tools: string[];
  /**
   * The caller as a directory subject (`user:<id>`), in team mode: on a server whose runs use the
   * requester's own grant, the test uses this caller's, as a run they requested would.
   */
  requester?: string;
};

export type McpProbeFailureCode =
  | "not_deployed"
  | "needs_connection"
  | "unauthorized"
  | "forbidden"
  | "unreachable"
  | "timeout"
  | "http_error"
  | "bad_response"
  | "rpc_error"
  | "unavailable";

export type McpProbeResult =
  | { ok: true; tools: McpTool[]; subject?: string; ttlSeconds?: number }
  | { ok: false; code: McpProbeFailureCode; message: string; subject?: string };

export interface McpSetupOptions {
  /** The repository root (containing `.factory/`) or the `.factory/` directory. */
  factoryDir?: string;
  /** False in a demo: reads work, saves answer read-only. Default true. */
  writable?: boolean;
  /** Why it isn't writable when `writable` is false (default `demo`). */
  readOnlyCode?: "demo";
  /** The servers in the running gateway deployment. Absent: no gateway is running. */
  deployed?: () => readonly string[];
  /** The live probe through the running gateway. Absent: tests answer "not deployed". */
  probe?: (input: McpProbeInput, signal: AbortSignal) => Promise<McpProbeResult>;
  timeoutMs?: number;
  /** Monotonic milliseconds, for latency. Default `performance.now`. */
  clock?: () => number;
  /** Wall time, for `testedAt`. */
  now?: () => number;
}

type Helpers = {
  error: typeof errorFn;
  jsonBody: typeof jsonBodyFn;
  caller(c: Context<ServerEnv>): Caller | undefined;
  solo(c: Context<ServerEnv>): boolean;
  replica: boolean;
  me: Principal;
};

/* ------------------------------------------------------------------ redaction */

const SECRET_KEY = /token|secret|key|code|password|passwd|sig|auth|session|cred/i;

/**
 * Strip userinfo, fragments and secret-looking query values from a URL for display. A URL with
 * nothing to strip comes back exactly as written: the form saves what it was shown, and
 * `https://auth.example.com` and `https://auth.example.com/` are different OAuth issuers.
 */
export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    const parsed = url.href;
    if (url.username || url.password) {
      url.username = "";
      url.password = "";
    }
    url.hash = "";
    for (const key of [...url.searchParams.keys()])
      if (SECRET_KEY.test(key)) url.searchParams.set(key, "redacted");
    return url.href === parsed ? raw : url.href;
  } catch {
    return "[invalid url]";
  }
}

/**
 * A message safe to return: bearer values, JWT-shaped strings, long opaque tokens, URL userinfo
 * and secret-looking query values are replaced, and it is cut to one short line.
 */
export function redactMessage(text: string): string {
  const headers = String(text)
    .replace(/(authorization[^\S\r\n]*[:=][^\S\r\n]*)\S+(?:[^\S\r\n]+\S+)?/gi, "$1[redacted]")
    .replace(/\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "[redacted]")
    .replace(/(\/\/)[^/\s@]+@/g, "$1[redacted]@");
  // Scan each key once. A non-secret value can itself contain a query string.
  const key = /[?&][^=&\s]*=?/g;
  const value = /[^&\s]+/y;
  let last = 0;
  let out = "";
  for (let match = key.exec(headers); match; match = key.exec(headers)) {
    if (!match[0].endsWith("=")) continue;
    if (!/token|secret|key|code|password|sig|auth|session|cred/i.test(match[0])) continue;
    value.lastIndex = key.lastIndex;
    if (!value.test(headers)) continue;
    out += headers.slice(last, key.lastIndex) + "redacted";
    last = value.lastIndex;
    key.lastIndex = last;
  }
  return (out + headers.slice(last))
    .replace(/\b(?:gh[pousr]_|sk-|xox[abpr]-|whsec_)[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[redacted]")
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, 300);
}

/* ------------------------------------------------------------------ reading .factory */

type Snapshot = {
  root?: string;
  factoryPath?: string;
  factoryText?: string;
  servers: Map<string, Omit<McpServerSetup, "configured" | "deployed">>;
  profiles: Map<
    string,
    { path: string; text: string; grants: { server: string; tools: string[] }[] }
  >;
  workflows: Map<string, string[]>;
};

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

function serverView(id: string, s: Record<string, unknown>) {
  const opt = (key: string) =>
    typeof s[key] === "string" ? redactUrl(s[key] as string) : undefined;
  const endpoint = opt("endpoint");
  const revocationEndpoint = opt("revocation_endpoint");
  return {
    id,
    resource: typeof s.resource === "string" ? redactUrl(s.resource) : "",
    ...(endpoint ? { endpoint } : {}),
    issuer: typeof s.issuer === "string" ? redactUrl(s.issuer) : "",
    tokenEndpoint: typeof s.token_endpoint === "string" ? redactUrl(s.token_endpoint) : "",
    ...(revocationEndpoint ? { revocationEndpoint } : {}),
    clientId: typeof s.client_id === "string" ? s.client_id : "",
    scopes: strings(s.scopes),
    ...(s.grant === "team" || s.grant === "requester"
      ? { grant: s.grant as "team" | "requester" }
      : {}),
    ...(typeof s.revocation_cascades === "boolean"
      ? { revocationCascades: s.revocation_cascades }
      : {}),
  };
}

function readSnapshot(root: string | undefined): Snapshot {
  const out: Snapshot = { servers: new Map(), profiles: new Map(), workflows: new Map() };
  if (!root || !existsSync(root)) return out;
  out.root = root;
  for (const entry of listTree(root)) {
    if (entry.format === "markdown") continue;
    const abs = confinedPath(root, entry.path);
    if (!abs) continue;
    let text: string;
    let doc: unknown;
    try {
      text = readFileSync(abs, "utf8");
      doc = entry.format === "json" ? JSON.parse(text) : parseYaml(text);
    } catch {
      continue;
    }
    if (!isRecord(doc)) continue;
    const spec = isRecord(doc.spec) ? doc.spec : {};
    const name = isRecord(doc.metadata) ? doc.metadata.name : undefined;
    if (doc.kind === "Factory" && entry.category === "factory") {
      out.factoryPath = entry.path;
      out.factoryText = text;
      const mcp = isRecord(spec.integrations) ? spec.integrations.mcp : undefined;
      const servers = isRecord(mcp) && isRecord(mcp.servers) ? mcp.servers : {};
      for (const [id, s] of Object.entries(servers))
        if (isRecord(s)) out.servers.set(id, serverView(id, s));
    } else if (doc.kind === "TaskProfile" && typeof name === "string") {
      const grants = (Array.isArray(spec.mcp) ? spec.mcp : [])
        .filter(isRecord)
        .filter((g) => typeof g.server === "string")
        .map((g) => ({ server: g.server as string, tools: strings(g.tools) }));
      out.profiles.set(name, { path: entry.path, text, grants });
    } else if (doc.kind === "WorkflowTemplate" && typeof name === "string") {
      const listed = strings(spec.profiles);
      out.workflows.set(name, [...new Set([...(out.workflows.get(name) ?? []), ...listed])]);
    }
  }
  return out;
}

function workflowsOf(snapshot: Snapshot, profile: string): string[] {
  return [...snapshot.workflows]
    .filter(([, profiles]) => profiles.includes(profile))
    .map(([name]) => name)
    .sort();
}

/* ------------------------------------------------------------------ validation */

export type PutProblem = { field: string; message: string };

/** Whether `text` has a C0 control character or DEL. */
const hasControl = (text: string) =>
  [...text].some((ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });

function checkUrl(
  field: string,
  value: unknown,
  problems: PutProblem[],
  required: boolean,
): string | undefined {
  if (value === undefined || value === "") {
    if (required) problems.push({ field, message: "is required" });
    return undefined;
  }
  if (
    typeof value !== "string" ||
    value.length > MAX_URL ||
    /\s/.test(value) ||
    hasControl(value)
  ) {
    problems.push({ field, message: "must be one https:// URL without spaces" });
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    problems.push({ field, message: "isn't a URL" });
    return undefined;
  }
  if (url.protocol !== "https:") problems.push({ field, message: "must use https://" });
  else if (url.username || url.password)
    problems.push({ field, message: "must not carry a user name or password" });
  else if (url.hash) problems.push({ field, message: "must not have a #fragment" });
  else if (url.search) problems.push({ field, message: "must not have a ?query" });
  else if (!allowedOutboundUrl(url))
    problems.push({
      field,
      message:
        "must be a public host: factory up refuses loopback, private and link-local addresses",
    });
  else return value;
  return undefined;
}

/** A strictly checked `McpServerPut`, or every problem with it. */
export function parseServerPut(
  server: string,
  body: unknown,
  knownProfiles: ReadonlySet<string>,
): { ok: true; value: McpServerPut } | { ok: false; problems: PutProblem[] } {
  const problems: PutProblem[] = [];
  if (!MCP_SERVER_NAME.test(server))
    problems.push({
      field: "server",
      message: "must start with a lowercase letter: lowercase letters, digits and -, up to 63",
    });
  else if (server.startsWith(RESERVED_PREFIX))
    problems.push({ field: "server", message: `${RESERVED_PREFIX} is reserved by the gateway` });
  if (!isRecord(body))
    return { ok: false, problems: [...problems, { field: "", message: "must be a JSON object" }] };
  const known = new Set([
    "resource",
    "endpoint",
    "issuer",
    "tokenEndpoint",
    "revocationEndpoint",
    "clientId",
    "scopes",
    "grant",
    "revocationCascades",
    "allow",
  ]);
  for (const key of Object.keys(body))
    if (!known.has(key)) problems.push({ field: key, message: "isn't a field this takes" });
  const resource = checkUrl("resource", body.resource, problems, true);
  const endpoint = checkUrl("endpoint", body.endpoint, problems, false);
  const issuer = checkUrl("issuer", body.issuer, problems, true);
  const tokenEndpoint = checkUrl("tokenEndpoint", body.tokenEndpoint, problems, true);
  const revocationEndpoint = checkUrl(
    "revocationEndpoint",
    body.revocationEndpoint,
    problems,
    false,
  );
  const clientId = body.clientId;
  if (
    typeof clientId !== "string" ||
    clientId.length === 0 ||
    clientId.length > MAX_CLIENT_ID ||
    /\s/.test(clientId) ||
    hasControl(clientId)
  )
    problems.push({
      field: "clientId",
      message: `is required: the factory's client id at the authorization server, no spaces, up to ${MAX_CLIENT_ID}`,
    });
  const scopes = body.scopes;
  if (
    !Array.isArray(scopes) ||
    scopes.length === 0 ||
    scopes.some((s) => typeof s !== "string" || !SCOPE_TOKEN.test(s)) ||
    new Set(scopes).size !== scopes.length
  )
    problems.push({
      field: "scopes",
      message: "needs one or more distinct OAuth scopes, each without spaces or quotes",
    });
  if (body.grant !== undefined && body.grant !== "team" && body.grant !== "requester")
    problems.push({ field: "grant", message: "is team or requester" });
  if (body.revocationCascades !== undefined && typeof body.revocationCascades !== "boolean")
    problems.push({ field: "revocationCascades", message: "is true or false" });
  const allow: Record<string, string[]> = {};
  if (body.allow !== undefined) {
    if (!isRecord(body.allow)) problems.push({ field: "allow", message: "maps profiles to tools" });
    else
      for (const [profile, tools] of Object.entries(body.allow)) {
        const field = `allow.${profile}`;
        if (!NAME.test(profile) || !knownProfiles.has(profile)) {
          problems.push({ field, message: "isn't a task profile in .factory/profiles/" });
          continue;
        }
        if (
          !Array.isArray(tools) ||
          tools.some(
            (t) => typeof t !== "string" || t.length > MAX_TOOL_LENGTH || !MCP_TOOL_NAME.test(t),
          )
        ) {
          problems.push({
            field,
            message: `lists tools one by one: letters, digits, _ . -, up to ${MAX_TOOL_LENGTH}; no wildcards`,
          });
          continue;
        }
        if (new Set(tools).size !== tools.length) {
          problems.push({ field, message: "lists a tool twice" });
          continue;
        }
        allow[profile] = [...(tools as string[])];
      }
  }
  if (problems.length) return { ok: false, problems };
  return {
    ok: true,
    value: {
      resource: resource as string,
      ...(endpoint ? { endpoint } : {}),
      issuer: issuer as string,
      tokenEndpoint: tokenEndpoint as string,
      ...(revocationEndpoint ? { revocationEndpoint } : {}),
      clientId: clientId as string,
      scopes: [...(scopes as string[])],
      ...(body.grant === "team" || body.grant === "requester" ? { grant: body.grant } : {}),
      ...(typeof body.revocationCascades === "boolean"
        ? { revocationCascades: body.revocationCascades }
        : {}),
      allow,
    },
  };
}

/** The `McpServer` entry of factory.schema.json for this put. */
function serverEntry(put: McpServerPut): Record<string, unknown> {
  return {
    resource: put.resource,
    ...(put.endpoint ? { endpoint: put.endpoint } : {}),
    issuer: put.issuer,
    token_endpoint: put.tokenEndpoint,
    ...(put.revocationEndpoint ? { revocation_endpoint: put.revocationEndpoint } : {}),
    client_id: put.clientId,
    scopes: put.scopes,
    ...(put.revocationCascades === undefined
      ? {}
      : { revocation_cascades: put.revocationCascades }),
    ...(put.grant ? { grant: put.grant } : {}),
  };
}

/** What leaving a field out of a server's entry means (factory.schema.json). */
const SERVER_DEFAULTS = { grant: "team", revocation_cascades: true };

/** `data` with `value` at `path`; undefined removes it. */
function withValue(data: unknown, path: readonly string[], value: unknown): unknown {
  const [key, ...rest] = path;
  if (key === undefined) return value;
  const { [key]: old, ...others } = isRecord(data) ? data : {};
  const next = withValue(old, rest, value);
  return next === undefined ? others : { ...others, [key]: next };
}

/**
 * The file with the value at `path` changed to `change(value)`, or the same text if that is what
 * it says already. `edit` makes the change to the parsed document and keeps the lines that stay.
 * Its result counts only if the printed file holds exactly the wanted data: an alias, a repeated
 * anchor or a merge key can make one edit change another value, or none. Then the value is
 * written out whole, and if that changes anything else too, this throws.
 */
function editDocument(
  text: string,
  path: readonly string[],
  change: (before: unknown) => unknown,
  edit: (doc: Document, node: unknown, after: unknown) => void,
): string {
  const { errors } = parseDocument(text);
  if (errors.length) throw new Error(errors[0]?.message ?? "invalid YAML");
  const data: unknown = parseYaml(text);
  const before = path.reduce<unknown>((v, key) => (isRecord(v) ? v[key] : undefined), data);
  const after = change(before);
  if (isDeepStrictEqual(after, before)) return text;

  const wanted = withValue(data, path, after);
  const replace = (doc: Document) => {
    if (after === undefined) doc.deleteIn(path);
    else doc.setIn(path, doc.createNode(after, { aliasDuplicateObjects: false }));
  };
  let problem = "";
  for (const apply of [(doc: Document) => edit(doc, doc.getIn(path, true), after), replace]) {
    const doc = parseDocument(text);
    try {
      apply(doc);
      const next = doc.toString({ lineWidth: 0 });
      if (isDeepStrictEqual(parseYaml(next), wanted)) return next;
      problem = `an alias elsewhere in the file shares part of ${path.join(".")}`;
    } catch (e) {
      problem = e instanceof Error ? e.message : String(e);
    }
  }
  throw new Error(problem);
}

/** Makes `map` hold `fields`. A list keeps the items that stay, with their comments. */
function setFields(doc: Document, map: YAMLMap, fields: Record<string, unknown>) {
  const before = map.toJS(doc) as Record<string, unknown>;
  for (const key of new Set([...Object.keys(before), ...Object.keys(fields)])) {
    const value = fields[key];
    if (isDeepStrictEqual(before[key], value)) continue;
    const node = map.get(key, true);
    if (value === undefined) map.delete(key);
    else if (isSeq(node) && Array.isArray(value)) {
      const items = node.toJS(doc) as unknown[];
      node.items = value.map((v) => node.items[items.indexOf(v)] ?? doc.createNode(v));
    } else if (isScalar(node) && !Array.isArray(value)) node.value = value;
    else map.set(key, doc.createNode(value));
  }
}

/** factory.yaml with the server as the put says. A line that states a default stays. */
function editServer(text: string, server: string, put: McpServerPut): string {
  return editDocument(
    text,
    ["spec", "integrations", "mcp", "servers", server],
    (before) => {
      const stated = Object.entries(SERVER_DEFAULTS).filter(
        ([key, value]) => isRecord(before) && before[key] === value,
      );
      return { ...Object.fromEntries(stated), ...serverEntry(put) };
    },
    (doc, node, after) => {
      if (isMap(node)) setFields(doc, node, after as Record<string, unknown>);
    },
  );
}

/** The comment lines below the last item of a block list or mapping, innermost first. */
function trailingComments(node: unknown): string[] {
  if (!isCollection(node) || node.flow) return [];
  const last = node.items.at(-1);
  const inner = trailingComments(isPair(last) ? last.value : last);
  return node.comment ? [...inner, node.comment] : inner;
}

/** A task profile that allows exactly `tools` on the server. With none, it has no grant for it. */
function editGrant(text: string, server: string, tools: string[]): string {
  const grant = { server, tools };
  const isOwn = (g: unknown) => isRecord(g) && g.server === server;
  /** Whether the grant at `i` goes: all of the server's do, except the first if it has tools. */
  const goes = (list: unknown[], i: number) =>
    isOwn(list[i]) && (!tools.length || i !== list.findIndex(isOwn));
  return editDocument(
    text,
    ["spec", "mcp"],
    (before) => {
      const list: unknown[] = Array.isArray(before) ? before : [];
      const kept = list.filter((_, i) => !goes(list, i)).map((g) => (isOwn(g) ? grant : g));
      if (tools.length && !list.some(isOwn)) kept.push(grant);
      return kept.length ? kept : undefined;
    },
    (doc, node) => {
      if (!isSeq(node)) return;
      const list = node.toJS(doc) as unknown[];
      const own = node.items[list.findIndex(isOwn)];
      if (tools.length && isMap(own)) setFields(doc, own, grant);
      else if (tools.length) node.add(doc.createNode(grant));
      // The parser gives a removed grant the comment lines above the next one if its own list ends
      // with a comment, so those lines move on to what follows.
      let loose: string[] = [];
      node.items = node.items.filter((item, i) => {
        if (goes(list, i)) {
          loose.push(...trailingComments(item));
          return false;
        }
        if (loose.length && isNode(item)) {
          item.commentBefore = [...loose, item.commentBefore].filter(Boolean).join("\n");
          loose = [];
        }
        return true;
      });
      if (loose.length) node.comment = [...loose, node.comment].filter(Boolean).join("\n");
    },
  );
}

/** The edited documents for a put, as Config Studio files. */
export function planServerPut(
  snapshot: Snapshot,
  server: string,
  put: McpServerPut,
): { path: string; content: string }[] {
  if (!snapshot.factoryPath || snapshot.factoryText === undefined)
    throw new Error("factory.yaml not found");
  const files = [
    {
      path: snapshot.factoryPath,
      content: editServer(snapshot.factoryText, server, put),
    },
  ];
  for (const [profile, tools] of Object.entries(put.allow ?? {})) {
    const found = snapshot.profiles.get(profile);
    if (!found) continue;
    files.push({
      path: found.path,
      content: editGrant(found.text, server, tools),
    });
  }
  return files;
}

/* ------------------------------------------------------------------ the scoped allowlist */

type Scope =
  | { ok: true; profile: string; label?: string; workflow?: string; tools: string[] }
  | { ok: false; status: 400 | 404; message: string };

/** The tools the test's identity may see: one profile's, a workflow's profiles', or all. */
export function testScope(snapshot: Snapshot, server: string, request: McpTestRequest): Scope {
  const { workflow, profile } = request;
  if (workflow !== undefined && !snapshot.workflows.has(workflow))
    return { ok: false, status: 404, message: `no workflow named ${workflow}` };
  if (profile !== undefined) {
    const found = snapshot.profiles.get(profile);
    if (!found) return { ok: false, status: 404, message: `no task profile named ${profile}` };
    if (workflow !== undefined && !snapshot.workflows.get(workflow)?.includes(profile))
      return {
        ok: false,
        status: 400,
        message: `workflow ${workflow} doesn't list the profile ${profile}`,
      };
    const tools = found.grants.find((g) => g.server === server)?.tools ?? [];
    return { ok: true, profile, ...(workflow ? { workflow } : {}), tools: [...tools] };
  }
  const names = workflow ? (snapshot.workflows.get(workflow) ?? []) : [...snapshot.profiles.keys()];
  const tools = new Set<string>();
  for (const name of names)
    for (const g of snapshot.profiles.get(name)?.grants ?? [])
      if (g.server === server) for (const t of g.tools) tools.add(t);
  return {
    ok: true,
    profile: workflow ? `workflow-${workflow}`.slice(0, 63) : "connection-test",
    ...(workflow ? { workflow } : {}),
    tools: [...tools].sort(),
  };
}

/** The probe's tools, split into those the allowlist names and those it doesn't. */
export function scopeTools(
  listed: readonly McpTool[],
  allowlist: readonly string[],
): { allowed: McpTool[]; unlisted: string[]; missing: string[] } {
  const allow = new Set(allowlist);
  const seen = new Set<string>();
  const allowed: McpTool[] = [];
  const unlisted: string[] = [];
  for (const tool of listed) {
    if (typeof tool?.name !== "string" || seen.has(tool.name)) continue;
    seen.add(tool.name);
    if (allow.has(tool.name))
      allowed.push({
        name: tool.name,
        ...(typeof tool.description === "string" && tool.description
          ? { description: redactMessage(tool.description) }
          : {}),
      });
    else unlisted.push(tool.name);
  }
  return {
    allowed: allowed.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    unlisted: unlisted.sort(),
    missing: allowlist.filter((t) => !seen.has(t)).sort(),
  };
}

const PROBE_TEXT: Record<McpProbeFailureCode, string> = {
  not_deployed: "the running gateway deployment doesn't include this server or these tools",
  needs_connection: "nobody has connected this server yet: connect it, then test again",
  unauthorized: "the gateway refused the test's run token",
  forbidden: "the gateway refused the request for these tools",
  unreachable: "the gateway or the server couldn't be reached",
  timeout: "the server didn't answer in time",
  http_error: "the server answered with an HTTP error",
  bad_response: "the server's answer wasn't a valid MCP response",
  rpc_error: "the server answered tools/list with an error",
  unavailable: "the MCP gateway is unavailable",
};

/* ------------------------------------------------------------------ routes */

export function mcpSetupRoutes(
  app: Hono<ServerEnv>,
  options: McpSetupOptions | undefined,
  helpers: Helpers,
) {
  if (!options) return;
  const { error, jsonBody } = helpers;
  const root = options.factoryDir ? resolveFactoryRoot(options.factoryDir) : undefined;
  const clock = options.clock ?? (() => performance.now());
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;

  /** Who is asking: undefined when nobody is authenticated outside solo mode. */
  const who = (c: Context<ServerEnv>) => {
    const caller = helpers.caller(c);
    const solo = helpers.solo(c);
    return caller || solo ? { caller, solo } : undefined;
  };

  function readOnly(c: Context<ServerEnv>, snapshot: Snapshot): McpReadOnly | undefined {
    if (helpers.replica)
      return {
        code: "replica",
        reason: "This is a read-only replica: add MCP servers on the coordinator.",
      };
    if (options?.writable === false)
      return {
        code: "demo",
        reason: "This factory is a read-only demo: MCP servers can't be added here.",
      };
    if (!snapshot.root || !snapshot.factoryPath)
      return {
        code: "no_config",
        reason:
          "This factory has no .factory/factory.yaml to write: add MCP servers under integrations.mcp in factory.yaml.",
      };
    const caller = helpers.caller(c);
    if (caller && !mayWriteMcp(caller))
      return {
        code: "role",
        reason:
          "Adding MCP servers changes .factory/: it needs the connections.manage permission and Config Studio's (team_policy.manage or nodes.manage).",
      };
    return undefined;
  }

  /** Config Studio's write rule, and the team's connections. */
  const mayWriteMcp = (caller: Caller) =>
    (caller.view.can(caller.actor, "team_policy.manage") ||
      caller.view.can(caller.actor, "nodes.manage")) &&
    caller.view.can(caller.actor, "connections.manage");

  const mayTest = (c: Context<ServerEnv>) => {
    const caller = helpers.caller(c);
    return !caller || caller.view.can(caller.actor, "work_items.create");
  };

  app.get(MCP_SETUP_ROUTES.servers, (c) => {
    if (!who(c) && !helpers.replica) return denied(c, "unauthenticated");
    const snapshot = readSnapshot(root);
    const deployed = new Set(options.deployed?.() ?? []);
    const servers: McpServerSetup[] = [...snapshot.servers.values()].map((s) => ({
      ...s,
      configured: true,
      deployed: deployed.has(s.id),
    }));
    for (const id of deployed)
      if (!snapshot.servers.has(id) && !id.startsWith(RESERVED_PREFIX))
        servers.push({
          id,
          resource: "",
          issuer: "",
          tokenEndpoint: "",
          clientId: "",
          scopes: [],
          configured: false,
          deployed: true,
        });
    servers.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const profiles: McpProfileAllowlist[] = [...snapshot.profiles]
      .map(([profile, p]) => ({
        profile,
        workflows: workflowsOf(snapshot, profile),
        grants: p.grants,
      }))
      .sort((a, b) => (a.profile < b.profile ? -1 : 1));
    const ro = readOnly(c, snapshot);
    const response: McpSetupResponse = {
      writable: !ro,
      ...(ro ? { readOnly: ro } : {}),
      testable: !helpers.replica && Boolean(options.probe) && mayTest(c),
      servers,
      profiles,
    };
    return c.json(response);
  });

  app.put(MCP_SETUP_ROUTES.server, async (c) => {
    if (helpers.replica) return denied(c, "read_only_replica");
    const asker = who(c);
    if (!asker) return denied(c, "unauthenticated");
    const configDenied = mayWriteConfig(c, false);
    if (configDenied) return configDenied;
    if (asker.caller && !asker.caller.view.can(asker.caller.actor, "connections.manage"))
      return denied(c, "role_required", "connections.manage");
    const snapshot = readSnapshot(root);
    const ro = readOnly(c, snapshot);
    if (ro) return c.json({ ok: false, code: ro.code, error: ro.reason }, 403);
    const body = await jsonBody(c, MAX_BODY);
    if (!body.ok) return body.response;
    const server = c.req.param("server");
    const parsed = parseServerPut(server, body.value, new Set(snapshot.profiles.keys()));
    if (!parsed.ok)
      return c.json(
        {
          ok: false,
          code: "invalid_server",
          error: `${parsed.problems[0]?.field || "body"} ${parsed.problems[0]?.message ?? "is invalid"}`,
          problems: parsed.problems,
        },
        400,
      );
    // factory up refuses two servers with one resource (deployUpstreams).
    for (const [id, s] of snapshot.servers)
      if (id !== server && s.resource === parsed.value.resource)
        return c.json(
          {
            ok: false,
            code: "invalid_server",
            error: `resource is already the server ${id}'s: each server needs its own resource`,
            problems: [{ field: "resource", message: `is already the server ${id}'s` }],
          },
          400,
        );
    let files: { path: string; content: string }[];
    try {
      files = planServerPut(snapshot, server, parsed.value);
    } catch (e) {
      return error(
        c,
        422,
        `couldn't edit the configuration: ${redactMessage(e instanceof Error ? e.message : String(e))}`,
      );
    }
    const validation = validateOverlay(snapshot.root, files);
    const errors = validation.diagnostics.filter((d) => d.severity === "error");
    if (errors.length)
      return c.json(
        {
          ok: false,
          code: "invalid_config",
          error: `the configuration wouldn't validate: ${errors[0]?.path} ${errors[0]?.pointer} ${errors[0]?.message}`,
          diagnostics: errors,
        },
        422,
      );
    const applied = await applyYamlEdits(snapshot.root as string, files);
    if (!applied.ok) return error(c, applied.status, applied.error);
    const changes = validation.changes.map(({ path, action }) => ({ path, action }));
    const response: McpServerPutResponse = {
      ok: true,
      server,
      created: !snapshot.servers.has(server),
      changes,
      restartRequired: changes.some((ch) => ch.action !== "unchanged"),
    };
    return c.json(response);
  });

  app.post(MCP_SETUP_ROUTES.test, async (c) => {
    if (helpers.replica) return denied(c, "read_only_replica");
    if (!who(c)) return denied(c, "unauthenticated");
    if (!mayTest(c)) return denied(c, "role_required", "work_items.create");
    const server = c.req.param("server");
    if (!MCP_SERVER_NAME.test(server)) return error(c, 400, "invalid MCP server name");
    let request: McpTestRequest = {};
    if ((c.req.header("content-length") ?? "") !== "0" && c.req.header("content-type")) {
      const body = await jsonBody(c, MAX_BODY);
      if (!body.ok) return body.response;
      const value = body.value;
      if (value !== null && value !== undefined) {
        if (!isRecord(value)) return error(c, 400, "body must be a JSON object");
        for (const key of ["workflow", "profile"] as const) {
          const v = value[key];
          if (v === undefined) continue;
          if (typeof v !== "string" || !NAME.test(v))
            return error(c, 400, `${key} must be a workflow or profile name`);
          request = { ...request, [key]: v };
        }
      }
    }
    const snapshot = readSnapshot(root);
    const deployedNames = options.deployed?.() ?? [];
    const deployed = deployedNames.includes(server);
    const configured = snapshot.servers.has(server);
    if (!configured && !deployed) return error(c, 404, `no MCP server named ${server}`);
    const scope = testScope(snapshot, server, request);
    if (!scope.ok) return error(c, scope.status, scope.message);
    const checks: McpTestCheck[] = [];
    const base = {
      server,
      ...(request.profile ? { profile: request.profile } : {}),
      ...(scope.workflow ? { workflow: scope.workflow } : {}),
    };
    const identity: McpTestResponse["identity"] = { profile: scope.profile, tools: scope.tools };
    const finish = (extra: Partial<McpTestResponse>) => {
      const response: McpTestResponse = {
        ok: !checks.some((ch) => ch.status === "fail"),
        ...base,
        identity,
        tools: [],
        missing: [],
        checks,
        testedAt: new Date(now()).toISOString(),
        ...extra,
      };
      return c.json(response);
    };
    const skipRest = (from: McpTestCheck["check"][]) => {
      for (const check of from) checks.push({ check, status: "skip", message: "not run" });
    };

    checks.push(
      configured
        ? { check: "configured", status: "pass", message: `${server} is in factory.yaml` }
        : {
            check: "configured",
            status: "warn",
            message: `${server} is running but no longer in factory.yaml: it goes at the next restart`,
          },
    );
    if (!options.probe) {
      checks.push({
        check: "deployed",
        status: "fail",
        message:
          "No MCP gateway is running on this factory: configure integrations.mcp, give a task profile tools, and restart factory up",
      });
      skipRest(["allowlist", "handshake", "scoped", "coverage"]);
      return finish({});
    }
    if (!deployed) {
      checks.push({
        check: "deployed",
        status: "fail",
        message: `${server} is saved but not in the running gateway: restart factory up to deploy it`,
      });
      skipRest(["allowlist", "handshake", "scoped", "coverage"]);
      return finish({});
    }
    checks.push({
      check: "deployed",
      status: "pass",
      message: "in the running gateway deployment",
    });
    if (scope.tools.length === 0) {
      checks.push({
        check: "allowlist",
        status: "fail",
        message: request.profile
          ? `the profile ${request.profile} allows no tools on ${server}`
          : `no task profile${scope.workflow ? ` of ${scope.workflow}` : ""} allows any tool on ${server}`,
      });
      skipRest(["handshake", "scoped", "coverage"]);
      return finish({});
    }
    checks.push({
      check: "allowlist",
      status: "pass",
      message: `the test identity may see ${scope.tools.length} tool${scope.tools.length === 1 ? "" : "s"}`,
    });

    const tester = helpers.caller(c);
    const requester = tester?.actor.kind === "user" ? `user:${tester.actor.id}` : undefined;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    const started = clock();
    let result: McpProbeResult;
    try {
      result = await Promise.race([
        options.probe(
          {
            server,
            profile: scope.profile,
            tools: [...scope.tools],
            ...(requester ? { requester } : {}),
          },
          abort.signal,
        ),
        new Promise<McpProbeResult>((resolve) => {
          abort.signal.addEventListener("abort", () =>
            resolve({ ok: false, code: "timeout", message: `no answer in ${timeoutMs} ms` }),
          );
        }),
      ]);
    } catch {
      result = { ok: false, code: "unavailable", message: "the probe failed" };
    } finally {
      clearTimeout(timer);
    }
    const latencyMs = Math.max(0, Math.round(clock() - started));
    if (result.subject) identity.subject = redactMessage(result.subject);
    if (result.ok && result.ttlSeconds !== undefined) identity.ttlSeconds = result.ttlSeconds;
    if (!result.ok) {
      const detail = redactMessage(result.message);
      checks.push({
        check: "handshake",
        status: "fail",
        message: `${PROBE_TEXT[result.code] ?? "the test failed"}${detail ? ` (${detail})` : ""}`,
      });
      skipRest(["scoped", "coverage"]);
      return finish({ latencyMs });
    }
    checks.push({
      check: "handshake",
      status: "pass",
      message: `initialize and tools/list answered in ${latencyMs} ms`,
    });
    const split = scopeTools(Array.isArray(result.tools) ? result.tools : [], scope.tools);
    checks.push(
      split.unlisted.length
        ? {
            check: "scoped",
            status: "fail",
            message: `the identity saw ${split.unlisted.length} tool${split.unlisted.length === 1 ? "" : "s"} its allowlist doesn't name (${split.unlisted.slice(0, 5).join(", ")}${split.unlisted.length > 5 ? ", …" : ""}): the gateway isn't filtering`,
          }
        : { check: "scoped", status: "pass", message: "only allowlisted tools were visible" },
    );
    checks.push(
      split.missing.length
        ? {
            check: "coverage",
            status: "warn",
            message: `${split.missing.length} allowlisted tool${split.missing.length === 1 ? " isn't" : "s aren't"} offered by the server: ${split.missing.slice(0, 5).join(", ")}${split.missing.length > 5 ? ", …" : ""}`,
          }
        : { check: "coverage", status: "pass", message: "every allowlisted tool is offered" },
    );
    return finish({ latencyMs, tools: split.allowed, missing: split.missing });
  });
}
