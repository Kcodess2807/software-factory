/**
 * Synthetic MCP setup demo data, in the shapes of `MCP_SETUP_ROUTES`: the demo's three servers
 * (`DEMO_SERVERS`) as factory.yaml would declare them, three task profiles' tool allowlists, and
 * a live test whose outcome follows the demo's connections:
 *
 * - `github` (the team's grant): passes, every allowlisted tool offered.
 * - `linear` (each requester's own grant): passes, but one allowlisted tool isn't offered.
 * - `sentry` (no grant yet): fails at the handshake, "connect it first".
 * - a server added in the demo is saved but not deployed until a restart, as on a real factory.
 *
 * Fake data only: every host is under `example.test`; no token exists anywhere here.
 */
import type {
  McpProfileAllowlist,
  McpSaveResult,
  McpServerPut,
  McpServerSetup,
  McpSetup,
  McpTestCheck,
  McpTestRequest,
  McpTestResult,
} from "../../model/mcp-setup.ts";
import { DEMO_SERVERS } from "./connections.ts";

const DEMO_CLIENT = "https://factory.example.test/oauth/client.json";

const seedServers = (): McpServerSetup[] =>
  DEMO_SERVERS.map((s) => ({
    id: s.name,
    resource: s.resource,
    issuer: `https://auth.${s.name}.example.test`,
    tokenEndpoint: `https://auth.${s.name}.example.test/oauth/token`,
    clientId: DEMO_CLIENT,
    scopes: [...s.scopes],
    ...(s.grant ? { grant: s.grant } : {}),
    configured: true,
    deployed: true,
  }));

const seedProfiles = (): McpProfileAllowlist[] => [
  {
    profile: "bugfix-small",
    workflows: ["dev.issue-to-pr"],
    grants: [{ server: "github", tools: ["get_file_contents", "create_pull_request"] }],
  },
  {
    profile: "pm-spec",
    workflows: ["pm.spec"],
    grants: [{ server: "linear", tools: ["list_issues", "create_issue", "update_issue"] }],
  },
  {
    profile: "triage",
    workflows: ["dev.issue-to-pr", "sre.investigate"],
    grants: [
      { server: "github", tools: ["get_issue", "list_issues"] },
      { server: "sentry", tools: ["get_issue_details", "list_events"] },
    ],
  },
];

/** What each demo server offers upstream. */
const OFFERED: Record<string, { name: string; description: string }[]> = {
  github: [
    { name: "get_issue", description: "Read one issue" },
    { name: "list_issues", description: "List a repository's issues" },
    { name: "get_file_contents", description: "Read a file at a ref" },
    { name: "create_pull_request", description: "Open a pull request" },
    { name: "delete_repository", description: "Delete a repository" },
  ],
  linear: [
    { name: "list_issues", description: "List issues in a team" },
    { name: "create_issue", description: "Create an issue" },
  ],
};

/** Demo latency, per server, in milliseconds. */
const LATENCY: Record<string, number> = { github: 184, linear: 236, sentry: 97 };

export type DemoMcpSetup = {
  get(writable: boolean, testable: boolean): McpSetup;
  save(server: string, put: McpServerPut): McpSaveResult;
  test(server: string, request: McpTestRequest, at: number): McpTestResult | undefined;
};

