/**
 * One run as the factory shows it: the thread, the canvas, the change, its checks and how it gets
 * out. The older detail page stays at `?tab=`, for links that name one of its tabs and for the
 * actions only it has.
 */
import type {
  ApiError,
  ApprovalView,
  Binding,
  EvidenceCard,
  GateFinding,
  GateRow,
  RunDetailResponse,
  SessionEvent,
  Sha256,
} from "@agentrail/contracts";
import {
  Link,
  useLocation,
  useNavigate,
  useParams,
  useRouter,
  useSearch,
} from "@tanstack/react-router";
import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  draftRule,
  type Finding,
  type FindingActions,
  type FindingKey,
  FindingList,
  type RuleOffer,
  type WriteState,
} from "../../components/factory/AdaptiveNeedsView.tsx";
import {
  cardsFor,
  movedSince,
  type ProofParts,
  proofOf,
  type Reviewed,
} from "../../components/factory/ApprovalHashDrawer.tsx";
import { CognitiveTourPanel } from "../../components/factory/CognitiveTourPanel.tsx";
import { holdoutScenario, readScorecard } from "../../components/factory/EvalScorecardPanel.tsx";
import { type EvalReads, evidenceFor } from "../../components/factory/GatesAndCommitPanel.tsx";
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
import { type Hunk, rangeText } from "../../components/factory/PatchDiffPane.tsx";
import { PyramidSummaryCard } from "../../components/factory/PyramidSummaryCard.tsx";
import {
  checkKey,
  EVAL_KIND,
  isHoldoutLink,
  isScorecardLink,
  type Place,
  parsePlace,
  placeHash,
  type ReadState,
  type ReviewKey,
  readBrief,
  readTour,
  type Stop,
  scopeChange,
  scopeKeyOf,
  type Tour,
  targetOf,
} from "../../components/factory/ReviewProof.ts";
import {
  type ImageRead,
  ScreenshotProofCard,
} from "../../components/factory/ScreenshotProofCard.tsx";
import {
  keyOf,
  LoadError,
  sourceRef,
  sourcesIn,
  useKept,
} from "../../components/factory/ThreadWorkspace.tsx";
import { Button } from "../../components/ui/button.tsx";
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

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** The stop of a tour that was left for its evidence, so that Back returns to it */
    tourStop?: string;
  }
}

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

/**
 * The change's own text, where the server or the demo has it. `exact`: it is the whole diff, so its
 * hunks carry the numbers the server gives them. The demo's excerpts have numbers of their own.
 */
