// MCP server setup and the live connection test (MCP_SETUP_ROUTES): strict URL and config
// validation, the writes to factory.yaml and the task profiles, read-only answers, the scoped
// allowlist the probe gets, credential redaction, and the test's pass/fail diagnostics.
// Synthetic data only: every host is under example.com, every token is fake.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_VERSION } from "@agentrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  MCP_SETUP_ROUTES,
  type McpProbeInput,
  type McpProbeResult,
  type McpServerPutResponse,
  type McpSetupOptions,
  type McpSetupResponse,
  type McpTestResponse,
  redactMessage,
} from "../src/index.ts";
import { parseServerPut, redactUrl, scopeTools } from "../src/mcp-setup-routes.ts";
import { ALICE, soloApp, type TeamApp, teamApp, teamDirectory } from "./team-app.ts";

const FAKE_JWT = [
  "eyJhbGciOiJFUzI1NiIsInR5cCI6InJ1bitqd3QifQ",
  "eyJzdWIiOiJydW46dGVzdC1ydW4ifQ",
  "c2lnbmF0dXJlLWZha2U",
].join(".");
const FAKE_BEARER = `Bearer ${FAKE_JWT}`;
const FAKE_GH = "ghp_testtoken0123456789abcdef0123456789";

const temps: string[] = [];
const apps: TeamApp[] = [];
afterEach(() => {
  while (apps.length) apps.pop()?.close();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const FACTORY = `# The factory: comments survive an MCP server save.
apiVersion: ${API_VERSION}
kind: Factory
metadata:
  name: acme
spec:
  pools:
    local:
      providers:
        - type: docker
          isolation: container
  routing:
    - default: local
  integrations:
    mcp:
      servers:
        tracker:
          resource: https://mcp.tracker.example.com/mcp
          issuer: https://auth.tracker.example.com
          token_endpoint: https://auth.tracker.example.com/token
          client_id: https://factory.example.com/client.json
          scopes: [issues.read]
`;

const profile = (name: string, mcp: string) => `# ${name}: keep this comment
apiVersion: ${API_VERSION}
kind: TaskProfile
metadata:
  name: ${name}
spec:
  match: "work.domain == 'software'"
${mcp}  context:
    budget_tokens: 8000
`;

const WORKFLOW = `apiVersion: ${API_VERSION}
kind: WorkflowTemplate
metadata:
  name: triage
  domain: software
  version: 1
spec:
  profiles: [triager]
  stages:
    - id: verify
      kind: gate
      gates: [typecheck]
`;

/** A `.factory/` with the `tracker` server, two profiles and one workflow. */
function workspace(factory = FACTORY): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-mcp-setup-"));
  temps.push(dir);
  const f = join(dir, ".factory");
  mkdirSync(join(f, "profiles"), { recursive: true });
  mkdirSync(join(f, "workflows"), { recursive: true });
  writeFileSync(join(f, "factory.yaml"), factory);
  writeFileSync(
    join(f, "profiles", "triager.yaml"),
    profile("triager", "  mcp:\n    - server: tracker\n      tools: [list_issues, get_issue]\n"),
  );
  writeFileSync(
    join(f, "profiles", "fixer.yaml"),
    profile("fixer", "  mcp:\n    - server: tracker\n      tools: [get_issue, add_comment]\n"),
  );
  writeFileSync(join(f, "workflows", "triage.yaml"), WORKFLOW);
  return dir;
}

const read = (dir: string, rel: string) => readFileSync(join(dir, ".factory", rel), "utf8");

const GOOD_PUT = {
  resource: "https://mcp.docs.example.com/mcp",
  issuer: "https://auth.docs.example.com",
  tokenEndpoint: "https://auth.docs.example.com/oauth/token",
  clientId: "https://factory.example.com/client.json",
  scopes: ["docs.read"],
  allow: { triager: ["search_docs", "get_page"] },
};

type Probe = NonNullable<McpSetupOptions["probe"]>;

function solo(options: Partial<McpSetupOptions> = {}) {
  const dir = options.factoryDir ?? workspace();
  const call = soloApp({ mcpSetup: { factoryDir: dir, ...options } });
  return { dir, call };
}

const testRoute = (server: string) => MCP_SETUP_ROUTES.test.replace(":server", server);
const serverRoute = (server: string) => MCP_SETUP_ROUTES.server.replace(":server", server);

/** A probe that records what it was asked and answers `answer`. */
function recordingProbe(
  answer: (input: McpProbeInput) => McpProbeResult | Promise<McpProbeResult>,
) {
  const calls: McpProbeInput[] = [];
  const probe: Probe = async (input) => {
    calls.push(input);
    return answer(input);
  };
  return { calls, probe };
}

describe("MCP server config validation", () => {
  const profiles = new Set(["triager", "fixer"]);

  it("accepts a complete, public, https server", () => {
    const parsed = parseServerPut("docs", GOOD_PUT, profiles);
    expect(parsed.ok).toBe(true);
  });

  for (const [label, patch, field] of [
    ["http instead of https", { resource: "http://mcp.docs.example.com/mcp" }, "resource"],
    ["a user name and password", { issuer: "https://user:pass@auth.example.com" }, "issuer"],
    [
      "a query",
      { tokenEndpoint: "https://auth.example.com/token?client_secret=x" },
      "tokenEndpoint",
    ],
    ["a fragment", { resource: "https://mcp.docs.example.com/mcp#frag" }, "resource"],
    ["loopback", { resource: "https://127.0.0.1/mcp" }, "resource"],
    ["localhost", { endpoint: "https://localhost:8443/mcp" }, "endpoint"],
    ["a private address", { resource: "https://10.1.2.3/mcp" }, "resource"],
    ["link-local metadata", { resource: "https://169.254.169.254/latest" }, "resource"],
    ["spaces", { resource: "https://mcp.docs.example.com/ mcp" }, "resource"],
    ["not a URL", { issuer: "auth.example.com" }, "issuer"],
    ["a missing issuer", { issuer: undefined }, "issuer"],
    ["no scopes", { scopes: [] }, "scopes"],
    ["a scope with a space", { scopes: ["docs read"] }, "scopes"],
    ["duplicate scopes", { scopes: ["a", "a"] }, "scopes"],
    ["an empty client id", { clientId: "" }, "clientId"],
    ["a client id with a newline", { clientId: "abc\ndef" }, "clientId"],
    ["an unknown grant", { grant: "everyone" }, "grant"],
    ["a non-boolean revocationCascades", { revocationCascades: "yes" }, "revocationCascades"],
    ["a wildcard tool", { allow: { triager: ["*"] } }, "allow.triager"],
    ["a tool with a slash", { allow: { triager: ["a/b"] } }, "allow.triager"],
    ["a duplicate tool", { allow: { triager: ["x", "x"] } }, "allow.triager"],
    ["an unknown profile", { allow: { ghost: ["x"] } }, "allow.ghost"],
    ["an unknown field", { command: "npx some-mcp-server" }, "command"],
  ] as const) {
    it(`refuses ${label}`, () => {
      const parsed = parseServerPut("docs", { ...GOOD_PUT, ...patch }, profiles);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.problems.map((p) => p.field)).toContain(field);
    });
  }

  for (const name of ["Docs", "1docs", "docs_x", "", "a".repeat(64), "factory-denied"]) {
    it(`refuses the server name ${JSON.stringify(name)}`, () => {
      const parsed = parseServerPut(name, GOOD_PUT, profiles);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.problems[0]?.field).toBe("server");
    });
  }
});

