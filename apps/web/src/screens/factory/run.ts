/** What the run views show, worked out from one run's recorded facts. Pure. */
import type {
  ApprovalView,
  ArtifactView,
  GateRow,
  RunDetailResponse,
  RunSummary,
  SessionEvent,
} from "@agentrail/contracts";
import { isRepositoryRelativePath } from "@agentrail/contracts";
import type {
  ActorLane,
  Choice,
  DiffRow,
  Hunk,
  Mode,
  Reviewed,
  Revision,
  Step,
  Transfer,
} from "../../components/factory/index.tsx";
import { liveAttempts, stageKey, stageName } from "../../components/factory/ThreadWorkspace.tsx";
import type { BlobState } from "../../data/react.tsx";
import { parseUnifiedDiff } from "../../model/diff-annotations.ts";
import type { FileChange } from "../../model/types.ts";

export type Change = { artifact: ArtifactView; revision: Revision };

/** The run's own current change. A branch's change is a candidate and never the run's. */
export function changeOf(detail: RunDetailResponse): Change | null {
  const { run } = detail;
  const own = (detail.artifacts ?? []).filter((a) => a.git && a.stage.branch === undefined);
  const artifact =
    own.findLast((a) => a.hash === run.artifact?.hash) ?? own.findLast((a) => !a.supersededBy);
  if (artifact?.git)
    return {
      artifact,
      revision: {
        runId: run.id,
        hash: artifact.hash,
        baseSha: artifact.git.baseSha,
        headSha: artifact.git.headSha,
      },
    };
  // A run that only checks a pull request records it on the run, not as something it made
  const bound = run.artifact;
  const git = bound?.git;
  if (!bound || !git?.repo || !git.baseCommit) return null;
  return {
    artifact: {
      name: bound.name,
      type: bound.type,
      hash: bound.hash,
      stage: { id: run.currentStage ?? run.stages[0]?.id ?? "verify", attempt: 1 },
      createdAt: run.createdAt,
      git: {
        repo: git.repo,
        ref: git.commit,
        baseSha: git.baseCommit,
        headSha: git.commit,
      },
      ...(git.pullRequest?.url
        ? { pullRequest: { number: git.pullRequest.number, url: git.pullRequest.url } }
        : {}),
    },
    revision: {
      runId: run.id,
      hash: bound.hash,
      baseSha: git.baseCommit,
      headSha: git.commit,
    },
  };
}

export const planOf = (detail: RunDetailResponse): ArtifactView | null =>
  detail.artifacts?.findLast((a) => a.type === "text/spec" && a.stage.branch === undefined) ?? null;

/**
 * Where the newest attempt ran and with what, as recorded. Null while it isn't known: a microVM
 * can be on this machine or on another one, and the record doesn't say which.
 */
export function choiceOf(detail: RunDetailResponse, repo: string, hosted: boolean): Choice | null {
  const last = detail.events.findLast(
    (e) => e.type === "stage.started" && e.payload.kind === "agent",
  );
  if (last?.type !== "stage.started") return null;
  const { harness, model } = last.payload;
  const isolation = last.payload.isolation ?? detail.run.isolation;
  const mode: Mode | null =
    isolation === "direct"
      ? "direct-local"
      : !hosted && (isolation === "container" || isolation === "os_sandbox")
        ? "local-isolated"
        : null;
  if (!mode || !harness) return null;
  return {
    repo,
    mode,
    providerId: `${harness}|${model ?? ""}`,
    label: [harness, model].filter(Boolean).join(" · "),
    unavailable: null,
  };
}

/**
 * The run's stages as steps: planned from the estimate made before it started, laid end to end,
 * and timed from the recorded attempts. Times count from the run's start.
 */
