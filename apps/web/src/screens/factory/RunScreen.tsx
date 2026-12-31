/**
 * One run as the factory shows it: the thread, the canvas, the change, its checks and how it gets
 * out. The older detail page stays at `?tab=`, for links that name one of its tabs and for the
 * actions only it has.
 */
import type { RunDetailResponse, SessionEvent } from "@agentrail/contracts";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { lazy, type ReactNode, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { evidenceFor } from "../../components/factory/GatesAndCommitPanel.tsx";
import {
  ApprovalHashDrawer,
  type Choice,
  GatesAndCommitPanel,
  PatchDiffPane,
  RunCanvas,
  type RunCanvasProps,
  type Source,
  ThreadWorkspace,
  type ViewState,
  type WorkspaceTab,
  WorkspaceTabs,
} from "../../components/factory/index.tsx";
import { LoadError, sourceRef, sourcesIn } from "../../components/factory/ThreadWorkspace.tsx";
import { EmptyState } from "../../components/ui/empty-state.tsx";
import { Loading, Skeleton } from "../../components/ui/skeleton.tsx";
import type { FactoryClient } from "../../data/client.ts";
import { useCaps } from "../../data/react.tsx";
import { useHosted } from "../../hosted/context.tsx";
import { safeHref } from "../../model/links.ts";
import { desktopBridge } from "../../workspace/desktop.ts";
import { useFactoryData, useLoaded, viewState, watchRun } from "./data.tsx";
import { ArtifactText, useDiffComments, useReviewProps, useViewed } from "./review.tsx";
import {
  activityOf,
  type Change,
  changeOf,
  choiceOf,
  hunksOf,
  hunksOfFiles,
  lanesOf,
  missingScannerIn,
  planOf,
  shownChange,
  stepsOf,
  transfersOf,
} from "./run.ts";

const OldRunDetail = lazy(() =>
  import("../RunDetailScreen.tsx").then((m) => ({ default: m.RunDetailScreen })),
);

export const RUN_VIEWS = [
  "thread",
  "canvas",
  "diff",
  "gates",
  "commit",
] as const satisfies readonly WorkspaceTab[];

export function RunScreen() {
  const { runId } = useParams({ from: "/runs/$runId" });
  const { tab } = useSearch({ from: "/runs/$runId" });
  if (tab)
    return (
      <Suspense fallback={<PageLoading />}>
        <p className="sf-fl__back">
          <Link to="/runs/$runId" params={{ runId }}>
            Back to the thread
          </Link>
        </p>
        <OldRunDetail />
      </Suspense>
    );
  return <RunViews key={runId} runId={runId} />;
}

const PageLoading = () => (
  <Loading label="Loading the run">
    <Skeleton height={28} width="40%" />
    <Skeleton height={240} />
  </Loading>
);

/** Enough of the live stream to show. The recorded transcript keeps it all. */
const MAX_MESSAGES = 2_000;

/** The live events of the attempt that runs now, as they come. */
function useSession(client: FactoryClient, runId: string, running: boolean) {
  const [messages, setMessages] = useState<readonly SessionEvent[]>([]);
  const [connection, setConnection] = useState<RunCanvasProps["connection"]>("connecting");
  useEffect(() => {
    if (!running) {
      setConnection("ended");
      return;
    }
    // A stream sends its last events in one burst, and each of them would draw the page again
    let waiting: SessionEvent[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      timer = undefined;
      const next = waiting;
      waiting = [];
      setMessages((all) => [...all, ...next].slice(-MAX_MESSAGES));
    };
    const stop = client.watchSession(runId, {
      onEvent: (e) => {
        waiting.push(e);
        timer ??= setTimeout(flush, 100);
      },
      onState: setConnection,
    });
    return () => {
      stop();
      clearTimeout(timer);
    };
  }, [client, runId, running]);
  return { messages, connection };
}

/** The change's own text, where the server or the demo has it. Null: only its files are known. */
function useHunks(client: FactoryClient, runId: string, change: Change | null) {
  const hash = change?.artifact.hash;
  const textual = change?.artifact.type === "text/diff";
  return useLoaded(`hunks:${runId}:${hash ?? ""}`, async () => {
    if (!hash) return [];
    if (textual) {
      const blob = await client.getBlob(hash);
      if (!blob.ok) throw new Error(blob.error);
      return hunksOf(blob.value.text);
    }
    if (client.getPatchDiff) {
      const patch = await client.getPatchDiff(runId);
      if (patch.ok && patch.value.revision.hash === hash) return hunksOf(patch.value.diff);
    }
    const run = await client.getRun(runId);
    return run?.artifact?.hash === hash ? hunksOfFiles(run.files) : [];
  });
}

function useSources(client: FactoryClient, detail: RunDetailResponse | null): Source[] {
  const item = detail?.workItem;
  const refs = useMemo(() => (item ? sourcesIn(`${item.title}\n${item.body ?? ""}`) : []), [item]);
  const repo = item?.repo ?? detail?.run.artifact?.git?.repo ?? "";
  const looked = useLoaded(`sources:${repo}:${refs.map((r) => r.url).join(" ")}`, async () => {
    if (!client.resolveSources || !repo || refs.length === 0) return null;
    const r = await client.resolveSources({ repo, urls: refs.map((x) => x.url) });
    if (!r.ok) throw new Error(r.error);
    return r.value.sources;
  });
  // Without a lookup nothing is known about a link beyond its address, which the text shows
  if (!client.resolveSources) return [];
  return refs.map((r) => {
    const row = looked.data?.find((x) => (sourceRef(x.url)?.id ?? x.url) === r.id);
    return {
      service: r.service,
      url: r.url,
      title: row?.title ?? null,
      status: looked.loading ? "resolving" : row && row.error === null ? "ready" : "failed",
    };
  });
}

/** The checkout on this computer that the run works in, when there is one. */
function useCheckout(path: string | undefined) {
  const desktop = desktopBridge();
  return useLoaded(`checkout:${path ?? ""}`, async () => {
    if (!desktop || !path) return null;
    const r = await desktop.daemon.call({ op: "worktrees.status", path });
    const value = r.ok ? (r.value as { status?: unknown }).status : undefined;
    return (value ?? null) as Parameters<typeof GatesAndCommitPanel>[0]["status"];
  }).data;
}

/** A request whose callback returns nothing answers through the view's state. */
function useAnswered(base: ViewState): [ViewState, (send: () => Promise<string | null>) => void] {
  const [now, set] = useState<{ pending: boolean; error: string | null }>({
    pending: false,
    error: null,
  });
  const run = useCallback((send: () => Promise<string | null>) => {
    set({ pending: true, error: null });
    send().then(
      (error) => set({ pending: false, error }),
      () =>
        set({
          pending: false,
          error: "The connection dropped, so this may have arrived all the same",
        }),
    );
  }, []);
  return [{ ...base, pending: now.pending, error: now.error ?? base.error }, run];
}

function RunViews({ runId }: { runId: string }) {
  const { client, reads, scope, onAct, newTask, reload: reloadLists } = useFactoryData();
  const hosted = useHosted();
  const navigate = useNavigate();
  const { view = "thread", review, artifact } = useSearch({ from: "/runs/$runId" });
  const loaded = useLoaded(
    `run:${runId}`,
    () => reads.run(runId),
    (changed) => watchRun(client, runId, changed),
  );
  const detail = loaded.data ?? null;
  const state = viewState(loaded);
  const caps = useCaps(detail?.run.requester?.id);
  const { messages, connection } = useSession(client, runId, detail?.run.status === "running");
  const change = useMemo(() => (detail ? changeOf(detail) : null), [detail]);
  const hunks = useHunks(client, runId, change);
  const sources = useSources(client, detail);
  const [, markViewed] = useViewed(runId);
  const [comments, setComments] = useDiffComments(runId);
  const [path, setPath] = useState<string | null>(null);
  const [picked, pick] = useState<Choice | null>(null);
  const [diffState, sendGuide] = useAnswered(state);
  const pull = detail?.run.artifact?.git?.pullRequest;
  const steward = useLoaded(
    `steward:${pull ? `${runId}:${change?.revision.headSha}` : ""}`,
    async () => {
      if (!pull || !client.getCiSteward) return null;
      const r = await client.getCiSteward(runId);
      return r.ok ? r.value : null;
    },
  );
  const status = useCheckout(
    scope.worktree?.activeRunId === runId ? scope.worktree.path : undefined,
  );

  const reload = () => {
    loaded.reload();
    hunks.reload();
    steward.reload();
    reloadLists();
  };
  const search = (next: { view?: WorkspaceTab; review?: string }) =>
    void navigate({ to: "/runs/$runId", params: { runId }, search: next, replace: true });
  const setView = (next: WorkspaceTab) => search(next === "thread" ? {} : { view: next });
  const openReview = (approvalId: string) => search({ view, review: approvalId });
  const approval = detail?.approvals?.find((a) => a.approvalId === review) ?? null;
  const reviewing = useReviewProps(detail, approval, state, reload);

  // Its lines are on screen now. Nothing else counts as having read this version.
  const shown = shownChange(view === "diff", change, hunks, path);
  useEffect(() => {
    if (shown) markViewed(shown);
  });

  if (!detail) {
    if (loaded.loading) return <PageLoading />;
    return (
      <EmptyState
        title={loaded.error ? "Couldn't load this run" : "No such run"}
        text={loaded.error ?? `There is no run ${runId}, or you can't see it.`}
        action={<Link to="/threads">All threads</Link>}
      />
    );
  }
  const repo = change?.artifact.git?.repo ?? detail.workItem?.repo ?? scope.repo;
  const recorded = choiceOf(detail, repo, hosted !== null);
  const evidence = change ? evidenceFor(detail.evidence, runId, change.revision.hash) : null;
  const scanner = missingScannerIn(evidence?.gates ?? []);
  const canPatch =
    client.patchSelection !== undefined &&
    change?.artifact.type === "git/change" &&
    caps.actions.has("guide");
  const patch = canPatch
    ? {
        onSelectPatch: async (request: Parameters<NonNullable<typeof client.patchSelection>>[0]) =>
          (await client.patchSelection?.(request)) ?? {
            ok: false as const,
            code: "not_applicable" as const,
            error: "Choosing hunks isn't available here",
          },
      }
    : {};
  const running = detail.run.status === "running";

  const panels: Partial<Record<WorkspaceTab, ReactNode>> = {
    thread: (
      <ThreadWorkspace
        state={state}
        scope={{ ...scope, repo, runId }}
        detail={detail}
        messages={messages}
        choices={recorded ? [recorded] : []}
        choice={picked ?? recorded}
        sources={sources}
        plan={planOf(detail)}
        steps={stepsOf(detail)}
        context={null}
        onChoice={pick}
        onReview={openReview}
        onNewTask={(_, attached) => newTask({ text: attached.map((s) => s.url).join("\n"), repo })}
        canGuide={caps.actions.has("guide")}
        canAnswer={caps.actions.has("answer")}
        onAct={onAct}
        onReload={reload}
      />
    ),
    canvas: (
      <RunCanvas
        state={state}
        detail={detail}
        lanes={lanesOf(detail)}
        transfers={transfersOf(detail)}
        messages={messages}
        connection={connection}
        onReview={openReview}
        onAct={onAct}
        onOpenFile={(file) => {
          setPath(file);
          setView("diff");
        }}
        onReload={reload}
      />
    ),
    ...(change
      ? {
          diff: (
            <div className="sf-fv__stack">
              {hunks.error !== null && <LoadError text={hunks.error} onReload={hunks.reload} />}
              {hunks.error === null && hunks.data?.length === 0 && (
                <NoText url={change.artifact.pullRequest?.url} number={pull?.number} />
              )}
              <PatchDiffPane
                state={{ ...diffState, loading: diffState.loading || hunks.loading }}
                revision={change.revision}
                artifact={change.artifact}
                evidence={evidence}
                hunks={hunks.data ?? []}
                path={path}
                comments={comments}
                testWarnings={null}
                mapFiles={null}
                activity={activityOf(messages)}
                onPath={setPath}
                {...patch}
                onComments={(_, drafts) => setComments(() => drafts)}
                {...(caps.actions.has("guide")
                  ? {
                      onGuide: (_, message, diffComments) =>
                        sendGuide(async () => {
                          const r = await onAct(runId, {
                            kind: "guide",
                            message,
                            ...(running ? { live: "next_turn" as const } : {}),
                            ...(diffComments.length > 0 ? { diffComments } : {}),
                          });
                          return r.ok ? null : r.error;
                        }),
                    }
                  : {})}
                onReload={reload}
              />
            </div>
          ),
        }
      : {}),
  };
  if (change)
    for (const tab of ["gates", "commit"] as const)
      panels[tab] = (
        <GatesAndCommitPanel
          tab={tab}
          state={state}
          revision={change.revision}
          detail={detail}
          evidence={evidence}
          artifact={change.artifact}
          hunks={hunks.data ?? []}
          status={status ?? null}
          signer={null}
          // A Git change is a commit already. The factory made it, on the run's own branch.
          committed={
            change.artifact.type === "git/change"
              ? { sha: change.revision.headSha, hash: change.revision.hash }
              : null
          }
          publishBlockers={null}
          missingScanner={scanner}
          steward={steward.data ?? null}
          {...(client.actCiSteward
            ? {
                onSteward: async (id, request) =>
                  (await client.actCiSteward?.(id, request)) ?? {
                    ok: false,
                    error: "CI Steward isn't available here",
                    status: 501,
                  },
              }
            : {})}
          {...patch}
          canCommit={false}
          canRerun={caps.actions.has("rerun_gate")}
          onAct={onAct}
          onSetup={(tool, from) =>
            void navigate({ to: "/setup", search: { tool, from: from.runId } })
          }
          onReview={openReview}
          onReload={reload}
        />
      );

  const plan = planOf(detail);
  return (
    <>
      <p className="sf-fl__links">
        {plan && (
          <Link to="/runs/$runId/plan" params={{ runId }}>
            Read the plan
          </Link>
        )}
        <Link to="/runs/$runId" params={{ runId }} search={{ tab: "timeline" }}>
          Timeline
        </Link>
        <Link
          to="/runs/$runId"
          params={{ runId }}
          search={{ tab: detail.run.fanout ? "fanout" : "decision" }}
        >
          All details and actions
        </Link>
        {(client.source === "fixtures" || desktopBridge()) && client.capabilities.agents && (
          <Link to="/workspace" search={{ run: runId }}>
            Open in the workspace
          </Link>
        )}
      </p>
      <WorkspaceTabs
        tab={panels[view] === undefined ? "thread" : view}
        panels={panels}
        onTab={setView}
      />
      {review && (
        <ApprovalHashDrawer
          {...reviewing}
          variant="drawer"
          tab="approvals"
          selectedId={
            reviewing.rows.find((r) => "approval" in r && r.approval.approvalId === review)?.id ??
            null
          }
          away={null}
          onSelect={() => {}}
          onTab={() => {}}
          onOpenRun={() => search({ view })}
          onClose={() => search(view === "thread" ? {} : { view })}
        />
      )}
      {artifact && (
        <ArtifactText
          runId={runId}
          hash={artifact}
          name={detail.artifacts?.find((a) => a.hash === artifact)?.name ?? "Artifact"}
          onClose={() => search({})}
        />
      )}
    </>
  );
}

/** The API carries a change's files and counts, not its lines. */
function NoText({ url, number }: { url: string | undefined; number: number | undefined }) {
  const href = safeHref(url);
  return (
    <p className="sf-fx-note sf-s" data-s="neutral" role="status">
      <span>
        This factory doesn't send the lines of the change, only its files, so opening it here
        doesn't count as reading it.
        {href
          ? " Read them on the pull request."
          : " There is no pull request to read them on yet."}
      </span>
      {href && (
        <a href={href} target="_blank" rel="noreferrer">
          Open {number ? `#${number}` : "it"}
        </a>
      )}
    </p>
  );
}
