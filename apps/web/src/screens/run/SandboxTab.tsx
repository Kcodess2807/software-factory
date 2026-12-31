/**
 * Sandbox: where the run's agent works. Agent runs show the live session of the attempts running
 * now (each running branch of a fanout) and guidance into them, its preview (ADR-0020), the runner, isolation, pool and lease, and
 * spend against the run's limits (`RunDetailResponse.limits`) and the estimate; the older demo
 * runs keep take control and release (thin). Take control is Phase 3 (ADR-0020 §6).
 */
import type { IsolationTier } from "@agentrail/contracts";
import { LimitsView } from "../../components/agent/LimitsView.tsx";
import { LiveSession } from "../../components/agent/LiveSession.tsx";
import { Previews } from "../../components/agent/Previews.tsx";
import { Section } from "../../components/bits.tsx";
import { useCaps, useFactory, useNode, useNow, usePreviews, useViewer } from "../../data/react.tsx";
import { clock, minutes, money, relative } from "../../lib/format.ts";
import { isReplica, may } from "../../model/access.ts";
import { spendAgainst } from "../../model/estimate.ts";
import { limitRows } from "../../model/limits.ts";
import { runningAttempts } from "../../model/session.ts";
import { attemptKey } from "../../model/transcript.ts";
import type { RunDetail } from "../../model/types.ts";

import { type ConsoleHold, ControlConsole } from "./ControlConsole.tsx";
import { ReviewPreviewCard } from "./ReviewPreviewCard.tsx";

const ISOLATION: Record<IsolationTier, string> = {
  container: "container (Docker)",
  microvm: "microVM",
  vm: "virtual machine",
  os_sandbox: "OS sandbox",
  direct: "none: runs directly on the host",
};
/** A newer server may name a tier this build doesn't know. Its raw name says nothing to a person. */
const isolationText = (tier: IsolationTier | undefined): string =>
  tier ? (ISOLATION[tier] ?? "not recognized") : "–";

/**
 * Where an agent run's stages ran and what they spent: the runner, its isolation and pool, the
 * lease and the worker holding it, the wall-clock budget, and spend per attempt against the
 * estimate made before the run started.
 */