type Lines = { hunks: Hunk[]; exact: boolean };
function useHunks(client: FactoryClient, runId: string, change: Change | null) {
  const hash = change?.artifact.hash;
  const textual = change?.artifact.type === "text/diff";
  return useLoaded<Lines>(`hunks:${runId}:${hash ?? ""}`, async () => {
    if (!hash) return { hunks: [], exact: false };
    if (textual) {
      const blob = await client.getBlob(hash);
      if (!blob.ok) throw new Error(blob.error);
      return { hunks: hunksOf(blob.value.text), exact: true };
    }
    if (client.getPatchDiff) {
      const patch = await client.getPatchDiff(runId);
      if (
        patch.ok &&
        patch.value.revision.hash === hash &&
        patch.value.revision.baseSha === change.revision.baseSha &&
        patch.value.revision.headSha === change.revision.headSha
      )
        return { hunks: hunksOf(patch.value.diff), exact: true };
    }
    const run = await client.getRun(runId);
    return {
      hunks: run?.artifact?.hash === hash ? hunksOfFiles(run.files) : [],
      exact: false,
    };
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

/* ------------------------------------------------------------------ the proof of one version */

/** The pinned version and where it stands. It stays what it was until the person loads it again. */
function usePinned(now: ReviewKey | null, settled: boolean, state: ViewState) {
  const [turn, setTurn] = useState(0);
  const [taken, take] = useState<{ key: string; scope: ReviewKey; settled: boolean } | null>(null);
  const key = now
    ? JSON.stringify([now.viewerId, now.repo, now.runId, now.approvalId, turn])
    : null;
  const mine = taken !== null && taken.key === key ? taken : null;
  const change = mine && now ? scopeChange(mine.scope, now) : null;
  // Checks that are still arriving complete the same evidence. Once it was complete, other
  // evidence has to be loaded and read again.
  const grows = mine !== null && !mine.settled && (change?.evidenceOnly ?? settled);
  if (now && key && !state.loading && (!mine || grows)) take({ key, scope: now, settled });
  return {
    scope: mine?.scope ?? now,
    change: grows ? null : change,
    reset: () => setTurn((n) => n + 1),
  };
}

const NO_EVALS: EvalReads["byCheck"] = new Map();
const NO_CARDS: readonly EvidenceCard[] = [];
const NO_MARKS: { active: string | null; done: readonly string[] } = { active: null, done: [] };
type Writes = Readonly<Record<string, { feedback?: WriteState; rule?: WriteState }>>;
const NO_WRITES: Writes = {};

/** The demo's reads drop these two, so the client is asked for them. A server sends both. */
async function demoProof(client: FactoryClient, runId: string) {
  if (client.source !== "fixtures") return null;
  const run = await client.getRun(runId);
  return run && { proof: run.reviewProof, of: run.evidenceHash, shots: run.attachments ?? [] };
}

/**
 * What the verifier stored with these evaluations, each read by its own hash: the scorecard, and
 * for a holdout which scenario it was. A holdout without a scorecard still has its report.
 */
export async function readEvals(
  client: Pick<FactoryClient, "getBlob">,
  rows: readonly GateRow[],
): Promise<EvalReads["byCheck"]> {
  const text = async (hash: Sha256) => {
    const blob = await client.getBlob(hash);
    if (!blob.ok) throw new Error(blob.error);
    return blob.value.text;
  };
  const read = async (row: GateRow) => {
    const link = row.evidence?.find(isScorecardLink);
    const report = row.evidence?.find(isHoldoutLink);
    const scorecard = link ? readScorecard(await text(link.hash)) : null;
    if (link && (!scorecard || (row.metrics?.score ?? scorecard.score) !== scorecard.score))
      throw new Error(`The scorecard of ${row.name} doesn't match the check.`);
    return { scorecard, scenarioId: report ? holdoutScenario(await text(report.hash)) : null };
  };
  const stored = rows.filter(
    (r) => r.kind === EVAL_KIND && r.evidence?.some((e) => isScorecardLink(e) || isHoldoutLink(e)),
  );
  return new Map(
    await Promise.all(
      stored.map(async (row) => {
        const got = await read(row).then(
          (r) => ({ ...r, error: null }),
          (e: unknown) => ({
            scorecard: null,
            scenarioId: null,
            error: e instanceof Error ? e.message : String(e),
          }),
        );
        return [checkKey(row), got] as const;
      }),
    ),
  );
}

/** An idempotency key. A page on plain HTTP has no `randomUUID`, so it gets as many random digits. */
export function newKey(): string {
  const c = globalThis.crypto as Partial<Crypto> | undefined;
  if (typeof c?.randomUUID === "function") return c.randomUUID();
  const bytes =
    typeof c?.getRandomValues === "function"
      ? c.getRandomValues(new Uint8Array(16))
      : Uint8Array.from({ length: 16 }, () => Math.floor(Math.random() * 256));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

const findingKeyOf = (k: FindingKey): string =>
  JSON.stringify([k.evidenceHash, k.artifactHash, k.gate, k.findingId]);
const statusOf = (r: ApiError): number | undefined => (r as ApiError & { status?: number }).status;

/**
 * What a person says about a finding, and the rule they make of it. Both are records of their own:
 * neither goes near the approval, and the check counts as it did.
 */
function useFindings(
  detail: RunDetailResponse | null,
  cards: readonly EvidenceCard[],
  scope: ReviewKey | null,
  locked: boolean,
): { actions: FindingActions; reload: () => void } {
  const { client, me } = useFactoryData();
  const runId = detail?.run.id ?? "";
  const some = cards.some((c) => c.gates.some((g) => g.findings?.some((f) => f.findingId)));
  const given = useLoaded(`feedback:${some ? runId : ""}`, async () => {
    if (!some) return null;
    const r = await client.getFindingFeedback(runId);
    if (!r.ok) throw new Error(r.error);
    return r.records;
  });
  const config = useLoaded(`rules:${some}`, async () => {
    if (!some || !client.configStudio) return null;
    const r = await client.configStudio.tree();
    if (!r.ok) throw new Error(r.error);
    return { writable: r.value.writable, mode: r.value.defaultMode };
  });
  const writesKey = keyOf("finding-writes", scope ? scopeKeyOf(scope) : "");
  const [writes, setWrites] = useKept<Writes>(writesKey, NO_WRITES);
  // One key per act, so that sending it again after a lost answer can't do it twice
  const keys = useRef(new Map<string, string>());
  const keyFor = (act: string, intent: string) => {
    const id = JSON.stringify([writesKey, act, intent]);
    const key = keys.current.get(id) ?? newKey();
    keys.current.set(id, key);
    return key;
  };
  const put = (id: string, change: Writes[string]) =>
    setWrites((w) => ({ ...w, [id]: { ...w[id], ...change } }));

  const may = (...actions: NonNullable<typeof me.can>) =>
    !me.can || actions.some((a) => me.can?.includes(a));
  const hold = locked ? "Load the new version first." : null;
  const feedbackOff =
    hold ??
    (!may("approvals.decide")
      ? "Your role doesn't include giving feedback."
      : given.loading
        ? "Looking up what was recorded."
        : given.error !== null
          ? `Feedback isn't available: ${given.error}`
          : null);
  const ruleOff =
    hold ??
    (!may("team_policy.manage", "nodes.manage")
      ? "Your role doesn't include changing the repository's rules."
      : config.loading
        ? "Looking up how this repository saves rules."
        : (config.error ??
          (!config.data
            ? "This factory doesn't save rules."
            : config.data.writable
              ? null
              : "The configuration is read-only here.")));
  const findingOf = (k: FindingKey): GateFinding | undefined =>
    cards
      .find((c) => c.evidenceHash === k.evidenceHash)
      ?.gates.find((g) => g.name === k.gate && g.artifactHash === k.artifactHash)
      ?.findings?.find((f) => f.findingId === k.findingId);
  const recorded = (records: typeof given.data, k: FindingKey) =>
    records?.some(
      (r) =>
        r.actor.id === me.id && r.findingId === k.findingId && r.artifactHash === k.artifactHash,
    ) === true;

  const of = (k: FindingKey): Finding => {
    const now = writes[findingKeyOf(k)];
    const found = findingOf(k);
    const draft = found ? draftRule(found) : null;
    return {
      ...k,
      feedback: recorded(given.data, k)
        ? { kind: "confirmed", outcome: "recorded" }
        : (now?.feedback ?? { kind: "idle" }),
      rule: now?.rule ?? { kind: "idle" },
      offer:
        draft && config.data
          ? {
              ...draft,
              repo: scope?.repo || "this repository",
              mode: config.data.mode === "pr" ? "pr" : "direct",
            }
          : null,
      feedbackDisabled: feedbackOff,
      ruleDisabled: ruleOff,
    };
  };
  const idle = (w: WriteState) => w.kind === "idle" || w.kind === "refused";
  const onFeedback: FindingActions["onFeedback"] = (k, reason, note) => {
    const id = findingKeyOf(k);
    if (feedbackOff || !findingOf(k) || !idle(of(k).feedback)) return;
    put(id, { feedback: { kind: "pending" } });
    const look = async (): Promise<boolean> => {
      const r = await client.getFindingFeedback(runId).catch(() => null);
      return r?.ok === true && recorded(r.records, k);
    };
    const send = async (): Promise<WriteState> => {
      const r = await client
        .submitFindingFeedback(runId, {
          findingId: k.findingId,
          artifactHash: k.artifactHash,
          value: "not_useful",
          reason,
          ...(note ? { note } : {}),
          idempotencyKey: keyFor(`feedback ${id}`, `${reason} ${note}`),
        })
        .catch((): ApiError => ({ ok: false, error: "The connection dropped" }));
      const done: WriteState = { kind: "confirmed", outcome: "recorded" };
      if (r.ok && recorded(r.records, k)) return done;
      const status = r.ok ? undefined : statusOf(r);
      if (!r.ok && status === 409)
        return { kind: "conflict", message: `${r.error}. Reload first.` };
      if (!r.ok && status !== undefined && status < 500)
        return { kind: "refused", message: `Not recorded: ${r.error}` };
      put(id, { feedback: { kind: "reconciling" } });
      if (await look()) return done;
      return {
        kind: "refused",
        message: `${r.ok ? "The answer wasn't for this finding" : r.error}. Nothing is recorded yet, so you can send it again.`,
      };
    };
    void send().then((feedback) => {
      put(id, { feedback });
      given.reload();
    });
  };
  const onSaveRule = (k: FindingKey, offer: RuleOffer) => {
    const id = findingKeyOf(k);
    if (ruleOff || !findingOf(k) || !idle(of(k).rule)) return;
    put(id, { rule: { kind: "pending" } });
    const { repo: _, ...rule } = offer;
    void client
      .saveRepoRule({
        ...rule,
        sourceFindingId: k.findingId,
        idempotencyKey: keyFor(`rule ${id}`, JSON.stringify(rule)),
      })
      .catch((): ApiError => ({ ok: false, error: "The connection dropped" }))
      .then((r) => {
        const status = r.ok ? undefined : statusOf(r);
        put(id, {
          rule: r.ok
            ? { kind: "confirmed", outcome: r.mode === "pr" ? "proposed" : "saved" }
            : status === 409
              ? {
                  kind: "conflict",
                  message: "A rule for this finding is there already, so nothing was written.",
                }
              : status !== undefined && status < 500
                ? { kind: "refused", message: `Not saved: ${r.error}` }
                : {
                    kind: "refused",
                    message: `${r.error}. It may have been saved all the same. Sending it again can't save it twice.`,
                  },
        });
      });
  };
  return { actions: { of, onFeedback, onSaveRule }, reload: given.reload };
}

/** The version a review is about: the one that was opened, or the run's current change. */
type About = {
  bindings: readonly Binding[];
  git: readonly { hash: Sha256; baseSha: string; headSha: string }[];
  stage: ReviewKey["stage"];
};
export const aboutReviewed = (r: Reviewed, a: ApprovalView): About => ({
  bindings: r.bindsTo,
  stage: a.stage,
  git: r.git.flatMap((g) => {
    const hash = r.bindsTo.find((b) => b.name === g.name)?.hash;
    return hash ? [{ hash, baseSha: g.base, headSha: g.head }] : [];
  }),
});
const aboutChange = (c: Change): About => ({
  bindings: [{ name: c.artifact.name, hash: c.revision.hash }],
  stage: c.artifact.stage,
  git: [c.revision],
});

/**
 * Everything the review shows as proof, for a run and for a decision alike. Both take it from the
 * same records, pinned to the version that was opened. Reading it marks nothing as viewed and
 * sends nothing about the approval.
 */
export function useProof({
  detail,
  about,
  approval,
  reviewed,
  state,
  place,
  tourOpen,
  onOpenArtifact,
  onReload,
}: {
  detail: RunDetailResponse | null;
  about: About | null;
  approval: ApprovalView | null;
  reviewed: Reviewed | null;
  state: ViewState;
  place: "run" | "drawer";
  /** Whether the tour starts open */
  tourOpen: boolean;
  onOpenArtifact: (binding: Binding) => void;
  onReload: () => void;
}) {
  const { client, me, scope: at } = useFactoryData();
  const router = useRouter();
  const navigate = useNavigate();
  const runId = detail?.run.id ?? "";
  const cards = useMemo(
    () => (detail && about ? [...cardsFor(detail, about.bindings).keys()] : NO_CARDS),
    [detail, about],
  );
  const now: ReviewKey | null =
    detail && about
      ? {
          viewerId: me.id,
          repo: detail.run.artifact?.git?.repo ?? detail.workItem?.repo ?? at.repo,
          worktree: at.worktree?.path ?? null,
          runId,
          stage: about.stage,
          approvalId: approval?.approvalId ?? null,
          bindings: about.bindings.map(({ name, hash }) => ({ name, hash })),
          revisions: about.git.map((g) => ({
            runId,
            hash: g.hash,
            baseSha: g.baseSha,
            headSha: g.headSha,
          })),
          evidenceHashes: cards.map((c) => c.evidenceHash),
        }
      : null;
  const settled = cards.length > 0 && cards.every((c) => c.gates.every((g) => g.state === "done"));
  const pin = usePinned(now, settled, state);
  const { scope } = pin;
  const moved = reviewed && approval && detail ? movedSince(reviewed, approval, detail) : null;
  const hashes = cards.map((c) => c.evidenceHash).join();

  const extra = useLoaded(`proof:${runId}:${hashes}`, () =>
    runId ? demoProof(client, runId) : Promise.resolve(null),
  );
  const stored = useLoaded(`evals:${runId}:${hashes}`, () =>
    readEvals(
      client,
      cards.flatMap((c) => c.gates),
    ),
  );
  const evals: EvalReads = {
    loading: stored.loading,
    byCheck: stored.data ?? NO_EVALS,
    reload: stored.reload,
  };
  const main = cards.find((c) =>
    scope?.revisions.some((r) => c.approving.some((a) => a.hash === r.hash)),
  );
  const mainHash = scope?.revisions.find((r) =>
    main?.approving.some((a) => a.hash === r.hash),
  )?.hash;
  const raw: { pyramid?: unknown; tour?: unknown } =
    (detail && "reviewProof" in detail && typeof detail.reviewProof === "object"
      ? detail.reviewProof
      : extra.data?.proof) ?? {};
  const briefs = cards.flatMap((c) => readBrief(raw.pyramid, c) ?? []);
  const { tour, problem } =
    main && mainHash ? readTour(raw.tour, main, mainHash) : { tour: null, problem: null };

  const read: ReadState =
    state.error !== null
      ? { kind: "error", message: state.error }
      : moved
        ? { kind: "stale", reason: moved.text, replacement: moved.changes[0]?.now ?? null }
        : pin.change
          ? { kind: "stale", reason: pin.change.reason, replacement: pin.change.replacement }
          : !scope || state.loading || extra.loading
            ? { kind: "loading" }
            : { kind: "active" };
  const reload = () => {
    pin.reset();
    // Their keys don't change with a reload, so they have to be asked again by name
    extra.reload();
    stored.reload();
    onReload();
  };

  /* Where a stop leads, and the way back from there */
  const plan = detail ? planOf(detail) : null;
  const linkTo = (p: Place) =>
    ({
      to: "/runs/$runId",
      params: { runId },
      search: { view: p.kind === "gate" ? "gates" : "diff" },
      hash: placeHash(p),
    }) as const;
  const stopLink = (stop: Stop, of: Tour) => {
    const target = targetOf(stop, plan !== null);
    if (target.to === "plan") return { to: "/runs/$runId/plan", params: { runId } } as const;
    const p: Place = { kind: "stop", tour: of.hash, stop: stop.id };
    if (target.to === "hunk") return linkTo(p);
    return target.to === "gate" ? ({ ...linkTo(p), search: { view: "gates" } } as const) : null;
  };
  const returned = useLocation({
    select: (l) =>
      l.state.tourStop && !parsePlace(l.hash) ? `${l.state.__TSR_key} ${l.state.tourStop}` : null,
  });
  const scopeKey = scope ? scopeKeyOf(scope) : "";
  const [marks, setMarks] = useKept(keyOf("tour", scopeKey, tour?.hash ?? ""), NO_MARKS);
  const [opened, setOpened] = useKept<boolean | null>(keyOf("tour-open", place, runId), null);
  const go = async (stop: Stop, of: Tour) => {
    const link = stopLink(stop, of);
    if (!link) return;
    setMarks((m) => ({ ...m, active: stop.id }));
    await navigate({
      to: ".",
      search: true,
      hash: true,
      replace: true,
      resetScroll: false,
      state: (s) => ({ ...s, tourStop: stop.id }),
    });
    await navigate({ ...link, resetScroll: false });
  };

  const locked = read.kind !== "active";
  const findings = useFindings(detail, cards, scope, locked);
  const change = scope?.revisions[0]
    ? scope.bindings.find((b) => b.hash === scope.revisions[0].hash)
    : undefined;
  const proof = useMemo(
    () =>
      detail && about ? proofOf(detail, about.bindings) : { ok: false, blockers: [], warnings: [] },
    [detail, about],
  );

  const shared = scope && { scope, state: read, onReload: reload };
  const summary = shared && detail && (
    <PyramidSummaryCard
      {...shared}
      placement={place}
      detail={detail}
      briefs={briefs}
      evals={evals.byCheck}
      proof={proof}
      onOpenArtifact={onOpenArtifact}
      onOpenGate={(evidence, gate) =>
        void navigate({ ...linkTo({ kind: "gate", evidence, gate }), resetScroll: false })
      }
    />
  );
  const tourPanel = shared && main && (
    <CognitiveTourPanel
      {...shared}
      tour={tour}
      problem={problem}
      activeId={marks.active}
      reviewedIds={new Set(marks.done)}
      open={opened ?? tourOpen}
      returned={returned}
      onOpen={(open) => setOpened(() => open)}
      onActivate={(id) => setMarks((m) => ({ ...m, active: id }))}
      onReviewed={(of, id, on) => {
        if (of === tour?.hash)
          setMarks((m) => ({
            ...m,
            done: [...m.done.filter((x) => x !== id), ...(on ? [id] : [])],
          }));
      }}
      targetFor={(stop) => targetOf(stop, plan !== null)}
      hrefFor={(stop) => {
        const link = tour && stopLink(stop, tour);
        return link ? router.history.createHref(router.buildLocation(link).publicHref) : null;
      }}
      onNavigate={(of, stop) => {
        if (tour && of === tour.hash) void go(stop, tour);
      }}
      {...(change ? { onFullDiff: () => onOpenArtifact(change) } : {})}
    />
  );
  const shown = main && {
    ...main,
    attachments: main.attachments ?? (extra.data?.of === main.evidenceHash ? extra.data.shots : []),
  };
  const shots = shared && shown?.attachments.some((a) => a.kind === "screenshot") && (
    <ScreenshotProofCard
      {...shared}
      card={shown}
      readImage={async (hash, signal): Promise<ImageRead> => {
        const r = await client.getBlobBytes(hash, signal);
        if (r.ok) return { ok: true, bytes: r.value.bytes };
        const status = r.status ?? 0;
        return {
          ok: false,
          reason:
            status === 401 || status === 403
              ? "denied"
              : status === 404 || status === 410
                ? "missing"
                : status === 0 && !navigator.onLine
                  ? "offline"
                  : "invalid",
        };
      }}
    />
  );
  const facts = briefs.flatMap((b) => b.facts);
  const parts: ProofParts = {
    summary,
    tour: tourPanel,
    shots,
    facts,
    evals: evals.byCheck,
    changed:
      !moved && pin.change && scope
        ? { text: pin.change.reason, was: scope.evidenceHashes, now: pin.change.replacement }
        : null,
    findings: (card, row) =>
      locked ? null : <FindingList card={card} row={row} actions={findings.actions} />,
  };
  return { parts, state: read, tour, evals, facts, reload };
}

/* ------------------------------------------------------------------ landing on a stop */

type Landing =
  | { at: "none" }
  | { at: "wait" }
  | { at: "missing"; why: string }
  | { at: "here"; path: string; label: string };
/**
 * The lines a link names, or why they can't be shown. It needs the same tour, the same version and
 * exactly one hunk with that number in that file. It never settles for a hunk nearby.
 */
export function landingOf(
  place: Place | null,
  proof: { state: ReadState; tour: Tour | null },
  change: Change | null,
  lines: { data: Lines | undefined; loading: boolean; error: string | null },
): Landing {
  if (place?.kind !== "stop") return { at: "none" };
  const no = (why: string): Landing => ({ at: "missing", why });
  if (proof.state.kind === "loading") return { at: "wait" };
  if (proof.state.kind !== "active" || proof.tour?.hash !== place.tour)
    return no("This link belongs to another version of the change.");
  const stop = proof.tour.stops.find((s) => s.id === place.stop);
  const { target } = stop ?? {};
  if (!target?.hunkId || target.artifactHash !== change?.revision.hash)
    return no("This stop doesn't name lines of this version.");
  if (lines.error !== null) return no("The lines of this change couldn't be loaded.");
  if (!lines.data) return { at: "wait" };
  if (!lines.data.exact) return no("This factory only has an excerpt, so the stop can't be found.");
  const own = lines.data.hunks.filter((h) => h.path === target.path);
  const found = own.filter((h) => h.id === target.hunkId);
  if (found.length !== 1) return no("These lines aren't in this version of the change.");
  return {
    at: "here",
    path: target.path,
    // The name the diff gives this hunk's region
    label: `hunk ${own.indexOf(found[0]) + 1} of ${own.length}. ${rangeText(found[0].rows)}`,
  };
}

/** Moves the focus to the lines once they are there. True from then on, for this link only. */
function useLanded(key: string | null, landing: Landing, box: React.RefObject<HTMLElement | null>) {
  const [landed, setLanded] = useState<string | null>(null);
  useEffect(() => {
    if (key === null || landing.at !== "here" || landed === key || !box.current) return;
    for (const old of box.current.querySelectorAll("[data-tour]")) old.removeAttribute("data-tour");
    const hunk = [...box.current.querySelectorAll<HTMLElement>(".sf-pd__hunk")].find(
      (el) => el.getAttribute("aria-label") === landing.label,
    );
    const read = hunk?.querySelector('[data-kind="add"], [data-kind="del"]');
    if (!hunk || !read || hunk.getClientRects().length === 0) return;
    hunk.tabIndex = -1;
    hunk.setAttribute("data-tour", "");
    hunk.focus({ preventScroll: true });
    hunk.scrollIntoView({ block: "start" });
    setLanded(key);
  });
  return key !== null && landed === key;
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
  const lines = useHunks(client, runId, change);
  const hunks = { ...lines, data: lines.data?.hunks };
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
  // Without a hash, so whichever stop or check a link named is done with
  const search = (next: { view?: WorkspaceTab; review?: string }) =>
    void navigate({ to: "/runs/$runId", params: { runId }, search: next, replace: true });
  const setView = (next: WorkspaceTab) => search(next === "thread" ? {} : { view: next });
  const openReview = (approvalId: string) => search({ view, review: approvalId });
  const approval = detail?.approvals?.find((a) => a.approvalId === review) ?? null;
  const reviewing = useReviewProps(detail, approval, state, reload);

  const openArtifact = (b: Binding) =>
    detail && planOf(detail)?.hash === b.hash
      ? void navigate({ to: "/runs/$runId/plan", params: { runId } })
      : setView("diff");
  const about = useMemo(() => (change ? aboutChange(change) : null), [change]);
  const proof = useProof({
    detail,
    about,
    approval: null,
    reviewed: null,
    state,
    place: "run",
    tourOpen: view === "diff" || view === "gates",
    onOpenArtifact: openArtifact,
    onReload: reload,
  });
  const { reviewed } = reviewing;
  const aboutDecision = useMemo(
    () => (reviewed && approval ? aboutReviewed(reviewed, approval) : null),
    [reviewed, approval],
  );
  const deciding = useProof({
    detail: review ? detail : null,
    about: aboutDecision,
    approval,
    reviewed,
    state,
    place: "drawer",
    tourOpen: true,
    onOpenArtifact: reviewing.onViewArtifact,
    onReload: reviewing.onReload,
  });

  const hash = useLocation({ select: (l) => l.hash });
  const place = useMemo(() => parsePlace(hash), [hash]);
  const landing = landingOf(view === "diff" ? place : null, proof, change, lines);
  const spot =
    landing.at === "here" && !review && !artifact ? `${hash} ${change?.revision.hash}` : null;
  const box = useRef<HTMLDivElement>(null);
  const landed = useLanded(spot, landing, box);

  // Its lines are on screen now. Nothing else counts as having read this version. A link to some
  // lines counts once exactly those are there, and not for the file that happens to be open.
  const shown =
    landing.at === "none"
      ? shownChange(view === "diff", change, hunks, path)
      : landing.at === "here" && landed
        ? shownChange(true, change, hunks, landing.path)
        : null;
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
  const evidence = change
    ? evidenceFor(detail.evidence, runId, change.revision.hash, change.artifact.name)
    : null;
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
  const openPath = (next: string | null) => {
    if (next !== null) setPath(next);
    if (place) setView("diff");
  };
  const stopGate =
    place?.kind === "stop" && place.tour === proof.tour?.hash
      ? proof.tour.stops.find((s) => s.id === place.stop)?.gate
      : undefined;
  const asked = place?.kind === "gate" ? place.gate : stopGate;
  const gate =
    asked &&
    proof.state.kind === "active" &&
    (place?.kind === "stop" || place?.evidence === evidence?.evidenceHash) &&
    evidence?.gates.some((g) => g.name === asked)
      ? { gate: asked, at: hash }
      : null;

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
            <div ref={box} className="sf-fv__stack">
              {hunks.error !== null && <LoadError text={hunks.error} onReload={hunks.reload} />}
              {hunks.error === null && hunks.data?.length === 0 && (
                <NoText url={change.artifact.pullRequest?.url} number={pull?.number} />
              )}
              {landing.at === "missing" && (
                <div className="sf-fx-note sf-s" data-s="waiting" role="alert">
                  <span>{landing.why} Nothing was opened in its place.</span>
                  <Button size="sm" variant="secondary" onClick={() => openPath(null)}>
                    Full diff
                  </Button>
                </div>
              )}
              {landing.at === "wait" && (
                <Loading label="Finding these lines">
                  <Skeleton height={240} />
                </Loading>
              )}
              {(landing.at === "none" || landing.at === "here") && (
                <PatchDiffPane
                  state={{ ...diffState, loading: diffState.loading || hunks.loading }}
                  revision={change.revision}
                  artifact={change.artifact}
                  evidence={evidence}
                  hunks={hunks.data ?? []}
                  path={landing.at === "here" ? landing.path : path}
                  comments={comments}
                  testWarnings={null}
                  mapFiles={null}
                  activity={activityOf(messages)}
                  onPath={openPath}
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
              )}
            </div>
          ),
        }
      : {}),
  };
  if (change)
    for (const tab of ["gates", "commit"] as const) {
      const panel = (
        <GatesAndCommitPanel
          evals={proof.evals}
          facts={proof.facts}
          focus={tab === "gates" ? gate : null}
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
      panels[tab] =
        tab === "gates" ? (
          <div className="sf-fv__stack">
            {asked && !gate && proof.state.kind !== "loading" && (
              <p className="sf-fx-note sf-s" data-s="waiting" role="alert">
                <span>The check this link names isn't among the checks of this version.</span>
              </p>
            )}
            {panel}
            {proof.parts.shots}
          </div>
        ) : (
          panel
        );
    }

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
      {evidence && (
        <>
          {proof.parts.summary}
          {proof.parts.tour}
        </>
      )}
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
          parts={deciding.parts}
          onReload={deciding.reload}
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
