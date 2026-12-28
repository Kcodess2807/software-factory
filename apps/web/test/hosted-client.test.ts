import { describe, expect, it } from "vitest";
import {
  canStartHostedWork,
  createHostedClient,
  missingSetupSteps,
  probeHostedSession,
  REPO_FULL_NAME_PATTERN,
  WORKSPACE_SLUG_PATTERN,
  workspaceSlug,
} from "../src/hosted/client.ts";

const session = {
  hosted: true,
  version: "test",
  executorMode: "simulated",
  storageMode: "sqlite",
  user: null,
  activeWorkspace: null,
  workspaces: [],
  ssoProviders: [],
} as const;

function fakeServer() {
  const calls: Array<{ path: string; init?: RequestInit }> = [];
  const fetch = async (path: string, init?: RequestInit) => {
    calls.push({ path, init });
    return Response.json({ received: true });
  };
  return { calls, client: createHostedClient(fetch) };
}

function requests(calls: ReturnType<typeof fakeServer>["calls"]) {
  return calls.map(({ path, init }) => [
    init?.method,
    path,
    typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
  ]);
}

describe("hosted session detection", () => {
  it("skips the probe for explicitly selected fixtures", async () => {
    let calls = 0;
    const result = await probeHostedSession("?data=fixtures&team=1", async () => {
      calls++;
      return Response.json(session);
    });
    expect(result).toBeNull();
    expect(calls).toBe(0);
  });

  it("falls through on 404, transport failure, and non-hosted responses", async () => {
    expect(
      await probeHostedSession("", async () => new Response(null, { status: 404 })),
    ).toBeNull();
    expect(
      await probeHostedSession("", async () => {
        throw new TypeError("offline");
      }),
    ).toBeNull();
    expect(await probeHostedSession("", async () => Response.json({ hosted: false }))).toBeNull();
    expect(
      await probeHostedSession("", async () => Response.json(session, { status: 201 })),
    ).toBeNull();
    expect(
      await probeHostedSession("", async () => new Response("<html>Factory</html>")),
    ).toBeNull();
  });

  it("recognizes the hosted session at the same origin", async () => {
    const result = await probeHostedSession("", async (path, init) => {
      expect(path).toBe("/api/hosted/session");
      expect(init?.credentials).toBe("same-origin");
      return Response.json(session);
    });
    expect(result).toEqual(session);
  });
});

