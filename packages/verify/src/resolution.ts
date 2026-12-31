/**
 * How a verify-only run ends (docs/phase-1/plan.md, Wave 2 decisions): a merge or a close
 * observed on the forge. `change.resolved` records what happened; a `run.status_changed` ends
 * the run (verified merge → `succeeded`, unverified merge → `failed`, closed → `rejected`). The poller, a webhook and an Action can
 * all report the same resolution and it lands once: a resolution already in the run's events is
 * recognized whoever observed it (R1 finding VER-04), and only a missing terminal status change
 * is added. The first observer's details are the ones kept.
 *
 * A PR that was closed and reopened has one run per open period (contract.ts); a resolution
 * ends the run of the period that was open.
 */
import type { FactoryEvent, Principal } from "@agentrail/contracts";
import { verifyRunIdFor } from "./ids.ts";
import { withRunLock } from "./lock.ts";
import type { VerifyFact, VerifyLog } from "./log.ts";
import { localPeriod } from "./periods.ts";
import { effectiveOutcome, FINAL, runStateOf } from "./state.ts";

type PullRequestResolutionFields = {
  /** "owner/name". */
  repo: string;
  number: number;
  resolution: "merged" | "closed";
  /** The PR's head when it was merged or closed. */
  headSha: string;
  /** The verified artifact version of that head, when the caller knows it. */
  artifactHash?: string;
  mergeSha?: string;
  by?: Principal;
  url?: string;
  /** When it happened, ms since the epoch (default: now). */
  at?: number;
};

export type PullRequestResolution = PullRequestResolutionFields & {
  observedVia: "webhook" | "poll" | "action";
};

type ActionResolution = Omit<PullRequestResolutionFields, "headSha"> & {
  observedVia: "action";
  /** The observed head, or the latest recorded PR artifact when omitted. */
  headSha?: string;
};

export type ResolveOutcome =
  /** The facts were appended, or had been already (same keys). */
  | { status: "resolved"; runId: string; to: "succeeded" | "failed" | "rejected" | "unchanged" }
  /** The factory never verified this PR, so there is no run to end. */
  | { status: "no_run"; runId: string };

const INTAKE = { kind: "system", component: "intake" } as const;

/** What `resolveRun` needs: the resolution, without the PR's identity. */
export type RunResolution = Omit<PullRequestResolution, "repo" | "number">;

/**
 * Ends the run of the PR's open period. `reopens` is the number of `reopened` events on the PR's
 * timeline (`countReopens`); without it, the last period this store has a run for.
 */
export async function resolvePullRequest(
  log: VerifyLog,
  resolution: PullRequestResolution | ActionResolution,
  options: { host?: string; now?: () => number; reopens?: number } = {},
): Promise<{ ok: true; value: ResolveOutcome } | { ok: false; error: string }> {
  const host = options.host ?? "github.com";
  const runId =
    options.reopens === undefined
      ? (await localPeriod(log, host, resolution.repo, resolution.number, "latest")).runId
      : await verifyRunIdFor(host, resolution.repo, resolution.number, options.reopens);
  return resolveRun(log, runId, resolution, options);
}

const sameResolution = (e: FactoryEvent, resolution: RunResolution) =>
  e.type === "change.resolved" &&
  e.payload.resolution === resolution.resolution &&
  e.payload.headSha === resolution.headSha;

type Resolved = { ok: true; value: ResolveOutcome } | { ok: false; error: string };
type ResolutionInput = RunResolution | Omit<ActionResolution, "repo" | "number">;

/**
 * `resolvePullRequest` for a caller that already has the run id (the poller). Takes the run's
 * lock, so it never interleaves with a verification of the same run in this process.
 */
export function resolveRun(
  log: VerifyLog,
  runId: string,
  resolution: ResolutionInput,
  options: { now?: () => number } = {},
): Promise<Resolved> {
  return withRunLock(log, runId, () => resolveLocked(log, runId, resolution, options));
}

