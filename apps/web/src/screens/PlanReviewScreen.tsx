/**
 * Plan review, its own screen (§8): the plan's Markdown from the blob store, comments on its
 * lines, and Approve or Request changes bound to the plan's hash. When a revision comes back, it
 * shows what was asked for and what changed since the version that was commented on.
 *
 * Written for people who don't read diffs: nothing is implemented until the plan is approved.
 */
import type { ArtifactView, PlanComment } from "@agentrail/contracts";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { DecisionControls } from "../components/agent/DecisionControls.tsx";
import { LineComments } from "../components/agent/LineComments.tsx";
import { PlanDiff } from "../components/agent/PlanDiff.tsx";
import { PlanDocument } from "../components/agent/PlanDocument.tsx";
import { PlanHistory } from "../components/agent/PlanHistory.tsx";
import { Hash, RiskBadge, RunStateBadge, Section } from "../components/bits.tsx";
import { EmptyState } from "../components/ui/empty-state.tsx";
import { SegmentedControl } from "../components/ui/segmented-control.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { toast } from "../components/ui/toaster.tsx";
import { useBlob, useCaps, useFactory, useNow, useRun } from "../data/react.tsx";
import { relative } from "../lib/format.ts";
import {
  type Availability,
  approvalAvailability,
  approvalOfPlan,
  type DecisionDraft,
  decisionInput,
  feedbackOn,
  mayWithdraw,
  planHistory,
  planVersions,
  putComment,
  removeComment,
} from "../model/decisions.ts";
import { addedLines, diffLines } from "../model/line-diff.ts";
import { parseMarkdown } from "../model/markdown.ts";
import type { RunDetail } from "../model/types.ts";
import { shownText } from "./factory/run.ts";

type View = "plan" | "changes";

export function PlanReviewScreen() {
  const { runId } = useParams({ from: "/runs/$runId/plan" });
  const { client } = useFactory();
  const navigate = useNavigate();
  const now = useNow(30_000);
  const { data: run, loading, error, reload } = useRun(runId);
  const caps = useCaps(run?.requesterId);
  const versions = useMemo(
    () => (run ? planVersions(run) : { all: [] as never[] }),
    [run],
  ) as ReturnType<typeof planVersions>;
  const plan = versions.current;
  const text = useBlob(plan?.hash);
  const before = useBlob(versions.previous?.hash);
  const [comments, setComments] = useState<PlanComment[]>([]);
  const [view, setView] = useState<View>("plan");
  const [busy, setBusy] = useState(false);

  // The plan's own text is on screen now, which is what reading this version means
  const read = shownText(view === "plan", plan?.hash, text);
  useEffect(() => {
    if (read) void client.recordDiffViewed(runId, read);
  }, [client, runId, read]);

  // Comments anchor to lines of one version: a new version makes them point at the wrong lines
  const shownHash = useRef(plan?.hash);
  useEffect(() => {
    if (shownHash.current !== undefined && plan?.hash !== shownHash.current) {
      setComments((c) => {
        if (c.length > 0)
          toast.info("The plan changed", {
            description: "Your draft comments were on the previous version and were cleared.",
          });
        return [];
      });
      setView("plan");
    }
    shownHash.current = plan?.hash;
  }, [plan?.hash]);

  const lines = useMemo(
    () => (text.status === "ready" ? parseMarkdown(text.blob.text) : []),
    [text],
  );
  const diff = useMemo(
    () =>
      text.status === "ready" && before.status === "ready"
        ? diffLines(before.blob.text, text.blob.text)
        : undefined,
    [text, before],
  );
  const changed = useMemo(() => (diff ? addedLines(diff) : undefined), [diff]);

  if (loading)
    return (
      <div className="sf-page">
        <Skeleton height={28} width="40%" />
        <Skeleton height={320} />
      </div>
    );
  if (!run)
    return (
      <div className="sf-page">
        <EmptyState
          title={error ? "Couldn't load this run" : "No such run"}
          text={error ?? `There is no run ${runId}.`}
          action={<Link to="/runs">All runs</Link>}
        />
      </div>
    );
  if (!plan)
    return (
      <div className="sf-page">
        <EmptyState
          title="This run has no plan"
          text="Low-risk work skips the plan stage, and a run that is still in triage hasn't written one yet."
          action={
            <Link to="/runs/$runId" params={{ runId }}>
              Back to the run
            </Link>
          }
        />
      </div>
    );

  const approval = approvalOfPlan(run, plan);
  const waiting = approval?.status === "open" && run.state === "awaiting_approval";
  const availability = approvalAvailability(waiting ? approval : undefined, caps);
  const asked = feedbackOn(approvalOfPlan(run, versions.previous));
  const history = planHistory(run);
  const version = versions.all.findIndex((a) => a.hash === plan.hash) + 1;

  const decide = async (draft: DecisionDraft) => {
    if (!approval) return;
    setBusy(true);
    // Bound to the approval and the plan hash on screen, never to whatever is current by now
    const r = await client.decide(decisionInput(run.id, approval, draft));
    setBusy(false);
    if (!r.ok) {
      toast.error("Not recorded", { description: r.error });
      if (r.code === "stale_binding" || r.code === "already_decided") reload();
      return;
    }
    toast.success(
      draft.decision === "approve"
        ? "Plan approved"
        : draft.decision === "reject"
          ? approval.viewer.canWithdraw
            ? "Request withdrawn"
            : "Plan rejected"
          : "Sent back to the agent",
      {
        description:
          draft.decision === "approve"
            ? "The agent starts implementing it."
            : draft.decision === "reject"
              ? "The run has ended."
              : "A revised plan will come back to you.",
      },
    );
    navigate({ to: "/runs/$runId", params: { runId: run.id } });
  };

  return (
    <PlanReviewLayout
      run={run}
      plan={plan}
      version={version}
      versionCount={versions.all.length}
      waiting={waiting}
      availability={availability}
      draftCount={comments.length}
      now={now}
    >
      {asked.length > 0 && (
        <Section title={`What was asked for on version ${version - 1}`}>
          {asked.map((f) => (
            <div key={`${f.by}:${f.at}`} className="sf-feedback">
              <p>
                <strong>{f.by}</strong>{" "}
                <span className="sf-muted">{relative(Date.parse(f.at), now)}</span>
                {f.comment && <>: “{f.comment}”</>}
              </p>
              <LineComments comments={f.comments} />
            </div>
          ))}
        </Section>
      )}

      {versions.previous && (
        <SegmentedControl<View>
          aria-label="What to show"
          size="sm"
          value={view}
          onChange={setView}
          options={[
            { value: "plan", label: `Plan (version ${version})` },
            { value: "changes", label: `Changes since version ${version - 1}` },
          ]}
        />
      )}

      {text.status === "loading" && <Skeleton height={320} />}
      {text.status === "failed" && (
        <EmptyState title="Couldn't load the plan's text" text={text.error} icon={null} />
      )}
      {text.status === "ready" && view === "plan" && (
        <PlanDocument
          lines={lines}
          comments={comments}
          changed={changed}
          editable={availability.enabled}
          onPut={(c) => setComments((list) => putComment(list, c))}
          onRemove={(line) => setComments((list) => removeComment(list, line))}
        />
      )}
      {text.status === "ready" &&
        view === "changes" &&
        (diff ? (
          <PlanDiff ops={diff} />
        ) : before.status === "failed" ? (
          <p className="sf-muted">
            The previous version's text isn't stored any more: {before.error}
          </p>
        ) : (
          <Skeleton height={200} />
        ))}

      {approval && waiting ? (
        <Section title="Your decision">
          <DecisionControls
            key={approval.approvalId}
            availability={availability}
            rules={approval.rules}
            canWithdraw={mayWithdraw(approval, caps)}
            subject={`this plan (version ${version})`}
            bindsTo={approval.bindsTo}
            comments={comments}
            busy={busy}
            onDecide={decide}
          />
        </Section>
      ) : (
        approval && (
          <p className="sf-muted" data-approval-status={approval.status}>
            {approvalAvailability(approval, caps).enabled
              ? ""
              : (approvalAvailability(approval, caps) as { reason: string }).reason}
            .{" "}
            <Link to="/runs/$runId" params={{ runId: run.id }} search={{ tab: "approvals" }}>
              See the decisions
            </Link>
          </p>
        )
      )}

      {history.some((v) => v.decisions.length > 0) && (
        <Section title="Review history">
          <PlanHistory history={history} current={plan.hash} />
        </Section>
      )}
    </PlanReviewLayout>
  );
}