export function stepsOf(detail: RunDetailResponse): Step[] {
  const { run, events, estimate } = detail;
  const zero = Date.parse(run.createdAt);
  const ends = new Map<string, number>();
  const starts: { key: string; id: string; at: number; kind: string; stage: Step["stage"] }[] = [];
  for (const e of events) {
    const at = Date.parse(e.occurredAt) - zero;
    if (e.type === "stage.completed") ends.set(stageKey(e.payload.stage), at);
    if (e.type === "stage.started" && e.payload.stage.branch === undefined)
      starts.push({
        key: stageKey(e.payload.stage),
        id: e.payload.stage.id,
        at,
        kind: e.payload.kind,
        stage: e.payload.stage,
      });
  }
  let from = 0;
  return run.stages.flatMap((s): Step[] => {
    const planned = estimate?.byStage.find((b) => b.stage === s.id)?.minutes;
    const plannedMs: Step["plannedMs"] =
      planned === undefined ? null : [from, from + planned * 60_000];
    if (plannedMs) from = plannedMs[1];
    const mine = starts.filter((x) => x.id === s.id);
    if (mine.length === 0)
      return [
        {
          id: s.id,
          label: s.id,
          stage: null,
          locked: s.state === "skipped" ? "Skipped" : null,
          plannedMs,
          intervals: [],
        },
      ];
    return mine.map((x, i) => ({
      id: i === 0 ? s.id : x.key,
      label: s.id,
      stage: x.stage,
      locked: s.state === "done" ? "Done" : "Started",
      plannedMs: i === 0 ? plannedMs : null,
      intervals: [
        {
          start: x.at,
          end: ends.get(x.key) ?? null,
          kind: x.kind === "approval" ? ("blocked" as const) : ("active" as const),
        },
      ],
    }));
  });
}

/** The agents of the run, each in its newest attempt, and the runs it started. */
export function lanesOf(detail: RunDetailResponse): ActorLane[] {
  const live = new Map(liveAttempts(detail).map((a) => [stageKey(a.stage), a.leaseId ?? null]));
  const newest = new Map<string, ActorLane>();
  const children: ActorLane[] = [];
  for (const e of detail.events) {
    if (e.type === "stage.started" && e.payload.kind === "agent") {
      const { stage } = e.payload;
      const id = `${stage.id}|${stage.branch ?? ""}`;
      newest.set(id, {
        id,
        label: stageName({ ...stage, attempt: 1 }),
        runId: detail.run.id,
        stage,
        leaseId: live.get(stageKey(stage)) ?? null,
        targetable: false,
      });
    }
    if (e.type === "spawn.planned")
      for (const c of e.payload.children)
        children.push({
          id: c.runId,
          label: c.title,
          runId: c.runId,
          stage: e.payload.stage,
          leaseId: null,
          targetable: false,
        });
  }
  return [...newest.values(), ...children];
}

/** What was handed to the runs this one started. Only recorded handoffs count, never an order. */
export function transfersOf(detail: RunDetailResponse): Transfer[] {
  return detail.events.flatMap((e) =>
    e.type === "spawn.planned"
      ? e.payload.children.flatMap((c) =>
          (c.inputs?.length ? c.inputs : [null]).map((input) => ({
            from: `${e.payload.stage.id}|${e.payload.stage.branch ?? ""}`,
            to: c.runId,
            at: e.occurredAt,
            input,
          })),
        )
      : [],
  );
}

const LINES = { add: "add", del: "del", ctx: "ctx", hunk: "hunk" } as const;

/**
 * Hunks out of a whole Git diff, numbered as the server numbers them: h1, h2 and so on through
 * all files in the diff's own order. A hunk the server can't take on its own says why.
 */
export function hunksOf(diff: string): Hunk[] {
  const out: Hunk[] = [];
  for (const file of diff.split(/(?<=\n)(?=diff --git )/)) {
    const at = file.search(/^@@ -\d/m);
    if (at < 0) continue;
    const head = file.slice(0, at);
    const name = (sign: string) => {
      const raw = new RegExp(`^${sign} (?:[ab]/)?([^\\t\\n]+)`, "m").exec(head)?.[1];
      return raw === undefined || raw === "/dev/null" ? null : raw;
    };
    const was = name("---");
    const path = name("\\+\\+\\+") ?? was;
    if (path === null) continue;
    const whole = /^(?:old mode|new mode|rename |copy )/m.test(head);
    for (const body of file.slice(at).split(/(?<=\n)(?=@@ -\d)/)) {
      out.push({
        id: `h${out.length + 1}`,
        path,
        previousPath: was !== null && was !== path ? was : null,
        accepted: true,
        included: true,
        locked: whole ? "A renamed file or a changed mode goes in as a whole." : null,
        rows: rowsOf(body),
      });
    }
  }
  return out;
}

