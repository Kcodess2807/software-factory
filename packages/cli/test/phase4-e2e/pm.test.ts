import { join } from "node:path";
import {
  createPmTrackerEffector,
  type PmDevSpawn,
  type PmTrackerBroker,
} from "@agentrail/effectors";
import { createPmGateEvaluators, validatePmIssueSet } from "@agentrail/verifier";
import { directoryBlobStore } from "@agentrail/verify";
import { digestOf } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { type Stack, start, user } from "./stack.ts";
import { install } from "./workspace.ts";

it("recovers a partial tracker write after reopening SQLite and submits both linked dev runs", async () => {
  const workspace = await install();
  const clock = { now: Date.UTC(2026, 11, 1) };
  const blobs = directoryBlobStore(join(workspace.repo, "blobs"));
  const spec = {
    version: 1,
    title: "Checkout",
    requirements: [
      { id: "R1", text: "The checkout shall show the total." },
      { id: "R2", text: "When payment starts, the checkout shall disable submission." },
    ],
  };
  const issues = ["total", "payment"].map((key, i) => ({
    key,
    title: key,
    body: "Implement " + key,
    requirement_ids: ["R" + (i + 1)],
    depends_on: i ? ["total"] : [],
  }));
  const issueSet = { version: 1, spec_hash: digestOf(spec), issues };
  const tracker = new Map<string, { id: string }>();
  const dependencies = new Map<string, string[]>();
  const children = new Map<string, PmDevSpawn>();
  let stack: Stack;
  const broker: PmTrackerBroker = {
    async withDispatch(req, _signal, execute) {
      const run = await stack.engine.view(req.runId);
      const approval = run?.approvals[req.approval!.approvalId];
      if (!run || !approval) throw Error("missing approval");
      const specHash = run.artifacts.spec!.hash;
      const hash = run.artifacts.issue_set!.hash;
      return execute(
        {
          runId: run.runId,
          approvalId: approval.approvalId,
          sourceClassification: "normal",
          specHash,
          specBytes: (await blobs.get(specHash))!.content,
          issueSetBytes: (await blobs.get(hash))!.content,
          decisions: approval.decisions
            .filter((d) => d.decision === "approve")
            .map((d) => ({
              actor: d.actor,
              active: true,
              independent: d.actor.id !== run.workItem.requester.id,
              role: d.actor.id === "product" ? "product" : "engineering",
              hash: approval.bindsTo[0]!.hash,
            })),
        },
        {
          tracker: {
            findIssue: async (key) => tracker.get(key),
            async createIssueOnce(key, issue) {
              if (tracker.has(key)) throw Error("duplicate creation");
              const value = { id: "tracker-" + issue.key };
              tracker.set(key, value);
              if (tracker.size === 1) throw Error("Lost response after first tracker commit");
              return value;
            },
            async ensureDependency(key, issue, parent) {
              dependencies.set(key, [issue, parent]);
            },
          },
          dev: {
            async publish(plan) {
              const stored = await blobs.put(plan.bytes, "application/json");
              const proof = digestOf(["scan", stored]);
              return {
                inspect: () => ({
                  binding: {
                    name: plan.input.name,
                    type: plan.input.type,
                    schemaDigest: plan.input.schemaDigest,
                    hash: stored,
                    sizeBytes: plan.bytes.length,
                    classification: "normal",
                    sourceHash: plan.sourceHash,
                    secretScan: { result: "pass", evidenceHash: proof },
                  },
                  sourceClassification: "normal",
                  callerCanRead: true,
                  childCanRead: true,
                  sameTenantAndTeam: true,
                  retained: true,
                  restrictedOutputsEnforced: false,
                  validated: {
                    hash: stored,
                    schemaDigest: plan.input.schemaDigest,
                    redacted: true,
                  },
                  scan: { hash: stored, result: "pass", evidenceHash: proof },
                }),
                read: async () => plan.bytes,
              };
            },
            async spawnOnce(plan) {
              const result = await stack.coordinator.submitWorkItem({
                workflow: plan.scope.workflow,
                dedupeKey: plan.dedupeKey,
                title: plan.trackerIssueId,
                source: {
                  type: "manual",
                  externalId: plan.trackerIssueId,
                  deliveryId: plan.dedupeKey,
                },
                repo: "acme/app",
                requester: plan.scope.caller,
              });
              if (!result.ok || result.value.runId !== plan.scope.childRunId)
                throw Error("Child admission failed");
              children.set(plan.trackerIssueId, plan);
            },
          },
        },
      );
    },
  };
  const restart = () =>
    start({
      ...workspace,
      clock,
      blobs,
      output: (_req, a) =>
        a.name === "spec" ? spec : a.name === "issue_set" ? issueSet : undefined,
      domains: { extra: createPmGateEvaluators(() => digestOf(spec)) },
      effectors: [createPmTrackerEffector(broker, validatePmIssueSet)],
      scheduler: {
        resolverInputs: async () => ({
          teams: { product: [user("product")], engineering: [user("engineering")] },
        }),
      },
    });
  stack = await restart();
  try {
    const id = await stack.submit("pm.spec-to-issues");
    await stack.scheduler.drain();
    await stack.approve(id, "product");
    expect(tracker.size).toBe(0);
    await stack.approve(id, "engineering");
    await stack.scheduler.drain();
    expect([...tracker.values()]).toEqual([{ id: "tracker-total" }]);
    expect(children.size).toBe(0);
    await stack.close();
    clock.now += 600000;
    stack = await restart();
    await stack.scheduler.drain();
    const run = await stack.engine.view(id);
    expect(run?.status).toBe("succeeded");
    expect(tracker.size).toBe(2);
    const total = children.get("tracker-total")!;
    const payment = children.get("tracker-payment")!;
    expect(payment.dependsOnRunIds).toEqual([total.scope.childRunId]);
    expect([...dependencies.values()]).toEqual([["tracker-payment", "tracker-total"]]);
    for (const child of [total, payment]) {
      expect(child.scope.parentRunId).toBe(id);
      expect(child.binding.sourceHash).toBe(digestOf(issueSet));
      expect((await stack.engine.view(child.scope.childRunId))?.template.name).toBe(
        "pm.dev-issue-to-pr",
      );
    }
    const events = (await stack.history()).filter((e) => e.stream === "run:" + id);
    const receipts = events.filter((e) => e.type === "effect.succeeded");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.payload.result).toMatchObject({
      issueSetHash: digestOf(issueSet),
      trace: [
        {
          requirementIds: ["R1"],
          trackerIssueId: "tracker-total",
          childRunId: total.scope.childRunId,
        },
        {
          requirementIds: ["R2"],
          trackerIssueId: "tracker-payment",
          childRunId: payment.scope.childRunId,
        },
      ],
    });
    expect((await stack.engine.core.replay()).matches).toBe(true);
  } finally {
    await stack.close();
    await workspace.close();
  }
}, 30_000);