describe("hosted control plane", () => {
  it("sends auth requests as same-origin JSON and prevents redirecting credentials", async () => {
    const { calls, client } = fakeServer();
    const login = { email: "owner@example.test", password: "test-password" };
    const register = { ...login, name: "Test Owner" };
    await client.register(register);
    await client.login(login);
    await client.logout();
    expect(requests(calls)).toEqual([
      ["POST", "/api/hosted/auth/register", register],
      ["POST", "/api/hosted/auth/login", login],
      ["POST", "/api/hosted/auth/logout", {}],
    ]);
    for (const { init } of calls) {
      expect(init).toMatchObject({
        credentials: "same-origin",
        mode: "same-origin",
        redirect: "error",
      });
      expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
    }
  });

  it("lists, creates, selects and adds members to a workspace", async () => {
    const { calls, client } = fakeServer();
    const workspace = { name: "Test Workspace", slug: "test-workspace" };
    const invite = { email: "reviewer@example.test", role: "reviewer" } as const;
    await client.workspaces();
    await client.createWorkspace(workspace);
    await client.selectWorkspace("scope/one");
    await client.members("scope/one");
    await client.invite("scope/one", invite);
    await client.acceptInvitation("test-token-invite");
    expect(requests(calls)).toEqual([
      ["GET", "/api/hosted/workspaces", undefined],
      ["POST", "/api/hosted/workspaces", workspace],
      ["POST", "/api/hosted/workspaces/scope%2Fone/select", {}],
      ["GET", "/api/hosted/workspaces/scope%2Fone/members", undefined],
      ["POST", "/api/hosted/workspaces/scope%2Fone/members", invite],
      ["POST", "/api/hosted/invitations/accept", { token: "test-token-invite" }],
    ]);
  });

  it("lists, saves, verifies and deletes BYO model credentials", async () => {
    const { calls, client } = fakeServer();
    const key = {
      provider: "anthropic",
      authKind: "subscription",
      secret: "test-token-model",
    } as const;
    await client.modelKeys("w1");
    await client.putModelKey("w1", key);
    await client.verifyModelKey("w1", "key/1");
    await client.removeModelKey("w1", "key/1");
    expect(requests(calls)).toEqual([
      ["GET", "/api/hosted/workspaces/w1/model-keys", undefined],
      ["PUT", "/api/hosted/workspaces/w1/model-keys", key],
      ["POST", "/api/hosted/workspaces/w1/model-keys/key%2F1/verify", {}],
      ["DELETE", "/api/hosted/workspaces/w1/model-keys/key%2F1", undefined],
    ]);
  });

  it("lists, connects, verifies and disconnects repos", async () => {
    const { calls, client } = fakeServer();
    const repo = {
      forge: "github",
      fullName: "test/project",
      authMode: "pat",
      token: "test-token-repo",
    } as const;
    await client.repos("w1");
    await client.connectRepo("w1", repo);
    await client.verifyRepo("w1", "repo/1");
    await client.disconnectRepo("w1", "repo/1");
    expect(requests(calls)).toEqual([
      ["GET", "/api/hosted/workspaces/w1/repos", undefined],
      ["POST", "/api/hosted/workspaces/w1/repos", repo],
      ["POST", "/api/hosted/workspaces/w1/repos/repo%2F1/verify", {}],
      ["DELETE", "/api/hosted/workspaces/w1/repos/repo%2F1", undefined],
    ]);
  });

  it("lists local runners for an encoded workspace ID", async () => {
    const runner = {
      id: "runner/1",
      name: "my-macbook",
      status: "online",
      capabilities: { docker: true, claude: true, codex: false, os: "darwin" },
      createdAt: "2026-12-04T00:00:00.000Z",
      lastSeenAt: "2026-12-04T00:01:00.000Z",
    };
    const client = createHostedClient(async (path, init) => {
      expect(path).toBe("/api/hosted/workspaces/scope%2Fone/runners");
      expect(init?.method).toBe("GET");
      expect(init?.body).toBeUndefined();
      return Response.json({ runners: [runner] });
    });
    await expect(client.runners("scope/one")).resolves.toEqual({ runners: [runner] });
  });

  it("creates a local runner and returns its one-time setup command", async () => {
    const created = {
      runner: {
        id: "runner/1",
        name: "my-macbook",
        status: "pending",
        capabilities: { docker: false, claude: false, codex: false },
        createdAt: "2026-12-04T00:00:00.000Z",
      },
      token: "test-token-runner",
      enrollToken: "sfe_test-enrollment-token",
      enrollExpiresAt: "2026-12-04T00:10:00.000Z",
      setupCommand: "test-unix-command",
      setupCommands: {
        unix: "test-unix-command",
        windows: "test-windows-command",
        docker: "test-container-command",
        macAppUrl:
          "agentrail://connect-runner?url=https%3A%2F%2Fhost.example.test&token=sfe_test-enrollment-token",
      },
    };
    const client = createHostedClient(async (path, init) => {
      expect(path).toBe("/api/hosted/workspaces/scope%2Fone/runners");
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({ name: "my-macbook" });
      return Response.json(created, { status: 201 });
    });
    await expect(client.createRunner("scope/one", { name: "my-macbook" })).resolves.toEqual(
      created,
    );
  });

  it("approves a device in the selected workspace and explains code errors", async () => {
    const { calls, client } = fakeServer();
    const approval = { userCode: "ABCD-EFGH", name: "Test laptop" };
    await client.approveRunnerDevice("scope/one", approval);
    expect(requests(calls)).toEqual([
      ["POST", "/api/hosted/workspaces/scope%2Fone/runners/device/approve", approval],
    ]);
    const expired = createHostedClient(async () =>
      Response.json({ error: "Unknown or expired code" }, { status: 404 }),
    );
    await expect(expired.approveRunnerDevice("w1", approval)).rejects.toThrow("expired");
  });

  it("revokes a local runner by its encoded ID", async () => {
    const client = createHostedClient(async (path, init) => {
      expect(path).toBe("/api/hosted/workspaces/scope%2Fone/runners/runner%2F1");
      expect(init?.method).toBe("DELETE");
      expect(init?.body).toBeUndefined();
      return Response.json({ ok: true });
    });
    await expect(client.revokeRunner("scope/one", "runner/1")).resolves.toEqual({ ok: true });
  });

  it("explains the hosted server's Origin refusal", async () => {
    const client = createHostedClient(async () =>
      Response.json({ error: "Origin not allowed" }, { status: 403 }),
    );
    await expect(client.logout()).rejects.toThrow("Reload the page");
  });

  it("gives actionable errors for forbidden writes and hides raw response bodies", async () => {
    const client = createHostedClient(async () =>
      Response.json({ code: "csrf", message: "test-token-do-not-display" }, { status: 403 }),
    );
    await expect(client.logout()).rejects.toThrow("Reload the page");
    const html = createHostedClient(
      async () => new Response("<html>failure</html>", { status: 502 }),
    );
    await expect(html.workspaces()).rejects.toThrow("HTTP 502");
    const invalid = createHostedClient(async () => new Response("<html>failure</html>"));
    await expect(invalid.workspaces()).rejects.toThrow("invalid response");
  });
});

