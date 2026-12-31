import {
  type CiStewardActionRequest,
  type CiStewardStatus,
  isPlainClosedRecord,
  type Principal,
  type RunDetailResponse,
} from "@agentrail/contracts";
import { gitChangeHash } from "@agentrail/workflow";
import {
  type Change,
  currentChange,
  type ReplaceRevision,
  replacement,
  revision,
} from "./patch-selection.ts";
import type { ReadModelSource } from "./source.ts";
import type { WorkspaceState } from "./workspace-state.ts";

export interface StewardHost {
  /** After required_checks for a run is committed to the read model. Replay current results on startup. */
  subscribe: (onChecks: (runId: string) => Promise<void>) => () => void;
  /** Produce a candidate commit only. Never push or merge from this callback. */
  fix: (input: {
    reviewed: ReturnType<typeof revision>;
    scopeId: string;
    attempt: number;
    actor: Principal;
    signal: AbortSignal;
  }) => Promise<{ headSha: string }>;
  replaceRevision: ReplaceRevision;
}

export function parseStewardAction(input: unknown): CiStewardActionRequest | undefined {
  if (!isPlainClosedRecord(input, ["scopeId", "expectedGeneration", "action"])) return;
  const { scopeId, expectedGeneration, action } = input;
  if (
    typeof scopeId !== "string" ||
    typeof expectedGeneration !== "string" ||
    (action !== "pause" && action !== "resume" && action !== "stop")
  )
    return;
  return { scopeId, expectedGeneration, action };
}

function scopeOf(change: Change) {
  return change.pullRequest
    ? `${change.git.repo.toLowerCase()}#${change.pullRequest.number}`
    : undefined;
}
type Entry = { status: CiStewardStatus; runId: string; actor: Principal };
const maxAttempts = 3;
const now = () => new Date().toISOString();

