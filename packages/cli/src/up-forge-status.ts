/**
 * Gate results on a forge's pull request (#103): the counterpart of GitHub's "Factory gates" check
 * run (`createAgentCheckPublisher`) for a forge whose client writes commit statuses.
 *
 * A check run belongs to one gate pass; a status is one row per commit that the last write wins.
 * So every send publishes the run's latest pass, whichever pass asked for it, one send at a time:
 * the retry of an older pass can't replace a newer result.
 */
import type { FactoryEvent } from "@agentrail/contracts";
import { ForgeHttpError, type ForgeStatus, type ForgeStatusPublisher } from "@agentrail/forges";
import { isMandatory, timedOutFailure } from "@agentrail/gates";
import {
  type AgentCheckPublisher,
  agentRunFacts,
  CHECK_NAME,
  type CheckConclusion,
  conclusionOf,
  evidenceRows,
} from "@agentrail/verify";

/**
 * Forges have no "needs a person" state. It is sent as failed, never as pending: a client keeps an
 * earlier passed status over a pending one.
 */
const STATUS: Record<CheckConclusion, Pick<ForgeStatus, "state"> & { description: string }> = {
  success: { state: "passed", description: "passed" },
  neutral: { state: "passed", description: "nothing blocking, see the run for details" },
  failure: { state: "failed", description: "failed" },
  action_required: { state: "failed", description: "a person needs to decide" },
};

/**
 * Whether every mandatory gate passed or was cleared by a person since. The engine then goes on to
 * open the pull request without another pass, so the recorded outcome alone would stay failed.
 * As in the gate engine, an earlier waiver doesn't cover a later error or timeout.
 */
function clearedByPeople(
  events: readonly FactoryEvent[],
  artifactHash: string,
  rows: ReturnType<typeof evidenceRows>,
): boolean {
  const waived = new Set<string>();
  const resolved = new Map<string, "pass" | "fail">();
  // The rows drop the fingerprint, which tells a real timeout from a failure that reads like one.
  const fingerprints = new Map<string, string>();
  for (const { type, payload } of events) {
    if (type === "gate.result_recorded" && payload.artifactHash === artifactHash)
      fingerprints.set(payload.gate, payload.fingerprint ?? "");
    if (type === "gate.waived" && payload.artifactHash === artifactHash) waived.add(payload.gate);
    if (type === "gate.inconclusive_resolved" && payload.artifactHash === artifactHash)
      resolved.set(payload.gate, payload.resolution);
  }
  const mandatory = rows.filter((r) => isMandatory(r.enforcement));
  return (
    mandatory.length > 0 &&
    mandatory.every(
      (r) =>
        r.result === "pass" ||
        r.result === "waived" ||
        (r.result === "inconclusive" && resolved.get(r.name) === "pass") ||
        (r.enforcement === "soft_mandatory" &&
          waived.has(r.name) &&
          r.result !== undefined &&
          r.result !== "error" &&
          !timedOutFailure(r.name, r.kind, {
            ...r,
            result: r.result,
            fingerprint: fingerprints.get(r.name) ?? "",
          })),
    )
  );
}

export function createForgeStatusPublisher(deps: {
  client: ForgeStatusPublisher;
  runEvents(runId: string): Promise<readonly FactoryEvent[]>;
  detailsUrl(runId: string): string;
}): AgentCheckPublisher {
  let last: Promise<unknown> = Promise.resolve();

  async function send(
    runId: string,
    options: Parameters<AgentCheckPublisher["publish"]>[1],
    signal: AbortSignal,
  ): ReturnType<AgentCheckPublisher["publish"]> {
    const events = await deps.runEvents(runId);
    const { current, pass, pull } = agentRunFacts(events);
    // Without a finished pass on the current change, that change's own pass publishes later.
    if (!(options.pull ?? pull) || !current || !pass?.outcome) return { ok: true, value: {} };
    const rows = evidenceRows(events as FactoryEvent[], current.hash, pass.passId);
    const outcome = clearedByPeople(events, current.hash, rows)
      ? "satisfied"
      : (pass.outcome as Parameters<typeof conclusionOf>[0]);
    const { state, description } = STATUS[conclusionOf(outcome, rows)];
    try {
      const id = await deps.client.publishStatus(
        {
          sha: current.git.commit,
          runId,
          stageId: "factory-gates",
          name: CHECK_NAME,
          state,
          description: `${CHECK_NAME}: ${description}`,
          url: deps.detailsUrl(runId),
          ...(current.git.branch && { ref: current.git.branch }),
        },
        signal,
      );
      return { ok: true, value: { checkRunId: id } };
    } catch (error) {
      // A JSON parser's message quotes the body, which may embed the token.
      const message =
        error instanceof ForgeHttpError
          ? error.message
          : error instanceof SyntaxError || !(error instanceof Error)
            ? "The forge sent an unreadable answer"
            : error.message;
      return { ok: false, error: { code: "status_failed", message } };
    }
  }

  return {
    publish(runId, options, signal) {
      const next = last.then(() => send(runId, options, signal));
      last = next.catch(() => undefined);
      return next;
    },
  };
}