export function PlanReviewLayout({
  run,
  plan,
  version,
  versionCount,
  waiting,
  availability,
  draftCount,
  now,
  children,
}: {
  run: Pick<RunDetail, "id" | "title" | "risk" | "state" | "request" | "requesterId">;
  plan: Pick<ArtifactView, "hash" | "createdAt">;
  version: number;
  versionCount: number;
  waiting: boolean;
  availability: Availability;
  draftCount: number;
  now: number;
  children: ReactNode;
}) {
  const runParams = { runId: run.id };
  const requester = run.request?.requester;
  return (
    <div className="sf-page sf-planreview">
      <nav className="sf-crumbs" aria-label="Breadcrumb">
        <Link to="/runs/$runId" params={runParams}>
          ← Back to run
        </Link>
      </nav>
      <header className="sf-run__head">
        <div className="sf-run__title-row">
          <h1>Plan: {run.title}</h1>
          <RiskBadge risk={run.risk} long />
        </div>
        <p className="sf-muted">Written by the agent {relative(Date.parse(plan.createdAt), now)}</p>
      </header>

      {waiting ? (
        <p className="sf-ready sf-s" data-s="waiting">
          {availability.enabled
            ? "Nothing is implemented until this plan is approved. Select the + beside a line to comment before requesting changes."
            : availability.reason}
        </p>
      ) : (
        <p className="sf-muted">This plan isn't waiting for a decision.</p>
      )}

      <div className="sf-run-overview">
        <div className="sf-run-overview__main sf-stack">{children}</div>

        <aside className="sf-railcard" aria-label="Plan details">
          <h2 className="sf-railcard__title">Plan details</h2>
          <dl className="sf-railcard__list">
            <div className="sf-railcard__row">
              <dt>Version</dt>
              <dd>
                {version} of {versionCount}
              </dd>
            </div>
            <div className="sf-railcard__row">
              <dt>Plan hash</dt>
              <dd>
                <Hash value={plan.hash} />
              </dd>
            </div>
            <div className="sf-railcard__row">
              <dt>Run status</dt>
              <dd>
                <RunStateBadge state={run.state} />
              </dd>
            </div>
            <div className="sf-railcard__row">
              <dt>Requested by</dt>
              <dd>{requester?.displayName ?? requester?.id ?? run.requesterId}</dd>
            </div>
            <div className="sf-railcard__row">
              <dt>Draft line comments</dt>
              <dd>{draftCount}</dd>
            </div>
          </dl>
          <Link to="/runs/$runId" params={runParams}>
            Open run →
          </Link>
        </aside>
      </div>
    </div>
  );
}