async function resolveLocked(
  log: VerifyLog,
  runId: string,
  input: ResolutionInput,
  options: { now?: () => number },
): Promise<Resolved> {
  const events = await log.runEvents(runId);
  const state = runStateOf(events);
  if (!state.created) return { ok: true, value: { status: "no_run", runId } };

  const artifact = events.findLast(
    (e) =>
      e.type === "artifact.recorded" &&
      e.typeVersion === 1 &&
      e.payload.manifest.type === "git/pull_request" &&
      e.payload.manifest.git !== undefined &&
      (input.headSha === undefined || e.payload.manifest.git.commit === input.headSha),
  );
  const manifest =
    artifact?.type === "artifact.recorded" && artifact.typeVersion === 1
      ? artifact.payload.manifest
      : undefined;
  const headSha = input.headSha ?? manifest?.git?.commit;
  if (!headSha) return { ok: false, error: "No verified head is recorded. Supply --head <sha>." };
  const resolution: RunResolution = {
    ...input,
    headSha,
    ...(input.artifactHash === undefined && manifest ? { artifactHash: manifest.hash } : {}),
  };

  const at = resolution.at ?? (options.now ?? Date.now)();
  const stream = `run:${runId}`;
  const base = `resolve:${runId}:${resolution.resolution}:${resolution.headSha}`;
  // Another observer may have reported it first, with other details: keep theirs.
  const known = events.some((e) => sameResolution(e, resolution));
  const facts: VerifyFact[] = [];
  if (!known)
    facts.push({
      key: base,
      type: "change.resolved",
      typeVersion: 1,
      stream,
      actor: INTAKE,
      at,
      payload: {
        runId,
        resolution: resolution.resolution,
        headSha: resolution.headSha,
        observedVia: resolution.observedVia,
        ...(resolution.artifactHash ? { artifactHash: resolution.artifactHash } : {}),
        ...(resolution.mergeSha ? { mergeSha: resolution.mergeSha } : {}),
        ...(resolution.by ? { by: resolution.by } : {}),
        ...(resolution.url ? { url: resolution.url } : {}),
      },
    });
  const from = state.status ?? "queued";
  const final = FINAL.has(from);
  // Observing a merge is a forge fact. Success also needs proof for the very
  // head that merged, never a prior green pass or a caller-supplied hash alone.
  const pass = state.history.at(-1);
  const verified =
    manifest &&
    manifest.hash === state.current &&
    manifest.hash === resolution.artifactHash &&
    pass?.artifactHash === manifest.hash &&
    pass.completed &&
    effectiveOutcome(pass.completed.outcome, pass, state.waivers, state.resolutions).outcome ===
      "satisfied";
  const to = resolution.resolution === "closed" ? "rejected" : verified ? "succeeded" : "failed";
  if (!final) {
    facts.push({
      key: `${base}:status`,
      type: "run.status_changed",
      typeVersion: 1,
      stream,
      actor: INTAKE,
      at,
      payload: {
        runId,
        from,
        to,
        reason:
          to === "failed" ? "gate_error" : to === "succeeded" ? "change_merged" : "change_closed",
        detail:
          to === "failed"
            ? "The pull request merged without a satisfied gate pass for this head."
            : to === "succeeded"
              ? "The pull request was merged."
              : "The pull request was closed without merging.",
      },
    });
  }
  try {
    await log.append(facts);
  } catch (error) {
    // Another process may have recorded the same resolution in between: that is success.
    const now = await log.runEvents(runId).catch(() => events);
    const after = runStateOf(now);
    if (now.some((e) => sameResolution(e, resolution)) && after.status && FINAL.has(after.status))
      return { ok: true, value: { status: "resolved", runId, to: final ? "unchanged" : to } };
    return { ok: false, error: `could not record the resolution: ${String(error)}` };
  }
  return { ok: true, value: { status: "resolved", runId, to: final ? "unchanged" : to } };
}
