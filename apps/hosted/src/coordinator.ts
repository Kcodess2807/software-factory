import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { Principal, RunCreatedPayload, RunDetailResponse } from "@agentrail/contracts";
import type { JiraWorkItem } from "@agentrail/intake";
import type { Notifier } from "@agentrail/notify";
import { type AppOptions, blobPolicies, type CoreSource, coreSource } from "@agentrail/server";
import { type EventStore, type StoreTransaction, StoreUnavailable } from "@agentrail/store";
import { type BlobStore, digestOf, TERMINAL, type WorkItemRequest } from "@agentrail/workflow";
import {
  batch,
  config,
  estimate,
  gatePass,
  intake,
  recordTranscript,
  review,
  stage,
  usageFields,
  workflows,
} from "./events.ts";
import {
  type Applied,
  ApplyRefused,
  type Change,
  gates,
  type HostedExecutor,
  type Mode,
  simulatedApply,
  type Task,
} from "./executor.ts";
import type { RunLimits } from "./limits.ts";
import { actionContext } from "./mobile-scope.ts";
import { fail, field, id, runnerStatus, type Workspace } from "./model.ts";
import { approvalEligible, runOwnerEligible } from "./owner-authority.ts";
import type { HostedGovernanceOptions } from "./phase5-governance.ts";
import { dispatchRunPush } from "./push.ts";
import { captureError, reportError } from "./report.ts";
import { runClaims, Unstarted } from "./run-claims.ts";
import { runnerFailureMessages } from "./runner-failures.ts";
import {
  failureDetail,
  feedbackFor,
  localKeyId,
  modelFor,
  reportedChange,
  reportTrace,
} from "./runner-jobs.ts";
import { runnerEligible } from "./runners.ts";
import { digest } from "./storage.ts";
import { reviewedTask, verified } from "./verification.ts";