export function createDemoMcpSetup(): DemoMcpSetup {
  const servers = new Map(seedServers().map((s) => [s.id, s]));
  const profiles = new Map(seedProfiles().map((p) => [p.profile, p]));

  function scope(server: string, request: McpTestRequest): { profile: string; tools: string[] } {
    if (request.profile) {
      const p = profiles.get(request.profile);
      return {
        profile: request.profile,
        tools: [...(p?.grants.find((g) => g.server === server)?.tools ?? [])],
      };
    }
    const tools = new Set<string>();
    for (const p of profiles.values())
      if (!request.workflow || p.workflows.includes(request.workflow))
        for (const g of p.grants) if (g.server === server) for (const t of g.tools) tools.add(t);
    return {
      profile: request.workflow ? `workflow-${request.workflow}` : "connection-test",
      tools: [...tools].sort(),
    };
  }

  return {
    get(writable, testable) {
      return {
        writable,
        ...(writable
          ? {}
          : { readOnly: { code: "role", reason: "Your role can't add MCP servers here." } }),
        testable,
        servers: [...servers.values()]
          .map((s) => ({ ...s, scopes: [...s.scopes] }))
          .sort((a, b) => a.id.localeCompare(b.id)),
        profiles: [...profiles.values()].map((p) => ({
          ...p,
          workflows: [...p.workflows],
          grants: p.grants.map((g) => ({ ...g, tools: [...g.tools] })),
        })),
      };
    },

    save(server, put) {
      const existing = servers.get(server);
      servers.set(server, {
        id: server,
        resource: put.resource,
        ...(put.endpoint ? { endpoint: put.endpoint } : {}),
        issuer: put.issuer,
        tokenEndpoint: put.tokenEndpoint,
        ...(put.revocationEndpoint ? { revocationEndpoint: put.revocationEndpoint } : {}),
        clientId: put.clientId,
        scopes: [...put.scopes],
        ...(put.grant ? { grant: put.grant } : {}),
        ...(put.revocationCascades === undefined
          ? {}
          : { revocationCascades: put.revocationCascades }),
        configured: true,
        // The demo's gateway, like a real one, takes new servers at the next restart
        deployed: existing?.deployed ?? false,
      });
      const changes = [{ path: "factory.yaml", action: existing ? "update" : "create" }];
      for (const [name, tools] of Object.entries(put.allow ?? {})) {
        const p = profiles.get(name);
        if (!p) continue;
        const others = p.grants.filter((g) => g.server !== server);
        p.grants = tools.length ? [...others, { server, tools: [...tools] }] : others;
        changes.push({ path: `profiles/${name}.yaml`, action: "update" });
      }
      return { server, created: !existing, changes, restartRequired: true };
    },

    test(server, request, at) {
      const s = servers.get(server);
      if (!s) return undefined;
      const { profile, tools } = scope(server, request);
      const checks: McpTestCheck[] = [
        { check: "configured", status: "pass", message: `${server} is in factory.yaml` },
      ];
      const base = {
        server,
        ...(request.profile ? { profile: request.profile } : {}),
        ...(request.workflow ? { workflow: request.workflow } : {}),
        identity: { profile, tools },
        tools: [] as McpTestResult["tools"],
        missing: [] as string[],
        testedAt: new Date(at).toISOString(),
      };
      const skip = (names: string[]) => {
        for (const check of names) checks.push({ check, status: "skip", message: "not run" });
      };
      if (!s.deployed) {
        checks.push({
          check: "deployed",
          status: "fail",
          message: `${server} is saved but not in the running gateway: restart factory up to deploy it`,
        });
        skip(["allowlist", "handshake", "scoped", "coverage"]);
        return { ok: false, ...base, checks };
      }
      checks.push({
        check: "deployed",
        status: "pass",
        message: "in the running gateway deployment",
      });
      if (!tools.length) {
        checks.push({
          check: "allowlist",
          status: "fail",
          message: `no task profile allows any tool on ${server}`,
        });
        skip(["handshake", "scoped", "coverage"]);
        return { ok: false, ...base, checks };
      }
      checks.push({
        check: "allowlist",
        status: "pass",
        message: `the test identity may see ${tools.length} tool${tools.length === 1 ? "" : "s"}`,
      });
      const latencyMs = LATENCY[server] ?? 150;
      const subject = "bot:acme";
      const offered = OFFERED[server];
      if (!offered) {
        checks.push({
          check: "handshake",
          status: "fail",
          message: "nobody has connected this server yet: connect it, then test again",
        });
        skip(["scoped", "coverage"]);
        return { ok: false, ...base, identity: { ...base.identity, subject }, latencyMs, checks };
      }
      checks.push({
        check: "handshake",
        status: "pass",
        message: `initialize and tools/list answered in ${latencyMs} ms`,
      });
      // The gateway filters by the run token: only allowlisted tools come back
      const visible = offered.filter((t) => tools.includes(t.name));
      const missing = tools.filter((t) => !offered.some((o) => o.name === t));
      checks.push({
        check: "scoped",
        status: "pass",
        message: "only allowlisted tools were visible",
      });
      checks.push(
        missing.length
          ? {
              check: "coverage",
              status: "warn",
              message: `${missing.length} allowlisted tool${missing.length === 1 ? " isn't" : "s aren't"} offered by the server: ${missing.join(", ")}`,
            }
          : { check: "coverage", status: "pass", message: "every allowlisted tool is offered" },
      );
      return {
        ok: true,
        ...base,
        identity: { ...base.identity, subject, ttlSeconds: 60 },
        latencyMs,
        tools: visible.map((t) => ({ ...t })).sort((a, b) => a.name.localeCompare(b.name)),
        missing,
        checks,
      };
    },
  };
}
