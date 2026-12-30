/**
 * MCP server setup and the live connection test, as the Connections screen sees them. The shapes
 * are the server's (`packages/server/src/mcp-setup-routes.ts`, `MCP_SETUP_ROUTES`); the web app
 * doesn't depend on the server package, so they are restated here and checked at the edge.
 *
 * - `McpSetup`: the servers factory.yaml declares (and whether each is in the running gateway),
 *   every task profile's per-server tool allowlist, and whether this viewer may add servers or run
 *   a test here.
 * - `McpServerDraft` → `McpServerPut`: the Add MCP server form, parsed with the server's own rules
 *   so most mistakes are said before anything is sent. The server checks everything again.
 * - `McpTestResult`: what a scoped run-like identity saw through the gateway, with a pass/fail
 *   check per step. It never carries a token.
 *
 * Pure.
 */

export const MCP_SETUP_ROUTES = {
  servers: "/api/v0/mcp/servers",
  server: "/api/v0/mcp/servers/:server",
  test: "/api/v0/connections/:server/test",
} as const;

export const MCP_SERVER_NAME = /^[a-z][a-z0-9-]{0,62}$/;
export const MCP_TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

export type McpGrantMode = "team" | "requester";

export type McpServerSetup = {
  id: string;
  resource: string;
  endpoint?: string;
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  clientId: string;
  scopes: string[];
  grant?: McpGrantMode;
  revocationCascades?: boolean;
  configured: boolean;
  deployed: boolean;
};

export type McpProfileAllowlist = {
  profile: string;
  workflows: string[];
  grants: { server: string; tools: string[] }[];
};

export type McpSetup = {
  writable: boolean;
  readOnly?: { code: string; reason: string };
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
  grant?: McpGrantMode;
  revocationCascades?: boolean;
  allow?: Record<string, string[]>;
};

export type McpSaveResult = {
  server: string;
  created: boolean;
  changes: { path: string; action: string }[];
  restartRequired: boolean;
};

export type McpTestRequest = { workflow?: string; profile?: string };

export type McpTestCheck = {
  check: string;
  status: "pass" | "fail" | "warn" | "skip";
  message: string;
};

export type McpTestResult = {
  ok: boolean;
  server: string;
  profile?: string;
  workflow?: string;
  identity: { subject?: string; profile: string; tools: string[]; ttlSeconds?: number };
  latencyMs?: number;
  tools: { name: string; description?: string }[];
  missing: string[];
  checks: McpTestCheck[];
  testedAt: string;
};

/** A failed save: the sentence, and each field's problem when the server named them. */
export type McpSaveFailure = { error: string; problems?: { field: string; message: string }[] };

/* ------------------------------------------------------------------ shape checks */

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

function isServer(v: unknown): v is McpServerSetup {
  return (
    isObject(v) &&
    typeof v.id === "string" &&
    typeof v.resource === "string" &&
    typeof v.issuer === "string" &&
    typeof v.tokenEndpoint === "string" &&
    typeof v.clientId === "string" &&
    isStrings(v.scopes) &&
    typeof v.configured === "boolean" &&
    typeof v.deployed === "boolean"
  );
}

function isProfile(v: unknown): v is McpProfileAllowlist {
  return (
    isObject(v) &&
    typeof v.profile === "string" &&
    isStrings(v.workflows) &&
    Array.isArray(v.grants) &&
    v.grants.every((g) => isObject(g) && typeof g.server === "string" && isStrings(g.tools))
  );
}

export function isMcpSetup(v: unknown): v is McpSetup {
  return (
    isObject(v) &&
    typeof v.writable === "boolean" &&
    typeof v.testable === "boolean" &&
    Array.isArray(v.servers) &&
    v.servers.every(isServer) &&
    Array.isArray(v.profiles) &&
    v.profiles.every(isProfile)
  );
}

export function isMcpSaveResult(v: unknown): v is McpSaveResult {
  return (
    isObject(v) &&
    v.ok === true &&
    typeof v.server === "string" &&
    typeof v.created === "boolean" &&
    typeof v.restartRequired === "boolean" &&
    Array.isArray(v.changes)
  );
}

export function isMcpTestResult(v: unknown): v is McpTestResult {
  return (
    isObject(v) &&
    typeof v.ok === "boolean" &&
    typeof v.server === "string" &&
    isObject(v.identity) &&
    typeof v.identity.profile === "string" &&
    isStrings(v.identity.tools) &&
    Array.isArray(v.tools) &&
    v.tools.every((t) => isObject(t) && typeof t.name === "string") &&
    isStrings(v.missing) &&
    Array.isArray(v.checks) &&
    v.checks.every(
      (c) =>
        isObject(c) &&
        typeof c.check === "string" &&
        typeof c.message === "string" &&
        (c.status === "pass" || c.status === "fail" || c.status === "warn" || c.status === "skip"),
    ) &&
    typeof v.testedAt === "string"
  );
}

/* ------------------------------------------------------------------ the form */

export type McpServerDraft = {
  id: string;
  resource: string;
  endpoint: string;
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
  clientId: string;
  /** Space- or comma-separated */
  scopes: string;
  grant: McpGrantMode;
  /** Whether revoking an access token may end the connection it came from. True unless known. */
  revocationCascades: boolean;
  /** Per profile, its tools on this server, space- or comma-separated */
  allow: Record<string, string>;
};

