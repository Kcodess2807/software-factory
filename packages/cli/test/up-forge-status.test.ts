// Gate results as commit statuses on Bitbucket and Azure DevOps (#103), over recorded answers.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FactoryEvent, WorkItem } from "@agentrail/contracts";
import { createBitbucketClient, ForgeHttpError, type ForgeStatus } from "@agentrail/forges";
import { createGitHubClient, staticToken } from "@agentrail/github";
import type { EffectRequest } from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { wireAgentEffectors } from "../src/up-agents-effectors.ts";
import { wireChecks } from "../src/up-checks.ts";
import { connectForge, type Forge, type ForgeFetch, forgeStatusClient } from "../src/up-forge.ts";
import { createForgeStatusPublisher } from "../src/up-forge-status.ts";

const RUN = "r_status";
const BASE = "b".repeat(40);
const head = (n: number) => String(n).repeat(40);
const signal = () => AbortSignal.timeout(5_000);
const workItem: WorkItem = {
  id: "w_status",
  title: "Fix it",
  domain: "software",
  repo: "acme/tools",
  source: { type: "manual" },
  requester: { kind: "user", id: "tester" },
  createdAt: new Date(0).toISOString(),
};
const pull = { number: 2, url: "https://forge.example/pull/2" };
const github = createGitHubClient({
  tokenProvider: staticToken("test-token-never-used"),
  fetch: async () => {
    throw Error("GitHub must not be called");
  },
});

let directory = "";
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "sf-forge-status-"));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

type Gate = { result: string; enforcement?: string; summary?: string; fingerprint?: string };
/** A run's log, written one change and one gate pass at a time. */
function log(repo = "acme/tools") {
  const events: FactoryEvent[] = [];
  let passes = 0;
  const record = (type: string, payload: unknown) =>
    events.push({
      id: `workflow:${events.length + 1}`,
      type,
      payload,
      actor: { kind: "user", id: "tester" },
      occurredAt: new Date(0).toISOString(),
    } as unknown as FactoryEvent);
  record("run.created", { template: { name: "acme.demo", version: 1 } });
  return {
    events,
    record,
    change: (n: number) =>
      record("artifact.recorded", {
        manifest: {
          type: "git/change",
          hash: `hash-${n}`,
          git: {
            repo,
            commit: head(n),
            baseCommit: BASE,
            baseRef: "main",
            branch: "factory/r_status/build",
          },
        },
      }),
    pass(n: number, outcome: string, gate: Gate = { result: "pass" }) {
      const passId = `${RUN}:implement:1:pass${++passes}`;
      const enforcement = gate.enforcement ?? "hard_mandatory";
      const artifactHash = `hash-${n}`;
      record("gate.pass_started", {
        passId,
        artifactHash,
        gates: ["tests"],
        plan: [{ gate: "tests", kind: "command", enforcement, tier: "execution" }],
      });
      record("gate.result_recorded", {
        passId,
        artifactHash,
        gate: "tests",
        kind: "command",
        enforcement,
        result: gate.result,
        ...(gate.summary && { summary: gate.summary }),
        ...(gate.fingerprint && { fingerprint: gate.fingerprint }),
        cached: false,
        evidence: [],
      });
      record("gate.pass_completed", { passId, artifactHash, outcome });
    },
  };
}

/** A queue over a fake client; `send` decides each answer. */
function queue(events: FactoryEvent[], send: (status: ForgeStatus) => Promise<string>) {
  const clock = { now: 0 };
  const sent: ForgeStatus[] = [];
  const recorded: unknown[] = [];
  const runEvents = async () => events;
  const open = () =>
    wireChecks({
      now: () => clock.now,
      path: join(directory, "check-publications.json"),
      runEvents,
      changes: {
        stats: async () => undefined,
        read: async () => {
          throw Error("A status needs no diff");
        },
      },
      github,
      warn: () => undefined,
      source: {
        append: async (rows) => {
          recorded.push(...rows);
          return [];
        },
      },
      forge: {
        effect: "bitbucket.publish_status",
        publisher: createForgeStatusPublisher({
          client: {
            statusGuarantee: "idempotent",
            publishStatus: async (status) => {
              sent.push(status);
              return send(status);
            },
          },
          runEvents,
          detailsUrl: (id) => `https://factory.example/runs/${id}`,
        }),
      },
    });
  const owed = () =>
    JSON.parse(readFileSync(join(directory, "check-publications.json"), "utf8")) as unknown[];
  return { clock, sent, recorded, open, owed };
}