function rowsOf(body: string): DiffRow[] {
  const lines = body.replace(/\n$/, "").split("\n");
  return parseUnifiedDiff(lines.filter((l) => !l.startsWith("\\ ")).join("\n")).map((l) => ({
    kind: LINES[l.kind],
    oldLine: l.oldLine ?? null,
    newLine: l.newLine ?? null,
    text: l.kind === "hunk" ? l.text : l.text.slice(1),
  }));
}

/** The same for the demo's excerpts, which come file by file and without Git's own header. */
export const hunksOfFiles = (files: readonly FileChange[]): Hunk[] =>
  hunksOf(
    files
      .flatMap((f) =>
        f.diff
          ? [
              `diff --git a/${f.path} b/${f.path}\n--- a/${f.path}\n+++ b/${f.path}\n${f.diff
                .slice(Math.max(0, f.diff.search(/^@@ -\d/m)))
                .replace(/\n?$/, "\n")}`,
            ]
          : [],
      )
      .join(""),
  );

/** Files the live agent changed, newest last. */
export const activityOf = (messages: readonly SessionEvent[]) =>
  messages.flatMap((m) =>
    m.event.type === "file.changed" && isRepositoryRelativePath(m.event.path)
      ? [
          {
            path: m.event.path,
            actor: stageName(m.stage),
            operation: "edit" as const,
            at: m.at,
          },
        ]
      : [],
  );

/** The secret scan that didn't run because its scanner isn't there, by the check's own words. */
export function missingScannerIn(rows: readonly GateRow[]): string | null {
  const row = rows.find(
    (r) =>
      r.kind === "builtin.secret_scan" &&
      r.result === "error" &&
      /gitleaks/i.test(`${r.summary} ${r.detail}`) &&
      /not (?:found|installed)|missing|could not (?:find|obtain)|ENOENT/i.test(
        `${r.summary} ${r.detail}`,
      ),
  );
  return row?.name ?? null;
}

/** What is on screen when a review opens. It stays this until the person loads it again. */
export const reviewedOf = (
  detail: RunDetailResponse,
  approval: ApprovalView,
): Omit<Reviewed, "viewed"> => ({
  runId: detail.run.id,
  approvalId: approval.approvalId,
  bindsTo: approval.bindsTo.map((b) => ({ ...b })),
  git: approval.bindsTo.flatMap((b) => {
    const git = detail.artifacts?.find((a) => a.name === b.name && a.hash === b.hash)?.git;
    return git ? [{ name: b.name, base: git.baseSha, head: git.headSha }] : [];
  }),
});

/** Newest first. */
export const byRecent = (runs: readonly RunSummary[]): RunSummary[] =>
  [...runs].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

type Read<T> = { data: T | undefined; error: string | null };
/**
 * The version whose lines are on screen, or null. A diff that is still loading, that failed or that
 * the server doesn't send was not read, whatever was clicked to get there.
 */
export const shownChange = (
  open: boolean,
  change: Change | null,
  hunks: Read<readonly Hunk[]>,
  selectedPath: string | null = null,
): string | null => {
  if (!open || !change || hunks.error !== null || !hunks.data) return null;
  const visible =
    selectedPath !== null ? hunks.data.filter((h) => h.path === selectedPath) : hunks.data;
  return visible.some((h) => h.rows.some((r) => r.kind === "add" || r.kind === "del"))
    ? change.revision.hash
    : null;
};

/** The same for a stored text. For a moment the text of the version before is still there. */
export const shownText = (
  open: boolean,
  hash: string | undefined,
  blob: BlobState,
): string | null =>
  open && blob.status === "ready" && blob.blob.hash === hash && blob.blob.text.trim() !== ""
    ? hash
    : null;

/** Where an artifact can be read. */
export const placeOf = (artifact: ArtifactView | undefined): "plan" | "diff" | "text" =>
  artifact?.type === "text/spec"
    ? "plan"
    : !artifact || artifact.git || artifact.type === "text/diff"
      ? "diff"
      : "text";
