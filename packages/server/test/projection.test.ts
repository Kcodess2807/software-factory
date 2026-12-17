import { type FactoryEvent, validate } from "@agentrail/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  type CatalogFact,
  createProjection,
  DEMO_GATES,
  demoData,
  memorySource,
  notRunReason,
  summarizeGates,
  tierOfKind,
  toEvents,
} from "../src/index.ts";
import { demoEvents, demoLive, NOW, OWNER } from "./helpers.ts";

function issues(kind: "RunSummary" | "EvidenceCard" | "InboxItem" | "Event", doc: unknown) {
  const r = validate(kind, doc);
  return r.ok ? [] : r.errors.map((e) => `${e.pointer} ${e.message}`);
}

describe("demo data", () => {
  it("is valid catalog events", () => {
    const events = [...demoEvents(), ...demoLive()];
    expect(events.length).toBeGreaterThan(50);
    for (const e of events) expect(issues("Event", e), `${e.id} ${e.type}`).toEqual([]);
  });

  it("projects into read models that match the v1beta1 schemas", async () => {
    const source = memorySource(demoEvents(), { owner: OWNER });
    const runs = await source.listRuns();
    expect(runs.slice(0, 5).map((r) => [r.id, r.status])).toEqual([
      ["r_demo925", "verifying"],
      ["r_demo902", "blocked"],
      ["r_demo921", "awaiting_input"],
      ["r_demo917", "blocked"],
      ["r_demo913", "awaiting_approval"],
    ]);
    // The history is resolved: merged PRs succeeded, closed ones were rejected.
    expect(
      new Set(
        runs
          .slice(5)
          .filter((r) => !r.stages.some((s) => s.id === "triage"))
          .map((r) => r.status),
      ),
    ).toEqual(new Set(["succeeded", "rejected"]));
    for (const run of runs) {
      expect(issues("RunSummary", run), run.id).toEqual([]);
      const detail = await source.getRun(run.id);
      for (const card of detail?.evidence ?? [])
        expect(issues("EvidenceCard", card), run.id).toEqual([]);
    }
    const inbox = await source.inbox();
    for (const item of inbox) expect(issues("InboxItem", item), item.id).toEqual([]);
    expect(inbox.filter((i) => i.kind !== "approval").map((i) => [i.kind, i.run.id])).toEqual([
      ["blocked", "r_demo917"],
      ["inconclusive", "r_demo921"],
      ["blocked", "r_demo902"],
    ]);
  });
});