function AgentSandbox({ run }: { run: RunDetail }) {
  const now = useNow(30_000);
  const sb = run.sandbox as
    | (NonNullable<RunDetail["sandbox"]> & { commandControl?: true; control?: ConsoleHold })
    | undefined;
  const { client } = useFactory();
  const viewer = useViewer();
  const node = useNode();
  const steerer = useCaps(run.requesterId).actions.has("guide");
  const canRequestPreview = !isReplica(node) && may(viewer, "read");
  const change = run.artifactViews?.findLast((a) => a.type === "git/change" && !a.supersededBy);

  const attempts = run.stageRuns ?? [];
  const spend = run.estimate ? spendAgainst(run.costUsd, run.estimate) : undefined;
  const budgetHit = run.blocked?.reason === "budget_exceeded";
  const running = runningAttempts(run).length > 0;
  const previews = usePreviews(run.id);
  return (
    <div className="sf-stack">
      <LiveSession run={run} />
      {client.source !== "fixtures" &&
        change?.git &&
        (run.state === "awaiting_approval" ||
          run.state === "approved" ||
          (run.artifact?.pr?.headSha === change.git.headSha &&
            !run.resolution &&
            ["running", "waiting", "blocked"].includes(run.state))) && (
          <ReviewPreviewCard
            key={change.hash}
            runId={run.id}
            target={{ artifactHash: change.hash, headSha: change.git.headSha }}
            actor={viewer.id}
            steerer={steerer}
            canRequest={canRequestPreview}
          />
        )}
      {viewer.mode === "team" && steerer && running && sb?.commandControl && (
        <ControlConsole
          key={sb.lease}
          runId={run.id}
          leaseId={sb.lease}
          actor={viewer.id}
          {...(sb.control ? { initial: sb.control } : {})}
        />
      )}
      <Previews
        previews={previews.data?.previews.filter((p) => !("review" in p)) ?? []}
        running={running}
        now={now}
        error={previews.data ? undefined : previews.error}
        runId={run.id}
        canGuide={steerer}
      />
      <Section title="Sandbox">
        {sb ? (
          <dl className="sf-kv" data-sandbox>
            <dt>Runner</dt>
            <dd>{sb.runner || "–"}</dd>
            <dt>Isolation</dt>
            <dd>{isolationText(sb.isolation)}</dd>
            <dt>Pool</dt>
            <dd>{sb.pool || "–"}</dd>
            <dt>Lease</dt>
            <dd>
              <code>{sb.lease || "–"}</code>
              {attempts.at(-1)?.worker && (
                <span className="sf-muted"> · on {attempts.at(-1)?.worker}</span>
              )}
            </dd>
            <dt>Held by</dt>
            <dd>
              {attempts.at(-1)?.leaseExpiredAt !== undefined
                ? "nobody: the worker stopped renewing the lease; the attempt runs again when a worker is free"
                : sb.heldBy === "agent"
                  ? "the agent, working now"
                  : "nobody: the last attempt ended"}
            </dd>
          </dl>
        ) : (
          <p className="sf-muted">No sandbox has been leased for this run yet.</p>
        )}
        <p className="sf-muted">
          The sandbox holds no credentials. Pushes go through the git proxy to this run's own branch
          only, and the gates run in a separate verifier sandbox.
        </p>
      </Section>
      <Section title="Limits and spend">
        {run.limits && <LimitsView rows={limitRows(run)} />}
        <dl className="sf-kv sf-kv--spend" data-spend>
          <dt>Spent</dt>
          <dd>
            <strong className="sf-mono">{money(run.costUsd)}</strong> · {minutes(run.agentMinutes)}{" "}
            agent · {minutes(run.wallMinutes)} wall
          </dd>
          {spend && (
            <>
              <dt>Against the estimate</dt>
              <dd>
                <span className="sf-s" data-s={spend.state === "over" ? "fail" : "pass"}>
                  {spend.text}
                </span>
              </dd>
            </>
          )}
          {run.budgetDeadline !== undefined && (
            <>
              <dt>Wall-clock limit</dt>
              <dd>
                {run.budgetDeadline > now ? "runs out " : "ran out "}
                <time dateTime={new Date(run.budgetDeadline).toISOString()}>
                  {relative(run.budgetDeadline, now)}
                </time>
              </dd>
            </>
          )}
          {budgetHit && (
            <>
              <dt>Budget</dt>
              <dd>
                <span className="sf-s" data-s="blocked">
                  exceeded
                </span>{" "}
                {run.blocked?.detail}
              </dd>
            </>
          )}
        </dl>
      </Section>
      <Section title="Attempts">
        <table className="sf-table">
          <thead>
            <tr>
              <th scope="col">Stage</th>
              <th scope="col">Runner · pool</th>
              <th scope="col">Isolation</th>
              <th scope="col">Started</th>
              <th scope="col">State</th>
              <th scope="col">Spent</th>
            </tr>
          </thead>
          <tbody>
            {attempts.map((a) => (
              <tr key={attemptKey(a)} data-attempt={attemptKey(a)}>
                <th scope="row">
                  <code>{a.stageId}</code>
                  {a.attempt > 1 && <span className="sf-muted"> attempt {a.attempt}</span>}
                </th>
                <td>
                  {a.runner ?? "–"}
                  {a.pool && <span className="sf-muted"> · {a.pool}</span>}
                </td>
                <td>{isolationText(a.isolation)}</td>
                <td className="sf-mono">{clock(a.startedAt)}</td>
                <td>
                  {a.leaseExpiredAt !== undefined ? (
                    <span className="sf-s" data-s="waiting" data-stalled>
                      stalled: lease expired {clock(a.leaseExpiredAt)}
                    </span>
                  ) : (
                    <span
                      className="sf-s"
                      data-s={
                        a.state === "succeeded"
                          ? "pass"
                          : a.state === "running"
                            ? "running"
                            : "fail"
                      }
                    >
                      {a.state}
                    </span>
                  )}
                </td>
                <td className="sf-mono">{a.costUsd === undefined ? "–" : money(a.costUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
    </div>
  );
}

export function SandboxTab({ run }: { run: RunDetail }) {
  const viewer = useViewer();
  const can = useCaps(run.requesterId).actions;
  const sb = run.sandbox as
    | (NonNullable<RunDetail["sandbox"]> & { commandControl?: true; control?: ConsoleHold })
    | undefined;
  if (run.stageRuns) return <AgentSandbox run={run} />;
  if (!sb) return <p className="sf-muted">No sandbox has been leased for this run.</p>;
  return (
    <Section title="Sandbox">
      <dl className="sf-kv">
        <dt>Runner</dt>
        <dd>{sb.runner}</dd>
        <dt>Pool</dt>
        <dd>{sb.pool}</dd>
        <dt>Lease</dt>
        <dd>{sb.lease}</dd>
        <dt>Held by</dt>
        <dd>{run.state === "paused" ? "you" : sb.heldBy}</dd>
      </dl>
      {viewer.mode === "team" &&
        can.has("guide") &&
        sb.commandControl &&
        run.state === "running" && (
          <ControlConsole
            key={sb.lease}
            runId={run.id}
            leaseId={sb.lease}
            actor={viewer.id}
            {...(sb.control ? { initial: sb.control } : {})}
          />
        )}
    </Section>
  );
}
