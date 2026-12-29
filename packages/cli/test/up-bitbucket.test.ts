import { type EffectRequest, isForgeEffect } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { parseUpArgs } from "../src/up-args.ts";
import {
  connectForge,
  FORGE_TOKEN_ENV,
  type ForgeFetch,
  forgeEffectorShapes,
  forgeEffectors,
  forgeGitAuth,
  forgeRepoResolver,
} from "../src/up-forge.ts";

const TOKEN = "test-token-bitbucket";
const API = "https://api.bitbucket.org/2.0/";
const REPO_ID = "{aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa}";
const WORKSPACE_ID = "{bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb}";
const BOT_ID = "{cccccccc-cccc-cccc-cccc-cccccccccccc}";
const TIP = "b".repeat(40);
const HEAD = "a".repeat(40);
const BY_ID = `repositories/${WORKSPACE_ID}/${REPO_ID}`;

const repository = {
  uuid: REPO_ID,
  full_name: "acme/widget",
  workspace: { uuid: WORKSPACE_ID, slug: "acme" },
  mainbranch: { name: "main", type: "branch" },
};
const recorded: Record<string, unknown> = {
  user: { uuid: BOT_ID, nickname: "factory-bot" },
  "repositories/acme/widget": repository,
  [BY_ID]: repository,
  [`${BY_ID}/refs/branches/main`]: { name: "main", target: { hash: TIP } },
};