describe("projection", () => {
  it("keeps one evidence card per artifact version, newest first, with history", async () => {
    const source = memorySource(demoEvents(), { owner: OWNER });
    const detail = await source.getRun("r_demo913");
    expect(detail?.evidence).toHaveLength(2);
    const [current, first] = detail?.evidence ?? [];
    expect(current?.approving[0]?.version).toBe(2);
    expect(current?.approving[0]?.label).toBe("PR #913");
    expect(current?.gateSummary).toMatchObject({ total: 7, passed: 6, advisory: 1, pending: 0 });
    expect(current?.history).toEqual([
      expect.objectContaining({
        attempt: 1,
        outcome: "gate_failed",
        failedGates: ["fail_to_pass"],
      }),
    ]);
    expect(first?.approving[0]?.version).toBe(1);
    // The first pass stopped at fail_to_pass, so the judge stayed pending.
    expect(first?.gates.find((g) => g.name === "ai_review")?.state).toBe("pending");
    expect(detail?.run.gates).toEqual(current?.gateSummary);
    expect(detail?.run.artifact?.hash).toBe(current?.approving[0]?.hash);
    expect(detail?.run.waiting?.owner).toEqual(OWNER);
  });

  it("returns the run's events in log order", async () => {
    const events = demoEvents();
    const source = memorySource(events, { owner: OWNER });
    const detail = await source.getRun("r_demo917");
    const ids = events
      .filter(
        (e) =>
          e.stream === "run:r_demo917" ||
          ("runId" in (e.payload as object) &&
            (e.payload as { runId: string }).runId === "r_demo917"),
      )
      .map((e) => e.id);
    expect(detail?.events.map((e) => e.id)).toEqual(ids);
    expect(detail?.events[0]?.type).toBe("run.created");
  });

  it("is a pure fold: duplicates are ignored and getters return copies", async () => {
    const events = demoEvents();
    const p = createProjection({ owner: OWNER });
    for (const e of events) p.apply(e);
    const before = p.listRuns();
    for (const e of events) expect(p.apply(e)).toBe(false);
    const after = p.listRuns();
    expect(after).toEqual(before);
    (after[0] as { status: string }).status = "failed";
    expect(p.listRuns()).toEqual(before);
  });

  it("applies live events: the verifying run finishes", async () => {
    const source = memorySource(demoEvents(), { owner: OWNER });
    expect((await source.getRun("r_demo925"))?.run.gates.pending).toBe(4);
    source.append(demoLive());
    const run = (await source.getRun("r_demo925"))?.run;
    expect(run?.status).toBe("awaiting_approval");
    expect(run?.gates).toMatchObject({ total: 7, passed: 7, pending: 0 });
    expect(issues("RunSummary", run)).toEqual([]);
  });

  it("rejects an event that is not in the catalog", () => {
    const source = memorySource([], { owner: OWNER });
    const [first] = demoEvents();
    expect(() => source.append([{ ...first, type: "made.up" } as never])).toThrow(/not a valid/);
  });

  it("drops resolved asks and final runs from the inbox", async () => {
    const events = demoEvents();
    const source = memorySource(events, { owner: OWNER });
    const last = events.at(-1);
    const card = (await source.getRun("r_demo921"))?.evidence[0];
    source.append([
      {
        id: "demo:9001",
        node: "demo",
        seq: 9001,
        hlc: `${"9".repeat(13).padStart(16, "0")}-0000000000-demo`,
        type: "gate.inconclusive_resolved",
        typeVersion: 1,
        stream: "run:r_demo921",
        actor: { kind: "user", id: "owner" },
        occurredAt: last?.occurredAt ?? "",
        payload: {
          runId: "r_demo921",
          stage: { id: "verify", attempt: 1 },
          gate: "ai_review",
          artifactHash: card?.approving[0]?.hash ?? "",
          resolution: "pass",
          reason: "The CSV columns match the spec.",
        },
      },
    ]);
    const inbox = await source.inbox();
    expect(inbox.some((i) => i.run.id === "r_demo921")).toBe(false);
  });

  it("skips a finished run in the inbox without copying its summary", async () => {
    const source = memorySource(demoEvents(), { owner: OWNER });
    const finished = (await source.listRuns()).filter((r) => r.completedAt !== undefined);
    expect(finished.length).toBeGreaterThan(0);
    const copy = vi.spyOn(globalThis, "structuredClone");
    try {
      const inbox = await source.inbox();
      const copied = copy.mock.calls
        .map(([value]) => value as { id?: unknown; stages?: unknown })
        .filter((value) => Array.isArray(value?.stages))
        .map((value) => value.id);
      // Open runs are still copied, so the spy does see summaries.
      expect(copied.length).toBeGreaterThan(0);
      for (const run of finished) {
        expect(copied, run.id).not.toContain(run.id);
        expect(inbox.some((i) => i.run.id === run.id)).toBe(false);
      }
    } finally {
      copy.mockRestore();
    }
  });

  for (const withSupersedes of [true, false]) {
    it(`advances current change and readiness for text/diff revisions (${withSupersedes ? "with" : "without"} supersedes)`, async () => {
      const runId = "r_hostedrev";
      const stream = `run:${runId}`;
      const system = { kind: "system" as const, component: "coordinator" };
      const verifier = { kind: "system" as const, component: "verifier" };
      const reviewer = { kind: "user" as const, id: OWNER.id };
      const hash1 = `sha256:${"1".repeat(64)}`;
      const hash2 = `sha256:${"2".repeat(64)}`;
      let t = NOW;
      const fact = <T extends FactoryEvent["type"]>(
        type: T,
        payload: Extract<FactoryEvent, { type: T }>["payload"],
        actor: CatalogFact["actor"] = system,
        s = stream,
      ): CatalogFact => {
        t += 1000;
        return { stream: s, type, typeVersion: 1, actor, at: t, payload };
      };

      const revision = (attempt: 1 | 2, hash: string, supersedes?: string): CatalogFact[] => [
        fact("stage.started", { runId, stage: { id: "implement", attempt }, kind: "agent" }),
        fact("artifact.recorded", {
          manifest: {
            name: "change",
            type: "text/diff",
            hash,
            mediaType: "text/plain",
            createdAt: new Date(t).toISOString(),
            schemaVersion: 1,
            sensitivity: "normal",
            derivedFrom: [],
            ...(supersedes ? { supersedes } : {}),
            producedBy: { runId, stage: { id: "implement", attempt } },
            sizeBytes: 128,
          },
        }),
        fact("stage.completed", {
          runId,
          stage: { id: "implement", attempt },
          outcome: "succeeded",
        }),
        fact("gate.pass_started", {
          runId,
          stage: { id: "verify", attempt },
          artifactHash: hash,
          passId: `${runId}-pass-${attempt}`,
          trigger: "submit",
          gates: ["tests"],
          plan: [
            { gate: "tests", kind: "command", enforcement: "hard_mandatory", tier: "execution" },
          ],
        }),
        fact(
          "gate.result_recorded",
          {
            runId,
            stage: { id: "verify", attempt },
            artifactHash: hash,
            passId: `${runId}-pass-${attempt}`,
            gate: "tests",
            kind: "command",
            enforcement: "hard_mandatory",
            result: "pass",
            definitionDigest: `sha256:${"a".repeat(64)}`,
            cached: false,
            execution: 1,
            summary: "ok",
            evidence: [],
          },
          verifier,
        ),
        fact("gate.pass_completed", {
          runId,
          stage: { id: "verify", attempt },
          artifactHash: hash,
          passId: `${runId}-pass-${attempt}`,
          outcome: "satisfied",
        }),
        fact("approval.requested", {
          runId,
          stage: { id: "review", attempt },
          approvalId: `${runId}-review-${attempt}`,
          policy: "review",
          bindsTo: [{ name: "change", hash }],
          quorum: [{ group: "reviewers", required: 1, eligible: [OWNER] }],
          excluded: [],
        }),
        fact("run.status_changed", {
          runId,
          from: "verifying",
          to: "awaiting_approval",
          stage: { id: "review", attempt },
          reason: "approval_required",
          waiting: { owner: OWNER, deadline: new Date(NOW + 86_400_000).toISOString() },
        }),
      ];

      const facts: CatalogFact[] = [
        fact(
          "work_item.created",
          {
            workItem: {
              id: "w_hostedrev",
              title: "Revise hosted diff",
              source: { type: "manual.web" },
              requester: OWNER,
              repo: "example/repo",
              domain: "software",
              createdAt: new Date(NOW).toISOString(),
            },
          },
          system,
          "work_item:w_hostedrev",
        ),
        fact("run.created", {
          runId,
          workItemId: "w_hostedrev",
          template: { name: "dev.issue-to-pr", version: 1, digest: `sha256:${"c".repeat(64)}` },
          configDigest: `sha256:${"c".repeat(64)}`,
          initiator: OWNER,
        }),
        ...revision(1, hash1),
        fact(
          "approval.decided",
          {
            runId,
            approvalId: `${runId}-review-1`,
            bindsTo: [{ name: "change", hash: hash1 }],
            decision: "request_changes",
            comment: "Please update the diff.",
            group: "reviewers",
            channel: "web",
          },
          reviewer,
        ),
        fact("run.status_changed", {
          runId,
          from: "awaiting_approval",
          to: "running",
          stage: { id: "review", attempt: 1 },
        }),
        ...revision(2, hash2, withSupersedes ? hash1 : undefined),
        fact(
          "approval.decided",
          {
            runId,
            approvalId: `${runId}-review-2`,
            bindsTo: [{ name: "change", hash: hash2 }],
            decision: "approve",
            group: "reviewers",
            channel: "web",
          },
          reviewer,
        ),
        fact("approval.satisfied", {
          runId,
          approvalId: `${runId}-review-2`,
          bindsTo: [{ name: "change", hash: hash2 }],
        }),
        fact("run.status_changed", {
          runId,
          from: "awaiting_approval",
          to: "approved",
          stage: { id: "apply", attempt: 1 },
        }),
        fact("run.status_changed", {
          runId,
          from: "approved",
          to: "succeeded",
          reason: "completed",
        }),
      ];

      const source = memorySource(toEvents(facts), { owner: OWNER });
      const detail = await source.getRun(runId);
      expect(detail?.run.status).toBe("succeeded");
      expect(detail?.run.artifact).toMatchObject({
        name: "change",
        type: "text/diff",
        hash: hash2,
        version: 2,
      });
      expect(detail?.evidence).toHaveLength(2);
      expect(detail?.evidence[0]?.approving[0]).toMatchObject({
        name: "change",
        type: "text/diff",
        hash: hash2,
        version: 2,
      });
      expect(detail?.evidence[0]?.readiness).toEqual({
        state: "ready",
        headline: "Approved: 1 of 1 required checks passed",
      });
      expect(detail?.evidence[1]?.approving[0]).toMatchObject({
        name: "change",
        type: "text/diff",
        hash: hash1,
        version: 1,
      });
      expect(detail?.evidence[1]?.readiness).toEqual({
        state: "not_ready",
        headline: "Not ready: a newer artifact version is available",
      });
      if (withSupersedes) {
        expect(detail?.artifacts?.find((a) => a.hash === hash1)?.supersededBy).toBe(hash2);
      }
      expect(issues("RunSummary", detail?.run)).toEqual([]);
      for (const card of detail?.evidence ?? []) expect(issues("EvidenceCard", card)).toEqual([]);
    });
  }

  it("reactivates an earlier hash when revision 3 reverts A -> B -> A", async () => {
    const runId = "r_revertABA";
    const workItemId = "w_revertABA";
    const stream = `run:${runId}`;
    const system = { kind: "system" as const, component: "coordinator" };
    const hashA = `sha256:${"c".repeat(64)}` as const;
    const hashB = `sha256:${"d".repeat(64)}` as const;
    let t = NOW;
    const fact = <T extends FactoryEvent["type"]>(
      type: T,
      payload: Extract<FactoryEvent, { type: T }>["payload"],
      actor: CatalogFact["actor"] = system,
      s = stream,
    ): CatalogFact => {
      t += 1000;
      return { stream: s, type, typeVersion: 1, actor, at: t, payload };
    };
    const facts = [
      fact(
        "work_item.created",
        {
          workItem: {
            id: workItemId,
            title: "Revert to revision A",
            source: { type: "factory.web" },
            requester: OWNER,
            repo: "acme/app",
            domain: "software",
            createdAt: new Date(NOW).toISOString(),
            dedupeKey: `web:${workItemId}`,
          },
        },
        { kind: "system", component: "coordinator" },
        `work_item:${workItemId}`,
      ),
      fact("run.created", {
        runId,
        workItemId,
        template: { name: "dev.issue-to-pr", version: 1, digest: `sha256:${"0".repeat(64)}` },
        configDigest: `sha256:${"1".repeat(64)}`,
        initiator: OWNER,
      }),
      fact("artifact.recorded", {
        manifest: {
          name: "change",
          type: "text/diff",
          hash: hashA,
          mediaType: "text/plain",
          createdAt: new Date(NOW + 1000).toISOString(),
          schemaVersion: 1,
          sensitivity: "normal",
          derivedFrom: [],
          producedBy: { runId, stage: { id: "implement", attempt: 1 } },
          sizeBytes: 42,
        },
      }),
      fact("artifact.recorded", {
        manifest: {
          name: "change",
          type: "text/diff",
          hash: hashB,
          mediaType: "text/plain",
          createdAt: new Date(NOW + 2000).toISOString(),
          schemaVersion: 1,
          sensitivity: "normal",
          derivedFrom: [],
          supersedes: hashA,
          producedBy: { runId, stage: { id: "implement", attempt: 2 } },
          sizeBytes: 48,
        },
      }),
      fact("artifact.recorded", {
        manifest: {
          name: "change",
          type: "text/diff",
          hash: hashA,
          mediaType: "text/plain",
          createdAt: new Date(NOW + 3000).toISOString(),
          schemaVersion: 1,
          sensitivity: "normal",
          derivedFrom: [],
          supersedes: hashB,
          producedBy: { runId, stage: { id: "implement", attempt: 3 } },
          sizeBytes: 42,
        },
      }),
    ];

    const source = memorySource(toEvents(facts), { owner: OWNER });
    const detail = await source.getRun(runId);
    expect(detail?.run.artifact?.hash).toBe(hashA);
    expect(detail?.evidence[0]?.approving[0]?.hash).toBe(hashA);
    expect(detail?.artifacts?.find((a) => a.hash === hashA)?.supersededBy).toBeUndefined();
    expect(detail?.artifacts?.find((a) => a.hash === hashB)?.supersededBy).toBe(hashA);
  });
});

