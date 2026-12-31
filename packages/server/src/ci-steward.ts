import {
  type CiStewardActionRequest,
  type CiStewardStatus,
  isPlainClosedRecord,
  type Principal,
  type RunDetailResponse,
} from "@agentrail/contracts";
import { gitChangeHash, TERMINAL } from "@agentrail/workflow";
import {
  type Change,
  currentChange,
  matchesRevision,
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
type Entry = { status: CiStewardStatus; runId: string; actor: Principal; replacedHash?: string };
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

  function status(change: Change, run: RunDetailResponse): CiStewardStatus | undefined {
    const scopeId = scopeOf(change);
    if (!scopeId) return;
    const entry = load(scopeId);
    const terminal = TERMINAL.has(run.run.status);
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
        transition(entry, "stopped");
      }
      return terminal
        ? {
            ...entry.status,
            enabled: false,
            canStop: false,
            canEnable: false,
            state: entry.status.state === "off" ? "off" : "stopped",
          }
        : entry.status;
    }
    return {
      scopeId,
      generation: "0",
      enabled: false,
      canStop: false,
      canEnable: !!host && !terminal,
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
    if (TERMINAL.has(run.run.status)) {
      transition(entry, "stopped");
      return;
    }
    // Ignore delayed evidence from the replaced revision until the replacement is observed.
    if (s.state === "checking" && entry.replacedHash !== undefined) {
      if (entry.replacedHash === change.hash) return;
      delete entry.replacedHash;
      store.write(key(scope), entry);
    }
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
    const reviewed = revision(run.run.id, change);
    let result: Change | undefined;
    let terminal = false;
    let moved = false;
    let uncertain = false;
    try {
      const candidate = await host.fix({
        scopeId: scope,
        attempt: number,
        reviewed,
        actor: entry.actor,
        signal,
      });
      if (
        !signal.aborted &&
        /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidate.headSha) &&
        change.git.headSha !== candidate.headSha &&
        !s.attempts.some((a) => a.headSha === candidate.headSha)
      ) {
        const fresh = await source.getRun(reviewed.runId, entry.actor);
        const current = fresh && currentChange(fresh);
        terminal = !fresh || TERMINAL.has(fresh.run.status);
        if (
          fresh &&
          current &&
          !signal.aborted &&
          scopeOf(current) === scope &&
          matchesRevision(fresh, reviewed, current)
        ) {
          const update = replacement(fresh, current, candidate.headSha, entry.actor);
          try {
            if (await host.replaceRevision({ ...update, signal })) result = update.artifact;
          } catch {
            // The transaction may have committed before its acknowledgement was lost.
            uncertain = true;
            const observed = await source.getRun(reviewed.runId, entry.actor);
            const applied = observed && currentChange(observed);
            if (applied?.hash === update.artifact.hash && scopeOf(applied) === scope)
              result = applied;
          }
        } else if (
          !terminal &&
          current &&
          scopeOf(current) === scope &&
          current.hash !== reviewed.hash
        ) {
          moved = true;
        }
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
      latest.replacedHash = reviewed.hash;
      latest.status.lastCommitSha = result.git.headSha;
      attempt.headSha = result.git.headSha;
      attempt.artifactHash = result.hash;
      attempt.outcome = "committed";
      attempt.summary = "New revision requires checks and human approval";
    } else if (uncertain) {
      attempt.outcome = "unknown";
      attempt.summary = "Could not confirm revision replacement";
      latest.status.lastFailureReason = attempt.summary;
    } else if (terminal || moved) {
      attempt.outcome = "canceled";
      attempt.summary = terminal ? "Run ended" : "Revision changed during repair";
    } else {
      attempt.outcome = signal.aborted ? "canceled" : "failed";
      attempt.summary = signal.aborted ? "Repair canceled" : "Could not apply repair";
      latest.status.lastFailureReason = attempt.summary;
    }
    if (terminal || latest.status.state === "stopping") transition(latest, "stopped");
    else if (latest.status.state === "paused") transition(latest, "paused");
    else if (moved) {
      transition(latest, "watching");
      await checks(run.run.id);
    } else if (!result) transition(latest, number >= maxAttempts ? "exhausted" : "error");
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
      const s = status(change, run);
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