/** Recorded Bitbucket API answers by decoded path; every request is kept. */
function fakeBitbucket(routes: Record<string, unknown>) {
  const calls: { method: string; url: string; authorization: string | null; body: unknown }[] = [];
  const fetch: ForgeFetch = async (url, init) => {
    const method = init.method ?? "GET";
    calls.push({
      method,
      url: url.href,
      authorization: new Headers(init.headers).get("authorization"),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const path = decodeURIComponent(url.href.split("?")[0] ?? "").replace(API, "");
    const route = routes[method === "GET" ? path : `${method} ${path}`];
    const body = typeof route === "function" ? route(calls.at(-1)?.body) : route;
    return body === undefined
      ? new Response("{}", { status: 404 })
      : new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  };
  return { fetch, calls };
}

const connect = (
  routes: Record<string, unknown> = recorded,
  extra: { botUuid?: string; token?: string; fetch?: ForgeFetch } = {},
) => {
  const fake = fakeBitbucket(routes);
  return {
    fake,
    forge: connectForge("bitbucket", {
      origin: "https://bitbucket.org",
      repo: "acme/widget",
      token: TOKEN,
      fetch: fake.fetch,
      signal: AbortSignal.timeout(5_000),
      ...extra,
    }),
  };
};

describe("factory up --forge bitbucket arguments", () => {
  const args = ["--agents", "--forge", "bitbucket", "--repo", "acme/widget"];

  it("parses --forge bitbucket with one repository", () => {
    expect(parseUpArgs(args)).toMatchObject({
      ok: true,
      args: { forge: "bitbucket", repos: ["acme/widget"] },
    });
    expect(FORGE_TOKEN_ENV.bitbucket).toBe("BITBUCKET_TOKEN");
  });

  it("refuses an instance, and GitHub's credentials", () => {
    expect(parseUpArgs([...args, "--forge-url", "https://bitbucket.example"])).toMatchObject({
      ok: false,
      message: "--forge bitbucket works on Bitbucket Cloud and takes no --forge-url",
    });
    expect(parseUpArgs([...args, "--app", "x"])).toMatchObject({
      ok: false,
      message: expect.stringContaining("BITBUCKET_TOKEN"),
    });
  });
});

describe("connectForge for Bitbucket", () => {
  it("binds the repository's UUID and acts as the token's account", async () => {
    const { fake, forge } = connect();
    expect(await forge).toMatchObject({
      kind: "bitbucket",
      host: "bitbucket.org",
      workspaceId: WORKSPACE_ID,
      binding: { origin: "https://bitbucket.org", repoId: REPO_ID, repo: "acme/widget" },
      identity: { kind: "bitbucket", accountUuid: BOT_ID, login: "factory-bot" },
      bot: { login: "factory-bot", git: { name: "factory-bot" } },
    });
    expect(fake.calls.map((c) => c.url)).toEqual([`${API}user`, `${API}repositories/acme/widget`]);
    expect(fake.calls.every((c) => c.authorization === `Bearer ${TOKEN}`)).toBe(true);
  });

  it("takes the account from BITBUCKET_BOT_UUID when the token can't read its own, braces optional", async () => {
    for (const botUuid of [BOT_ID, BOT_ID.slice(1, -1).toUpperCase()]) {
      const { forge } = connect({ ...recorded, user: undefined }, { botUuid });
      expect(await forge).toMatchObject({
        identity: { accountUuid: BOT_ID },
        bot: { git: { name: "Software Factory" } },
      });
    }
  });

  it("refuses a BITBUCKET_BOT_UUID that isn't the token's account, or can't be checked", async () => {
    // Acting as one account and looking for another's marker would repeat comments on a retry.
    await expect(connect(recorded, { botUuid: REPO_ID }).forge).rejects.toThrow(
      `BITBUCKET_BOT_UUID is ${REPO_ID}, but the token's account is ${BOT_ID}`,
    );
    expect(await connect(recorded, { botUuid: BOT_ID }).forge).toMatchObject({
      bot: { git: { name: "factory-bot" } },
    });
    const outage: ForgeFetch = async () => new Response("{}", { status: 503 });
    await expect(connect(recorded, { botUuid: BOT_ID, fetch: outage }).forge).rejects.toThrow(
      "Bitbucket user: HTTP 503",
    );
  });

  it("fails with the remedy when neither gives an account", async () => {
    await expect(connect({ ...recorded, user: undefined }).forge).rejects.toThrow(
      /Bitbucket user: HTTP 404.*set BITBUCKET_BOT_UUID/,
    );
    await expect(connect({ ...recorded, user: { nickname: "x" } }).forge).rejects.toThrow(
      /set BITBUCKET_BOT_UUID/,
    );
    await expect(connect(recorded, { botUuid: "factory-bot" }).forge).rejects.toThrow(
      "BITBUCKET_BOT_UUID is not an account UUID",
    );
  });

  it("refuses a different repository or a malformed one", async () => {
    const at = (value: unknown) =>
      connect({ ...recorded, "repositories/acme/widget": value }).forge;
    await expect(at({ ...repository, full_name: "other/x" })).rejects.toThrow(
      /different repository/,
    );
    await expect(at({ ...repository, uuid: undefined })).rejects.toThrow(/no UUID/);
    await expect(at({ ...repository, uuid: "17" })).rejects.toThrow(/Invalid Bitbucket UUID/);
    await expect(at(undefined)).rejects.toThrow(/HTTP 404/);
  });

  it("keeps the token out of startup errors", async () => {
    const html: ForgeFetch = async () => new Response(`<p>${TOKEN}</p>`);
    const failure = async (extra: { token?: string; fetch?: ForgeFetch }) =>
      connect(recorded, { botUuid: BOT_ID, ...extra }).forge.then(
        () => "connected",
        (error: Error) => error.message,
      );
    expect(await failure({ fetch: html })).toBe("Bitbucket user: HTTP 200 with a non-JSON body");
    let requested = false;
    const spy: ForgeFetch = async () => {
      requested = true;
      return new Response("{}");
    };
    expect(await failure({ token: `${TOKEN}\n${TOKEN}`, fetch: spy })).toBe(
      "Bitbucket user: the token is not a valid header value",
    );
    expect(requested).toBe(false);
  });
});

describe("Bitbucket effectors, git and repository", () => {
  const request = (effect: string, params: Record<string, unknown> = {}) =>
    ({
      effect,
      runId: "r_1",
      idempotencyKey: "k_1",
      params,
      workItem: { repo: "acme/widget", title: "Fix it" },
      change: {
        name: "change",
        hash: "sha256:1",
        git: {
          repo: "acme/widget",
          ref: "factory/r_1/build",
          headSha: HEAD,
          baseRef: "main",
          baseSha: TIP,
        },
      },
      approval: { approvalId: "a_1", bindsTo: [{ name: "change", hash: "sha256:1" }] },
    }) as unknown as EffectRequest;
  const pull = (values: Record<string, unknown> = {}) => ({
    id: 2,
    state: "OPEN",
    title: "Fix it",
    description: "",
    queued: false,
    source: {
      repository: { uuid: REPO_ID },
      branch: { name: "factory/r_1/build" },
      commit: { hash: HEAD },
    },
    destination: { repository: { uuid: REPO_ID }, branch: { name: "main" }, commit: { hash: TIP } },
    links: { html: { href: "https://bitbucket.org/acme/widget/pull-requests/2" } },
    author: { uuid: BOT_ID, nickname: "factory-bot" },
    ...values,
  });
  const run = async (routes: Record<string, unknown>, input: EffectRequest) => {
    const { fake, forge } = connect({ ...recorded, ...routes });
    const effector = forgeEffectors(await forge).find((e) => e.name === input.effect);
    return { fake, result: await effector?.apply(input, AbortSignal.timeout(5_000)) };
  };

  it("names the effectors the engine recognises, with the merge behind approval", async () => {
    const shapes = forgeEffectorShapes("bitbucket");
    expect(shapes.map((s) => s.name).sort()).toEqual([
      "bitbucket.comment",
      "bitbucket.merge_pull_request",
      "bitbucket.open_pull_request",
      "bitbucket.revert",
    ]);
    expect(shapes.find((s) => s.name.includes("merge"))?.requiresApproval).toBe(true);
    expect(isForgeEffect("bitbucket.open_pull_request", "open_change")).toBe(true);
    expect(forgeEffectors(await connect().forge).map((e) => e.name)).toEqual(
      shapes.map((s) => s.name),
    );
  });

  it("opens a pull request for the exact head, as the bot", async () => {
    const { fake, result } = await run(
      {
        [`${BY_ID}/pullrequests`]: { values: [] },
        [`${BY_ID}/refs/branches/factory/r_1/build`]: {
          name: "factory/r_1/build",
          target: { hash: HEAD },
        },
        [`POST ${BY_ID}/pullrequests`]: (body: { description: string }) =>
          pull({ description: body.description }),
      },
      request("bitbucket.open_pull_request"),
    );
    expect(result).toMatchObject({ ok: true, result: { number: 2, headSha: HEAD } });
    expect(fake.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("refuses merges and reverts without writing anything", async () => {
    const merge = await run(
      { [`${BY_ID}/pullrequests/2`]: pull() },
      request("bitbucket.merge_pull_request", { number: 2 }),
    );
    expect(merge.result).toMatchObject({ ok: false, error: { code: "merge_policy" } });
    const revert = await run(
      { [`${BY_ID}/pullrequests/2`]: pull({ state: "MERGED", merge_commit: { hash: HEAD } }) },
      request("bitbucket.revert", { number: 2, mergedCommit: HEAD, baseSha: TIP }),
    );
    expect(revert.result).toMatchObject({ ok: false, error: { code: "revert_unavailable" } });
    for (const { fake } of [merge, revert])
      expect(fake.calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("authenticates git to Bitbucket only", async () => {
    const auth = forgeGitAuth(await connect().forge);
    const signal = AbortSignal.timeout(1_000);
    expect(await auth(new URL("https://bitbucket.org/acme/widget.git"), signal)).toEqual({
      authorization: `Basic ${btoa(`x-token-auth:${TOKEN}`)}`,
    });
    expect(await auth(new URL("https://github.com/acme/widget.git"), signal)).toBeUndefined();
  });

  it("resolves the bound repository's main branch and tip, by UUID", async () => {
    const resolve = forgeRepoResolver(await connect().forge);
    const signal = AbortSignal.timeout(5_000);
    expect(await resolve("acme/widget", signal)).toEqual({
      ok: true,
      value: { cloneUrl: "https://bitbucket.org/acme/widget.git", baseRef: "main", baseSha: TIP },
    });
    for (const other of ["acme/other", "Acme/widget"])
      expect(await resolve(other, signal)).toMatchObject({
        ok: false,
        error: { code: "repo_unreadable" },
      });
  });

  it("keeps a malformed branch answer, and the token it may embed, out of the error", async () => {
    const { fake, forge } = connect();
    const bound = await forge;
    const fetch: ForgeFetch = async (url, init) =>
      url.href.includes("/refs/branches/") ? new Response(TOKEN) : fake.fetch(url, init);
    expect(
      await forgeRepoResolver({ ...bound, fetch })("acme/widget", AbortSignal.timeout(5_000)),
    ).toEqual({
      ok: false,
      error: { code: "repo_unreadable", message: "acme/widget: Bitbucket sent a non-JSON body" },
    });
  });

  it("refuses a rename, a vanished repository and an empty one", async () => {
    const at = async (value: unknown) => {
      const resolve = forgeRepoResolver(await connect({ ...recorded, [BY_ID]: value }).forge);
      const result = await resolve("acme/widget", AbortSignal.timeout(5_000));
      return result.ok ? "resolved" : result.error.message;
    };
    expect(await at({ ...repository, full_name: "acme/renamed" })).toContain(
      "restart with --repo acme/renamed and a fresh --state-dir",
    );
    expect(await at(undefined)).toContain("HTTP 404");
    expect(await at({ ...repository, mainbranch: null })).toContain("no default branch");
  });
});