describe("gate results as a forge status", () => {
  it("sends the pass's result for the change's commit, linking to the run", async () => {
    for (const [outcome, gate, state] of [
      ["satisfied", { result: "pass" }, "passed"],
      ["satisfied", { result: "fail", enforcement: "advisory" }, "passed"],
      ["failed", { result: "fail" }, "failed"],
      ["error", { result: "error" }, "failed"],
      ["inconclusive", { result: "inconclusive" }, "failed"],
    ] as const) {
      const run = log();
      run.change(1);
      run.pass(1, outcome, gate);
      const q = queue(run.events, async () => "s_1");
      expect(await q.open().publish(RUN, { pull, workItem }, signal())).toMatchObject({ ok: true });
      expect(q.sent, outcome).toEqual([
        {
          sha: head(1),
          ref: "factory/r_status/build",
          runId: RUN,
          stageId: "factory-gates",
          name: "Factory gates",
          state,
          description: expect.stringMatching(/^Factory gates: /),
          url: `https://factory.example/runs/${RUN}`,
        },
      ]);
      expect(q.owed()).toEqual([]);
    }
  });

  it("counts what a person cleared after the pass, on that change only", async () => {
    const soft = { result: "fail", enforcement: "soft_mandatory" };
    const waive = (artifactHash: string) =>
      ["gate.waived", { artifactHash, gate: "tests", reason: "known flake" }] as const;
    const resolve = (resolution: string) =>
      [
        "gate.inconclusive_resolved",
        { artifactHash: "hash-1", gate: "tests", resolution, reason: "read the logs" },
      ] as const;
    for (const [outcome, gate, decision, state] of [
      ["failed", soft, waive("hash-1"), "passed"],
      ["failed", soft, waive("hash-0"), "failed"],
      ["failed", { result: "fail" }, waive("hash-1"), "failed"],
      // A waiver never covers a timeout. A policy's own message that reads like one is an ordinary
      // failure: its fingerprint says so.
      ["failed", { ...soft, summary: "Timed out after 30s" }, waive("hash-1"), "failed"],
      [
        "failed",
        { ...soft, summary: "Timed out after 30s", fingerprint: "f".repeat(32) },
        waive("hash-1"),
        "passed",
      ],
      ["inconclusive", { result: "inconclusive" }, resolve("pass"), "passed"],
      ["inconclusive", { result: "inconclusive" }, resolve("fail"), "failed"],
      // A person's "pass" settles an inconclusive result, not a later failure.
      ["failed", { result: "fail" }, resolve("pass"), "failed"],
    ] as const) {
      const run = log();
      run.change(1);
      run.pass(1, outcome, gate);
      run.record(decision[0], decision[1]);
      const q = queue(run.events, async () => "s_1");
      await q.open().publish(RUN, { pull, workItem }, signal());
      expect(
        q.sent.map((s) => s.state),
        `${outcome} ${JSON.stringify(decision)}`,
      ).toEqual([state]);
    }
  });

  it("doesn't let an earlier waiver cover a later error or timeout, as the gate engine doesn't", async () => {
    const enforcement = "soft_mandatory";
    for (const [outcome, gate, state] of [
      ["error", { result: "error", enforcement }, "failed"],
      ["failed", { result: "fail", enforcement, summary: "Timed out after 30s" }, "failed"],
      ["satisfied", { result: "fail", enforcement, summary: "1 test failed" }, "passed"],
    ] as const) {
      const run = log();
      run.change(1);
      run.pass(1, "failed", { result: "fail", enforcement });
      run.record("gate.waived", { artifactHash: "hash-1", gate: "tests", reason: "known flake" });
      run.pass(1, outcome, gate);
      const q = queue(run.events, async () => "s_1");
      await q.open().publish(RUN, { pull, workItem }, signal());
      expect(
        q.sent.map((s) => s.state),
        JSON.stringify(gate),
      ).toEqual([state]);
    }
  });

  it("sends nothing before the pull request exists, then every later pass", async () => {
    const run = log();
    run.change(1);
    run.pass(1, "satisfied");
    const q = queue(run.events, async () => "s_1");
    const checks = q.open();
    expect(await checks.publish(RUN, { workItem }, signal())).toEqual({ ok: true, value: {} });
    expect(q.sent).toEqual([]);
    // Once it is open, a later pass finds it in the run's log.
    run.record("effect.succeeded", { effect: "azure_devops.open_pull_request", result: pull });
    run.change(2);
    run.pass(2, "failed", { result: "fail" });
    await checks.publish(RUN, { workItem }, signal());
    expect(q.sent).toMatchObject([{ sha: head(2), state: "failed" }]);
  });

  it("retries after a restart, and an older pass never replaces a newer result", async () => {
    const run = log();
    run.change(1);
    run.pass(1, "failed", { result: "fail" });
    let down = true;
    const q = queue(run.events, async () => {
      if (down) throw new ForgeHttpError(503);
      return "s_1";
    });
    const first = q.open();
    expect(await first.publish(RUN, { pull, workItem }, signal())).toMatchObject({
      ok: false,
      error: { code: "status_failed", message: "Forge request failed (HTTP 503)" },
    });
    await first.close();
    expect(q.owed()).toHaveLength(1);

    // The same commit passes on a second try while the first result is still owed.
    run.pass(1, "satisfied");
    down = false;
    const restarted = q.open();
    await restarted.publish(RUN, { pull, workItem }, signal());
    q.clock.now = 1_000;
    await restarted.tick();
    expect(q.sent.map((s) => s.state)).toEqual(["failed", "passed", "passed"]);
    expect(q.owed()).toEqual([]);
  });

  it("drops an owed status once a newer change replaced it", async () => {
    const run = log();
    run.change(1);
    run.pass(1, "satisfied");
    const q = queue(run.events, async () => {
      throw new ForgeHttpError(503);
    });
    const checks = q.open();
    await checks.publish(RUN, { pull, workItem }, signal());
    run.change(2);
    q.clock.now = 1_000;
    await checks.tick();
    expect(q.sent).toHaveLength(1);
    expect(q.owed()).toEqual([]);
  });

  it("gives up after a day under the forge's own effect name", async () => {
    const run = log();
    run.change(1);
    run.pass(1, "satisfied");
    const q = queue(run.events, async () => {
      throw new ForgeHttpError(403);
    });
    const checks = q.open();
    await checks.publish(RUN, { pull, workItem }, signal());
    q.clock.now = 86_400_000;
    await checks.tick();
    expect(q.recorded).toMatchObject([
      { type: "effect.failed", payload: { effect: "bitbucket.publish_status" } },
    ]);
    expect(q.owed()).toEqual([]);
  });

  it("keeps an unreadable answer, which may hold the token, out of the error", async () => {
    const run = log();
    run.change(1);
    run.pass(1, "satisfied");
    const q = queue(run.events, async () => JSON.parse("test-token-in-a-body"));
    expect(await q.open().publish(RUN, { pull, workItem }, signal())).toEqual({
      ok: false,
      error: { code: "status_failed", message: "The forge sent an unreadable answer" },
    });
  });
});

