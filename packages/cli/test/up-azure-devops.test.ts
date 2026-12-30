import { type EffectRequest, isForgeEffect } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { parseUpArgs } from "../src/up-args.ts";
import {
  connectForge,
  FORGE_TOKEN_ENV,
  type ForgeFetch,
  forgeCloneUrl,
  forgeEffectorShapes,
  forgeEffectors,
  forgeGitAuth,
  forgeRepoResolver,
} from "../src/up-forge.ts";

const TOKEN = "test-token-azure";
const ORIGIN = "https://dev.azure.com";
const ORG_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "22222222-2222-2222-2222-222222222222";
const REPO_ID = "33333333-3333-3333-3333-333333333333";
const BOT_ID = "44444444-4444-4444-4444-444444444444";
const TIP = "b".repeat(40);
const HEAD = "a".repeat(40);
const CONNECTION = "contoso/_apis/connectionData";
const BY_NAME = "contoso/tools/_apis/git/repositories/widget";
const BY_ID = `contoso/${PROJECT_ID}/_apis/git/repositories/${REPO_ID}`;
const CLONE = `${ORIGIN}/contoso/Tools/_git/widget`;

const repository = {
  id: REPO_ID,
  name: "widget",
  project: { id: PROJECT_ID, name: "Tools" },
  defaultBranch: "refs/heads/main",
};
const user = { id: BOT_ID, providerDisplayName: "Factory Bot" };
/** `refs` answers a prefix filter, so it can hold more than the branch asked for. */
const refs = (...names: [string, string][]) => ({
  value: names.map(([name, objectId]) => ({ name: `refs/heads/${name}`, objectId })),
});
const recorded: Record<string, unknown> = {
  [CONNECTION]: { authenticatedUser: user, instanceId: ORG_ID },
  [BY_NAME]: repository,
  [BY_ID]: repository,
  [`${BY_ID}/refs`]: refs(["main", TIP], ["main-old", HEAD]),
};

/** Azure DevOps API answers by path; every request is kept. */
function fakeAzure(routes: Record<string, unknown>) {
  const calls: { method: string; path: string; authorization: string | null }[] = [];
  const fetch: ForgeFetch = async (url, init) => {
    const method = init.method ?? "GET";
    const path = url.href.split("?")[0]?.replace(`${ORIGIN}/`, "") ?? "";
    calls.push({ method, path, authorization: new Headers(init.headers).get("authorization") });
    const route = routes[method === "GET" ? path : `${method} ${path}`];
    const body =
      typeof route === "function" ? route(init.body && JSON.parse(String(init.body))) : route;
    return body === undefined
      ? new Response("{}", { status: 404 })
      : new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  };
  return { fetch, calls };
}

const connect = (
  routes: Record<string, unknown> = recorded,
  extra: { origin?: string; repo?: string; token?: string; fetch?: ForgeFetch } = {},
) => {
  const fake = fakeAzure(routes);
  return {
    fake,
    forge: connectForge("azure-devops", {
      origin: ORIGIN,
      repo: "contoso/tools/widget",
      token: TOKEN,
      fetch: fake.fetch,
      signal: AbortSignal.timeout(5_000),
      ...extra,
    }),
  };
};

