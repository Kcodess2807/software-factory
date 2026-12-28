import {
  type ChangeGroup,
  type ChangeGroupManifest,
  type ChangeGroupMember,
  createChangeGroupCoordinator,
  type GroupForge,
  type Receipt,
} from "@agentrail/change-groups";
import type { Principal, Role, User } from "@agentrail/contracts";
import { directoryView } from "@agentrail/directory";
import {
  createInProcessTemporalTransport,
  createTemporalOrchestrator,
  temporalVersions,
} from "@agentrail/orchestrator-temporal";
import { createPlacementGuard, createPlacementRegistry } from "@agentrail/residency";
import {
  type AutonomyOperator,
  advanceGeneration,
  createAutonomyControlDomain,
  createAutonomyControls,
  createAutonomySubmissionAuthority,
  createBrokerSubmissionFence,
} from "@agentrail/server";
import type { EventStore } from "@agentrail/store";
import {
  createLocalOrchestrator,
  createModelWithdrawal,
  normalizeOrchestratorHistory,
  type OrchestratorRunSnapshot,
  withdrawalCatalog,
} from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { fixture } from "./fixture.ts";

const sha = (digit: string) => digit.repeat(40);
const hash = (digit: string) => `sha256:${digit.repeat(64)}`;
const person = (id: string): Principal => ({ kind: "user", id });

function member(
  repoId: string,
  requesterId: string,
  dependsOn: string[] = [],
  forgeId = "github",
): ChangeGroupMember {
  return {
    repoId,
    dependsOn,
    forgeId,
    targetRef: "refs/heads/main",
    expectedBaseSha: sha("a"),
    headSha: sha("b"),
    artifactHash: hash("c"),
    owners: [`${repoId}-owners`],
    requester: person(requesterId),
    contributors: [person(requesterId)],
    riskTier: "high",
    requiredApprovals: 1,
    channels: ["web"],
  };
}