const REPO_ID = "33333333-3333-3333-3333-333333333333";
const PROJECT_ID = "22222222-2222-2222-2222-222222222222";
const BOT_ID = "44444444-4444-4444-4444-444444444444";

/** API answers by `METHOD path`; every write is kept. */
function fake(routes: Record<string, unknown>) {
  const writes: { path: string; body: Record<string, unknown> }[] = [];
  const fetch: ForgeFetch = async (url, init) => {
    const method = init.method ?? "GET";
    const path = decodeURIComponent(url.pathname);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (method !== "GET") writes.push({ path, body });
    const route = routes[`${method} ${path}`];
    const answer = typeof route === "function" ? route(body) : route;
    return new Response(JSON.stringify(answer ?? {}), {
      status: answer === undefined ? 404 : 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch, writes };
}

/** `factory up`'s effectors for `forge`, opening the run's pull request. */
async function openPull(forge: Forge, effect: string, events: FactoryEvent[]) {
  const warnings: string[] = [];
  const wired = wireAgentEffectors({
    stateDir: directory,
    rt: {},
    github,
    forge,
    verifyMergeApproval: async () => {
      throw Error("unused");
    },
    repoOwner: "acme",
    bot: forge.bot,
    source: {
      sync: async () => undefined,
      events: async () => ({ ok: true, events }),
      append: async () => [],
    },
    now: () => 0,
    warn: (message: string) => warnings.push(message),
    changes: {},
    pushWiring: undefined,
  } as unknown as Parameters<typeof wireAgentEffectors>[0]);
  wired.setBaseUrl("http://127.0.0.1:4100");
  const result = await wired.effectors
    .find((e) => e.name === effect)
    ?.apply(
      {
        effect,
        runId: RUN,
        idempotencyKey: "k_1",
        params: {},
        workItem: { ...workItem, repo: forge.binding.repo },
        change: {
          name: "change",
          hash: "hash-1",
          git: {
            repo: forge.binding.repo,
            ref: "factory/r_status/build",
            headSha: head(1),
            baseRef: "main",
            baseSha: BASE,
          },
        },
      } as unknown as EffectRequest,
      signal(),
    );
  await wired.checks?.close();
  return { result, warnings, checks: wired.checks };
}

describe("factory up --forge publishes the gates when it opens the pull request", () => {
  const passed = (repo: string) => {
    const run = log(repo);
    run.change(1);
    run.pass(1, "satisfied");
    return run.events;
  };

  it("on Azure DevOps, on the pull request's current iteration", async () => {
    const api = `/contoso/${PROJECT_ID}/_apis/git/repositories/${REPO_ID}`;
    const repository = {
      id: REPO_ID,
      name: "widget",
      project: { id: PROJECT_ID, name: "Tools" },
      defaultBranch: "refs/heads/main",
    };
    let opened: Record<string, unknown> | undefined;
    const { fetch, writes } = fake({
      "GET /contoso/_apis/connectionData": {
        authenticatedUser: { id: BOT_ID, providerDisplayName: "Factory Bot" },
        instanceId: "11111111-1111-1111-1111-111111111111",
      },
      "GET /contoso/tools/_apis/git/repositories/widget": repository,
      [`GET ${api}/refs`]: {
        value: [{ name: "refs/heads/factory/r_status/build", objectId: head(1) }],
      },
      [`GET ${api}/pullRequests`]: () => ({ value: opened ? [opened] : [] }),
      [`GET ${api}/pullRequests/2`]: () => opened,
      [`GET ${api}/pullRequests/2/iterations`]: {
        value: [
          {
            id: 1,
            sourceRefCommit: { commitId: head(1) },
            targetRefCommit: { commitId: BASE },
            commonRefCommit: { commitId: BASE },
          },
        ],
      },
      [`POST ${api}/pullRequests`]: (body: { description: string }) => {
        opened = {
          pullRequestId: 2,
          repository: { id: REPO_ID, project: { id: PROJECT_ID } },
          status: "active",
          title: "Fix it",
          description: body.description,
          sourceRefName: "refs/heads/factory/r_status/build",
          targetRefName: "refs/heads/main",
          lastMergeSourceCommit: { commitId: head(1) },
          lastMergeTargetCommit: { commitId: BASE },
          creationDate: "2026-12-30T00:00:00Z",
          createdBy: { id: BOT_ID, displayName: "Factory Bot" },
        };
        return opened;
      },
      [`POST ${api}/pullRequests/2/iterations/1/statuses`]: { id: 7, iterationId: 1 },
    });
    const forge = await connectForge("azure-devops", {
      origin: "https://dev.azure.com",
      repo: "contoso/tools/widget",
      token: "test-token-azure",
      fetch,
      signal: signal(),
    });
    const { result, warnings } = await openPull(
      forge,
      "azure_devops.open_pull_request",
      passed("Tools/widget"),
    );
    expect(result).toMatchObject({ ok: true, result: { number: 2 } });
    expect(warnings).toEqual([]);
    expect(writes.at(-1)).toMatchObject({
      path: `${api}/pullRequests/2/iterations/1/statuses`,
      body: { state: "succeeded", targetUrl: `http://127.0.0.1:4100/runs/${RUN}` },
    });
    expect(writes).toHaveLength(2);
  });

  it("on Bitbucket, tied to the pull request's source branch", async () => {
    const { fetch, writes } = fake({
      [`POST /2.0/repositories/{${PROJECT_ID}}/{${REPO_ID}}/commit/${head(1)}/statuses/build`]: (
        body: unknown,
      ) => body,
    });
    const client = createBitbucketClient({
      binding: {
        origin: "https://bitbucket.org",
        repoId: `{${REPO_ID}}`,
        repo: "acme/tools",
        sourceId: "bitbucket",
        tenantId: "local",
        teamId: "local",
        projectId: "local",
      },
      workspaceId: `{${PROJECT_ID}}`,
      credential: () => "test-token-bitbucket",
      fetch,
    });
    const publisher = createForgeStatusPublisher({
      client,
      runEvents: async () => passed("acme/tools"),
      detailsUrl: () => "http://127.0.0.1:4100/runs/r_status",
    });
    expect(await publisher.publish(RUN, { pull }, signal())).toMatchObject({ ok: true });
    expect(writes).toMatchObject([
      { body: { state: "SUCCESSFUL", refname: "factory/r_status/build" } },
    ]);
  });

  it("leaves GitLab and Forgejo without a publisher", () => {
    for (const kind of ["gitlab", "forgejo"])
      expect(forgeStatusClient({ kind } as Forge)).toBeUndefined();
  });
});