describe("factory up --forge azure-devops arguments", () => {
  const args = ["--agents", "--forge", "azure-devops", "--repo"];

  it("parses the three-part repository, before or after --forge, and a Server instance", () => {
    for (const argv of [
      [...args, "contoso/tools/widget"],
      ["--agents", "--repo", "contoso/tools/widget", "--forge", "azure-devops"],
    ])
      expect(parseUpArgs(argv)).toMatchObject({
        ok: true,
        args: { forge: "azure-devops", repos: ["contoso/tools/widget"] },
      });
    expect(
      parseUpArgs([...args, "contoso/tools/widget", "--forge-url", "https://ado.example"]),
    ).toMatchObject({ ok: true, args: { forgeUrl: "https://ado.example" } });
    expect(FORGE_TOKEN_ENV["azure-devops"]).toBe("AZURE_DEVOPS_TOKEN");
  });

  it("wants three parts for Azure DevOps and two everywhere else", () => {
    expect(parseUpArgs([...args, "tools/widget"])).toMatchObject({
      ok: false,
      message: "--forge azure-devops needs --repo organization/project/repository",
    });
    for (const argv of [
      ["--agents", "--forge", "gitlab", "--repo", "a/b/c"],
      ["--agents", "--repo", "a/b/c"],
      ["--verify", "--repo", "a/b/c"],
    ])
      expect(parseUpArgs(argv)).toMatchObject({ ok: false, message: "--repo needs owner/name" });
    expect(parseUpArgs([...args, "contoso/tools/widget", "--app", "x"])).toMatchObject({
      ok: false,
      message: expect.stringContaining("AZURE_DEVOPS_TOKEN"),
    });
  });

  it("refuses . and .. as any part of --repo, on every forge", () => {
    for (const repo of ["org/../repo", "../evil/repo", "org/project/..", "./project/repo"])
      expect(parseUpArgs([...args, repo])).toMatchObject({ ok: false });
    for (const repo of ["../repo", "owner/..", "owner/."])
      for (const forge of [["--forge", "gitlab"], ["--forge", "bitbucket"], []])
        expect(parseUpArgs(["--agents", ...forge, "--repo", repo])).toMatchObject({
          ok: false,
          message: "--repo needs owner/name",
        });
    // Only whole segments: GitHub's own ".github" repositories stay valid.
    expect(parseUpArgs(["--agents", "--repo", "owner/.github"])).toMatchObject({ ok: true });
  });
});

