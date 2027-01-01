/** Needs you: everything that waits for a person, and the review of the one that is open. */
import type { InboxItem, RunDetailResponse } from "@agentrail/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useMemo } from "react";
import { FindingsReportRow } from "../../components/agent/FindingsReport.tsx";
import { AdaptiveNeedsView, type Density } from "../../components/factory/AdaptiveNeedsView.tsx";
import { rowsIn } from "../../components/factory/ApprovalHashDrawer.tsx";
import type { ApprovalHashDrawerProps } from "../../components/factory/index.tsx";
import { keyOf, useKept } from "../../components/factory/ThreadWorkspace.tsx";
import type { FactoryClient } from "../../data/client.ts";
import { useFindingsReports, useNow } from "../../data/react.tsx";
import { newestReport } from "../../model/findings.ts";
import { useFactoryData, useLoaded, watchRun } from "./data.tsx";
import { aboutReviewed, useProof } from "./RunScreen.tsx";
import { useAway, useReviewProps } from "./review.tsx";

type Tab = ApprovalHashDrawerProps["tab"];

/** The approval a row stands for. A returned version is under the run's newest open one. */
export function approvalFor(item: InboxItem, detail: RunDetailResponse) {
  const all = detail.approvals ?? [];
  const open = all.findLast((a) => a.status === "open") ?? null;
  if ("approval" in item) return all.find((a) => a.approvalId === item.approval.approvalId) ?? null;
  if ("stale" in item)
    return open ?? all.find((a) => a.approvalId === item.stale.approvalId) ?? null;
  return "returned" in item ? open : null;
}

const tabOf = (item: InboxItem): Tab =>
  rowsIn("blocked", [item]).length > 0 ? "blocked" : "approvals";

/**
 * The server's word on each row, out of the same answer the rows came in. The demo's rows leave it
 * out, so its client is asked. Null: nobody said anything, and then every row is shown.
 */
function useDispositions(client: FactoryClient, rows: readonly InboxItem[]) {
  const demo = client.source === "fixtures";
  const asked = useLoaded(`dispositions:${demo ? rows.map((r) => r.id).join() : ""}`, () =>
    demo ? client.listInbox() : Promise.resolve([]),
  );
  return useMemo(() => {
    const said = (demo ? (asked.data ?? []) : rows).flatMap((r) =>
      r.disposition === "routine" || r.disposition === "escalation"
        ? [[r.id, r.disposition] as const]
        : [],
    );
    return said.length > 0 ? new Map(said) : null;
  }, [demo, asked.data, rows]);
}

const START: Density = "L4";

export function NeedsScreen() {
  const { inbox, client, reads, state, scope, reload } = useFactoryData();
  const navigate = useNavigate({ from: "/inbox" });
  const { item: itemId, run, tab: asked } = useSearch({ from: "/inbox" });
  const linked = itemId
    ? inbox.find((i) => i.id === itemId)
    : run
      ? (inbox.find((i) => i.run.id === run && i.mine) ?? inbox.find((i) => i.run.id === run))
      : undefined;
  const runId = linked?.run.id;
  const loaded = useLoaded(
    `review:${runId ?? ""}`,
    () => (runId ? reads.run(runId) : Promise.resolve(null)),
    runId ? (changed) => watchRun(client, runId, changed) : undefined,
  );
  const detail = loaded.data?.run.id === runId ? (loaded.data ?? null) : null;
  const both = {
    ...state,
    loading: state.loading || (runId !== undefined && loaded.loading),
    error: state.error ?? loaded.error,
  };
  const reloadAll = () => {
    reload();
    loaded.reload();
    away.reload();
  };
  const away = useAway();
  const approval = linked && detail ? approvalFor(linked, detail) : null;
  const review = useReviewProps(detail, approval, both, reloadAll);
  const { reviewed } = review;
  const about = useMemo(
    () => (reviewed && approval ? aboutReviewed(reviewed, approval) : null),
    [reviewed, approval],
  );
  const proof = useProof({
    detail,
    about,
    approval,
    reviewed,
    state: both,
    place: "drawer",
    tourOpen: true,
    onOpenArtifact: review.onViewArtifact,
    onReload: review.onReload,
  });
  const dispositions = useDispositions(client, inbox);
  const [density, setDensity] = useKept<Density>(keyOf("density", scope.repo), START);
  const tab = asked ?? (linked ? tabOf(linked) : "approvals");

  // A link to a run becomes a link to the row it led to, so that it stays when the list changes
  useEffect(() => {
    if (run && linked)
      void navigate({ search: { item: linked.id, tab: tabOf(linked) }, replace: true });
  }, [run, linked, navigate]);

  return (
    <>
      <AdaptiveNeedsView
        density={density}
        dispositions={dispositions}
        onDensity={(next) => setDensity(() => next)}
        drawer={{
          ...review,
          parts: proof.parts,
          onReload: proof.reload,
          variant: "inbox",
          tab,
          selectedId: linked?.id ?? itemId ?? null,
          away: away.away,
          ...(away.onAway ? { onAway: away.onAway } : {}),
          onSelect: (id) => void navigate({ search: { item: id, tab } }),
          onTab: (next) => void navigate({ search: { tab: next } }),
          onClose: () => void navigate({ search: { tab } }),
        }}
      />
      <Findings />
    </>
  );
}

/** The scheduled report names no run, so it isn't one of the rows. */
function Findings() {
  const reports = useFindingsReports();
  const now = useNow(60_000);
  const newest = newestReport(reports.data ?? []);
  return newest ? <FindingsReportRow item={newest} now={now} /> : null;
}