describe("gate rows from gate.pass_started.plan", () => {
  const seed = () => demoData(NOW, OWNER).seed;
  const at = NOW + 60_000;
  const stage = { id: "verify", attempt: 3 };
  const fresh = "sha256:1111111111111111111111111111111111111111111111111111111111111111";
  const started = (plan: unknown[] | undefined, gates: string[]): CatalogFact => ({
    type: "gate.pass_started",
    typeVersion: 1,
    stream: "run:r_demo913",
    actor: { kind: "system", component: "verifier" },
    at,
    payload: {
      runId: "r_demo913",
      stage,
      passId: "r_demo913.p9",
      trigger: "new_artifact_version",
      artifactHash: fresh,
      gates,
      ...(plan === undefined ? {} : { plan }),
    },
  });
  const rowsOf = async (facts: CatalogFact[]) => {
    const source = memorySource(toEvents(facts), { owner: OWNER });
    const detail = await source.getRun("r_demo913");
    return { card: detail?.evidence[0], run: detail?.run };
  };

  it("pending rows take kind and enforcement from the plan", async () => {
    const plan = [
      { gate: "lint", kind: "policy", enforcement: "advisory", tier: "static" },
      {
        gate: "required_checks",
        kind: "external_check",
        enforcement: "soft_mandatory",
        tier: "external",
      },
    ];
    const { card } = await rowsOf([...seed(), started(plan, ["lint", "required_checks"])]);
    expect(card?.gates.map((g) => [g.name, g.kind, g.enforcement, g.state])).toEqual([
      ["lint", "policy", "advisory", "pending"],
      ["required_checks", "external_check", "soft_mandatory", "pending"],
    ]);
    expect(issues("EvidenceCard", card)).toEqual([]);
  });

  it("without a plan, a gate keeps the kind its last result had; an unknown one is guessed", async () => {
    const { card } = await rowsOf([
      ...seed(),
      started(undefined, ["required_checks", "brand_new"]),
    ]);
    expect(card?.gates.map((g) => [g.name, g.kind, g.enforcement])).toEqual([
      ["required_checks", "external_check", "hard_mandatory"],
      ["brand_new", "command", "hard_mandatory"],
    ]);
  });

  it("gates the pass did not run are 'not run' with the engine's reason, not pending", async () => {
    const source = memorySource(demoEvents(), { owner: OWNER });
    for (const [runId, stoppedAt] of [
      ["r_demo917", "protected_paths"],
      ["r_demo902", "secret_scan"],
    ] as const) {
      const detail = await source.getRun(runId);
      const card = detail?.evidence[0];
      const notRun = card?.gates.filter((g) => g.state !== "done") ?? [];
      expect(notRun.length, runId).toBeGreaterThan(0);
      for (const row of notRun) {
        expect(row.summary).toBe("Not run");
        expect(row.detail).toBe(
          row.kind === "llm_judge"
            ? `Not run: the judge runs only once every mandatory gate has passed, and ${stoppedAt} did not.`
            : `Not run: the pass stopped at ${stoppedAt}.`,
        );
      }
      expect(card?.gateSummary.pending, runId).toBe(0);
      expect(card?.gateSummary.total, runId).toBe(7);
      expect(detail?.run.gates.pending, runId).toBe(0);
      expect(issues("EvidenceCard", card)).toEqual([]);
    }
    // #917 stopped in the static tier: nothing from the execution, external or judge tiers ran.
    const card = (await source.getRun("r_demo917"))?.evidence[0];
    expect(
      card?.gates
        .filter((g) => g.state === "done")
        .map((g) => g.name)
        .sort(),
    ).toEqual(["diff_limits", "protected_paths"]);
  });

  it("a new pass on the same version clears the not-run marks", async () => {
    const source = memorySource(demoEvents(), { owner: OWNER });
    const before = (await source.getRun("r_demo917"))?.evidence[0];
    const hash = before?.approving[0]?.hash ?? "";
    const rerun = toEvents([
      ...seed(),
      {
        ...started(
          DEMO_GATES.map(({ gate, kind, enforcement, tier }) => ({
            gate,
            kind,
            enforcement,
            tier,
          })),
          DEMO_GATES.map((g) => g.gate),
        ),
        stream: "run:r_demo917",
        payload: {
          runId: "r_demo917",
          stage: { id: "verify", attempt: 1 },
          passId: "r_demo917.p2",
          trigger: "verify_only",
          artifactHash: hash,
          gates: DEMO_GATES.map((g) => g.gate),
          plan: DEMO_GATES.map(({ gate, kind, enforcement, tier }) => ({
            gate,
            kind,
            enforcement,
            tier,
          })),
        },
      },
    ]);
    const after = memorySource(rerun, { owner: OWNER });
    const card = (await after.getRun("r_demo917"))?.evidence[0];
    expect(card?.gates.every((g) => g.state === "pending" && g.detail === undefined)).toBe(true);
    expect(card?.gateSummary.pending).toBe(7);
  });

  it("a skipped stage takes its kind from stage.skipped", async () => {
    const skipped: CatalogFact = {
      type: "stage.skipped",
      typeVersion: 1,
      stream: "run:r_demo913",
      actor: { kind: "system", component: "coordinator" },
      at,
      payload: {
        runId: "r_demo913",
        stage: { id: "review", attempt: 1 },
        reason: "low_risk",
        kind: "approval",
      },
    };
    const { run } = await rowsOf([...seed(), skipped]);
    expect(run?.stages.find((s) => s.id === "review")).toMatchObject({
      kind: "approval",
      state: "skipped",
    });
  });
});

describe("summarizeGates", () => {
  it("counts not-run rows in the total but not as pending", () => {
    const row = (name: string) =>
      ({
        name,
        kind: "command",
        enforcement: "hard_mandatory",
        state: "pending",
        artifactHash: "x",
      }) as const;
    // Both evidence producers mark this row as "Not run" when the pass stops.
    expect(summarizeGates([row("a"), { ...row("b"), summary: "Not run" }])).toMatchObject({
      total: 2,
      pending: 1,
    });
  });

  it("tierOfKind and notRunReason match the engine", () => {
    expect(tierOfKind("llm_judge")).toBe("judge");
    expect(tierOfKind("external_check")).toBe("external");
    expect(tierOfKind("command")).toBe("execution");
    expect(tierOfKind("builtin.protected_paths")).toBe("static");
    expect(notRunReason("static", "x")).toBe("Not run: the pass stopped at x.");
  });
});