describe("connectForge for Azure DevOps", () => {
  it("binds the repository's ID as project/name and acts as the token's user", async () => {
    const { fake, forge } = connect();
    expect(await forge).toMatchObject({
      kind: "azure-devops",
      host: "dev.azure.com",
      binding: { origin: ORIGIN, repoId: REPO_ID, repo: "Tools/widget" },
      scope: { organization: "contoso", organizationId: ORG_ID, projectId: PROJECT_ID },
      identity: { kind: "azure_devops", origin: ORIGIN, userId: BOT_ID, login: "Factory Bot" },
      bot: { login: BOT_ID, git: { name: "Factory Bot" } },
    });
    expect(fake.calls.map((c) => c.path)).toEqual([CONNECTION, BY_NAME]);
    expect(fake.calls.every((c) => c.authorization === `Basic ${btoa(`:${TOKEN}`)}`)).toBe(true);
  });

  it("sends nothing, and so no token, for an invalid repository or origin", async () => {
    for (const repo of [
      "org/../repo",
      "../evil/repo",
      "org/project/..",
      "./project/repo",
      "org/project/.hidden",
      "org/my project/repo",
      "org/project/repo?x=1",
      "org/%2e%2e/repo",
      "org//repo",
      "org/project",
      "org/project/repo/extra",
    ]) {
      const { fake, forge } = connect(recorded, { repo });
      await expect(forge, repo).rejects.toThrow(/not supported|organization\/project\/repository/);
      expect(fake.calls, repo).toEqual([]);
    }
    for (const origin of [
      "http://dev.azure.com",
      "http://127.0.0.1:8080",
      "ftp://dev.azure.com",
      "https://dev.azure.com/tfs",
      "https://dev.azure.com/?x=1",
      "https://dev.azure.com/#x",
      "https://user@dev.azure.com",
    ]) {
      const { fake, forge } = connect(recorded, { origin });
      await expect(forge, origin).rejects.toThrow("needs an https:// origin");
      expect(fake.calls, origin).toEqual([]);
    }
  });

  it("refuses an anonymous connection and one with no user", async () => {
    const as = (authenticatedUser: unknown) =>
      connect({ ...recorded, [CONNECTION]: { authenticatedUser, instanceId: ORG_ID } }).forge;
    await expect(as({ id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" })).rejects.toThrow(
      /did not accept the token/,
    );
    await expect(as({ id: "x" })).rejects.toThrow(/did not accept the token/);
    await expect(as(undefined)).rejects.toThrow("not an Azure DevOps user");
  });

  it("refuses another repository, a malformed one and names the factory can't carry", async () => {
    const at = (value: unknown) => connect({ ...recorded, [BY_NAME]: value }).forge;
    await expect(at({ ...repository, name: "other" })).rejects.toThrow(/different repository/);
    await expect(at({ ...repository, id: "17" })).rejects.toThrow(/Invalid Azure DevOps ID/);
    await expect(at({ ...repository, name: "my widget" })).rejects.toThrow(
      /"my widget" is not supported/,
    );
    await expect(at(undefined)).rejects.toThrow("Azure DevOps repository: HTTP 404");
  });

  it("keeps the token out of startup errors", async () => {
    const failure = (extra: { token?: string; fetch?: ForgeFetch }) =>
      connect(recorded, extra).forge.then(
        () => "connected",
        (error: Error) => error.message,
      );
    const page = (status: number) => async () => new Response(`<p>${TOKEN}</p>`, { status });
    expect(await failure({ fetch: page(200) })).toBe(
      "Azure DevOps connection: HTTP 200 with a non-JSON body",
    );
    expect(await failure({ fetch: page(203) })).toBe(
      "Azure DevOps connection: HTTP 203 (the token was not accepted)",
    );
    expect(await failure({ token: `${TOKEN}\n${TOKEN}` })).toBe(
      "Azure DevOps connection: the token is not a valid header value",
    );
  });
});

describe("Azure DevOps effectors, git and repository", () => {
  const request = (effect: string, params: Record<string, unknown> = {}) =>
    ({
      effect,
      runId: "r_1",
      idempotencyKey: "k_1",
      params,
      workItem: { repo: "Tools/widget", title: "Fix it" },
      change: {
        name: "change",
        hash: "sha256:1",
        git: {
          repo: "Tools/widget",
          ref: "factory/r_1/build",
          headSha: HEAD,
          baseRef: "main",
          baseSha: TIP,
        },
      },
      approval: { approvalId: "a_1", bindsTo: [{ name: "change", hash: "sha256:1" }] },
    }) as unknown as EffectRequest;
  const pull = (values: Record<string, unknown> = {}) => ({
    pullRequestId: 2,
    repository: { id: REPO_ID, project: { id: PROJECT_ID } },
    status: "active",
    title: "Fix it",
    description: "",
    sourceRefName: "refs/heads/factory/r_1/build",
    targetRefName: "refs/heads/main",
    lastMergeSourceCommit: { commitId: HEAD },
    lastMergeTargetCommit: { commitId: TIP },
    creationDate: "2026-12-28T00:00:00Z",
    createdBy: { id: BOT_ID, displayName: "Factory Bot" },
    ...values,
  });
  const run = async (routes: Record<string, unknown>, input: EffectRequest) => {
    const { fake, forge } = connect({ ...recorded, ...routes });
    const effector = forgeEffectors(await forge).find((e) => e.name === input.effect);
    return { fake, result: await effector?.apply(input, AbortSignal.timeout(5_000)) };
  };

  it("names the effectors the engine recognises, with the merge behind approval", async () => {
    const shapes = forgeEffectorShapes("azure-devops");
    expect(shapes.map((s) => s.name).sort()).toEqual([
      "azure_devops.comment",
      "azure_devops.mark_ready",
      "azure_devops.merge_pull_request",
      "azure_devops.open_pull_request",
      "azure_devops.revert",
      "azure_devops.status",
    ]);
    expect(shapes.filter((s) => s.requiresApproval).map((s) => s.name)).toEqual([
      "azure_devops.merge_pull_request",
    ]);
    expect(shapes.some((s) => isForgeEffect(s.name, "open_change"))).toBe(true);
    expect(forgeEffectors(await connect().forge).map((e) => e.name)).toEqual(
      shapes.map((s) => s.name),
    );
  });

  it("opens a pull request for the exact head, as the bot", async () => {
    const { fake, result } = await run(
      {
        [`${BY_ID}/pullRequests`]: { value: [] },
        [`${BY_ID}/refs`]: refs(["factory/r_1/build", HEAD]),
        [`POST ${BY_ID}/pullRequests`]: (body: { description: string }) =>
          pull({ description: body.description }),
      },
      request("azure_devops.open_pull_request"),
    );
    expect(result).toMatchObject({ ok: true, result: { number: 2, headSha: HEAD } });
    expect(fake.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("refuses merges and reverts without writing anything", async () => {
    const merge = await run(
      { [`${BY_ID}/pullRequests/2`]: pull() },
      request("azure_devops.merge_pull_request", { number: 2 }),
    );
    expect(merge.result).toMatchObject({ ok: false, error: { code: "merge_policy" } });
    const landed = { status: "completed", mergeStatus: "succeeded" };
    const revert = await run(
      {
        [`${BY_ID}/pullRequests/2`]: pull({ ...landed, lastMergeCommit: { commitId: HEAD } }),
        [`${BY_ID}/pullRequests`]: { value: [] },
      },
      request("azure_devops.revert", { number: 2, mergedCommit: HEAD, baseSha: TIP }),
    );
    expect(revert.result).toMatchObject({ ok: false, error: { code: "revert_unavailable" } });
    for (const { fake } of [merge, revert])
      expect(fake.calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("clones from Azure's own path and authenticates git to the instance only", async () => {
    const forge = await connect().forge;
    expect(forgeCloneUrl(forge, "Tools/widget")).toBe(CLONE);
    const auth = forgeGitAuth(forge);
    const signal = AbortSignal.timeout(1_000);
    expect(await auth(new URL(CLONE), signal)).toEqual({
      authorization: `Basic ${btoa(`x-access-token:${TOKEN}`)}`,
    });
    expect(await auth(new URL("https://github.com/Tools/widget.git"), signal)).toBeUndefined();
  });

  it("keeps the API, clone URL and git credential on a Server instance's own origin", async () => {
    const origin = "https://tfs.example:8443";
    const { fetch } = fakeAzure(recorded);
    const origins: string[] = [];
    const forge = await connect(recorded, {
      origin,
      fetch: (url, init) => {
        origins.push(url.origin);
        return fetch(new URL(url.pathname + url.search, ORIGIN), init);
      },
    }).forge;
    const signal = AbortSignal.timeout(5_000);
    const cloneUrl = `${origin}/contoso/Tools/_git/widget`;
    expect(await forgeRepoResolver(forge)("Tools/widget", signal)).toEqual({
      ok: true,
      value: { cloneUrl, baseRef: "main", baseSha: TIP },
    });
    expect(origins.length).toBeGreaterThan(2);
    expect(new Set(origins)).toEqual(new Set([origin]));
    const auth = forgeGitAuth(forge);
    expect(await auth(new URL(cloneUrl), signal)).toBeDefined();
    expect(await auth(new URL(CLONE), signal)).toBeUndefined();
  });

  it("resolves the bound repository's default branch and tip, by ID", async () => {
    const resolve = forgeRepoResolver(await connect().forge);
    const signal = AbortSignal.timeout(5_000);
    expect(await resolve("Tools/widget", signal)).toEqual({
      ok: true,
      value: { cloneUrl: CLONE, baseRef: "main", baseSha: TIP },
    });
    for (const other of ["Tools/other", "tools/widget"])
      expect(await resolve(other, signal)).toMatchObject({
        ok: false,
        error: { code: "repo_unreadable" },
      });
  });

  it("refuses a rename, a vanished repository, an empty one and a malformed branch", async () => {
    const at = async (routes: Record<string, unknown>, fetch?: ForgeFetch) => {
      const { fake, forge } = connect({ ...recorded, ...routes });
      const bound = await forge;
      const resolve = forgeRepoResolver({ ...bound, fetch: fetch ?? fake.fetch });
      const result = await resolve("Tools/widget", AbortSignal.timeout(5_000));
      return result.ok ? "resolved" : result.error.message;
    };
    expect(await at({ [BY_ID]: { ...repository, name: "renamed" } })).toContain(
      "restart with --repo contoso/Tools/renamed and a fresh --state-dir",
    );
    expect(await at({ [BY_ID]: undefined })).toContain("HTTP 404");
    expect(await at({ [BY_ID]: { ...repository, defaultBranch: undefined } })).toContain(
      "no default branch",
    );
    const good = fakeAzure(recorded).fetch;
    expect(
      await at({}, async (url, init) =>
        url.pathname.endsWith("/refs") ? new Response(TOKEN) : good(url, init),
      ),
    ).toBe("Tools/widget: Azure DevOps sent a non-JSON body");
  });
});