export function createSteward(
  host: StewardHost | undefined,
  source: ReadModelSource,
  store: WorkspaceState,
  onError?: (e: unknown) => void,
) {
  let closed = false;
  const pending = new Map<string, AbortController>();
  const key = (scope: string) => "ci:" + scope;
  const load = (scope: string) => store.read<Entry>(key(scope));

  function transition(entry: Entry, state: CiStewardStatus["state"]) {
    const status = entry.status;
    status.state = state;
    status.generation = String(Number(status.generation) + 1);
    status.enabled = ["fixing", "watching", "checking"].includes(state);
    status.canStop = status.enabled || state === "paused";
    status.canEnable =
      !!host &&
      !status.enabled &&
      state !== "stopping" &&
      status.attempt < maxAttempts &&
      !pending.has(status.scopeId);
    store.write(key(status.scopeId), entry);
    return status;
  }

  function status(change: Change): CiStewardStatus | undefined {
    const scopeId = scopeOf(change);
    if (!scopeId) return;
    const entry = load(scopeId);
    if (entry) {
      // A process exit after reserving an attempt leaves an uncertain effect. Never retry it.
      if (host && entry.status.attempts.at(-1)?.finishedAt === null && !pending.has(scopeId)) {
        const attempt = entry.status.attempts.at(-1);
        if (attempt)
          Object.assign(attempt, {
            outcome: "unknown",
            summary: "Coordinator interrupted",
            finishedAt: now(),
          });
        return transition(entry, "stopped");
      }
      return entry.status;
    }
    return {
      scopeId,
      generation: "0",
      enabled: false,
      canStop: false,
      canEnable: !!host,
      attempts: [],
      state: "off",
      attempt: 0,
      maxAttempts,
      lastCommitSha: null,
      lastFailureReason: null,
    };
  }

  async function observe(run: RunDetailResponse) {
    if (!host || closed) return;
    const change = currentChange(run);
    const scope = change && scopeOf(change);
    if (!change || !scope || pending.has(scope) || gitChangeHash(change.git) !== change.hash)
      return;
    const entry = load(scope);
    if (!entry || entry.runId !== run.run.id || !entry.status.enabled) return;
    const s = entry.status;
    if (s.state === "fixing") return;
    // Events for the previous head can still be in the delivery queue.
    if (s.state === "checking" && s.lastCommitSha !== change.git.headSha) return;
    const check = run.evidence[0]?.gates.find(
      (g) => g.name === "required_checks" && g.artifactHash === change.hash,
    );
    if (check?.state !== "done") return;
    if (check.result === "pass") {
      if (s.state !== "watching") {
        s.lastFailureReason = null;
        transition(entry, "watching");
      }
      return;
    }
    if (check.result !== "fail") return;
    s.lastFailureReason = "Required checks failed";
    if (s.attempt >= maxAttempts) {
      transition(entry, "exhausted");
      return;
    }
    const controller = new AbortController();
    const signal = controller.signal;
    const number = ++s.attempt;
    s.attempts.push({
      number,
      headSha: change.git.headSha,
      artifactHash: change.hash,
      outcome: "running",
      summary: "Repairing required checks",
      startedAt: now(),
      finishedAt: null,
    });
    transition(entry, "fixing");
    pending.set(scope, controller);
    let result: Change | undefined;
    try {
      const candidate = await host.fix({
        scopeId: scope,
        attempt: number,
        reviewed: revision(run.run.id, change),
        actor: entry.actor,
        signal,
      });
      if (
        !signal.aborted &&
        /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidate.headSha) &&
        change.git.headSha !== candidate.headSha &&
        !s.attempts.some((a) => a.headSha === candidate.headSha)
      ) {
        const update = replacement(run, change, candidate.headSha, entry.actor);
        if (await host.replaceRevision({ ...update, signal })) result = update.artifact;
      }
    } catch {
      // No raw agent, forge or Git error text in status.
    } finally {
      pending.delete(scope);
    }
    // Reload AFTER the effect. A racing stop cannot be overwritten even by a successful push.
    const latest = load(scope);
    const attempt = latest?.status.attempts.at(-1);
    if (!latest || !attempt || attempt.number !== number) return;
    attempt.finishedAt = now();
    if (result) {
      latest.status.lastCommitSha = result.git.headSha;
      attempt.headSha = result.git.headSha;
      attempt.artifactHash = result.hash;
      attempt.outcome = "committed";
      attempt.summary = "New revision requires checks and human approval";
    } else {
      attempt.outcome = signal.aborted ? "canceled" : "failed";
      attempt.summary = signal.aborted ? "Repair canceled" : "Could not apply repair";
      latest.status.lastFailureReason = attempt.summary;
    }
    if (latest.status.state === "stopping") transition(latest, "stopped");
    else if (latest.status.state === "paused") transition(latest, "paused");
    else if (!result) transition(latest, number >= maxAttempts ? "exhausted" : "error");
    else {
      transition(latest, "checking");
      // A fast check can finish before replaceRevision returns.
      await checks(run.run.id);
    }
  }
  async function checks(runId: string) {
    try {
      const run = await source.getRun(runId);
      if (run) await observe(run);
    } catch (e) {
      onError?.(e);
    }
  }
  const unsubscribe = host?.subscribe(checks);
  return {
    status,
    command(
      run: RunDetailResponse,
      change: Change,
      actor: Principal,
      request: CiStewardActionRequest,
    ) {
      const s = status(change);
      if (
        !host ||
        !s ||
        s.scopeId !== request.scopeId ||
        s.generation !== request.expectedGeneration
      )
        return;
      const entry = { status: s, runId: run.run.id, actor };
      if (request.action === "resume") {
        if (!s.canEnable || pending.has(s.scopeId)) return;
        const next = transition(entry, "watching");
        void checks(run.run.id);
        return next;
      }
      if (!s.canStop || (request.action === "pause" && !s.enabled)) return;
      const controller = pending.get(s.scopeId);
      const next = transition(
        entry,
        request.action === "pause" ? "paused" : controller ? "stopping" : "stopped",
      );
      controller?.abort();
      return next;
    },
    close() {
      closed = true;
      unsubscribe?.();
      for (const controller of pending.values()) controller.abort();
    },
  };
}
