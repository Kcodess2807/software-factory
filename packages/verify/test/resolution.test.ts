/**
 * How a verify-only run ends: a merge or a close becomes `change.resolved` plus the run's final
 * status change (verified merge → succeeded, unverified merge → failed, closed → rejected).
 */
import { type FactoryEvent, validate } from "@agentrail/contracts";
import { projectLedger } from "@agentrail/ledger";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  baseConfigLoader,
  createPullRequestVerifier,
  memoryVerifyLog,
  resolvePullRequest,
  runStateOf,
  verifyRunIdFor,
} from "../src/index.ts";
import {
  type FixtureRepo,
  factoryFiles,
  fakeGitHub,
  fakePull,
  fixtureRepo,
  parseFactoryDir,
  SLUG,
} from "./support.ts";

let repo: FixtureRepo;
let base: string;
beforeEach(async () => {
  repo = await fixtureRepo();
  base = await repo.commit(factoryFiles());
});
afterEach(async () => {
  await repo.dispose();
});

/** Verifies PR #7 once, so there is a run waiting on a merge. */
async function verifiedRun() {
  const head = await repo.commit({ "src/app.txt": "two\n" });
  const gh = await fakeGitHub(repo, [
    await fakePull(repo, { number: 7, base, head, labels: ["factory:verify"] }),
  ]);
  const log = memoryVerifyLog("test");
  const verify = createPullRequestVerifier({
    github: gh.client(),
    loadConfig: baseConfigLoader(parseFactoryDir),
    log,
    verifier: { isolation: "local" },
  });
  try {
    const result = await verify(
      { repo: SLUG, number: 7, headSha: head },
      { signal: AbortSignal.timeout(60_000) },
    );
    if (!result.ok || result.value.status !== "verified") throw new Error("not verified");
    return { log, head, artifactHash: result.value.artifactHash };
  } finally {
    await gh.close();
  }
}

const lastStatus = (events: readonly FactoryEvent[]) => runStateOf(events).status;