describe("hosted onboarding readiness", () => {
  it("reports whichever setup steps remain and accepts configured resources", () => {
    expect(missingSetupSteps({ modelKeyCount: 0, repoCount: 0 })).toEqual([
      "model key",
      "repository",
    ]);
    expect(missingSetupSteps({ modelKeyCount: 1, repoCount: 0 })).toEqual(["repository"]);
    expect(missingSetupSteps({ modelKeyCount: 0, repoCount: 1 })).toEqual(["model key"]);
    expect(missingSetupSteps({ modelKeyCount: 1, repoCount: 1 })).toEqual([]);
  });

  it("accepts an online runner in place of a model key and still requires a repository", () => {
    expect(missingSetupSteps({ modelKeyCount: 0, repoCount: 1, onlineRunnerCount: 1 })).toEqual([]);
    expect(missingSetupSteps({ modelKeyCount: 0, repoCount: 0, onlineRunnerCount: 1 })).toEqual([
      "repository",
    ]);
    expect(missingSetupSteps({ modelKeyCount: 1, repoCount: 1, onlineRunnerCount: 0 })).toEqual([]);
    expect(missingSetupSteps({ modelKeyCount: 0, repoCount: 1, onlineRunnerCount: 0 })).toEqual([
      "model key",
    ]);
  });

  it("allows the workspace roles that can start work", () => {
    expect(canStartHostedWork("owner")).toBe(true);
    expect(canStartHostedWork("admin")).toBe(true);
    expect(canStartHostedWork("maintainer")).toBe(true);
    expect(canStartHostedWork("reviewer")).toBe(false);
    expect(canStartHostedWork("viewer")).toBe(false);
  });

  it("suggests a URL-friendly workspace slug", () => {
    expect(workspaceSlug("  Café & Core Team  ")).toBe("cafe-core-team");
    expect(workspaceSlug(`${"a".repeat(62)} next`)).toBe("a".repeat(62));
  });

  it("uses valid HTML5 /v regex patterns for workspace slugs and repository names", () => {
    expect(WORKSPACE_SLUG_PATTERN).not.toContain("\\\\");
    const slugRe = new RegExp(`^(?:${WORKSPACE_SLUG_PATTERN})$`, "v");
    expect(slugRe.test("ui-dogfood-workspace")).toBe(true);
    expect(slugRe.test(workspaceSlug("UI Dogfood Workspace"))).toBe(true);
    expect(slugRe.test("acme")).toBe(true);
    expect(slugRe.test("team-1-prod")).toBe(true);
    expect(slugRe.test("-leading")).toBe(false);
    expect(slugRe.test("trailing-")).toBe(false);
    expect(slugRe.test("double--hyphen")).toBe(false);
    expect(slugRe.test("Upper")).toBe(false);
    expect(slugRe.test("has space")).toBe(false);

    expect(REPO_FULL_NAME_PATTERN).not.toContain("\\\\");
    const repoRe = new RegExp(`^(?:${REPO_FULL_NAME_PATTERN})$`, "v");
    expect(repoRe.test("acme/my-repo")).toBe(true);
    expect(repoRe.test("my_org.1/service-api.v2")).toBe(true);
    expect(repoRe.test("noslash")).toBe(false);
    expect(repoRe.test("/missing-owner")).toBe(false);
    expect(repoRe.test("missing-repo/")).toBe(false);
    expect(repoRe.test("a/b/c")).toBe(false);
    expect(repoRe.test("bad space/repo")).toBe(false);
  });
});
