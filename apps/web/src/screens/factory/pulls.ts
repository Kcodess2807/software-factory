/** Pull requests, the merge queue and overlaps, from the runs that made or checked them. Pure. */
import type {
  CiStewardStatus,
  InboxResponse,
  RunDetailResponse,
  RunSummary,
  RunsResponse,
} from "@agentrail/contracts";
import type { Collision, Pull, PullKey, Queue } from "../../components/factory/index.tsx";
import { safeHref } from "../../model/links.ts";
import { isFinal } from "../../model/states.ts";

export const pullKeyOf = (run: RunSummary): string | null => {
  const git = run.artifact?.git;
  return git?.repo && git.pullRequest ? `${git.repo}#${git.pullRequest.number}` : null;
};

/** The newest run of every pull request: it speaks for it. */
export function pullRuns(runs: RunsResponse): RunSummary[] {
  const newest = new Map<string, RunSummary>();
  for (const r of runs) {
    const key = pullKeyOf(r);
    if (!key) continue;
    const was = newest.get(key);
    if (!was || r.createdAt > was.createdAt) newest.set(key, r);
  }
  return [...newest.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

const QUEUED = /merge queue/i;
const inQueue = (run: RunSummary): boolean =>
  run.status === "applying" && QUEUED.test(run.detail ?? "");

/**
 * How the pull request stands. A run that failed or was canceled says nothing about its pull
 * request, so only a recorded end counts as one.
 */
function statusOf(run: RunSummary, detail: RunDetailResponse | null): Pull["status"] {
  const end = detail?.events.findLast((e) => e.type === "change.resolved");
  if (end?.type === "change.resolved") return end.payload.resolution;
  if (run.reason === "change_merged") return "merged";
  if (run.reason === "change_closed" || run.status === "rejected") return "closed";
  if (run.status === "succeeded" || run.status === "verifying_live") return "merged";
  return inQueue(run) ? "queued" : "open";
}
/** Whether its run or its pull request can still change, so that it is worth reading in full. */
export const isWatched = (run: RunSummary): boolean =>
  !isFinal(run.status) || statusOf(run, null) === "open";

export type Known = {
  detail: RunDetailResponse | null;
  steward: CiStewardStatus | null;
};

export function pullOf(
  run: RunSummary,
  known: Known | undefined,
  inbox: InboxResponse,
): Pull | null {
  const git = run.artifact?.git;
  if (!run.artifact || !git?.repo || !git.pullRequest) return null;
  const { number } = git.pullRequest;
  const { hash } = run.artifact;
  const artifact = known?.detail?.artifacts?.findLast((a) => a.hash === hash);
  const url = safeHref(git.pullRequest.url) ?? safeHref(artifact?.pullRequest?.url) ?? "";
  const ask = inbox.find((i) => i.run.id === run.id && "approval" in i);
  const open = known?.detail?.approvals?.findLast((a) => a.status === "open");
  const card = known?.detail?.evidence.find((c) => c.approving.some((a) => a.hash === hash));
  return {
    repo: git.repo,
    number,
    base: git.baseCommit ?? git.baseRef ?? "",
    head: git.commit,
    link: { number, url },
    title: run.workItem.title,
    author: run.requester?.displayName ?? run.requester?.id ?? "Unknown",
    branch: artifact?.git?.ref.replace(/^refs\/heads\//, "") ?? git.commit.slice(0, 10),
    runId: run.id,
    hash,
    status: statusOf(run, known?.detail ?? null),
    parent: null,
    checks: run.gates.total > 0 ? run.gates : (card?.gateSummary ?? null),
    quorum: run.approvals ?? null,
    size: card?.diffStat ?? null,
    evaluation: null,
    approvalId: open?.approvalId ?? (ask && "approval" in ask ? ask.approval.approvalId : null),
    steward: known?.steward ?? null,
  };
}

const keyOf = ({ repo, number, base, head }: PullKey): PullKey => ({ repo, number, base, head });

/**
 * What the forge's merge queue holds, as far as its answers to the factory tell. Null while it
 * holds nothing of ours: a factory can't say whether the forge has a queue at all.
 */
export function queueOf(runs: readonly RunSummary[], pulls: readonly Pull[]): Queue | null {
  const entries = runs.filter(inQueue).flatMap((run) => {
    const pull = pulls.find((p) => p.runId === run.id);
    return pull
      ? [
          {
            at: run.updatedAt,
            entry: {
              pull: keyOf(pull),
              testedOn: null,
              phase: "waiting" as const,
              reason: run.detail ?? "The forge's merge queue holds it.",
            },
          },
        ]
      : [];
  });
  if (entries.length === 0) return null;
  return {
    revision: entries.map((e) => e.entry.pull.head).join("|"),
    paused: false,
    entries: entries.sort((a, b) => a.at.localeCompare(b.at)).map((e) => e.entry),
  };
}

/** Conflicts the factory stopped on, and files that more than one open change touches. */
export function collisionsOf(
  runs: readonly RunSummary[],
  pulls: readonly Pull[],
  known: ReadonlyMap<string, Known>,
): Collision[] {
  const open = pulls.filter((p) => p.status === "open" || p.status === "queued");
  const filesOf = (p: Pull) =>
    known
      .get(p.runId ?? "")
      ?.detail?.evidence.find((c) => c.approving.some((a) => a.hash === p.hash))?.files ?? [];
  const out: Collision[] = [];
  for (const run of runs) {
    const blocked = run.status === "blocked" && run.blocked?.reason === "conflict" && run.blocked;
    const mine = pulls.find((p) => p.runId === run.id);
    if (!blocked || !mine) continue;
    const other = pulls.find((p) => p.runId === blocked.conflictsWith);
    const both = other ? [mine, other] : [mine];
    for (const path of blocked.paths?.length ? blocked.paths : ["Not reported"])
      out.push({
        id: `conflict:${run.id}:${path}`,
        path,
        pulls: both.map(keyOf),
        kind: "conflict",
        edits: both.map((p) => ({ head: p.head, lines: linesIn(filesOf(p), path), excerpt: null })),
        options: [],
      });
  }
  const touched = new Map<string, Pull[]>();
  for (const p of open)
    for (const f of filesOf(p)) {
      const key = `${p.repo}\n${f.path}`;
      touched.set(key, [...(touched.get(key) ?? []), p]);
    }
  for (const [key, group] of touched) {
    const path = key.slice(key.indexOf("\n") + 1);
    if (group.length < 2 || out.some((c) => c.path === path && c.pulls.length > 1)) continue;
    out.push({
      id: `shared:${key}`,
      path,
      pulls: group.map(keyOf),
      kind: "shared-file",
      edits: group.map((p) => ({ head: p.head, lines: linesIn(filesOf(p), path), excerpt: null })),
      options: [],
    });
  }
  return out;
}

const linesIn = (
  files: readonly { path: string; added: number; removed: number }[],
  path: string,
): number => {
  const f = files.find((x) => x.path === path);
  return f ? f.added + f.removed : 0;
};