const ok = <T>(value: T) => ({ ok: true as const, value });
const refuse = (code: string, message: string) => ({
  ok: false as const,
  error: { code, message },
});
/** The run moved on before its agent started. */
class Superseded extends Error {}
/** An agent at work on a run, and what to record its result against. */
type Handoff = {
  prepare: {
    /** Undefined: the agent failed. */
    result: Promise<Change | Unstarted | undefined>;
    task: Task;
    ownerStamp: string | undefined;
    controller: AbortController;
  };
  facts: ReturnType<typeof batch>["facts"];
  previous: RunDetailResponse;
};
export function coordinator(
  store: EventStore,
  source: CoreSource,
  blobs: BlobStore,
  workspace: () => Promise<Workspace>,
  executor: HostedExecutor | undefined,
  mode: Mode,
  delay: number,
  limits: RunLimits,
  notifier?: Notifier,
  directory?: import("./scim.ts").HostedDirectory,
  governance?: HostedGovernanceOptions,
  nativeProviderId?: string,
) {
  const withdrawal = governance?.modelWithdrawal;
  const pinnedConfig = JSON.parse(config);
  for (const rule of [pinnedConfig.approvals.review, pinnedConfig.approvals.review_medium])
    rule.channels.push("teams");
  const teamsConfig = JSON.stringify(pinnedConfig);
  const policies = blobPolicies(blobs);
  const queueLocal = (w: Workspace) =>
    !nativeProviderId &&
    (mode === "byo_worker" ||
      w.runners?.some((r) => runnerStatus(r) === "online" && runnerEligible(r, directory)));
  // An injected adapter can write to a forge even if the environment default is simulated.
  const previewOnly = mode === "simulated" && executor?.apply === simulatedApply;
  const canVerifyRunner = previewOnly || !!executor?.verify;
  const queueKey = (runId: string) => `local-runner/${runId}`;
  const jobs = new Set<Promise<void>>();
  const closing = new AbortController();
  const claims = runClaims(store, limits.claimMs);
  // Commit all facts for a transition and its receipt under the store's workspace lock.
  // Publish to the long-lived SSE source only after the outer transaction commits.
  async function withWriter<T>(
    tx: StoreTransaction,
    work: (writer: CoreSource, tx: StoreTransaction) => Promise<T>,
  ) {
    const writer = await coreSource(
      { transaction: (fn) => fn(tx), close: async () => {} },
      { readOnly: true, policies },
    );
    try {
      return await work(writer, tx);
    } finally {
      await writer.close();
    }
  }
  async function command<T>(work: (writer: CoreSource, tx: StoreTransaction) => Promise<T>) {
    const result = await store.transaction((tx) => withWriter(tx, work));
    // The facts are committed, so a failed refresh must not report them as lost. The next command
    // or poll reads them.
    await source.sync().catch((error) => reportError("Hosted read model refresh delayed", error));
    return result;
  }
  async function append(writer: CoreSource, b: ReturnType<typeof batch>, tx: StoreTransaction) {
    await writer.append(b.facts.map((f) => ({ ...f, key: id() })));
    for (const f of b.facts)
      if (f.type === "approval.requested") {
        const { approvalId, runId } = f.payload as { approvalId: string; runId: string };
        await tx.put("checkpoint", "approval-run/" + approvalId, runId);
      }
    if (withdrawal) {
      for (const fact of b.facts) {
        if (fact.type !== "run.status_changed") continue;
        const { runId, to } = fact.payload as {
          runId: string;
          to: RunDetailResponse["run"]["status"];
        };
        if (TERMINAL.has(to)) await withdrawal.withdrawal.finish(tx, runId);
      }
    }
  }
  const allowed = (tx: StoreTransaction, runId: string) =>
    !withdrawal || withdrawal.withdrawal.allows(tx, runId);
  function taskOf(w: Workspace, r: RunDetailResponse): Task {
    const wi = r.workItem;
    if (!wi?.repo) throw Error("Missing work item");
    const created = r.events.find((e) => e.type === "run.created")?.payload;
    if (created?.template.name !== "dev.issue-to-pr") throw Error("Unsupported hosted workflow");
    const pinned = created.params;
    const repo = w.repos.find((row) => row.id === pinned?.repoId),
      key = w.keys.find((k) => k.id === pinned?.modelKeyId);
    if (
      !repo ||
      (!key && pinned?.modelKeyId !== localKeyId) ||
      pinned?.executorMode !== mode ||
      pinned.nativeProviderId !== nativeProviderId
    )
      throw Error("Run binding unavailable");
    return {
      repoId: repo.id,
      modelKeyId: key?.id ?? localKeyId,
      executorMode: mode,
      tenantId: w.tenantId,
      teamId: w.teamId,
      runId: r.run.id,
      title: wi.title,
      ...(wi.body && { body: wi.body }),
      repo: wi.repo,
      revision: (r.approvals?.at(-1)?.stage.attempt ?? 0) + 1,
    };
  }
  function reviewersFor(w: Workspace) {
    return w.members
      .filter((m) => m.role !== "viewer" && (!directory || directory.active(m.userId)))
      .map((m) => ({ kind: "user" as const, id: m.userId }));
  }
  async function recordReview(
    b: ReturnType<typeof batch>,
    task: Task,
    change: Change,
    claimedWorkspace: Workspace,
    r: RunDetailResponse,
    leaseId?: string,
  ) {
    // Invitations can be linked while the executor prepares the change.
    const w = await workspace();
    if (w.id !== claimedWorkspace.id) throw Error("Workspace changed before review");
    const reviewers = reviewersFor(w);
    const independent =
      w.members.filter((m) => m.role !== "viewer").length > 1 ||
      !!w.invitations?.some((invite) => invite.role !== "viewer");
    const supersedes: Record<string, string> = {};
    for (const artifact of r.artifacts ?? []) supersedes[artifact.name] = artifact.hash;
    for (const binding of r.approvals?.at(-1)?.bindsTo ?? [])
      supersedes[binding.name] = binding.hash;
    return review(
      b,
      task,
      blobs,
      change,
      reviewers,
      r.workItem?.requester,
      r.events.some(
        (e) =>
          e.type === "stage.started" &&
          e.payload.stage.id === "implement" &&
          e.payload.stage.attempt === task.revision,
      ),
      leaseId,
      independent,
      supersedes,
    );
  }
  function cancelOwner(b: ReturnType<typeof batch>, r: RunDetailResponse) {
    const from = r.run.status;
    if (
      from !== "running" &&
      from !== "approved" &&
      from !== "queued" &&
      from !== "awaiting_approval"
    )
      throw Error("Inactive run");
    b.facts.length = 0;
    b.add("run.status_changed", {
      runId: r.run.id,
      from,
      to: "canceled",
      reason: "owner_deprovisioned",
    });
  }
  function requestFresh(
    b: ReturnType<typeof batch>,
    r: RunDetailResponse,
    w: Workspace,
    replacement?: Principal[],
  ) {
    const from = r.run.status;
    if (
      from !== "approved" &&
      from !== "applying" &&
      !(from === "awaiting_approval" && replacement)
    )
      throw Error("Run has no replaceable approval");
    const previous = r.events.findLast((e) => e.type === "approval.requested");
    if (previous?.type !== "approval.requested") throw Error("Missing original approval");
    b.facts.length = 0;
    const deadline = new Date(Date.now() + 7 * 86400000).toISOString();
    // Preserve exclusions, artifact bindings and quorum requirements. Only an
    // unstaffed hosted review can replace its empty or legacy placeholder list.
    const quorum = replacement
      ? previous.payload.quorum.map((group) => ({ ...group, eligible: replacement }))
      : previous.payload.quorum;
    const nextReviewer = quorum
      .flatMap((group) => group.eligible ?? [])
      .find(
        (principal) =>
          principal.kind === "user" &&
          (!directory || directory.active(principal.id)) &&
          w.members.some((member) => member.userId === principal.id && member.role !== "viewer"),
      );
    const stale = previous.payload.bindsTo.find((binding) => binding.name === "change");
    if (!stale) throw Error("Missing approval binding");
    b.add("approval.invalidated", {
      runId: r.run.id,
      approvalId: previous.payload.approvalId,
      cause: "approver_ineligible",
      stale,
      currentHash: stale.hash,
    });
    b.add("approval.requested", {
      ...previous.payload,
      quorum,
      expiresAt: deadline,
      approvalId: id(),
    });
    b.add("run.status_changed", {
      runId: r.run.id,
      from,
      to: "awaiting_approval",
      reason: "approval_required",
      ...(replacement && { detail: "An independent reviewer can now review this change." }),
      waiting: {
        owner: nextReviewer ?? { kind: "system", id: "coordinator" },
        deadline,
      },
    });
  }
  async function reassignUnstaffedReviews() {
    const w = await workspace();
    const reviewers = reviewersFor(w);
    if (reviewers.length < 2) return;
    const reassigned = await command(async (writer, tx) => {
      const updates: { facts: ReturnType<typeof batch>["facts"]; previous: RunDetailResponse }[] =
        [];
      for (const run of await writer.listRuns()) {
        if (run.status !== "awaiting_approval" || !(await allowed(tx, run.id))) continue;
        const r = await writer.getRun(run.id);
        const a = r?.approvals?.at(-1);
        const group = a?.quorum[0];
        const requester = r?.workItem?.requester;
        // Do not expand a live reviewer list, replace an expired decision, or
        // transfer a vote. Older catalogs may pin a placeholder removed on linking.
        if (
          !r ||
          a?.status !== "open" ||
          (a.expiresAt && Date.parse(a.expiresAt) <= Date.now()) ||
          a.decisions.length ||
          a.quorum.length !== 1 ||
          group?.group !== "reviewers" ||
          group.required !== 1 ||
          requester?.kind !== "user" ||
          !a.excluded.some((p) => p.kind === "user" && p.id === requester.id) ||
          group.eligible.some((p) => w.members.some((m) => m.userId === p.id))
        )
          continue;
        const eligible = reviewers.filter(
          (p) => !a.excluded.some((x) => x.kind === "user" && x.id === p.id),
        );
        if (!eligible.length) continue;
        const b = batch(run.id);
        requestFresh(b, r, w, eligible);
        await append(writer, b, tx);
        updates.push({ facts: b.facts, previous: r });
      }
      return updates;
    });
    if (notifier)
      for (const update of reassigned) {
        try {
          await dispatchRunPush(store, workspace, notifier, update.facts, update.previous);
        } catch (error) {
          reportError("Hosted mobile push dispatch unavailable", error);
        }
      }
  }
  function checkRunner(w: Workspace, runnerId: string) {
    const runner = w.runners?.find((row) => row.id === runnerId);
    if (!runner || !runnerEligible(runner, directory)) fail(401, "Invalid runner token");
    return runner;
  }
  async function activeClaim(
    writer: CoreSource,
    tx: StoreTransaction,
    w: Workspace,
    runnerId: string,
    input: Record<string, unknown>,
    runId: string,
  ) {
    checkRunner(w, runnerId);
    const lease = JSON.parse((await tx.get("checkpoint", queueKey(runId))) || "{}");
    const r = await writer.getRun(runId);
    if (
      !(await allowed(tx, runId)) ||
      r?.run.status !== "running" ||
      !runOwnerEligible(directory, r, await tx.get("checkpoint", "owner/" + runId)) ||
      lease.owner !== runnerId ||
      !lease.leaseId ||
      lease.leaseId !== input.leaseId ||
      lease.until <= Date.now() ||
      lease.revision !== input.revision
    )
      fail(409, "No active claim for this revision");
    return { lease, r };
  }
  /** Takes the run for this server, and returns what its agent needs to know. Guidance is read here,
   * because it is accepted, on any server, until the run is claimed. */
  async function claim({ runId, revision }: Task, w: Workspace) {
    const claimed = await store
      .transaction((tx) =>
        withWriter(tx, async (writer) => {
          const r = await writer.getRun(runId);
          if (
            !(await allowed(tx, runId)) ||
            r?.run.status !== "running" ||
            taskOf(w, r).revision !== revision
          )
            throw new Superseded();
          const until = await claims.elsewhere(tx, runId);
          if (until) return { until };
          const feedback = await feedbackFor(r, tx);
          return { attempt: await claims.take(tx, runId), ...(feedback && { feedback }) };
        }),
      )
      .catch((error) => {
        throw error instanceof Superseded ? error : new Unstarted(undefined, { cause: error });
      });
    if ("until" in claimed) throw new Unstarted(claimed.until);
    return claimed;
  }
  async function prepareRun(
    executor: HostedExecutor,
    w: Workspace,
    task: Task,
    r: RunDetailResponse,
    stamp: string | undefined,
    controller: AbortController,
  ) {
    const { signal } = controller;
    // Closing finishes the runs that have a slot, and leaves those still waiting for one.
    const waiting = AbortSignal.any([signal, closing.signal]);
    const prepare = () =>
      limits.slots(`${task.tenantId}/${task.teamId}`, waiting, async () => {
        signal.throwIfAborted();
        const claimed = await claim(task, w);
        signal.throwIfAborted();
        claims.renew(task.runId, (until) => controller.abort(new Unstarted(until)));
        // The run may be canceled on another server, but its agent and its slot are here.
        const watch = setInterval(async () => {
          const seen = await source.getRun(task.runId).catch(() => undefined);
          if (seen && TERMINAL.has(seen.run.status)) controller.abort();
        }, 1000);
        try {
          return await executor.prepare({ ...task, ...claimed }, signal);
        } finally {
          clearInterval(watch);
        }
      });
    const owner = r.workItem?.requester;
    if (!directory || owner?.kind !== "user") return prepare();
    const stopped = Promise.withResolvers<never>();
    const stop = () => {
      controller.abort();
      stopped.reject(Error("Owner deprovisioned"));
    };
    const unsubscribe = directory.onRevoked(owner.id, stop);
    try {
      if (!directory.eligible(owner.id, stamp)) throw Error("Owner deprovisioned");
      return await Promise.race([prepare(), stopped.promise]);
    } finally {
      unsubscribe();
    }
  }
  const backoff = (attempt: number) => Math.min(60_000, 100 * 2 ** Math.min(attempt, 10));
  /** Closing ends the wait, and keeps later ones short. */
  const pause = (ms: number) =>
    closing.signal.aborted
      ? sleep(Math.min(ms, 500))
      : sleep(ms, undefined, { signal: closing.signal }).catch(() => {});
  const preparing = new Map<string, { revision: number; controller: AbortController }>();
  async function advance(runId: string) {
    const w = await workspace();
    let handedOff: Handoff | undefined;
    const start = async (writer: CoreSource, tx: StoreTransaction) => {
      const r = await writer.getRun(runId);
      if (!r || !(await allowed(tx, runId))) return;
      const status = r.run.status;
      const ownerStamp = await tx.get("checkpoint", "owner/" + runId);
      if (
        ["queued", "running", "approved", "awaiting_approval"].includes(status) &&
        !runOwnerEligible(directory, r, ownerStamp)
      ) {
        const b = batch(runId);
        cancelOwner(b, r);
        await append(writer, b, tx);
        await tx.put("checkpoint", queueKey(runId), "");
        return;
      }
      if (status !== "running" && status !== "approved") return;
      if (status === "running" && (await tx.get("checkpoint", queueKey(runId)))) return;
      const b = batch(runId);
      try {
        if (!executor) throw Error("Missing executor adapter");
        const task = taskOf(w, r);
        if (status === "running") {
          if (preparing.get(runId)?.revision === task.revision) return;
          const controller = new AbortController();
          preparing.set(runId, { revision: task.revision, controller });
          // Hand off under the workspace lock, then release it: a worker can take minutes, and
          // must not hold the lock or a database connection meanwhile.
          const result = prepareRun(executor, w, task, r, ownerStamp, controller).catch((error) => {
            if (error instanceof Unstarted) return error;
            // Stopped because another server has the run, whatever its executor made of that.
            if (controller.signal.reason instanceof Unstarted) return controller.signal.reason;
            if (closing.signal.aborted && error === closing.signal.reason) return new Unstarted();
            // A canceled or superseded run is not a failure.
            if (!controller.signal.aborted && !(error instanceof Superseded))
              captureError(error, { runId });
          });
          handedOff = {
            prepare: { result, task, ownerStamp, controller },
            facts: b.facts,
            previous: r,
          };
          return handedOff;
        } else {
          const a = r.approvals?.at(-1),
            binding = a?.bindsTo.find((v) => v.name === "change");
          if (!binding || a?.status !== "satisfied" || !verified(r))
            throw Error("Missing verification or approval");
          const approvedTask = await reviewedTask(task, r, blobs);
          const blob = await blobs.get(binding.hash);
          if (!blob || digest(blob.content) !== binding.hash)
            throw Error("Artifact integrity error");
          const approverStamp = await tx.get("checkpoint", "approver/" + a.approvalId);
          if (!approvalEligible(directory, a, w, approverStamp)) {
            requestFresh(b, r, w);
            await append(writer, b, tx);
            return { facts: b.facts, previous: r };
          }
          b.add(
            "run.status_changed",
            {
              runId,
              from: "approved",
              to: "applying",
              stage: stage("apply"),
              reason: "effect_started",
            },
            { kind: "effector", name: "hosted.apply", approvalId: a.approvalId },
          );
          b.add("stage.started", { runId, stage: stage("apply"), kind: "effect" });
          for (const effect of ["hosted.open_pull_request", "hosted.merge_pull_request"]) {
            b.add("effect.requested", {
              runId,
              stage: stage("apply"),
              approvalId: a.approvalId,
              artifactHash: binding.hash,
              effect,
              kind: "effector",
              idempotencyKey: `${runId}:apply:1:${effect}`,
            });
          }

          await append(writer, b, tx);
          return {
            dispatch: {
              task: approvedTask,
              binding,
              blob,
              approval: a,
              run: r,
              ownerStamp,
              approverStamp,
            },
            facts: b.facts,
            previous: r,
          };
        }
      } catch (error) {
        if (error instanceof StoreUnavailable) throw error;
        captureError(error, { runId });
        b.facts.length = 0;
        b.add("run.status_changed", {
          runId,
          from: status,
          to: "failed",
          reason: "executor_failed",
          detail: "The executor could not complete this stage.",
        });
      }
      if (!runOwnerEligible(directory, r, ownerStamp)) cancelOwner(b, r);
      await append(writer, b, tx);
      return { facts: b.facts, previous: r };
    };
    const committed = await command(start).catch((error) => {
      // The handoff recorded nothing, so its work goes on even if its transaction did not commit.
      if (!handedOff) throw error;
      return handedOff;
    });
    if (committed && "prepare" in committed) {
      const { result, task, ownerStamp, controller } = committed.prepare;
      const release = () => {
        if (preparing.get(runId)?.controller !== controller) return;
        preparing.delete(runId);
        claims.stop(runId);
      };
      const change = await result;
      if (change instanceof Unstarted) {
        release();
        // The run is still running. When closing, the next start resumes it.
        if (change.until) wake(runId, change.until - Date.now());
        else if (!closing.signal.aborted) throw change;
        return;
      }
      let facts: Handoff["facts"] = [];
      let lost: number | undefined;
      // An earlier attempt may have committed without an answer. Its reviewers are still to be told.
      const landed = (r: RunDetailResponse) =>
        facts.some(({ type, payload }) =>
          type === "approval.requested"
            ? r.events.some(
                (e) =>
                  e.type === type &&
                  e.payload.approvalId === (payload as { approvalId: string }).approvalId,
              )
            : type === "run.status_changed" &&
              (payload as { to: string }).to === "failed" &&
              r.run.status === "failed",
        );
      const record = async (writer: CoreSource, tx: StoreTransaction) => {
        const b = batch(runId),
          r = await writer.getRun(runId);
        if (
          !(await allowed(tx, runId)) ||
          r?.run.status !== "running" ||
          taskOf(w, r).revision !== task.revision
        )
          return r && landed(r) ? facts : [];
        // This server lost its claim. The result is the other's to record, unless that dies too.
        lost = await claims.lost(tx, runId);
        if (lost) return [];
        try {
          if (!change) throw Error("Preparation failed");
          await recordReview(b, task, change, w, r);
        } catch (error) {
          if (error instanceof StoreUnavailable) throw error;
          // Without a change, the preparation already reported why.
          if (change) captureError(error, { runId });
          b.facts.length = 0;
          b.add("run.status_changed", {
            runId,
            from: "running",
            to: "failed",
            reason: "executor_failed",
            detail: "The executor could not complete this stage.",
          });
        }
        if (!runOwnerEligible(directory, r, ownerStamp)) cancelOwner(b, r);
        await append(writer, b, tx);
        await claims.clear(tx, runId);
        facts = b.facts;
        return facts;
      };
      // Keep the attempt marked busy until the result is committed. Late guidance
      // and a second scheduler tick must not race the handoff back to the coordinator.
      let giveUp: number | undefined;
      try {
        for (let attempt = 0; ; attempt++) {
          try {
            committed.facts = await command(record);
            break;
          } catch (error) {
            // Retry here, where the change is known. An agent's work must not be done twice, and
            // a sandbox pool refuses to reserve the same attempt again.
            const message = "Hosted run result could not be recorded";
            // Attempts go on for as long as the store is away, so report only the first.
            if (attempt) console.error(message);
            else reportError(message, error, { runId });
            // Closing waits for the store to come back, but not for one that stays away.
            if (closing.signal.aborted) giveUp ??= Date.now() + 10_000;
            if (giveUp && Date.now() > giveUp) throw error;
            await pause(backoff(attempt));
          }
        }
      } finally {
        release();
      }
      if (lost) wake(runId, lost - Date.now());
    }
    if (committed && "dispatch" in committed && committed.dispatch) {
      const { task, binding, blob, approval, run, ownerStamp, approverStamp } = committed.dispatch;
      const b = batch(runId);
      const currentWorkspace = directory ? await workspace() : w;
      const applying = { ...run, run: { ...run.run, status: "applying" as const } };
      if (!runOwnerEligible(directory, run, ownerStamp))
        b.add("run.status_changed", {
          runId,
          from: "applying",
          to: "failed",
          reason: "owner_deprovisioned",
          detail: "The owner lost authority before dispatch.",
        });
      else if (!approvalEligible(directory, approval, currentWorkspace, approverStamp))
        requestFresh(b, applying, currentWorkspace);
      else {
        await dispatchApply(task, binding.hash, blob.content);
        return;
      }
      await command(async (writer, tx) => {
        if (await allowed(tx, runId)) await append(writer, b, tx);
      });
      committed.facts = b.facts;
    }
    if (committed && notifier) {
      try {
        await dispatchRunPush(store, workspace, notifier, committed.facts, committed.previous);
      } catch (error) {
        reportError("Hosted mobile push dispatch unavailable", error, { runId });
      }
    }
  }

  async function settleApplied(
    runId: string,
    hash: string,
    applied: import("./executor.ts").Applied,
    observedVia: "action" | "poll",
  ) {
    await command(async (writer, tx) => {
      const r = await writer.getRun(runId);
      if (
        r &&
        (r.run.status === "canceled" ||
          (withdrawal && (await withdrawal.withdrawal.status(tx, runId))?.state === "pending"))
      ) {
        if (!r.events.some((e) => e.type === "change.resolved")) {
          const b = batch(runId);
          b.add("change.resolved", {
            runId,
            resolution: "merged",
            artifactHash: hash,
            ...applied,
            observedVia,
          });
          await append(writer, b, tx);
        }
        return;
      }
      if (
        !(await allowed(tx, runId)) ||
        (r?.run.status !== "applying" && r?.run.status !== "stalled")
      )
        return;
      const stamp = await tx.get("checkpoint", "owner/" + runId);
      const b = batch(runId);
      b.add("stage.completed", { runId, stage: stage("apply"), outcome: "succeeded" });
      b.add("change.resolved", {
        runId,
        resolution: "merged",
        artifactHash: hash,
        ...applied,
        observedVia,
      });
      b.add("run.status_changed", {
        runId,
        from: r.run.status,
        to: "succeeded",
        reason: runOwnerEligible(directory, r, stamp)
          ? "completed"
          : "reconciled_after_deprovision",
      });
      await append(writer, b, tx);
    });
  }
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const attempts = new Map<string, number>();
  const receipts = new Map<string, Applied>();
  const inFlight = new Set<string>();

  function retry(runId: string, error?: unknown) {
    if (closing.signal.aborted || retryTimers.has(runId)) return;
    const attempt = attempts.get(runId) ?? 0;
    // Retries go on until the run settles, so report only what started them.
    if (error && attempt === 0) captureError(error, { runId });
    attempts.set(runId, attempt + 1);
    wake(runId, backoff(attempt));
  }
  function wake(runId: string, ms: number) {
    if (closing.signal.aborted || retryTimers.has(runId)) return;
    retryTimers.set(
      runId,
      setTimeout(
        () => {
          retryTimers.delete(runId);
          const job = recover(runId).catch(() => retry(runId));
          jobs.add(job);
          void job.finally(() => jobs.delete(job));
        },
        Math.max(0, ms),
      ),
    );
  }

  async function pending(runId: string) {
    await command(async (writer, tx) => {
      const r = await writer.getRun(runId);
      if (!(await allowed(tx, runId)) || r?.run.status !== "applying") return;
      const b = batch(runId);
      b.add("run.status_changed", {
        runId,
        from: "applying",
        to: "stalled",
        reason: "apply_outcome_unknown",
        detail:
          "Awaiting confirmation from the executor. An operator can cancel recovery after checking the forge.",
        waiting: {
          owner: { kind: "system", id: "coordinator" },
          deadline: new Date(Date.now() + 60_000).toISOString(),
        },
      });
      await append(writer, b, tx);
    });
  }

  async function recordApplied(
    runId: string,
    hash: string,
    applied: Applied,
    via: "action" | "poll",
  ) {
    receipts.set(runId, applied);
    await store.transaction((tx) =>
      tx.put("checkpoint", "applied/" + runId, JSON.stringify(applied)),
    );
    await settleApplied(runId, hash, applied, via);
    receipts.delete(runId);
    attempts.delete(runId);
  }

  async function dispatchApply(task: Task, hash: string, content: Uint8Array) {
    const { runId } = task;
    inFlight.add(runId);
    try {
      let applied: Applied;
      try {
        if (withdrawal) {
          const started = await store.transaction(async (tx) => {
            if (!(await allowed(tx, runId))) return;
            return {
              result: executor!.apply(task, hash, content).then(
                (value) => ({ ok: true as const, value }),
                (error) => ({ ok: false as const, error }),
              ),
            };
          });
          if (!started) return;
          const result = await started.result;
          if (!result.ok) throw result.error;
          applied = result.value;
        } else applied = await executor!.apply(task, hash, content);
      } catch (error) {
        if (!(error instanceof ApplyRefused)) {
          await pending(runId);
          retry(runId, error);
          return;
        }
        await command(async (writer, tx) => {
          const r = await writer.getRun(runId);
          if (!(await allowed(tx, runId)) || r?.run.status !== "applying") return;
          const b = batch(runId);
          b.add("run.status_changed", {
            runId,
            from: "applying",
            to: "failed",
            reason: "executor_failed",
            detail: "The executor refused the approved change.",
          });
          await append(writer, b, tx);
        });
        return;
      }
      await recordApplied(runId, hash, applied, "action");
    } catch (error) {
      retry(runId, error);
    } finally {
      inFlight.delete(runId);
    }
  }

  async function recover(runId: string) {
    if (inFlight.has(runId)) return;
    await pending(runId);
    const w = await workspace();
    const recovery = await command(async (writer, tx) => {
      const r = await writer.getRun(runId);
      if (
        !(await allowed(tx, runId)) ||
        (r?.run.status !== "applying" && r?.run.status !== "stalled")
      )
        return;
      const approval = r.approvals?.at(-1);
      const binding = approval?.bindsTo.find((b) => b.name === "change");
      if (!approval || !binding) throw Error("Missing apply binding");
      const { hash } = binding;
      const raw = await tx.get("checkpoint", "applied/" + runId);
      const applied: Applied | undefined = receipts.get(runId) ?? (raw && JSON.parse(raw));
      if (applied) return { hash, applied };
      if (!verified(r)) throw Error("Missing verification");
      const task = await reviewedTask(taskOf(w, r), r, blobs);
      if (executor?.reconcile) return { task, hash };
      if (
        !executor ||
        !runOwnerEligible(directory, r, await tx.get("checkpoint", "owner/" + runId)) ||
        !approvalEligible(
          directory,
          approval,
          w,
          await tx.get("checkpoint", "approver/" + approval.approvalId),
        )
      )
        return { hash };
      if (!w.members.some((m) => m.userId === r.workItem?.requester.id && m.role !== "viewer"))
        return { hash };
      const blob = await blobs.get(hash);
      if (!blob || digest(blob.content) !== hash) return { hash };
      if (r.run.status === "stalled") {
        const b = batch(runId);
        b.add("run.status_changed", {
          runId,
          from: "stalled",
          to: "approved",
          reason: "approval_rechecked",
        });
        b.add(
          "run.status_changed",
          {
            runId,
            from: "approved",
            to: "applying",
            reason: "effect_retry",
            stage: stage("apply"),
          },
          { kind: "effector", name: "hosted.apply", approvalId: approval.approvalId },
        );
        await append(writer, b, tx);
      }
      return {
        task,
        hash,
        blob,
        r,
        approval,
        ownerStamp: await tx.get("checkpoint", "owner/" + runId),
        approverStamp: await tx.get("checkpoint", "approver/" + approval.approvalId),
      };
    });
    if (!recovery) {
      // Nothing to recover, but a transition that failed before its effect is still to be made.
      await advance(runId);
      attempts.delete(runId);
      return;
    }
    const { hash, applied, task, blob } = recovery;
    if (applied) return recordApplied(runId, hash, applied, "poll");
    if (task && blob && recovery.r) {
      const current = await workspace();
      if (
        current.members.some(
          (m) => m.userId === recovery.r.workItem?.requester.id && m.role !== "viewer",
        ) &&
        runOwnerEligible(directory, recovery.r, recovery.ownerStamp) &&
        approvalEligible(directory, recovery.approval, current, recovery.approverStamp)
      )
        return dispatchApply(task, hash, blob.content);
    } else if (task && executor?.reconcile) {
      const found = await executor.reconcile(task, hash);
      if (found) return recordApplied(runId, hash, found, "poll");
    }
    await pending(runId);
    retry(runId);
  }
  function schedule(runId: string) {
    if (closing.signal.aborted) return;
    const job = (async () => {
      await new Promise((r) => setTimeout(r, delay));
      await advance(runId);
    })().catch((error) => {
      retry(runId);
      reportError("Hosted run transition could not be recorded", error, { runId });
    });
    jobs.add(job);
    void job.finally(() => jobs.delete(job));
  }
  async function submitWorkItem(
    req: WorkItemRequest,
    jira?: { connectionId: string; issueId: string },
  ) {
    const w = await workspace(),
      key = modelFor(w, directory),
      repo = req.repo
        ? w.repos.find((v) => v.fullName.toLowerCase() === req.repo?.toLowerCase())
        : w.repos[0];
    if (!key || !repo)
      return refuse(
        "needs_connection",
        "Add a model key and connect the selected repository in /setup.",
      );
    if (!executor || (queueLocal(w) && !canVerifyRunner))
      return refuse(
        "no_capacity",
        "Hosted execution requires a forge adapter and independent verification for runner changes.",
      );
    if (req.workflow && !workflows.some((v) => v.name === req.workflow))
      return refuse("invalid_workflow", "Unknown workflow.");
    // The server scopes explicit web keys to the authenticated requester. Preserve the
    // existing Jira and implicit title checkpoints, including when the repo was omitted.
    const keyed = !jira && req.dedupeKey.startsWith("web-key:");
    const dedupe = jira
      ? digestOf(["jira", jira.connectionId, jira.issueId])
      : keyed
        ? req.dedupeKey
        : digestOf([repo.fullName, req.title.trim().toLowerCase()]);
    const fingerprint = keyed
      ? digestOf({
          repo: repo.fullName,
          title: req.title,
          body: req.body,
          labels: req.labels,
          params: req.params,
          workflow: req.workflow,
        })
      : undefined;
    const result = await command(async (writer, tx) => {
      const seen = await tx.get("checkpoint", `hosted-submit/${dedupe}`);
      if (seen) {
        const prior = JSON.parse(seen) as {
          runId: string;
          workItemId: string;
          fingerprint?: string;
        };
        if (keyed && prior.fingerprint !== fingerprint)
          return refuse("idempotency_conflict", "Idempotency key already used for different work.");
        return { runId: prior.runId, workItemId: prior.workItemId, duplicate: true };
      }
      const unfinished = (await writer.listRuns()).filter(
        (r) => r.status === "queued" || r.status === "running",
      );
      if (unfinished.length >= limits.unfinishedRuns)
        return refuse(
          "no_capacity",
          "This workspace has too many unfinished runs. Wait for some to finish, or cancel them.",
        );
      const suffix = id().replaceAll("-", ""),
        runId = `r_${suffix}`,
        workItemId = `w_${suffix}`,
        b = batch(runId);
      if (withdrawal) {
        const models = withdrawal.models(w, req.workflow ?? workflows[0]!.name, key.provider);
        if (!models.length) return refuse("unknown_model", "No model binding for workflow.");
        const admission = await withdrawal.withdrawal.admit(
          tx,
          runId,
          {
            kind: "workflow",
            tenantId: w.tenantId,
            teamId: w.teamId,
            workflow: req.workflow ?? workflows[0]!.name,
          },
          models,
        );
        if (!admission.ok) return refuse(admission.error, admission.error);
      }
      if (jira) await tx.put("checkpoint", "jira/" + runId, JSON.stringify(jira));
      if (queueLocal(w)) await tx.put("checkpoint", queueKey(runId), "{}");
      if (directory && req.requester.kind === "user") {
        const stamp = directory.capture(req.requester.id);
        if (stamp) await tx.put("checkpoint", "owner/" + runId, stamp);
      }
      const configDigest = await blobs.put(
        governance?.teams ? teamsConfig : config,
        "application/json",
      );
      intake(
        b,
        {
          tenantId: w.tenantId,
          teamId: w.teamId,
          runId,
          title: req.title,
          repo: repo.fullName,
          repoId: repo.id,
          modelKeyId: key.id,
          executorMode: mode,
          revision: 1,
        },
        workItemId,
        req,
        estimate(key),
      );
      const created = b.facts.find((f) => f.type === "run.created")!.payload as RunCreatedPayload;
      if (nativeProviderId) created.params = { ...created.params, nativeProviderId };
      created.configDigest = configDigest;
      created.template.digest = configDigest;
      await append(writer, b, tx);
      await tx.put(
        "checkpoint",
        `hosted-submit/${dedupe}`,
        JSON.stringify({ runId, workItemId, fingerprint }),
      );
      return { runId, workItemId, duplicate: false };
    });
    if ("error" in result) return result;
    if (!result.duplicate) schedule(result.runId);
    return ok(result);
  }
  type Act = NonNullable<NonNullable<AppOptions["coordinator"]>["act"]>;
  async function act(
    [runId, action, caller, key, context]: Parameters<Act>,
    existingTx?: StoreTransaction,
  ) {
    const channel = context?.channel ?? "web";
    const { feedback, viewed } = actionContext.getStore() ?? {};
    const w = await workspace(),
      member = w.members.find((m) => m.userId === caller.id);
    if (
      !member ||
      member.role === "viewer" ||
      (member.role === "reviewer" && action.kind !== "decide")
    )
      return refuse("not_eligible", "Workspace role cannot perform this action.");
    const transact = existingTx
      ? <T>(fn: (writer: CoreSource, tx: StoreTransaction) => Promise<T>) =>
          withWriter(existingTx, fn)
      : command;
    const result = await transact(async (writer, tx) => {
      const receipt = `hosted-action/${digest(JSON.stringify([runId, caller.id, channel, key]))}`,
        sig = digest(JSON.stringify(feedback ? { ...action, ...feedback } : action));
      // Before channel attribution all hosted receipts came from the web.
      const seen =
        (await tx.get("checkpoint", receipt)) ??
        (channel === "web"
          ? await tx.get(
              "checkpoint",
              `hosted-action/${digest(JSON.stringify([runId, caller.id, key]))}`,
            )
          : undefined);
      if (seen)
        return seen === sig ? ok(undefined) : refuse("stale_binding", "Action key already used.");
      if (!(await allowed(tx, runId)) || (directory && !directory.active(caller.id)))
        return refuse("not_eligible", "Run authority revoked.");
      const r = await writer.getRun(runId, caller);
      if (!r) return refuse("not_applicable", "Unknown run.");
      const b = batch(runId),
        actor = { kind: "user" as const, id: caller.id },
        status = r.run.status;
      const a = r.approvals?.at(-1);
      const change = a?.bindsTo.find((binding) => binding.name === "change")?.hash;
      if (
        channel === "mobile_push" &&
        ["decide", "waive_gate", "resolve_gate", "revert"].includes(action.kind)
      ) {
        if (r.run.riskTier !== "low" && r.run.riskTier !== "medium")
          return refuse(
            "channel_not_allowed",
            "High-risk or unclassified decisions and overrides require the web.",
          );
        if (r.run.riskTier === "medium" && (!change || !viewed?.includes(change)))
          return refuse("channel_not_allowed", "Open the current diff before deciding.");
      }
      if (
        feedback?.diffComments?.some(
          (c) => c.artifactHash !== undefined && c.artifactHash !== change,
        )
      )
        return refuse("stale_binding", "The commented artifact has changed.");
      // Preserve closed v1 events and pass the additions to the runner as quoted data.
      const quoted = feedback ? "\nReview data (JSON): " + JSON.stringify(feedback) : "";
      if (action.kind === "decide") {
        const channels = a?.rules?.channels;
        if (
          (channels && !channels.includes(channel)) ||
          (channel === "mobile_push" && !a?.rules) ||
          (channel === "mobile_push" && r.run.riskTier === "medium" && !channels)
        )
          return refuse("channel_not_allowed", "This approval cannot be decided on this channel.");
        if (
          !a ||
          a.approvalId !== action.approvalId ||
          action.bindsTo.length !== a.bindsTo.length ||
          !a.bindsTo.every((x) => action.bindsTo.some((y) => isDeepStrictEqual(x, y)))
        )
          return refuse("stale_binding", "The reviewed artifact has changed.");
        if (status !== "awaiting_approval" || !a.viewer.canDecide)
          return refuse(
            a.viewer.refusal ?? "already_decided",
            "This approval is no longer available.",
          );
        if (action.decision === "approve" && !verified(r))
          return refuse("not_applicable", "All mandatory gates must pass before approval.");
        if (action.decision !== "approve" && !action.comment?.trim())
          return refuse("reason_required", "Explain the requested change or rejection.");
        if (action.decision === "request_changes" && queueLocal(w) && !canVerifyRunner)
          return refuse("no_capacity", "Runner verification unavailable.");
        if (action.decision === "request_changes")
          await tx.put("checkpoint", queueKey(runId), queueLocal(w) ? "{}" : "");
        if (directory && action.decision === "approve") {
          const stamp = directory.capture(caller.id);
          if (stamp) {
            const key = "approver/" + a.approvalId;
            const raw = await tx.get("checkpoint", key);
            const stamps = raw?.startsWith("{") ? JSON.parse(raw) : {};
            await tx.put("checkpoint", key, JSON.stringify({ ...stamps, [caller.id]: stamp }));
          }
        }
        const { kind: _, ...decision } = action;
        b.add(
          "approval.decided",
          {
            runId,
            ...decision,
            ...(quoted && { comment: (decision.comment ?? "") + quoted }),
            group: "reviewers",
            channel,
          },
          actor,
        );
        if (action.decision === "approve")
          b.add("approval.satisfied", { runId, approvalId: a.approvalId, bindsTo: a.bindsTo });
        b.add("run.status_changed", {
          runId,
          from: status,
          to:
            action.decision === "approve"
              ? "approved"
              : action.decision === "reject"
                ? "rejected"
                : "running",
          stage: stage(action.decision === "approve" ? "apply" : "review"),
        });
      } else if (
        status === "running" ||
        status === "awaiting_approval" ||
        (status === "stalled" && action.kind === "cancel")
      ) {
        if (
          status === "stalled" &&
          (receipts.has(runId) || (await tx.get("checkpoint", "applied/" + runId)))
        )
          return refuse("not_applicable", "The change landed and its receipt is being recorded.");
        if (action.kind === "cancel")
          b.add("run.status_changed", {
            runId,
            from: status,
            to: "canceled",
            ...(action.reason && { detail: action.reason }),
          });
        else if (action.kind === "guide" && status === "running") {
          // Hosted preparation takes a single prompt. Never promise an interruption
          // or carry a late message into a different revision.
          const queue = await tx.get("checkpoint", queueKey(runId));
          if (
            action.live ||
            preparing.has(runId) ||
            (await claims.elsewhere(tx, runId)) ||
            (queue && JSON.parse(queue).started)
          )
            return refuse(
              "not_applicable",
              "Hosted agents take guidance before starting. Request changes during review instead.",
            );
          const revision = (r.approvals?.at(-1)?.stage.attempt ?? 0) + 1;
          const guidanceId = id();
          let message = action.message + quoted;
          if (message.length > 4000) {
            if (action.message.length > 4000)
              return refuse("not_applicable", "Guidance exceeds 4000 characters.");
            // v1 guidance messages are capped at 4000 characters. Bind larger
            // feedback to the event and persist it in the same transaction.
            await tx.put("checkpoint", "guidance/" + guidanceId, message);
            message = action.message.slice(0, 3900) + "\nReview data " + digest(message);
          }
          b.add(
            "session.guidance_sent",
            {
              runId,
              stage: stage("implement", revision),
              guidanceId,
              mode: "next_turn",
              message,
            },
            actor,
          );
        } else if (
          action.kind === "rerun_gate" &&
          status === "awaiting_approval" &&
          (!action.gate || gates.some((g) => g === action.gate))
        ) {
          const hash = r.approvals?.at(-1)?.bindsTo.find((x) => x.name === "change")?.hash;
          if (!hash || !executor?.rerun) return refuse("not_applicable", "No verifier available.");
          const task = await reviewedTask(taskOf(w, r), r, blobs);
          const selected = gates.filter((g) => !action.gate || g === action.gate);
          const results = await executor.rerun(task, hash, selected);
          const checks = selected.flatMap((gate) => {
            const check = results[gate];
            return check ? [{ gate, ...check }] : [];
          });
          if (checks.length !== selected.length)
            return refuse("not_applicable", "Verifier did not return all requested results.");
          await gatePass(b, task, blobs, hash, id(), checks, task.target?.baseSha);
        } else return refuse("not_applicable", "Action unavailable at this stage.");
      } else return refuse("not_applicable", "Run is no longer active.");
      await append(writer, b, tx);
      await tx.put("checkpoint", receipt, sig);
      return ok(undefined);
    });
    if (!existingTx && result.ok && action.kind === "decide" && action.decision !== "reject")
      schedule(runId);
    // Give back the slot of work nobody will review.
    if (result.ok && action.kind === "cancel") preparing.get(runId)?.controller.abort();
    return result;
  }
  const api: NonNullable<AppOptions["coordinator"]> = {
    async estimate() {
      const w = await workspace(),
        key = modelFor(w, directory);
      return key
        ? ok(estimate(key))
        : refuse("needs_connection", "Add a model key or subscription in /setup.");
    },
    submitWorkItem: (req) => submitWorkItem(req),
    act: (...args) => act(args),
  };
  async function resume(event?: import("@agentrail/directory").Revocation) {
    const runs = await source.listRuns();
    if (!event && runs.some((run) => run.status === "awaiting_approval"))
      await reassignUnstaffedReviews();
    if (event && directory) {
      const { runners } = await workspace();
      const revoked = new Set(
        runners
          ?.filter(
            (r) =>
              r.ownerId && directory.matches(r.ownerId, event) && !runnerEligible(r, directory),
          )
          .map((r) => r.id),
      );
      if (revoked.size)
        await store.transaction(async (tx) => {
          for (const r of runs) {
            if (r.status !== "running") continue;
            const key = queueKey(r.id);
            const lease = await tx.get("checkpoint", key);
            if (lease && revoked.has(JSON.parse(lease).owner))
              await tx.put("checkpoint", key, "{}");
          }
        });
    }
    for (const r of runs) {
      // The demo shows a fixed running attempt without scheduling a worker.
      if (r.id === "r_demoreviewrunning" && (await workspace()).appReviewDemo) continue;
      if (event) {
        if (!["running", "approved", "awaiting_approval", "applying", "queued"].includes(r.status))
          continue;
        const owner = (await source.getRun(r.id))?.workItem?.requester;
        if (owner?.kind !== "user" || !directory?.matches(owner.id, event)) continue;
      }
      if (r.status === "applying" || r.status === "stalled") retry(r.id);
      else if (
        r.status === "running" ||
        r.status === "approved" ||
        (directory && (r.status === "awaiting_approval" || r.status === "queued"))
      )
        schedule(r.id);
    }
  }
  const unsubscribe = directory?.subscribe((event) => {
    const job = resume(event);
    jobs.add(job);
    void job.then(
      () => jobs.delete(job),
      () => jobs.delete(job),
    );
    return job;
  });
  return {
    api,
    store,
    withWriter,
    schedule,
    reassignUnstaffedReviews,
    async indexExisting(tx: StoreTransaction, w: Workspace) {
      if (!withdrawal) return;
      await withWriter(tx, async (writer) => {
        for (const run of await writer.listRuns()) {
          if (TERMINAL.has(run.status) || (await withdrawal.withdrawal.status(tx, run.id)))
            continue;
          const detail = await writer.getRun(run.id);
          const pin = detail?.events.find((e) => e.type === "run.created")?.payload;
          const keyId = pin?.params?.modelKeyId;
          const key =
            keyId === localKeyId ? modelFor(w, directory) : w.keys.find((k) => k.id === keyId);
          if (!key || key.id !== keyId || !pin)
            throw Error("Missing model binding for existing hosted run");
          const workflow = pin.template.name;
          const models = withdrawal.models(w, workflow, key.provider);
          if (!models.length) throw Error("Missing pinned models for existing hosted run");
          const admission = await withdrawal.withdrawal.admit(
            tx,
            run.id,
            { kind: "workflow", tenantId: w.tenantId, teamId: w.teamId, workflow },
            models,
          );
          if (!admission.ok) throw Error("Existing run admission refused: " + admission.error);
        }
      });
    },
    async submitJira(connectionId: string, item: JiraWorkItem, requester: Principal) {
      const w = await workspace();
      if (
        requester.kind !== "user" ||
        !w.members.some(
          (m) => m.userId === requester.id && ["owner", "maintainer", "admin"].includes(m.role),
        ) ||
        (directory && !directory.active(requester.id))
      )
        throw Error("Invalid Jira principal");
      const result = await submitWorkItem(
        { ...item, requester },
        { connectionId, issueId: item.issue.issueId },
      );
      if (!result.ok) throw Error(result.error.code);
    },
    decideTeams(tx: StoreTransaction, ...args: Parameters<Act>) {
      return act(args, tx);
    },
    async terminateWithdrawal(runId: string) {
      preparing.get(runId)?.controller.abort();
      await withdrawal!.reconcile.terminateWorker(runId);
      if (preparing.has(runId) || inFlight.has(runId))
        throw Error("Worker acknowledgement pending");
    },
    async settleWithdrawal(tx: StoreTransaction, runId: string) {
      await withWriter(tx, async (writer) => {
        const run = await writer.getRun(runId);
        if (!run) throw Error("Missing withdrawal run");
        const from = run.run.status;
        if (
          from === "canceled" ||
          from === "succeeded" ||
          from === "failed" ||
          from === "expired" ||
          from === "rolled_back" ||
          from === "no_op" ||
          from === "rejected"
        )
          throw Error("Inconsistent terminal run");
        const b = batch(runId);
        const rawApplied = await tx.get("checkpoint", "applied/" + runId);
        const applied: Applied | undefined =
          receipts.get(runId) ?? (rawApplied ? (JSON.parse(rawApplied) as Applied) : undefined);
        if (applied && !run.events.some((e) => e.type === "change.resolved")) {
          const hash =
            run.approvals?.at(-1)?.bindsTo.find((binding) => binding.name === "change")?.hash ?? "";
          b.add("change.resolved", {
            runId,
            resolution: "merged",
            artifactHash: hash,
            ...applied,
            observedVia: "poll",
          });
        }
        const reason =
          !applied && (from === "applying" || from === "stalled")
            ? "model_withdrawn_outcome_unknown"
            : "model_withdrawn";
        const reservation = run.events.findLast((e) => e.type === "budget.reserved");
        const budget = { runId, usd: reservation?.payload.usd ?? 0, spentUsd: run.run.cost.usd };
        b.add("budget.released", budget);
        b.add("run.status_changed", { runId, from, to: "canceled", reason });
        await append(writer, b, tx);
        await tx.put("checkpoint", queueKey(runId), "");
        await tx.put(
          "checkpoint",
          "budget.settled/" + runId,
          JSON.stringify({ ...budget, reason, at: new Date().toISOString() }),
        );
      });
    },
    async claim(w: Workspace, runnerId: string, agent?: unknown, repos?: readonly string[]) {
      // Older runners do not identify a checkout. Only a single-repository workspace
      // gives such a claim an unambiguous destination. An explicit empty list means none.
      const names = repos ?? (w.repos.length === 1 ? w.repos.map((r) => r.fullName) : []);
      const available = new Set(names.map((r) => r.toLowerCase()));
      if (!available.size) return null;
      return command(async (writer, tx) => {
        const runs = (await writer.listRuns()).filter((r) => r.status === "running").reverse();
        for (const run of runs) {
          const key = queueKey(run.id),
            raw = await tx.get("checkpoint", key);
          if (!raw || !(await allowed(tx, run.id))) continue;
          const lease = JSON.parse(raw);
          if (
            lease.until > Date.now() &&
            w.runners?.some((r) => r.id === lease.owner && runnerEligible(r, directory))
          )
            continue;
          const detail = await writer.getRun(run.id);
          if (
            !detail ||
            !runOwnerEligible(directory, detail, await tx.get("checkpoint", "owner/" + run.id))
          )
            continue;
          let task: Task;
          try {
            task = taskOf(w, detail);
          } catch {
            const b = batch(run.id);
            b.add("run.status_changed", {
              runId: run.id,
              from: "running",
              to: "failed",
              reason: "executor_failed",
              detail: "The run's repository or execution binding is no longer available.",
            });
            await append(writer, b, tx);
            await tx.put("checkpoint", key, "");
            continue;
          }
          const { title, body, revision, repo, runId } = task;
          if (!available.has(repo.toLowerCase())) continue;
          const runner = checkRunner(w, runnerId);
          const leaseId = id(),
            until = Date.now() + 5 * 60_000;
          const impl = stage("implement", revision);
          const startedKey = `local-runner-started/${runId}/${revision}`;
          const b = batch(runId);
          if (lease.leaseId) b.add("lease.expired", { leaseId: lease.leaseId, runId, epoch: 1 });
          if (!(await tx.get("checkpoint", startedKey))) {
            const claude = agent === "claude" || (agent !== "codex" && runner.capabilities.claude);
            b.add("stage.started", {
              runId,
              stage: impl,
              kind: "agent",
              harness: claude ? "claude-code" : "codex",
              runner: "local",
              pool: "local-runner",
              isolation: "direct",
              leaseId,
            });
            await tx.put("checkpoint", startedKey, "1");
          }
          b.add("lease.granted", {
            leaseId,
            runId,
            stage: impl,
            worker: runner.id,
            pool: "local-runner",
            epoch: 1,
            expiresAt: new Date(until).toISOString(),
            heartbeatSeconds: 15,
          });
          await append(writer, b, tx);
          await tx.put(
            "checkpoint",
            key,
            JSON.stringify({ owner: runnerId, leaseId, revision, until, started: true }),
          );
          const feedback = await feedbackFor(detail, tx);
          return {
            runId,
            title,
            leaseId,
            revision,
            repo,
            ...(body && { body }),
            ...(feedback && { feedback }),
          };
        }
        return null;
      });
    },
    async progress(w: Workspace, runnerId: string, input: Record<string, unknown>) {
      const runId = field(input, "runId");
      await command(async (writer, tx) => {
        const { lease } = await activeClaim(writer, tx, w, runnerId, input, runId);
        lease.until = Date.now() + 5 * 60_000;
        const b = batch(runId);
        b.add("lease.renewed", {
          runId,
          leaseId: lease.leaseId,
          epoch: 1,
          expiresAt: new Date(lease.until).toISOString(),
        });
        await append(writer, b, tx);
        await tx.put("checkpoint", queueKey(runId), JSON.stringify(lease));
      });
    },
    async report(w: Workspace, runnerId: string, input: Record<string, unknown>) {
      const runId = field(input, "runId");
      const receipt = "runner-report/" + digest(JSON.stringify([runId, runnerId, input.leaseId]));
      const signature = digest(JSON.stringify(input));
      const replayed = async (tx: StoreTransaction) => {
        checkRunner(w, runnerId);
        const prior = await tx.get("checkpoint", receipt);
        if (prior && prior !== signature) fail(409, "Lease already reported");
        return !!prior;
      };
      let prepared: Change | undefined;
      if (input.outcome === "prepared") {
        // Verify outside the workspace transaction, then fence the result again before commit.
        const task = await command(async (writer, tx) => {
          if (await replayed(tx)) return;
          const { r } = await activeClaim(writer, tx, w, runnerId, input, runId);
          return taskOf(w, r);
        });
        if (!task) return;
        prepared = reportedChange(input);
        if (!previewOnly || executor?.verify) {
          if (!executor?.verify || !prepared.baseSha || !prepared.treeSha)
            fail(409, "Runner verification unavailable");
          const target = { baseSha: prepared.baseSha, treeSha: prepared.treeSha };
          const verifiedChange = await executor.verify(
            { ...task, target },
            digest(prepared.diff),
            Buffer.from(prepared.diff),
          );
          prepared.evidence = verifiedChange.evidence;
          prepared.results = verifiedChange.results;
          // A runner may have been revoked or its repository disconnected during verification.
          w = await workspace();
        }
      }
      let failedReport: { revision: number; reasonCode: string } | undefined;
      const committed = await command(async (writer, tx) => {
        if (await replayed(tx)) return;
        const { lease, r } = await activeClaim(writer, tx, w, runnerId, input, runId);
        const b = batch(runId);
        if (input.outcome === "failed") {
          const trace = reportTrace(input);
          const code =
            typeof input.reasonCode === "string" &&
            Object.hasOwn(runnerFailureMessages, input.reasonCode)
              ? input.reasonCode
              : "executor_failed";
          if (code !== "secret_detected")
            await recordTranscript(b, blobs, runId, lease.revision, trace.transcript);
          if (lease.started)
            b.add("stage.completed", {
              runId,
              stage: stage("implement", lease.revision),
              outcome: "failed",
              error: { code, message: failureDetail(code) },
              ...usageFields(trace.telemetry),
            });
          if (lease.leaseId)
            b.add("lease.released", {
              leaseId: lease.leaseId,
              runId,
              epoch: 1,
              reason: "completed",
            });
          b.add("run.status_changed", {
            runId,
            from: "running",
            to: "failed",
            reason: "executor_failed",
            detail: failureDetail(input.reasonCode),
          });
          failedReport = { revision: lease.revision, reasonCode: code };
        } else if (prepared) {
          const task = taskOf(w, r);
          if (task.revision !== lease.revision) fail(409, "Revision changed");
          await recordReview(b, task, prepared, w, r, lease.leaseId);
          const contributor = w.runners?.find((row) => row.id === runnerId)?.ownerId;
          if (contributor)
            await tx.put("checkpoint", `review-contributor/${runId}/${task.revision}`, contributor);
        } else fail(400, "Invalid outcome");
        if (!runOwnerEligible(directory, r, await tx.get("checkpoint", "owner/" + runId)))
          fail(409, "Run owner deprovisioned");
        checkRunner(w, runnerId);
        await append(writer, b, tx);
        await tx.put("checkpoint", queueKey(runId), "");
        await tx.put("checkpoint", receipt, signature);
        return { facts: b.facts, previous: r };
      });
      // Log after the commit so a rejected or rolled-back report is not counted as a failure.
      if (committed && failedReport)
        console.warn(JSON.stringify({ event: "runner.failed", runId, ...failedReport }));
      if (committed && notifier) {
        try {
          await dispatchRunPush(store, workspace, notifier, committed.facts, committed.previous);
        } catch (error) {
          reportError("Hosted mobile push dispatch unavailable", error, { runId });
        }
      }
    },
    resume,
    async close() {
      unsubscribe?.();
      closing.abort();
      for (const timer of retryTimers.values()) clearTimeout(timer);
      await Promise.all(jobs);
    },
  };
}