export const emptyDraft = (): McpServerDraft => ({
  id: "",
  resource: "",
  endpoint: "",
  issuer: "",
  tokenEndpoint: "",
  revocationEndpoint: "",
  clientId: "",
  scopes: "",
  grant: "team",
  revocationCascades: true,
  allow: {},
});

/** The form for an existing server, with each profile's current tools on it. */
export function draftOf(server: McpServerSetup, profiles: McpProfileAllowlist[]): McpServerDraft {
  const allow: Record<string, string> = {};
  for (const p of profiles) {
    const tools = p.grants.find((g) => g.server === server.id)?.tools;
    if (tools) allow[p.profile] = tools.join(", ");
  }
  return {
    id: server.id,
    resource: server.resource,
    endpoint: server.endpoint ?? "",
    issuer: server.issuer,
    tokenEndpoint: server.tokenEndpoint,
    revocationEndpoint: server.revocationEndpoint ?? "",
    clientId: server.clientId,
    scopes: server.scopes.join(" "),
    grant: server.grant ?? "team",
    revocationCascades: server.revocationCascades ?? true,
    allow,
  };
}

/** "a, b  c" → ["a", "b", "c"] */
export const splitList = (text: string): string[] =>
  text
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

function urlProblem(value: string, required: boolean): string | undefined {
  if (!value) return required ? "is required" : undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "isn't a URL";
  }
  if (url.protocol !== "https:") return "must use https://";
  if (url.username || url.password) return "must not carry a user name or password";
  if (url.search || url.hash) return "must not have a ?query or #fragment";
  return undefined;
}

/**
 * The draft as the request body, or each field's problem. `known` profiles are the ones the form
 * offers; a profile left blank is sent as `[]` only when it allowed tools before (`before`), so
 * clearing a field removes that grant and untouched profiles stay as they are.
 */
export function parseDraft(
  draft: McpServerDraft,
  before: Readonly<Record<string, string>> = {},
):
  | { ok: true; server: string; body: McpServerPut }
  | { ok: false; problems: Record<string, string> } {
  const problems: Record<string, string> = {};
  const id = draft.id.trim();
  if (!MCP_SERVER_NAME.test(id))
    problems.id = "starts with a lowercase letter: lowercase letters, digits and -, up to 63";
  for (const [field, required] of [
    ["resource", true],
    ["endpoint", false],
    ["issuer", true],
    ["tokenEndpoint", true],
    ["revocationEndpoint", false],
  ] as const) {
    const problem = urlProblem(draft[field].trim(), required);
    if (problem) problems[field] = problem;
  }
  const clientId = draft.clientId.trim();
  if (!clientId || /\s/.test(clientId)) problems.clientId = "is required, without spaces";
  const scopes = splitList(draft.scopes);
  if (!scopes.length) problems.scopes = "needs at least one OAuth scope";
  else if (scopes.some((s) => !SCOPE_TOKEN.test(s))) problems.scopes = "has a scope with quotes";
  else if (new Set(scopes).size !== scopes.length) problems.scopes = "lists a scope twice";
  const allow: Record<string, string[]> = {};
  for (const [profile, text] of Object.entries(draft.allow)) {
    const tools = splitList(text);
    if (tools.some((t) => t.length > 128 || !MCP_TOOL_NAME.test(t))) {
      problems[`allow.${profile}`] = "lists tools by name: letters, digits, _ . - (no wildcards)";
      continue;
    }
    if (new Set(tools).size !== tools.length) {
      problems[`allow.${profile}`] = "lists a tool twice";
      continue;
    }
    if (tools.length || splitList(before[profile] ?? "").length) allow[profile] = tools;
  }
  if (Object.keys(problems).length) return { ok: false, problems };
  const opt = (v: string) => v.trim() || undefined;
  const endpoint = opt(draft.endpoint);
  const revocationEndpoint = opt(draft.revocationEndpoint);
  return {
    ok: true,
    server: id,
    body: {
      resource: draft.resource.trim(),
      ...(endpoint ? { endpoint } : {}),
      issuer: draft.issuer.trim(),
      tokenEndpoint: draft.tokenEndpoint.trim(),
      ...(revocationEndpoint ? { revocationEndpoint } : {}),
      clientId,
      scopes,
      ...(draft.grant === "requester" ? { grant: "requester" as const } : {}),
      ...(draft.revocationCascades ? {} : { revocationCascades: false }),
      ...(Object.keys(allow).length ? { allow } : {}),
    },
  };
}

/** The profiles that allow any tool on `server`, by name. */
export function profilesFor(setup: McpSetup | undefined, server: string): McpProfileAllowlist[] {
  return (setup?.profiles ?? []).filter((p) => p.grants.some((g) => g.server === server));
}

/** The tools `profile` allows on `server`. */
export function toolsFor(p: McpProfileAllowlist, server: string): string[] {
  return p.grants.find((g) => g.server === server)?.tools ?? [];
}

/** What a saved change means for the running factory, in a sentence. */
export function savedText(r: McpSaveResult): string {
  if (!r.restartRequired) return `${r.server}: nothing changed.`;
  return `${r.server} ${r.created ? "added" : "updated"} in .factory/ (${r.changes
    .filter((c) => c.action !== "unchanged")
    .map((c) => c.path)
    .join(", ")}). Restart factory up to deploy it to the MCP gateway, then connect and test it.`;
}
