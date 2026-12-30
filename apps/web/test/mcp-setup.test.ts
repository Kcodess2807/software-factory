/**
 * MCP server setup and the live connection test on the Connections screen: the form's parsing
 * (the server's rules, said before sending), the team demo's seeded servers, saves and tests, the
 * HTTP client's routes, and what the screen shows with and without MCP configured.
 */
import type { ConnectionsResponse } from "@agentrail/contracts";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { McpServerForm, TestResult } from "../src/components/team/McpSetup.tsx";
import { type FactoryClient, NO_MCP } from "../src/data/client.ts";
import { createDemoConnections } from "../src/data/demo/connections.ts";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import { FactoryProvider } from "../src/data/react.tsx";
import { createTeamHttp } from "../src/data/team-http.ts";
import { soloViewer } from "../src/model/access.ts";
import {
  draftOf,
  emptyDraft,
  isMcpSetup,
  isMcpTestResult,
  type McpServerSetup,
  type McpSetup,
  parseDraft,
  savedText,
} from "../src/model/mcp-setup.ts";
import { ConnectionsScreen } from "../src/screens/ConnectionsScreen.tsx";
import { manualScheduler, NOW } from "./helpers.ts";

const Provider = FactoryProvider as (p: {
  client: FactoryClient;
  children?: ReactNode;
}) => ReactNode;
const within = (client: unknown, el: ReactNode) =>
  renderToStaticMarkup(createElement(Provider, { client: client as FactoryClient }, el) as never);

const GOOD = {
  ...emptyDraft(),
  id: "docs",
  resource: "https://mcp.docs.example.test/mcp",
  issuer: "https://auth.docs.example.test",
  tokenEndpoint: "https://auth.docs.example.test/token",
  clientId: "https://factory.example.test/client.json",
  scopes: "docs.read, docs.search",
  allow: { triage: "search_docs get_page", "pm-spec": "" },
};