describe("adding and updating an MCP server", () => {
  it("writes the server to factory.yaml and the tools to each profile, keeping comments", async () => {
    const { dir, call } = solo();
    const res = await call(serverRoute("docs"), "PUT", GOOD_PUT);
    expect(res.status).toBe(200);
    const body = (await res.json()) as McpServerPutResponse;
    expect(body).toMatchObject({ ok: true, server: "docs", created: true, restartRequired: true });
    expect(body.changes.map((ch) => ch.path).sort()).toEqual([
      "factory.yaml",
      "profiles/triager.yaml",
    ]);

    const factoryText = read(dir, "factory.yaml");
    expect(factoryText).toContain("# The factory: comments survive an MCP server save.");
    const factory = parseYaml(factoryText);
    expect(factory.spec.integrations.mcp.servers.docs).toEqual({
      resource: GOOD_PUT.resource,
      issuer: GOOD_PUT.issuer,
      token_endpoint: GOOD_PUT.tokenEndpoint,
      client_id: GOOD_PUT.clientId,
      scopes: ["docs.read"],
    });
    // The other server is untouched.
    expect(factory.spec.integrations.mcp.servers.tracker.scopes).toEqual(["issues.read"]);
    const triager = read(dir, "profiles/triager.yaml");
    expect(triager).toContain("# triager: keep this comment");
    expect(parseYaml(triager).spec.mcp).toEqual([
      { server: "tracker", tools: ["list_issues", "get_issue"] },
      { server: "docs", tools: ["search_docs", "get_page"] },
    ]);

    const setup = (await (await call(MCP_SETUP_ROUTES.servers)).json()) as McpSetupResponse;
    expect(setup.writable).toBe(true);
    expect(setup.servers.map((s) => [s.id, s.configured, s.deployed])).toEqual([
      ["docs", true, false],
      ["tracker", true, false],
    ]);
    expect(setup.profiles.find((p) => p.profile === "triager")).toEqual({
      profile: "triager",
      workflows: ["triage"],
      grants: [
        { server: "tracker", tools: ["list_issues", "get_issue"] },
        { server: "docs", tools: ["search_docs", "get_page"] },
      ],
    });
  });

  it("replaces an existing server and removes a profile's grant with an empty list", async () => {
    const { dir, call } = solo();
    const res = await call(serverRoute("tracker"), "PUT", {
      resource: "https://mcp.tracker.example.com/mcp",
      issuer: "https://auth.tracker.example.com",
      tokenEndpoint: "https://auth.tracker.example.com/token",
      clientId: "https://factory.example.com/client.json",
      scopes: ["issues.read", "issues.write"],
      grant: "requester",
      allow: { fixer: [], triager: ["list_issues"] },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as McpServerPutResponse).created).toBe(false);
    const tracker = parseYaml(read(dir, "factory.yaml")).spec.integrations.mcp.servers.tracker;
    expect(tracker.scopes).toEqual(["issues.read", "issues.write"]);
    expect(tracker.grant).toBe("requester");
    // `fixer` had only the tracker grant: spec.mcp goes, as the schema needs (minItems 1).
    expect(parseYaml(read(dir, "profiles/fixer.yaml")).spec.mcp).toBeUndefined();
    expect(parseYaml(read(dir, "profiles/triager.yaml")).spec.mcp).toEqual([
      { server: "tracker", tools: ["list_issues"] },
    ]);
  });

  // #516: a save goes through the form, which sends back what GET showed it.
  describe("edits only what the request changes", () => {
    const COMMENTED = FACTORY.replace(
      "          issuer: https://auth.tracker.example.com\n",
      `          issuer: https://auth.tracker.example.com
          revocation_endpoint: https://auth.tracker.example.com/revoke
          # Their support confirmed it: revoking an access token leaves the refresh token alone.
          revocation_cascades: false
`,
    ).replace(
      "scopes: [issues.read]\n",
      `scopes:
            - issues.read # enough for triage
          grant: team
        # Its issuer and resource have no path.
        wiki:
          resource: https://mcp.wiki.example.com
          issuer: https://auth.wiki.example.com
          token_endpoint: https://auth.wiki.example.com/token
          client_id: wiki-client
          scopes:
            - pages.read
          revocation_cascades: true
`,
    );
    const TRIAGER = profile(
      "triager",
      `  mcp:
    # Ask the docs team before adding a tool that writes.
    - server: wiki
      tools:
        - search_pages
    - server: tracker
      tools:
        - list_issues # paged
        # Reads comments too.
        - get_issue
    - server: chat
      tools:
        - read_channel # public channels only
`,
    );

    function commented() {
      const dir = workspace(COMMENTED);
      writeFileSync(join(dir, ".factory", "profiles", "triager.yaml"), TRIAGER);
      const { call } = solo({ factoryDir: dir });
      /** The request the form sends for `server`: what GET shows, with `patch` typed over it. */
      const save = async (server: string, patch: object = {}) => {
        const setup = (await (await call(MCP_SETUP_ROUTES.servers)).json()) as McpSetupResponse;
        const shown = setup.servers.find((s) => s.id === server);
        if (!shown) throw new Error(`no server ${server}`);
        const { id: _, configured: _c, deployed: _d, ...fields } = shown;
        const allow = Object.fromEntries(
          setup.profiles.flatMap((p) =>
            p.grants.filter((g) => g.server === server).map((g) => [p.profile, g.tools]),
          ),
        );
        return call(serverRoute(server), "PUT", { ...fields, allow, ...patch });
      };
      return { dir, save };
    }

    for (const server of ["tracker", "wiki"])
      it(`writes nothing when ${server} is saved as it is shown`, async () => {
        const { dir, save } = commented();
        const res = await save(server);
        expect(res.status).toBe(200);
        const body = (await res.json()) as McpServerPutResponse;
        expect(body.changes.every((ch) => ch.action === "unchanged")).toBe(true);
        expect(body.restartRequired).toBe(false);
        expect(read(dir, "factory.yaml")).toBe(COMMENTED);
        expect(read(dir, "profiles/triager.yaml")).toBe(TRIAGER);
      });

    it("keeps settings that say the default when the request leaves them out", async () => {
      const { dir, save } = commented();
      expect((await save("tracker", { grant: undefined })).status).toBe(200);
      expect((await save("wiki", { revocationCascades: undefined })).status).toBe(200);
      expect(read(dir, "factory.yaml")).toBe(COMMENTED);
    });

    it("adds a scope and leaves everything else in both files as it is", async () => {
      const { dir, save } = commented();
      const res = await save("tracker", { scopes: ["issues.read", "issues.write"] });
      expect(res.status).toBe(200);
      expect(((await res.json()) as McpServerPutResponse).changes).toContainEqual({
        path: "profiles/triager.yaml",
        action: "unchanged",
      });
      const line = "            - issues.read # enough for triage\n";
      expect(read(dir, "factory.yaml")).toBe(
        COMMENTED.replace(line, `${line}            - issues.write\n`),
      );
      expect(read(dir, "profiles/triager.yaml")).toBe(TRIAGER);
    });

    it("changes a URL, and removes the fields the request leaves out", async () => {
      const { dir, save } = commented();
      const res = await save("tracker", {
        tokenEndpoint: "https://auth.tracker.example.com/v2/token",
        revocationEndpoint: undefined,
        revocationCascades: undefined,
      });
      expect(res.status).toBe(200);
      const text = read(dir, "factory.yaml");
      const { servers } = parseYaml(text).spec.integrations.mcp;
      expect(servers.tracker).toEqual({
        resource: "https://mcp.tracker.example.com/mcp",
        issuer: "https://auth.tracker.example.com",
        token_endpoint: "https://auth.tracker.example.com/v2/token",
        client_id: "https://factory.example.com/client.json",
        scopes: ["issues.read"],
        grant: "team",
      });
      expect(servers.wiki).toEqual(parseYaml(COMMENTED).spec.integrations.mcp.servers.wiki);
      expect(text).toContain("- issues.read # enough for triage");
      expect(text).toContain("# Its issuer and resource have no path.");
    });

    it("changes one server's tools and keeps the others' grants, order and comments", async () => {
      const { dir, save } = commented();
      const allow = { triager: ["get_issue", "add_comment"] };
      expect((await save("tracker", { allow })).status).toBe(200);
      expect(read(dir, "factory.yaml")).toBe(COMMENTED);
      expect(read(dir, "profiles/triager.yaml")).toBe(
        TRIAGER.replace("        - list_issues # paged\n", "").replace(
          "        - get_issue\n",
          "        - get_issue\n        - add_comment\n",
        ),
      );
    });

    it("removes one server's grant and keeps the others", async () => {
      const { dir, save } = commented();
      expect((await save("tracker", { allow: { triager: [] } })).status).toBe(200);
      const text = read(dir, "profiles/triager.yaml");
      expect(parseYaml(text).spec.mcp).toEqual([
        { server: "wiki", tools: ["search_pages"] },
        { server: "chat", tools: ["read_channel"] },
      ]);
      expect(text).toContain("# Ask the docs team before adding a tool that writes.");
      expect(text).toContain("- read_channel # public channels only");
    });

    it("keeps the next server's comment when the removed grant ends with one", async () => {
      const { dir, save } = commented();
      const path = join(dir, ".factory", "profiles", "triager.yaml");
      writeFileSync(
        path,
        TRIAGER.replace(
          "        - get_issue\n",
          "        - get_issue\n        # Not close_issue.\n    # Chat is read only.\n",
        ),
      );
      expect((await save("tracker", { allow: { triager: [] } })).status).toBe(200);
      expect(read(dir, "profiles/triager.yaml")).toMatch(
        /# Chat is read only\.\n +- server: chat\n/,
      );
    });

    it("merges a server's repeated grants into the one the request names", async () => {
      const { dir, save } = commented();
      const path = join(dir, ".factory", "profiles", "triager.yaml");
      const again = "    - server: tracker\n      tools: [add_comment]\n";
      writeFileSync(path, TRIAGER.replace("  context:\n", `${again}  context:\n`));
      expect((await save("tracker", { allow: { triager: ["get_issue"] } })).status).toBe(200);
      expect(parseYaml(read(dir, "profiles/triager.yaml")).spec.mcp).toEqual([
        { server: "wiki", tools: ["search_pages"] },
        { server: "tracker", tools: ["get_issue"] },
        { server: "chat", tools: ["read_channel"] },
      ]);
    });

    it("changes one server's tools when another's are an alias of them", async () => {
      // With the anchor name used once, and used again by the server that is edited.
      for (const name of ["other", "tools"]) {
        const { dir, save } = commented();
        const path = join(dir, ".factory", "profiles", "triager.yaml");
        const mcp = `  mcp:
    - server: wiki
      tools: &${name} [search_pages]
    - server: tracker
      tools: &tools [get_issue]
    - server: chat
      tools: *tools
`;
        for (const tools of [["list_issues"], []]) {
          writeFileSync(path, profile("triager", mcp));
          expect((await save("tracker", { allow: { triager: tools } })).status).toBe(200);
          expect(parseYaml(read(dir, "profiles/triager.yaml")).spec.mcp).toEqual([
            { server: "wiki", tools: ["search_pages"] },
            ...(tools.length ? [{ server: "tracker", tools }] : []),
            { server: "chat", tools: ["get_issue"] },
          ]);
        }
      }
    });

    it("refuses an edit that would point another server's alias at an earlier anchor", async () => {
      const { dir, save } = commented();
      const text = COMMENTED.replace("name: acme", "name: &client acme")
        .replace("client_id: https:", "client_id: &client https:")
        .replace("client_id: wiki-client", "client_id: *client");
      writeFileSync(join(dir, ".factory", "factory.yaml"), text);
      expect((await save("tracker", { clientId: "another-client" })).status).toBe(422);
      expect(read(dir, "factory.yaml")).toBe(text);
    });

    it("removes a value the server inherits through a YAML 1.1 merge key", async () => {
      // Once inherited only, and once under a line of its own that says the same.
      for (const own of ["", "          revocation_cascades: false\n"]) {
        const { dir, save } = commented();
        const merged = `%YAML 1.1\n---\n${COMMENTED.replace(
          "          revocation_cascades: false\n",
          `          <<: { revocation_cascades: false, endpoint: "https://eu.example.com/mcp" }\n${own}`,
        )}`;
        writeFileSync(join(dir, ".factory", "factory.yaml"), merged);
        expect((await save("tracker")).status).toBe(200);
        expect(read(dir, "factory.yaml")).toBe(merged);

        const cleared = { revocationCascades: undefined, endpoint: undefined };
        expect((await save("tracker", cleared)).status).toBe(200);
        const { tracker, wiki } = parseYaml(read(dir, "factory.yaml")).spec.integrations.mcp
          .servers;
        expect(tracker.revocation_cascades ?? true).toBe(true);
        expect(tracker.endpoint).toBeUndefined();
        expect(tracker.scopes).toEqual(["issues.read"]);
        expect(wiki).toEqual(parseYaml(COMMENTED).spec.integrations.mcp.servers.wiki);
      }
    });

    it("edits around a value two servers share, and refuses to change it for both", async () => {
      const { dir, save } = commented();
      const shared = COMMENTED.replace(
        "client_id: https://factory.example.com/client.json",
        "client_id: &client https://factory.example.com/client.json",
      ).replace("client_id: wiki-client", "client_id: *client");
      writeFileSync(join(dir, ".factory", "factory.yaml"), shared);

      const refused = await save("tracker", { clientId: "another-client" });
      expect(refused.status).toBe(422);
      expect(((await refused.json()) as { error: string }).error).toContain("client");
      expect(read(dir, "factory.yaml")).toBe(shared);

      expect((await save("tracker", { scopes: ["issues.write"] })).status).toBe(200);
      const text = read(dir, "factory.yaml");
      expect(text).toContain("client_id: &client https://factory.example.com/client.json");
      expect(text).toContain("client_id: *client");
      expect(parseYaml(text).spec.integrations.mcp.servers.tracker.scopes).toEqual([
        "issues.write",
      ]);

      // The server that uses the alias can have its own value.
      expect((await save("wiki", { clientId: "wiki-client" })).status).toBe(200);
      const { tracker, wiki } = parseYaml(read(dir, "factory.yaml")).spec.integrations.mcp.servers;
      expect([tracker.client_id, wiki.client_id]).toEqual([
        "https://factory.example.com/client.json",
        "wiki-client",
      ]);
    });
  });

  it("refuses an invalid server with every problem and writes nothing", async () => {
    const { dir, call } = solo();
    const before = read(dir, "factory.yaml");
    const res = await call(serverRoute("docs"), "PUT", {
      ...GOOD_PUT,
      resource: "http://127.0.0.1:9000/mcp",
      scopes: [],
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string; problems: { field: string }[] };
    expect(body.code).toBe("invalid_server");
    expect(body.problems.map((p) => p.field).sort()).toEqual(["resource", "scopes"]);
    expect(read(dir, "factory.yaml")).toBe(before);
  });

  it("refuses a second server with the same resource", async () => {
    const { call } = solo();
    const res = await call(serverRoute("docs"), "PUT", {
      ...GOOD_PUT,
      resource: "https://mcp.tracker.example.com/mcp",
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("tracker");
  });

  it("needs a JSON body", async () => {
    const { call } = solo();
    expect((await call(serverRoute("docs"), "PUT")).status).toBe(415);
  });

  it("answers 405 with Allow for the wrong method", async () => {
    const { call } = solo();
    const res = await call(serverRoute("docs"), "POST", GOOD_PUT);
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("PUT");
  });
});

describe("read-only setups", () => {
  it("a demo reads but refuses writes, saying why", async () => {
    const { dir, call } = solo({ writable: false });
    const setup = (await (await call(MCP_SETUP_ROUTES.servers)).json()) as McpSetupResponse;
    expect(setup.writable).toBe(false);
    expect(setup.readOnly?.code).toBe("demo");
    const before = read(dir, "factory.yaml");
    const res = await call(serverRoute("docs"), "PUT", GOOD_PUT);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("demo");
    expect(read(dir, "factory.yaml")).toBe(before);
  });

  it("a factory with no .factory/ says it has nothing to write", async () => {
    const call = soloApp({ mcpSetup: {} });
    const setup = (await (await call(MCP_SETUP_ROUTES.servers)).json()) as McpSetupResponse;
    expect(setup).toMatchObject({ writable: false, servers: [], profiles: [] });
    expect(setup.readOnly?.code).toBe("no_config");
    expect((await call(serverRoute("docs"), "PUT", GOOD_PUT)).status).toBe(403);
  });

  it("a teammate without the roles sees why, and may neither save nor test", async () => {
    const dir = workspace();
    const { probe, calls } = recordingProbe(() => ({ ok: true, tools: [] }));
    const app = await teamApp(
      { mcpSetup: { factoryDir: dir, probe, deployed: () => ["tracker"] } },
      teamDirectory("viewer"),
    );
    apps.push(app);
    const setup = (await (await app.peer(MCP_SETUP_ROUTES.servers)).json()) as McpSetupResponse;
    expect(setup.writable).toBe(false);
    expect(setup.readOnly?.code).toBe("role");
    expect(setup.testable).toBe(false);
    expect((await app.peer(serverRoute("docs"), { method: "PUT", body: GOOD_PUT })).status).toBe(
      403,
    );
    const test = await app.peer(testRoute("tracker"), { method: "POST", body: {} });
    expect(test.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("a requester may test but not save; the owner may do both", async () => {
    const dir = workspace();
    const { probe, calls } = recordingProbe(() => ({ ok: true, tools: [] }));
    const app = await teamApp(
      { mcpSetup: { factoryDir: dir, probe, deployed: () => ["tracker"] } },
      teamDirectory("requester"),
    );
    apps.push(app);
    expect((await app.peer(serverRoute("docs"), { method: "PUT", body: GOOD_PUT })).status).toBe(
      403,
    );
    expect((await app.peer(testRoute("tracker"), { method: "POST", body: {} })).status).toBe(200);
    // A requester-grant server tests with the caller's own grant, as their run would.
    expect(calls[0]?.requester).toBe(`user:${ALICE}`);
    const owner = await app.owner(serverRoute("docs"), { method: "PUT", body: GOOD_PUT });
    expect(owner.status).toBe(200);
  });
});

describe("the scoped connection test", () => {
  const deployed = () => ["tracker"];

  it("gives the probe exactly the profile's allowlist and returns only those tools", async () => {
    const { calls, probe } = recordingProbe(() => ({
      ok: true,
      subject: "bot:acme",
      ttlSeconds: 60,
      tools: [{ name: "get_issue", description: "Read one issue" }, { name: "list_issues" }],
    }));
    let t = 1000;
    const { call } = solo({
      probe,
      deployed,
      clock: () => (t += 42),
      now: () => Date.UTC(2026, 11, 10),
    });
    const res = await call(testRoute("tracker"), "POST", { profile: "triager" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as McpTestResponse;
    expect(calls).toEqual([
      { server: "tracker", profile: "triager", tools: ["list_issues", "get_issue"] },
    ]);
    expect(body.ok).toBe(true);
    expect(body.latencyMs).toBe(42);
    expect(body.testedAt).toBe("2026-12-10T00:00:00.000Z");
    expect(body.identity).toEqual({
      subject: "bot:acme",
      profile: "triager",
      tools: ["list_issues", "get_issue"],
      ttlSeconds: 60,
    });
    expect(body.tools).toEqual([
      { name: "get_issue", description: "Read one issue" },
      { name: "list_issues" },
    ]);
    expect(body.checks.map((ch) => [ch.check, ch.status])).toEqual([
      ["configured", "pass"],
      ["deployed", "pass"],
      ["allowlist", "pass"],
      ["handshake", "pass"],
      ["scoped", "pass"],
      ["coverage", "pass"],
    ]);
  });

  it("fails the scoped check and hides tools the allowlist doesn't name", async () => {
    const { probe } = recordingProbe(() => ({
      ok: true,
      tools: [{ name: "get_issue" }, { name: "delete_repo" }, { name: "list_issues" }],
    }));
    const { call } = solo({ probe, deployed });
    const body = (await (
      await call(testRoute("tracker"), "POST", { profile: "triager" })
    ).json()) as McpTestResponse;
    expect(body.ok).toBe(false);
    expect(body.tools.map((t) => t.name)).toEqual(["get_issue", "list_issues"]);
    const scoped = body.checks.find((ch) => ch.check === "scoped");
    expect(scoped?.status).toBe("fail");
    expect(scoped?.message).toContain("delete_repo");
  });

  it("warns about allowlisted tools the server doesn't offer", async () => {
    const { probe } = recordingProbe(() => ({ ok: true, tools: [{ name: "get_issue" }] }));
    const { call } = solo({ probe, deployed });
    const body = (await (
      await call(testRoute("tracker"), "POST", { profile: "triager" })
    ).json()) as McpTestResponse;
    expect(body.ok).toBe(true);
    expect(body.missing).toEqual(["list_issues"]);
    expect(body.checks.find((ch) => ch.check === "coverage")?.status).toBe("warn");
  });

  it("scopes a workflow to its profiles' tools, and every profile's without a scope", async () => {
    const { calls, probe } = recordingProbe(() => ({ ok: true, tools: [] }));
    const { call } = solo({ probe, deployed });
    await call(testRoute("tracker"), "POST", { workflow: "triage" });
    await call(testRoute("tracker"), "POST", {});
    expect(calls).toEqual([
      { server: "tracker", profile: "workflow-triage", tools: ["get_issue", "list_issues"] },
      {
        server: "tracker",
        profile: "connection-test",
        tools: ["add_comment", "get_issue", "list_issues"],
      },
    ]);
  });

  it("refuses a profile its workflow doesn't list, and unknown names", async () => {
    const { calls, probe } = recordingProbe(() => ({ ok: true, tools: [] }));
    const { call } = solo({ probe, deployed });
    expect(
      (await call(testRoute("tracker"), "POST", { workflow: "triage", profile: "fixer" })).status,
    ).toBe(400);
    expect((await call(testRoute("tracker"), "POST", { profile: "ghost" })).status).toBe(404);
    expect((await call(testRoute("tracker"), "POST", { workflow: "ghost" })).status).toBe(404);
    expect((await call(testRoute("ghost"), "POST", {})).status).toBe(404);
    expect((await call(testRoute("Bad_Name"), "POST", {})).status).toBe(400);
    expect((await call(testRoute("tracker"), "POST", { profile: "../etc" })).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("fails the allowlist check without calling the probe when no tool is allowed", async () => {
    const dir = workspace();
    writeFileSync(join(dir, ".factory", "profiles", "fixer.yaml"), profile("fixer", ""));
    const { calls, probe } = recordingProbe(() => ({ ok: true, tools: [] }));
    const { call } = solo({ factoryDir: dir, probe, deployed });
    const body = (await (
      await call(testRoute("tracker"), "POST", { profile: "fixer" })
    ).json()) as McpTestResponse;
    expect(body.ok).toBe(false);
    expect(body.checks.find((ch) => ch.check === "allowlist")?.status).toBe("fail");
    expect(body.checks.find((ch) => ch.check === "handshake")?.status).toBe("skip");
    expect(calls).toEqual([]);
  });

  it("says a saved server needs a restart before it can be tested", async () => {
    const { calls, probe } = recordingProbe(() => ({ ok: true, tools: [] }));
    const { call } = solo({ probe, deployed: () => [] });
    const body = (await (await call(testRoute("tracker"), "POST", {})).json()) as McpTestResponse;
    expect(body.ok).toBe(false);
    const check = body.checks.find((ch) => ch.check === "deployed");
    expect(check?.status).toBe("fail");
    expect(check?.message).toContain("restart factory up");
    expect(calls).toEqual([]);
  });

  it("says no gateway is running when there is no probe", async () => {
    const { call } = solo();
    const body = (await (await call(testRoute("tracker"), "POST", {})).json()) as McpTestResponse;
    expect(body.ok).toBe(false);
    expect(body.checks.find((ch) => ch.check === "deployed")?.message).toContain(
      "No MCP gateway is running",
    );
    const setup = (await (await call(MCP_SETUP_ROUTES.servers)).json()) as McpSetupResponse;
    expect(setup.testable).toBe(false);
  });

  it("reports a missing connection, a timeout and a thrown probe as handshake failures", async () => {
    const needs = solo({
      deployed,
      probe: async () => ({ ok: false, code: "needs_connection", message: "" }),
    });
    const a = (await (
      await needs.call(testRoute("tracker"), "POST", {})
    ).json()) as McpTestResponse;
    expect(a.checks.find((ch) => ch.check === "handshake")?.message).toContain("connect it");

    const slow = solo({
      deployed,
      timeoutMs: 20,
      probe: (_input, signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () =>
            setTimeout(() => resolve({ ok: true, tools: [] }), 50),
          );
        }),
    });
    const b = (await (await slow.call(testRoute("tracker"), "POST", {})).json()) as McpTestResponse;
    expect(b.ok).toBe(false);
    expect(b.checks.find((ch) => ch.check === "handshake")?.message).toContain(
      "didn't answer in time",
    );
    expect(typeof b.latencyMs).toBe("number");

    const broken = solo({
      deployed,
      probe: async () => {
        throw new Error(`exploded with ${FAKE_BEARER}`);
      },
    });
    const c = await broken.call(testRoute("tracker"), "POST", {});
    const text = await c.text();
    expect(c.status).toBe(200);
    expect(text).not.toContain(FAKE_JWT);
    expect(
      (JSON.parse(text) as McpTestResponse).checks.find((ch) => ch.check === "handshake")?.status,
    ).toBe("fail");
  });

  it("answers 405 with Allow for the wrong method", async () => {
    const { call } = solo();
    const res = await call(testRoute("tracker"), "GET");
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });
});

describe("credentials never leave", () => {
  it("redacts tokens a failing probe puts in its message", async () => {
    const { call } = solo({
      deployed: () => ["tracker"],
      probe: async () => ({
        ok: false,
        code: "unauthorized",
        message: `401 for authorization: ${FAKE_BEARER} at https://user:hunter2@mcp.example.com/mcp?access_token=${FAKE_GH} token ${FAKE_GH}`,
        subject: `bot:acme ${FAKE_JWT}`,
      }),
    });
    const res = await call(testRoute("tracker"), "POST", {});
    const text = await res.text();
    for (const secret of [FAKE_JWT, FAKE_GH, "hunter2", "user:"])
      expect(text).not.toContain(secret);
    const body = JSON.parse(text) as McpTestResponse;
    expect(body.checks.find((ch) => ch.check === "handshake")?.message).toContain(
      "refused the test's run token",
    );
  });

  it("redacts tool descriptions that carry a token", async () => {
    const { call } = solo({
      deployed: () => ["tracker"],
      probe: async () => ({
        ok: true,
        tools: [{ name: "get_issue", description: `uses ${FAKE_BEARER}` }],
      }),
    });
    const text = await (await call(testRoute("tracker"), "POST", { profile: "triager" })).text();
    expect(text).not.toContain(FAKE_JWT);
  });

  it("never returns userinfo or secret query values from factory.yaml", async () => {
    const dir = workspace(
      FACTORY.replace(
        "token_endpoint: https://auth.tracker.example.com/token",
        "token_endpoint: https://auth.tracker.example.com/token?client_secret=s3cr3t-value",
      ),
    );
    const call = soloApp({ mcpSetup: { factoryDir: dir } });
    const text = await (await call(MCP_SETUP_ROUTES.servers)).text();
    expect(text).not.toContain("s3cr3t-value");
    expect(text).toContain("client_secret=redacted");
  });

  it("redactMessage and redactUrl remove every token shape", () => {
    const out = redactMessage(
      `Authorization: ${FAKE_BEARER}\nbearer abc.def.ghi https://a:b@x.example.com/?api_key=k1&ok=1 sk-test0123456789abcdef whsec_dGVzdC1rZXktdGVzdC1rZXk`,
    );
    for (const secret of [
      FAKE_JWT,
      "abc.def.ghi",
      "a:b@",
      "k1&",
      "sk-test0123456789",
      "whsec_dGVz",
    ])
      expect(out).not.toContain(secret);
    expect(out).not.toMatch(/[\r\n]/);
    expect(redactMessage("x".repeat(1000)).length).toBeLessThanOrEqual(300);
    expect(redactUrl("https://u:p@h.example.com/p?token=t&page=2#f")).toBe(
      "https://h.example.com/p?token=redacted&page=2",
    );
    // With nothing to redact it is the same text: an OAuth issuer is compared character by character.
    for (const url of [
      "https://auth.example.com",
      "https://auth.example.com/",
      "https://h.example.com/p?page=2",
    ])
      expect(redactUrl(url)).toBe(url);
  });
});

describe("scopeTools", () => {
  it("dedupes, sorts, splits unlisted and missing", () => {
    expect(
      scopeTools(
        [
          { name: "b" },
          { name: "a" },
          { name: "a" },
          { name: "z" },
          { name: 3 as unknown as string },
        ],
        ["a", "b", "c"],
      ),
    ).toEqual({ allowed: [{ name: "a" }, { name: "b" }], unlisted: ["z"], missing: ["c"] });
  });
});