describe("resolvePullRequest", () => {
  it("ends a merged PR's run as succeeded, once, with valid events and an accepted ledger entry", async () => {
    const { log, head, artifactHash } = await verifiedRun();
    const runId = await verifyRunIdFor("github.com", SLUG, 7);
    expect(lastStatus(log.events)).toBe("awaiting_approval");

    const merged = {
      repo: SLUG,
      number: 7,
      resolution: "merged" as const,
      headSha: head,
      artifactHash,
      observedVia: "poll" as const,
    };
    const first = await resolvePullRequest(log, merged);
    expect(first).toEqual({ ok: true, value: { status: "resolved", runId, to: "succeeded" } });
    const count = log.events.length;
    expect(log.events.slice(-2).map((e) => e.type)).toEqual([
      "change.resolved",
      "run.status_changed",
    ]);
    for (const e of log.events) expect(validate("Event", e).ok).toBe(true);
    expect(lastStatus(log.events)).toBe("succeeded");

    // Reported again (a webhook after the poller, a retry): nothing new.
    const again = await resolvePullRequest(log, merged);
    expect(again.ok).toBe(true);
    expect(log.events.length).toBe(count);

    const [entry] = projectLedger(log.events);
    expect(entry?.outcome.value).toBe("accepted_untouched");
  });

  it("records the actual merge but fails verification without proof for that head", async () => {
    const { log, artifactHash } = await verifiedRun();
    const result = await resolvePullRequest(log, {
      repo: SLUG,
      number: 7,
      resolution: "merged",
      headSha: "a".repeat(40),
      artifactHash,
      observedVia: "poll",
    });
    expect(result).toMatchObject({ ok: true, value: { to: "failed" } });
    expect(log.events.at(-2)?.type).toBe("change.resolved");
    expect(lastStatus(log.events)).toBe("failed");
  });

  it("rejects a satisfied pass with missing results even for the exact head that merged", async () => {
    const { log, head, artifactHash } = await verifiedRun();
    const result = await resolvePullRequest(
      {
        ...log,
        async runEvents(id) {
          return (await log.runEvents(id)).filter((e) => e.type !== "gate.result_recorded");
        },
      },
      {
        repo: SLUG,
        number: 7,
        resolution: "merged",
        headSha: head,
        artifactHash,
        observedVia: "poll",
      },
    );
    expect(result).toMatchObject({ ok: true, value: { to: "failed" } });
    expect(lastStatus(log.events)).toBe("failed");
  });

  it("records an Action resolution using the latest recorded head when omitted", async () => {
    const { log, head, artifactHash } = await verifiedRun();
    const result = await resolvePullRequest(log, {
      repo: SLUG,
      number: 7,
      resolution: "merged",
      observedVia: "action",
    });
    expect(result).toMatchObject({ ok: true, value: { to: "succeeded" } });
    expect(log.events.at(-2)).toMatchObject({
      type: "change.resolved",
      payload: { headSha: head, artifactHash, observedVia: "action" },
    });
  });

  it("ends a closed PR's run as rejected", async () => {
    const { log, head } = await verifiedRun();
    const out = await resolvePullRequest(log, {
      repo: SLUG,
      number: 7,
      resolution: "closed",
      headSha: head,
      observedVia: "poll",
    });
    expect(out.ok && out.value.status === "resolved" && out.value.to).toBe("rejected");
    expect(lastStatus(log.events)).toBe("rejected");
    for (const e of log.events) expect(validate("Event", e).ok).toBe(true);
  });

  it("does nothing for a PR the factory never verified", async () => {
    const log = memoryVerifyLog("test");
    const out = await resolvePullRequest(log, {
      repo: SLUG,
      number: 99,
      resolution: "merged",
      headSha: "a".repeat(40),
      observedVia: "poll",
    });
    expect(out.ok && out.value.status).toBe("no_run");
    expect(log.events).toEqual([]);
  });

  it("ends the open period's run of a reopened PR, by the timeline's count or this store's", async () => {
    const head = await repo.commit({ "src/app.txt": "two\n" });
    const gh = await fakeGitHub(repo, [
      await fakePull(repo, { number: 8, base, head, labels: ["factory:verify"] }),
    ]);
    try {
      const log = memoryVerifyLog("test");
      const verify = createPullRequestVerifier({
        github: gh.client(),
        loadConfig: baseConfigLoader(parseFactoryDir),
        log,
        verifier: { isolation: "local" },
      });
      const signal = () => AbortSignal.timeout(60_000);
      const close = { repo: SLUG, number: 8, headSha: head, observedVia: "poll" } as const;
      await verify({ repo: SLUG, number: 8 }, { signal: signal() });
      const first = await resolvePullRequest(log, { ...close, resolution: "closed" });
      expect(first).toMatchObject({ ok: true, value: { to: "rejected" } });

      gh.reopen(8);
      const second = await verify({ repo: SLUG, number: 8 }, { signal: signal() });
      const reopened = await verifyRunIdFor("github.com", SLUG, 8, 1);
      expect(second).toMatchObject({ ok: true, value: { status: "verified", runId: reopened } });
      // Without a count, the last period this store has a run for: the reopened one.
      const merged = await resolvePullRequest(log, { ...close, resolution: "merged" });
      expect(merged).toMatchObject({ ok: true, value: { runId: reopened, to: "succeeded" } });
      // With the timeline's count, the same run, already ended.
      expect(
        await resolvePullRequest(log, { ...close, resolution: "merged" }, { reopens: 1 }),
      ).toMatchObject({ ok: true, value: { runId: reopened, to: "unchanged" } });
      expect(runStateOf(log.events.filter((e) => e.stream === `run:${reopened}`)).status).toBe(
        "succeeded",
      );
    } finally {
      await gh.close();
    }
  });

  it("doesn't try to write a second resolution when another observer reported it (VER-04)", async () => {
    const { log, head } = await verifiedRun();
    const keys: string[] = [];
    const watched = {
      runEvents: log.runEvents,
      async append(facts: Parameters<typeof log.append>[0]) {
        keys.push(...facts.map((f) => f.key));
        await log.append(facts);
      },
    };
    const merged = { repo: SLUG, number: 7, resolution: "merged", headSha: head } as const;
    await resolvePullRequest(watched, { ...merged, observedVia: "poll" });
    expect(keys).toHaveLength(2);
    const again = await resolvePullRequest(watched, { ...merged, observedVia: "webhook" });
    expect(again).toMatchObject({ ok: true, value: { to: "unchanged" } });
    expect(keys).toHaveLength(2);
    expect(log.events.filter((e) => e.type === "change.resolved")).toHaveLength(1);
  });
});