describe("P5-I3 hosted coordination: per-run backend selection, version pins, pre-Phase-5 replay & change groups", () => {
  it("routes per-run local and Temporal backends with version pins and replays pre-Phase-5 local history", async () => {
    const placement = createPlacementRegistry();
    let boundStore: EventStore | undefined;
    let boundScope: { tenantId: string; teamId: string } | undefined;
    let temporalEnabled = true;

    const f = await fixture({
      coordination: {
        workspace(w, store) {
          boundStore = store;
          if (!boundScope) boundScope = { tenantId: w.tenantId, teamId: w.teamId };
          placement.set({
            tenantId: w.tenantId,
            teamId: w.teamId,
            cellId: "cell-us-1",
            generation: 1,
            region: "us-east",
            allowedRegions: ["us-east"],
            status: "active",
            updatedAt: "2026-01-01T00:00:00.000Z",
          });
          const temporal = temporalEnabled
            ? createTemporalOrchestrator({
                store,
                placement,
                currentEpoch: () => 1,
                cellId: "cell-us-1",
                region: "us-east",
                workflowVersions: ["dev.issue-to-pr@1", "dev.issue-to-pr@2"],
                transport: createInProcessTemporalTransport(
                  "cell-us-1",
                  "us-east",
                  temporalVersions(["dev.issue-to-pr@1", "dev.issue-to-pr@2"]),
                ),
              })
            : undefined;
          return {
            scope: { tenantId: w.tenantId, teamId: w.teamId, cellId: "cell-us-1" },
            ...(temporal && { temporal }),
            defaultBackend: "local",
          };
        },
      },
    });

    try {
      const owner = f.client();
      await owner.register("coord-owner@example.test");
      const w = await owner.workspace("Coord");
      const base = `/api/hosted/workspaces/${w.id}/coordination/orchestrator`;

      // Start one run on local (default) and one run on Temporal.
      const localStart = await owner.json<{
        ok: true;
        value: { pin: { backend: string; workflowVersion: string } };
      }>(
        "POST",
        `${base}/start`,
        {
          runId: "run-local-1",
          workflowVersion: "dev.issue-to-pr@1",
          commandId: "cmd-start-1",
          coordinatorEpoch: 1,
        },
        201,
      );
      expect(localStart.value.pin.backend).toBe("local");

      const temporalStart = await owner.json<{
        ok: true;
        value: { pin: { backend: string; workflowVersion: string } };
      }>(
        "POST",
        `${base}/start`,
        {
          runId: "run-temporal-1",
          backend: "temporal",
          workflowVersion: "dev.issue-to-pr@1",
          commandId: "cmd-start-1",
          coordinatorEpoch: 1,
        },
        201,
      );
      expect(temporalStart.value.pin.backend).toBe("temporal");

      // Version drift and backend drift on an already-pinned run are both rejected with 409.
      const driftVersion = await owner.request("POST", `${base}/start`, {
        runId: "run-temporal-1",
        backend: "temporal",
        workflowVersion: "dev.issue-to-pr@2",
        commandId: "cmd-start-2",
        coordinatorEpoch: 1,
      });
      expect(driftVersion.status).toBe(409);

      const driftBackend = await owner.request("POST", `${base}/start`, {
        runId: "run-local-1",
        backend: "temporal",
        workflowVersion: "dev.issue-to-pr@1",
        commandId: "cmd-start-2",
        coordinatorEpoch: 1,
      });
      expect(driftBackend.status).toBe(409);

      // Drive the exact same sleep + human action signal sequence over HTTP while asserting
      // P5-R3 H1 (client-supplied epoch 999 ignored) and P5-R3 H2 (coordinator-only ops denied).
      for (const runId of ["run-local-1", "run-temporal-1"]) {
        await owner.json("POST", `${base}/runs/${runId}/sleep`, {
          timerId: "approval-t1",
          kind: "approval",
          dueAtMs: 1_760_000_060_000,
          coordinatorEpoch: 999,
        });
        // P5-R3 H2: humans cannot fire coordinator timers, inject timer/approval/effect signals, or complete runs.
        for (const forbiddenKind of ["timer", "approval", "effect_receipt"]) {
          const deniedSig = await owner.request("POST", `${base}/runs/${runId}/signal`, {
            commandId: `forged-${forbiddenKind}`,
            kind: forbiddenKind,
            coordinatorEpoch: 999,
          });
          expect(deniedSig.status).toBe(403);
        }
        expect(
          (
            await owner.request("POST", `${base}/runs/${runId}/timers/approval-t1/fire`, {
              coordinatorEpoch: 1,
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await owner.request("POST", `${base}/runs/${runId}/complete`, {
              commandId: "forged-complete",
              outcome: "succeeded",
            })
          ).status,
        ).toBe(403);

        // Duplicate human action signal with identical commandId is deduplicated on both backends,
        // and spoofed coordinatorEpoch 999 is ignored in favor of server-derived authoritative epoch 1.
        const sig1 = await owner.json<{
          ok: true;
          value: { duplicate: boolean; signal: { coordinatorEpoch: number } };
        }>("POST", `${base}/runs/${runId}/signal`, {
          commandId: "sig-action-1",
          kind: "action",
          coordinatorEpoch: 999,
          payload: { note: "nudge" },
        });
        const sig2 = await owner.json<{ ok: true; value: { duplicate: boolean } }>(
          "POST",
          `${base}/runs/${runId}/signal`,
          {
            commandId: "sig-action-1",
            kind: "action",
            coordinatorEpoch: 999,
            payload: { note: "nudge" },
          },
        );
        expect(sig1.value.duplicate).toBe(false);
        expect(sig1.value.signal.coordinatorEpoch).toBe(1);
        expect(sig2.value.duplicate).toBe(true);
      }

      const localView = await owner.json<{ ok: true; snapshot: OrchestratorRunSnapshot }>(
        "GET",
        `${base}/runs/run-local-1`,
      );
      const temporalView = await owner.json<{ ok: true; snapshot: OrchestratorRunSnapshot }>(
        "GET",
        `${base}/runs/run-temporal-1`,
      );
      expect(localView.snapshot.lastEpoch).toBe(1);
      expect(temporalView.snapshot.lastEpoch).toBe(1);
      expect(normalizeOrchestratorHistory(temporalView.snapshot).history).toEqual(
        normalizeOrchestratorHistory(localView.snapshot).history,
      );

      // Direct local orchestrator also rejects timer signals via deliverSignal (single timer owner)
      // and rejects forged future coordinator epochs above authoritative epoch.
      expect(boundStore).toBeDefined();
      expect(boundScope).toBeDefined();
      const guardedLocal = createLocalOrchestrator({ store: boundStore!, currentEpoch: () => 1 });
      const localExecId = `sf:${boundScope!.tenantId}:${boundScope!.teamId}:run-local-1`;
      const badTimer = await guardedLocal.deliverSignal({
        executionId: localExecId,
        commandId: "forged-timer",
        kind: "timer",
        coordinatorEpoch: 1,
      });
      expect(badTimer.ok).toBe(false);
      const futureEpoch = await guardedLocal.deliverSignal({
        executionId: localExecId,
        commandId: "forged-future",
        kind: "action",
        coordinatorEpoch: 999,
      });
      expect(futureEpoch.ok).toBe(false);
      if (!futureEpoch.ok) expect(futureEpoch.error.code).toBe("stale_epoch");

      // Pre-Phase-5 local history replay: write directly onto the local interpreter (no router pin),
      // disable Temporal, and verify the hosted route replays the pre-Phase-5 history cleanly.
      expect(boundStore).toBeDefined();
      expect(boundScope).toBeDefined();
      const legacyLocal = createLocalOrchestrator({ store: boundStore! });
      await legacyLocal.start({
        tenantId: boundScope!.tenantId,
        teamId: boundScope!.teamId,
        cellId: "cell-us-1",
        runId: "run-legacy-p4",
        workflowVersion: "dev.issue-to-pr@1",
        coordinatorEpoch: 1,
        commandId: "legacy-start",
      });
      await legacyLocal.complete({
        executionId: `sf:${boundScope!.tenantId}:${boundScope!.teamId}:run-legacy-p4`,
        commandId: "legacy-done",
        outcome: "succeeded",
        coordinatorEpoch: 1,
      });

      temporalEnabled = false;
      const legacyView = await owner.json<{
        ok: true;
        pin: { backend: string; workflowVersion: string };
        snapshot: OrchestratorRunSnapshot;
      }>("GET", `${base}/runs/run-legacy-p4`);
      expect(legacyView.pin.backend).toBe("local");
      expect(legacyView.snapshot.status).toBe("succeeded");

      // Cross-workspace isolation: a second user/workspace cannot inspect run-local-1.
      const other = f.client();
      await other.register("other-owner@example.test");
      const otherWs = await other.workspace("Other");
      const denied = await other.request(
        "GET",
        `/api/hosted/workspaces/${otherWs.id}/coordination/orchestrator/runs/run-local-1`,
      );
      expect(denied.status).toBe(404);
    } finally {
      await f.close();
    }
  });

  it("coordinates change-group submission, canonical reservation, conflict recovery, and independently approved reverse-order revert", async () => {
    const acquired: string[] = [];
    const merged: string[] = [];
    const reverted: string[] = [];
    const liveHeads = new Map<string, { baseSha: string; headSha: string; artifactHash: string }>([
      ["repo-z", { baseSha: sha("a"), headSha: sha("b"), artifactHash: hash("c") }],
      ["repo-a", { baseSha: sha("a"), headSha: sha("b"), artifactHash: hash("c") }],
      ["repo-c", { baseSha: sha("a"), headSha: sha("b"), artifactHash: hash("c") }],
    ]);
    const landedSha = sha("1");
    let conflictRepoA = true;
    const coordinators = new Map<string, ReturnType<typeof createChangeGroupCoordinator>>();
    const proofs = new Map<string, { kind: "github"; id: number; login: string }>();
    let ownerId = "";
    let reviewerId = "";
    let adminId = "";

    const f = await fixture({
      coordination: {
        workspace(w, store) {
          let coord = coordinators.get(w.id);
          if (!coord) {
            const registry = createPlacementRegistry();
            registry.set({
              tenantId: w.tenantId,
              teamId: w.teamId,
              cellId: "cell-eu-1",
              generation: 1,
              region: "eu-west",
              allowedRegions: ["eu-west"],
              status: "active",
              updatedAt: "2026-01-01T00:00:00.000Z",
            });
            const placement = createPlacementGuard(registry);
            const forge: GroupForge = {
              async readMemberHead(m) {
                return structuredClone(liveHeads.get(m.repoId)!);
              },
              async mergeMember(effect): Promise<Receipt> {
                merged.push(effect.member.repoId);
                if (effect.member.repoId === "repo-a" && conflictRepoA) {
                  return { status: "conflict", reason: "base_moved" };
                }
                liveHeads.set(effect.member.repoId, {
                  baseSha: landedSha,
                  headSha: effect.member.headSha,
                  artifactHash: effect.member.artifactHash,
                });
                return { status: "landed", landedSha };
              },
              async reconcileMember(effect): Promise<Receipt> {
                if (effect.member.repoId === "repo-a" && conflictRepoA) {
                  return { status: "conflict", reason: "base_moved" };
                }
                return { status: "landed", landedSha };
              },
              async openRevertRun(effect) {
                return {
                  groupId: effect.groupId,
                  repoId: effect.member.repoId,
                  revertArtifactHash: hash("9"),
                  currentLiveHeadSha: liveHeads.get(effect.member.repoId)!.baseSha,
                  requester: person(ownerId),
                  contributors: [person(ownerId)],
                };
              },
              async applyRevert(effect) {
                reverted.push(effect.member.repoId);
                return { status: "landed", landedSha: sha("2") };
              },
            };

            coord = createChangeGroupCoordinator({
              tenantId: w.tenantId,
              teamId: w.teamId,
              cellId: "cell-eu-1",
              region: "eu-west",
              store,
              placement,
              async directory() {
                const users: User[] = w.members.map((m, idx) => {
                  const id = proofs.get(m.userId) ?? {
                    kind: "github" as const,
                    id: idx + 100,
                    login: `u-${idx}`,
                  };
                  proofs.set(m.userId, id);
                  const dirRoles: Role[] =
                    m.role === "owner" || m.role === "admin"
                      ? ["admin", "approver"]
                      : m.role === "reviewer" || m.role === "maintainer"
                        ? ["approver"]
                        : ["viewer"];
                  return {
                    id: m.userId,
                    status: "active",
                    roles: dirRoles,
                    identities: [id],
                  };
                });
                return directoryView({
                  owner: w.members.find((m) => m.role === "owner")!.userId,
                  users,
                  groups: [],
                  bindings: [],
                });
              },
              async readMemberPolicy(_tx, rev) {
                return {
                  owners: [`${rev.repoId}-owners`],
                  requester: person(ownerId),
                  contributors: [person(ownerId)],
                  riskTier: "high",
                  requiredApprovals: 1,
                  channels: ["web"],
                };
              },
              scopeKey: (m) => `scope:${m.repoId}`,
              async readScope(_tx, scopeKey) {
                return {
                  fence: {
                    scopeKey,
                    policyDigest: hash("0"),
                    mode: "approve",
                    epoch: 1,
                    transitionSeq: 1,
                    transitionId: "t-1",
                    teamSwitchGen: 0,
                    globalSwitchGen: 0,
                  },
                  teamSwitchActive: false,
                  globalSwitchActive: false,
                  eligible: false,
                  reasons: ["human_approval_required"],
                  pendingAudits: 0,
                };
              },
              async acquire(repoId) {
                acquired.push(repoId);
                return async () => {};
              },
              forge,
            });
            coordinators.set(w.id, coord);
          }
          return {
            scope: { tenantId: w.tenantId, teamId: w.teamId, cellId: "cell-eu-1" },
            changeGroups: coord,
            proofFor: (uid) => proofs.get(uid),
          };
        },
      },
    });

    try {
      const owner = f.client();
      const ownerReg = await owner.register("cg-owner@example.test");
      ownerId = (ownerReg as { user: { id: string } }).user.id;
      const w = await owner.workspace("Groups");

      const reviewer = f.client();
      const revReg = await reviewer.register("cg-reviewer@example.test");
      reviewerId = (revReg as { user: { id: string } }).user.id;

      const admin = f.client();
      const adminReg = await admin.register("cg-admin@example.test");
      adminId = (adminReg as { user: { id: string } }).user.id;

      await owner.addMember(w.id, reviewer, {
        email: "cg-reviewer@example.test",
        role: "reviewer",
      });
      await owner.addMember(w.id, admin, { email: "cg-admin@example.test", role: "admin" });
      proofs.set(ownerId, { kind: "github", id: 10, login: "owner" });
      proofs.set(reviewerId, { kind: "github", id: 11, login: "reviewer" });
      proofs.set(adminId, { kind: "github", id: 12, login: "admin" });

      const base = `/api/hosted/workspaces/${w.id}/coordination/change-groups`;

      // Atomic mode across independent forges is rejected with 400 atomic_unsupported.
      const atomicManifest: ChangeGroupManifest = {
        schemaVersion: "change-group/v1",
        tenantId: "ignored-client-tenant",
        teamId: "ignored-client-team",
        cellId: "ignored-client-cell",
        groupId: "grp-atomic-denied",
        mode: "atomic",
        members: [member("repo-z", ownerId, [], "github"), member("repo-a", ownerId, [], "gitlab")],
      };
      const atomicRefused = await owner.request("POST", base, { manifest: atomicManifest });
      expect(atomicRefused.status).toBe(400);
      expect(await atomicRefused.json()).toMatchObject({ ok: false, error: "atomic_unsupported" });

      // Submit ordered 3-repo DAG: repo-z -> repo-a -> repo-c.
      const orderedManifest: ChangeGroupManifest = {
        schemaVersion: "change-group/v1",
        tenantId: "client-spoofed",
        teamId: "client-spoofed",
        cellId: "client-spoofed",
        groupId: "grp-ordered-1",
        mode: "ordered",
        members: [
          member("repo-c", ownerId, ["repo-a"]),
          member("repo-z", ownerId, []),
          member("repo-a", ownerId, ["repo-z"]),
        ],
      };
      const submitted = await owner.json<{ ok: true; value: ChangeGroup }>(
        "POST",
        base,
        { manifest: orderedManifest },
        201,
      );
      const digest = submitted.value.digest;
      expect(submitted.value.state).toBe("awaiting_approval");

      // Self-approval by requester (owner) is rejected.
      const selfApprove = await owner.request("POST", `${base}/grp-ordered-1/approve`, {
        manifestDigest: digest,
        repoId: "repo-z",
        riskTier: "high",
      });
      expect(selfApprove.status).toBe(400);

      // Independent human reviewer approves all 3 repos bound to exact manifest digest.
      let lastApproved: ChangeGroup | undefined;
      for (const repoId of ["repo-z", "repo-a", "repo-c"]) {
        const res = await reviewer.json<{ ok: true; value: ChangeGroup }>(
          "POST",
          `${base}/grp-ordered-1/approve`,
          { manifestDigest: digest, repoId, riskTier: "high" },
        );
        lastApproved = res.value;
      }
      expect(lastApproved?.state).toBe("proceeding");

      // Execute ordered merge: canonical reservation order is [repo-a, repo-c, repo-z];
      // topological merge lands repo-z, conflicts on repo-a, and skips repo-c with zero writes.
      const resumed = await owner.json<{ ok: true; value: ChangeGroup }>(
        "POST",
        `${base}/grp-ordered-1/resume`,
        {},
      );
      expect(acquired.slice(0, 3)).toEqual(["repo-a", "repo-c", "repo-z"]);
      expect(merged).toEqual(["repo-z", "repo-a"]);
      expect(resumed.value.state).toBe("partial_failed");
      expect(resumed.value.partialDigest).toBeTruthy();

      // Admin records human 'compensate' decision -> opens revert run only for landed repo-z.
      const decided = await admin.json<{ ok: true; value: ChangeGroup }>(
        "POST",
        `${base}/grp-ordered-1/decision`,
        { choice: "compensate", partialDigest: resumed.value.partialDigest },
      );
      expect(decided.value.state).toBe("compensating");
      const zRevert = decided.value.members.find((m) => m.repoId === "repo-z")?.revert;
      expect(zRevert?.status).toBe("open");
      expect(decided.value.members.find((m) => m.repoId === "repo-a")?.revert).toBeUndefined();

      // Stale-head revert approval is rejected.
      const staleRevert = await reviewer.request(
        "POST",
        `${base}/grp-ordered-1/reverts/repo-z/approve`,
        {
          revertArtifactHash: zRevert!.run.revertArtifactHash,
          currentLiveHeadSha: sha("f"),
          riskTier: "high",
        },
      );
      expect(staleRevert.status).toBe(400);

      // Independent reviewer approves revert bound to exact revertArtifactHash and currentLiveHeadSha.
      await reviewer.json("POST", `${base}/grp-ordered-1/reverts/repo-z/approve`, {
        revertArtifactHash: zRevert!.run.revertArtifactHash,
        currentLiveHeadSha: zRevert!.run.currentLiveHeadSha,
        riskTier: "high",
      });

      // Admin executes reverse-order compensation.
      const compensated = await admin.json<{ ok: true; value: ChangeGroup }>(
        "POST",
        `${base}/grp-ordered-1/reverts/execute`,
        {},
      );
      expect(compensated.value.state).toBe("compensated");
      expect(reverted).toEqual(["repo-z"]);
      conflictRepoA = false;
    } finally {
      await f.close();
    }
  });

  it("closes P5-R2r N1: broker auto-submission fences when model withdrawal commits after handoff", async () => {
    const { composeDomains, engine } = await import("@agentrail/core");
    const { memoryStore } = await import("@agentrail/workflow");
    const { validate } = await import("@agentrail/contracts");

    const store = memoryStore();
    const triggers = [
      "revert",
      "incident",
      "failed_audit",
      "policy_tightening",
      "audit_backlog",
    ] as const;
    const policy = {
      floor: {
        min_runs: 1,
        human_agreement: { comparator: ">=" as const, value: 1 },
        reverts_14d: 0 as const,
        false_positives: 0 as const,
        high_findings: 0 as const,
        audit_sample: 1,
        audit_backlog_max_age: "1d",
        audit_backlog_max_count: 1,
        demote_on: [...triggers],
      },
      settings: {
        scope: { tiers: ["low" as const] },
        mode: "auto" as const,
        promote_when: { min_runs: 1, human_agreement: ">=1", reverts_14d: 0 },
        audit_sample: 1,
        demote_on: [...triggers],
      },
      workflow: "dev.merge",
      authorityNodes: ["coord"],
      scope: {
        tenantId: "tenant",
        teamId: "team",
        action: "github.merge_pr",
        riskTier: "low" as const,
        taskClass: "dev",
        policyDigest: hash("1") as `sha256:${string}`,
      },
      behavior: {
        template: hash("2") as `sha256:${string}`,
        agents: {},
        profiles: {},
        gates: {},
        stages: {},
        rubrics: {},
        contextRecords: {},
      },
    };
    const { digestOf } = await import("@agentrail/workflow");
    const catalog = createAutonomyControlDomain([policy], digestOf, ["coord"]);
    const fixtureDomain = {
      projections: {},
      accepts: (e: unknown) => validate("Event", e).ok,
      decide: (cmd: { body: { type: string; payload: Record<string, unknown> } }) => [
        { ...cmd.body, typeVersion: 1 },
      ],
    };
    const domain = composeDomains([
      { prefix: "autonomy:", domain: catalog.domain },
      { prefix: "run:", domain: fixtureDomain as never },
    ]);
    Object.assign(domain.projections, catalog.scopeProjections);
    const eng = engine(store, "coord", domain);
    const controls = createAutonomyControls(catalog, {
      handle: eng.handle,
      underAuthority: eng.retentionTransaction,
    });
    const withdrawal = createModelWithdrawal({
      advanceGeneration,
      resolve: withdrawalCatalog([{ providerId: "anthropic", modelId: "claude-opus" }]),
    });
    const scope = {
      kind: "workflow" as const,
      tenantId: "tenant",
      teamId: "team",
      workflow: "dev.merge",
    };
    await store.transaction((tx) =>
      withdrawal.admit(tx, "r_n1", scope, [{ providerId: "anthropic", modelId: "claude-opus" }]),
    );

    const scopeKey = Object.keys(catalog.scopeProjections)[0]!.slice("autonomy:".length);
    let seq = 0;
    async function record(
      type: string,
      payload: Record<string, unknown>,
      human = false,
      runId = "r_n1",
    ) {
      const r = await eng.handle({
        key: `n1:${++seq}`,
        stream: `run:${runId}`,
        actor: human ? { kind: "user", id: "reviewer" } : { kind: "system", component: "workflow" },
        body: { type, payload } as never,
      });
      if (!r.ok || !r.ids[0]) throw Error(`failed to record ${type}`);
      return r.ids[0];
    }
    async function scopeState() {
      const proj = (await eng.projections("run:r_n1"))[`autonomy:${scopeKey}`] as {
        fence: {
          scopeKey: `sha256:${string}`;
          policyDigest: `sha256:${string}`;
          mode: "approve" | "shadow" | "auto";
          epoch: number;
          transitionSeq: number;
          transitionId: string;
          teamSwitchGen: number;
          globalSwitchGen: number;
        };
        cohort?: unknown;
      };
      return proj;
    }
    async function promote(mode: "shadow" | "auto") {
      const { fence, cohort } = await scopeState();
      await record("autonomy.promoted", {
        cohort,
        fence: {
          ...fence,
          mode,
          transitionSeq: fence.transitionSeq + 1,
          transitionId: `promote-${mode}`,
        },
      });
    }
    await promote("shadow");
    const shadow = await scopeState();
    const prior = {
      runId: "r_prior",
      approvalId: "prior1",
      bindsTo: [{ name: "change", hash: hash("9") }],
    };
    await record(
      "approval.requested",
      {
        ...prior,
        stage: { id: "review", attempt: 1 },
        policy: "auto",
        quorum: [{ group: "eng", required: 1 }],
        authority: { ...shadow.fence, shadowPrediction: { wouldAutoApprove: false, vetoes: [] } },
      },
      false,
      prior.runId,
    );
    await record(
      "approval.decided",
      { ...prior, decision: "reject", channel: "web", comment: "reviewed" },
      true,
      prior.runId,
    );
    await promote("auto");
    const earned = await scopeState();
    expect(earned.fence.mode).toBe("auto");
    const viewBefore = await eng.retentionTransaction((tx, now) =>
      catalog.readScope(tx, scopeKey, now),
    );
    expect(viewBefore?.eligible).toBe(true);

    const authoritySnapshot = {
      ...earned.fence,
      mode: "auto" as const,
      shadowPrediction: { wouldAutoApprove: true, vetoes: [] },
    };
    await record("approval.auto_approved", {
      runId: "r_n1",
      approvalId: "auto1",
      policy: "auto",
      sampledForAudit: false,
      stage: { id: "apply", attempt: 1 },
      bindsTo: [{ name: "change", hash: hash("a") }],
      authority: authoritySnapshot,
    });
    await record("effect.requested", {
      kind: "effector",
      runId: "r_n1",
      stage: { id: "apply", attempt: 1 },
      effect: "github.merge_pr",
      idempotencyKey: "r_n1:apply:1:github.merge_pr",
      approvalId: "auto1",
      artifactHash: hash("a"),
    });

    // Model withdrawal commits AFTER handoff and BEFORE broker's withScope runs.
    const op: AutonomyOperator = {
      userId: "alice",
      roles: ["admin"],
      tenantId: "tenant",
      teamId: "team",
      factoryOperator: true,
    };
    const withdrawn = await store.transaction((tx) =>
      withdrawal.withdraw(tx, op, {
        target: scope,
        expectedGeneration: 0,
        reason: "emergency-n1",
        model: { providerId: "anthropic", modelId: "claude-opus" },
      }),
    );
    expect(withdrawn.ok).toBe(true);

    let accepted = 0;
    const withAuthority = createAutonomySubmissionAuthority(
      catalog,
      controls,
      async () => ({
        riskTier: "low",
        bindings: [{ name: "change", hash: hash("a") }],
        async accept() {
          accepted += 1;
          return { ok: true as const, result: {} };
        },
      }),
      5_000,
      (tx, req) => withdrawal.assertEffect(tx, req),
    );
    const brokerFence = createBrokerSubmissionFence({
      store,
      settleOnce: async (_key, work) => work(),
      withAuthority,
    });

    const outcome = await brokerFence.submit(
      {
        runId: "r_n1",
        workItem: {
          id: "wi_n1" as `wi_${string}`,
          title: "Merge PR",
          source: { type: "manual" },
          requester: { kind: "user", id: "alice" },
          domain: "software",
          repo: "acme/app",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        stage: { id: "apply", attempt: 1 },
        effect: "github.merge_pr",
        params: {},
        idempotencyKey: "r_n1:apply:1:github.merge_pr",
        artifactHash: hash("a") as `sha256:${string}`,
        approval: {
          approvalId: "auto1",
          bindsTo: [{ name: "change", hash: hash("a") }],
        },
        authority: authoritySnapshot,
      },
      new AbortController().signal,
    );
    expect(accepted).toBe(0);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect("status" in outcome.value && outcome.value.status).toBe("awaiting_human");
    }
  });
});