describe("the Add MCP server form's parsing", () => {
  it("turns a good draft into the request body", () => {
    const parsed = parseDraft(GOOD);
    expect(parsed).toEqual({
      ok: true,
      server: "docs",
      body: {
        resource: "https://mcp.docs.example.test/mcp",
        issuer: "https://auth.docs.example.test",
        tokenEndpoint: "https://auth.docs.example.test/token",
        clientId: "https://factory.example.test/client.json",
        scopes: ["docs.read", "docs.search"],
        // A profile left blank that had no tools before isn't sent
        allow: { triage: ["search_docs", "get_page"] },
      },
    });
  });

  it("sends an empty list for a profile cleared since it was loaded", () => {
    const parsed = parseDraft({ ...GOOD, allow: { triage: "" } }, { triage: "get_issue" });
    expect(parsed.ok && parsed.body.allow).toEqual({ triage: [] });
  });

  it("says each field's problem", () => {
    const parsed = parseDraft({
      ...GOOD,
      id: "Docs",
      resource: "http://mcp.docs.example.test",
      issuer: "https://u:p@auth.example.test",
      tokenEndpoint: "https://auth.example.test/token?secret=1",
      clientId: "has space",
      scopes: "",
      allow: { triage: "search_* get_page" },
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok)
      expect(Object.keys(parsed.problems).sort()).toEqual([
        "allow.triage",
        "clientId",
        "id",
        "issuer",
        "resource",
        "scopes",
        "tokenEndpoint",
      ]);
  });
});

describe("MCP setup over the team demo", () => {
  it("seeds three servers with profile allowlists, and lets an admin add and test", async () => {
    const f = createFixtureClient({ scheduler: manualScheduler(), team: true });
    f.setActingAs("u_avery");
    const setup = await f.getMcpSetup?.();
    expect(setup?.ok && isMcpSetup(setup.value)).toBe(true);
    if (!setup?.ok) throw new Error("no setup");
    expect(setup.value.writable).toBe(true);
    expect(setup.value.testable).toBe(true);
    expect(setup.value.servers.map((s) => [s.id, s.deployed])).toEqual([
      ["github", true],
      ["linear", true],
      ["sentry", true],
    ]);

    const github = await f.testMcpConnection?.("github", { profile: "triage" });
    expect(github?.ok && isMcpTestResult(github.value)).toBe(true);
    if (!github?.ok) throw new Error("no test");
    expect(github.value.ok).toBe(true);
    // Only the profile's tools: delete_repository is offered upstream but never visible
    expect(github.value.tools.map((t) => t.name)).toEqual(["get_issue", "list_issues"]);
    expect(github.value.identity).toMatchObject({ subject: "bot:acme", ttlSeconds: 60 });

    const linear = await f.testMcpConnection?.("linear", { profile: "pm-spec" });
    expect(linear?.ok && linear.value.missing).toEqual(["update_issue"]);
    const sentry = await f.testMcpConnection?.("sentry", {});
    expect(sentry?.ok && sentry.value.ok).toBe(false);
    expect(
      sentry?.ok && sentry.value.checks.find((c) => c.check === "handshake")?.message,
    ).toContain("connect it");

    const parsed = parseDraft(GOOD);
    if (!parsed.ok) throw new Error("bad draft");
    const saved = await f.saveMcpServer?.(parsed.server, parsed.body);
    expect(saved?.ok).toBe(true);
    if (saved?.ok) expect(savedText(saved.value)).toContain("Restart factory up");
    const docs = await f.testMcpConnection?.("docs", {});
    expect(docs?.ok && docs.value.checks.find((c) => c.check === "deployed")?.status).toBe("fail");
  });

  it("refuses a requester the save but lets them test; a replica neither", async () => {
    const f = createFixtureClient({ scheduler: manualScheduler(), team: true });
    f.setActingAs("u_marco");
    const setup = await f.getMcpSetup?.();
    expect(setup?.ok && setup.value.writable).toBe(false);
    const parsed = parseDraft(GOOD);
    if (!parsed.ok) throw new Error("bad draft");
    expect((await f.saveMcpServer?.(parsed.server, parsed.body))?.ok).toBe(false);
    expect((await f.testMcpConnection?.("github", {}))?.ok).toBe(true);
    const r = createFixtureClient({ scheduler: manualScheduler(), node: "replica" });
    const ro = await r.getMcpSetup?.();
    expect(ro?.ok && ro.value.readOnly?.code).toBe("replica");
    expect((await r.testMcpConnection?.("github", {}))?.ok).toBe(false);
  });
});

describe("the HTTP client's MCP setup calls", () => {
  it("reads, saves and tests on the setup routes, and keeps field problems", async () => {
    const hits: { method: string; path: string; body?: unknown }[] = [];
    const setup: McpSetup = { writable: true, testable: true, servers: [], profiles: [] };
    const http = createTeamHttp({
      fetch: async (input, init) => {
        const path = new URL(input).pathname;
        const method = init?.method ?? "GET";
        hits.push({ method, path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
        if (method === "GET") return Response.json(setup);
        if (method === "PUT")
          return Response.json(
            {
              ok: false,
              error: "resource must use https://",
              problems: [{ field: "resource", message: "must use https://" }],
            },
            { status: 400 },
          );
        return Response.json({
          ok: true,
          server: "github",
          identity: { profile: "triage", tools: ["get_issue"] },
          tools: [{ name: "get_issue" }],
          missing: [],
          checks: [{ check: "handshake", status: "pass", message: "ok" }],
          testedAt: new Date(NOW).toISOString(),
        });
      },
      url: (p) => `http://127.0.0.1:1${p}`,
      routes: {} as never,
      viewer: soloViewer("alice"),
      newKey: () => "k",
    });
    expect(await http.getMcpSetup?.()).toEqual({ ok: true, value: setup });
    const saved = await http.saveMcpServer?.("docs", { ...parseDraftBody() });
    expect(saved).toEqual({
      ok: false,
      error: "resource must use https://",
      problems: [{ field: "resource", message: "must use https://" }],
    });
    const tested = await http.testMcpConnection?.("github", { profile: "triage" });
    expect(tested?.ok && tested.value.tools).toEqual([{ name: "get_issue" }]);
    expect(hits.map((h) => `${h.method} ${h.path}`)).toEqual([
      "GET /api/v0/mcp/servers",
      "PUT /api/v0/mcp/servers/docs",
      "POST /api/v0/connections/github/test",
    ]);
    expect(hits[2]?.body).toEqual({ profile: "triage" });
    expect(await http.testMcpConnection?.("Bad Name", {})).toMatchObject({ ok: false });
  });
});

function parseDraftBody() {
  const parsed = parseDraft(GOOD);
  if (!parsed.ok) throw new Error("bad draft");
  return parsed.body;
}

describe("the Connections screen with MCP setup", () => {
  const team = () => {
    const f = createFixtureClient({ scheduler: manualScheduler(), team: true });
    f.setActingAs("u_avery");
    return f;
  };
  const SETUP: McpSetup = {
    writable: true,
    testable: true,
    servers: [
      {
        id: "github",
        resource: "https://mcp.github.example.test/",
        issuer: "https://auth.github.example.test",
        tokenEndpoint: "https://auth.github.example.test/token",
        clientId: "c",
        scopes: ["repo"],
        configured: true,
        deployed: true,
      },
      {
        id: "docs",
        resource: "https://mcp.docs.example.test/mcp",
        issuer: "https://auth.docs.example.test",
        tokenEndpoint: "https://auth.docs.example.test/token",
        clientId: "c",
        scopes: ["docs.read"],
        configured: true,
        deployed: false,
      },
    ],
    profiles: [
      {
        profile: "triage",
        workflows: ["dev.issue-to-pr"],
        grants: [{ server: "github", tools: ["get_issue", "list_issues"] }],
      },
    ],
  };
  const LIST: ConnectionsResponse = createDemoConnections(() => NOW).list("u_avery");

  it("offers Add MCP server instead of the YAML dead end when nothing is configured", () => {
    const m = within(
      team(),
      createElement(ConnectionsScreen, {
        live: { data: undefined, error: NO_MCP, reload: () => {} },
        mcp: SETUP,
      }),
    );
    expect(m).toContain("data-mcp-add");
    expect(m).toContain("Add MCP server");
    expect(m).not.toContain("restart <code>factory up</code>. Then connect");
  });

  it("after the first save, shows the saved server awaiting a restart, not the empty state", () => {
    const m = within(
      team(),
      createElement(ConnectionsScreen, {
        live: { data: undefined, error: NO_MCP, reload: () => {} },
        mcp: { ...SETUP, servers: SETUP.servers.filter((s) => s.id === "docs") },
      }),
    );
    expect(m).toContain('data-server-pending="docs"');
    expect(m).not.toContain("No MCP servers configured");
    expect(m).toContain("data-mcp-add");
  });

  it("keeps the YAML instructions, with the reason, for a viewer who can't add", () => {
    const m = within(
      team(),
      createElement(ConnectionsScreen, {
        live: { data: undefined, error: NO_MCP, reload: () => {} },
        mcp: {
          ...SETUP,
          servers: [],
          writable: false,
          readOnly: { code: "replica", reason: "This is a read-only replica." },
        },
      }),
    );
    expect(m).not.toContain("data-mcp-add");
    expect(m).toContain("This is a read-only replica.");
    expect(m).toContain("integrations.mcp");
  });

  it("shows each server's allowlists, a Test connection, and saved servers awaiting a restart", () => {
    const m = within(
      team(),
      createElement(ConnectionsScreen, {
        live: { data: LIST, error: undefined, reload: () => {} },
        mcp: SETUP,
      }),
    );
    expect(m).toContain('data-mcp-allowlist="github"');
    expect(m).toContain("get_issue, list_issues");
    expect(m).toContain('data-mcp-test="github"');
    expect(m).toContain("Test connection");
    expect(m).toContain('data-mcp-allowlist="none"');
    expect(m).toContain('data-server-pending="docs"');
    expect(m).toContain("restart to deploy");
    expect(m).toContain('data-mcp-edit="github"');
  });

  it("renders a test result's checks, latency, identity and tools", () => {
    const m = within(
      team(),
      createElement(TestResult, {
        result: {
          ok: false,
          server: "github",
          identity: {
            subject: "bot:acme",
            profile: "triage",
            tools: ["get_issue"],
            ttlSeconds: 60,
          },
          latencyMs: 184,
          tools: [{ name: "get_issue", description: "Read one issue" }],
          missing: [],
          checks: [
            { check: "handshake", status: "pass", message: "answered" },
            { check: "scoped", status: "fail", message: "the gateway isn't filtering" },
          ],
          testedAt: new Date(NOW).toISOString(),
        },
      }),
    );
    expect(m).toContain('data-mcp-test-result="fail"');
    expect(m).toContain("184 ms");
    expect(m).toContain("bot:acme");
    expect(m).toContain('data-check="scoped" data-status="fail"');
    expect(m).toContain("get_issue");
  });

  describe("editing a server that says whether revoking a token ends its connection", () => {
    const tracker: McpServerSetup = {
      id: "tracker",
      resource: "https://mcp.tracker.example.test/mcp",
      endpoint: "https://eu.tracker.example.test/mcp",
      issuer: "https://auth.tracker.example.test",
      tokenEndpoint: "https://auth.tracker.example.test/token",
      revocationEndpoint: "https://auth.tracker.example.test/revoke",
      clientId: "c",
      scopes: ["issues.read"],
      grant: "requester",
      revocationCascades: false,
      configured: true,
      deployed: true,
    };
    const form = (server?: McpServerSetup) =>
      within(
        team(),
        createElement(McpServerForm, {
          setup: SETUP,
          ...(server ? { server } : {}),
          onSaved: () => {},
          onCancel: () => {},
        }),
      );

    it("sends every field back when nothing was edited", () => {
      const parsed = parseDraft(draftOf(tracker, []));
      const { id, configured: _, deployed: _d, ...fields } = tracker;
      expect(parsed).toEqual({ ok: true, server: id, body: fields });
    });

    it("leaves the setting out when it is the default", () => {
      for (const revocationCascades of [undefined, true]) {
        const { revocationCascades: _, ...rest } = tracker;
        const server = revocationCascades === undefined ? rest : { ...rest, revocationCascades };
        const parsed = parseDraft(draftOf(server, []));
        expect(parsed.ok && "revocationCascades" in parsed.body).toBe(false);
      }
    });

    it("shows the setting for a server with a revocation endpoint, and only then", () => {
      expect(form(tracker)).toContain("The connection stays");
      expect(form({ ...tracker, revocationCascades: true })).toContain(
        "The connection may end too",
      );
      expect(form()).not.toContain("access token is revoked");
    });

    it("keeps it in the demo", async () => {
      const f = team();
      const parsed = parseDraft(draftOf(tracker, []));
      if (!parsed.ok) throw new Error("bad draft");
      expect((await f.saveMcpServer?.(parsed.server, parsed.body))?.ok).toBe(true);
      const setup = await f.getMcpSetup?.();
      expect(setup?.ok && setup.value.servers.find((s) => s.id === "tracker")).toMatchObject({
        revocationCascades: false,
      });
    });
  });

  it("draftOf fills the form from a server and its profiles", () => {
    const github = SETUP.servers[0];
    if (!github) throw new Error("no server");
    expect(draftOf(github, SETUP.profiles)).toMatchObject({
      id: "github",
      scopes: "repo",
      allow: { triage: "get_issue, list_issues" },
    });
  });
});
