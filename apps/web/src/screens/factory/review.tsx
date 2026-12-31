/** Opening one approval for a decision, the same way from the inbox and from a run. */
import type {
  ApprovalView,
  AwayModePolicy,
  Binding,
  DiffLineComment,
  RunDetailResponse,
} from "@agentrail/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import type {
  ApprovalHashDrawerProps,
  Reviewed,
  ViewState,
} from "../../components/factory/index.tsx";
import { keyOf, useKept } from "../../components/factory/ThreadWorkspace.tsx";
import { CodeBlock } from "../../components/ui/code-block.tsx";
import { Dialog } from "../../components/ui/dialog.tsx";
import { EmptyState } from "../../components/ui/empty-state.tsx";
import { Loading, Skeleton } from "../../components/ui/skeleton.tsx";
import type { Result } from "../../data/client.ts";
import { useBlob } from "../../data/react.tsx";
import { useFactoryData, useLoaded } from "./data.tsx";
import { placeOf, reviewedOf, shownText } from "./run.ts";
import { isSlug } from "./scopes.ts";

const NO_COMMENTS: readonly DiffLineComment[] = [];
const NO_HASHES: readonly string[] = [];

/** The unsent comments on a run's diff. The diff writes them, and a decision takes them along. */
export const useDiffComments = (runId: string) =>
  useKept<readonly DiffLineComment[]>(keyOf("diff-comments", runId), NO_COMMENTS);

/**
 * The versions this person has read, as the server or this tab recorded them, and how to add one.
 * Add one only when its content is on screen (`shownChange`, `shownText`), never for a click.
 */
export function useViewed(runId: string): [ReadonlySet<string>, (hash: string) => void] {
  const { client } = useFactoryData();
  const recorded = useLoaded(`viewed:${runId}`, () =>
    runId ? client.diffViewed(runId) : Promise.resolve([]),
  );
  const [here, set] = useKept<readonly string[]>(keyOf("viewed", runId), NO_HASHES);
  return [
    new Set([...(recorded.data ?? []), ...here]),
    (hash) => {
      if (here.includes(hash)) return;
      set((now) => (now.includes(hash) ? now : [...now, hash]));
      void client.recordDiffViewed(runId, hash);
    },
  ];
}

/**
 * What the person was shown when the review opened. It is taken once and then stays, so that a
 * newer version shows up as a difference. Only loading it again by hand takes the newer one.
 */
export function useReviewed(
  detail: RunDetailResponse | null,
  approval: ApprovalView | null,
  loading: boolean,
): { reviewed: Reviewed | null; reset: () => void } {
  const [turn, setTurn] = useState(0);
  const [taken, take] = useState<{ key: string; reviewed: Omit<Reviewed, "viewed"> } | null>(null);
  const runId = detail?.run.id ?? "";
  const [viewed] = useViewed(runId);
  const key = approval ? `${runId}|${approval.approvalId}|${turn}` : null;
  if (key && detail && approval && !loading && taken?.key !== key)
    take({ key, reviewed: reviewedOf(detail, approval) });
  const current =
    taken && taken.reviewed.runId === runId && taken.reviewed.approvalId === approval?.approvalId
      ? taken.reviewed
      : null;
  const shown = current?.bindsTo.filter(
    (b) =>
      detail?.artifacts?.find((a) => a.name === b.name && a.hash === b.hash)?.type !==
      "evidence/bundle",
  );
  return {
    reviewed: current && {
      ...current,
      viewed: Boolean(shown?.length) && Boolean(shown?.every((b) => viewed.has(b.hash))),
    },
    reset: () => setTurn((n) => n + 1),
  };
}

/** Everything the review needs that is the same wherever it opens. */
export function useReviewProps(
  detail: RunDetailResponse | null,
  approval: ApprovalView | null,
  state: ViewState,
  reload: () => void,
): Pick<
  ApprovalHashDrawerProps,
  | "state"
  | "viewer"
  | "rows"
  | "detail"
  | "approval"
  | "reviewed"
  | "comments"
  | "diffComments"
  | "grants"
  | "onOpenRun"
  | "onConnect"
  | "onViewArtifact"
  | "onAct"
  | "onReload"
> {
  const { me, inbox, onAct } = useFactoryData();
  const navigate = useNavigate();
  const runId = detail?.run.id ?? "";
  const [diffComments] = useDiffComments(runId);
  const { reviewed, reset } = useReviewed(detail, approval, state.loading);
  const openRun = (id: string, search: { view?: "diff"; artifact?: string } = {}) =>
    void navigate({ to: "/runs/$runId", params: { runId: id }, search });
  return {
    state,
    viewer: me,
    rows: inbox,
    detail,
    approval,
    reviewed,
    comments: [],
    diffComments: [...diffComments],
    grants: null,
    onOpenRun: (id) => openRun(id),
    onConnect: (_, connection) =>
      void navigate({ to: "/connections", search: { connect: connection } }),
    onViewArtifact: (binding: Binding) => {
      const place = placeOf(detail?.artifacts?.find((a) => a.hash === binding.hash));
      if (place === "plan") void navigate({ to: "/runs/$runId/plan", params: { runId } });
      else openRun(runId, place === "diff" ? { view: "diff" } : { artifact: binding.hash });
    },
    onAct,
    onReload: () => {
      reset();
      reload();
    },
  };
}

/** The viewer's Away Mode for the repository in scope. Null where the server has none. */
export function useAway(): {
  away: AwayModePolicy | null;
  onAway?: (policy: AwayModePolicy) => Promise<Result<AwayModePolicy>>;
  reload: () => void;
} {
  const { client, scope } = useFactoryData();
  const { repo } = scope;
  const loaded = useLoaded(`away:${repo}`, async () => {
    if (!client.getAwayMode || !isSlug(repo)) return null;
    const r = await client.getAwayMode(repo);
    return r.ok ? r.value : null;
  });
  return {
    away: loaded.data ?? null,
    reload: loaded.reload,
    ...(client.putAwayMode
      ? {
          onAway: async (policy) => {
            const r = await client.putAwayMode?.(policy);
            if (r?.ok) loaded.reload();
            return r ?? { ok: false, error: "Away Mode isn't available here", status: 501 };
          },
        }
      : {}),
  };
}

/** An artifact that is neither a plan nor a change, as the text it was stored as. */
export function ArtifactText({
  runId,
  hash,
  name,
  onClose,
}: {
  runId: string;
  hash: string;
  name: string;
  onClose: () => void;
}) {
  const blob = useBlob(hash);
  const [, markViewed] = useViewed(runId);
  const shown = shownText(true, hash, blob);
  useEffect(() => {
    if (shown) markViewed(shown);
  });
  return (
    <Dialog
      open
      className="sf-fsh__dialog"
      width={820}
      title={name}
      description={hash}
      onOpenChange={(open) => !open && onClose()}
    >
      {blob.status === "ready" ? (
        <CodeBlock code={blob.blob.text} wrap maxHeight="60vh" />
      ) : blob.status === "failed" ? (
        <EmptyState title="It can't be shown" text={blob.error} />
      ) : (
        <Loading label={`Loading ${name}`}>
          <Skeleton height={200} />
        </Loading>
      )}
    </Dialog>
  );
}
