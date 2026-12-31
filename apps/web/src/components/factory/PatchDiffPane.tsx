// SPDX-License-Identifier: Apache-2.0
/**
 * The change itself: which hunks belong to it, what people say about its lines, and where in the
 * repository it lies.
 *
 * The browser never makes a version. A choice of hunks goes to the server with the exact version
 * it was made on, and the server answers with the new one. From the moment a choice is sent until
 * the view shows what came of it, everything that was decided on the old version is locked, here
 * and in every other view of the run.
 */
import {
  type ApiError,
  type ArtifactView,
  type DiffLineComment,
  type EvidenceCard,
  type GateFinding,
  type PatchSelectionRequest,
  type PatchSelectionResult,
  parseDiffLineComments,
  parsePatchSelectionRequest,
  type RunId,
  type Sha256,
} from "@agentrail/contracts";
import {
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { clock, plural } from "../../lib/format.ts";
import { guidanceProblem } from "../../model/session.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { ChangeSummary } from "../ui/change-summary.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Select } from "../ui/select.tsx";
import { Loading, Skeleton } from "../ui/skeleton.tsx";
import { TextArea } from "../ui/text-area.tsx";
import { TextField } from "../ui/text-field.tsx";
import { ToggleGroup } from "../ui/toggle-group.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { type TreeNode, TreeView } from "../ui/tree-view.tsx";
import type { Revision, ViewState } from "./FactoryShell.tsx";
import {
  holdReason,
  Icon,
  keyOf,
  LoadError,
  OutcomeNote,
  ShellGuardContext,
  Status,
  shortHash,
  useHandoff,
  useKept,
  useMedia,
  useTabLink,
} from "./ThreadWorkspace.tsx";

/** `text` is the line without its sign. */
export type DiffRow = {
  kind: "add" | "del" | "ctx" | "hunk" | "meta";
  oldLine: number | null;
  newLine: number | null;
  text: string;
};
export type Hunk = {
  id: string;
  path: string;
  previousPath: string | null;
  accepted: boolean;
  included: boolean;
  rows: readonly DiffRow[];
  /** Why it can't be chosen on its own, or null */
  locked: string | null;
};
export type PatchSelection = PatchSelectionRequest;
export type PatchResult = PatchSelectionResult;
export type SelectPatch = (request: PatchSelection) => Promise<PatchResult>;
export interface Props {
  state: ViewState;
  revision: Revision;
  artifact: ArtifactView;
  evidence: EvidenceCard | null;
  hunks: readonly Hunk[];
  path: string | null;
  /** The unsent batch. Each comment names the version it was written on. */
  comments: readonly DiffLineComment[];
  /** Null: nobody has analyzed the tests */
  testWarnings: readonly GateFinding[] | null;
  /** Null: only the changed files are known */
  mapFiles: readonly { path: string; lines: number }[] | null;
  activity: readonly { path: string; actor: string; operation: "read" | "edit"; at: string }[];
  onPath: (path: string) => void;
  onSelectPatch?: SelectPatch;
  onComments: (hash: Sha256, drafts: DiffLineComment[]) => void;
  onGuide?: (reviewed: Revision, message: string, comments: DiffLineComment[]) => void;
  onReload: () => void;
}

/* ------------------------------------------------------------------ one version, everywhere */

export const sameRevision = (a: Revision, b: Revision): boolean =>
  a.runId === b.runId && a.hash === b.hash && a.baseSha === b.baseSha && a.headSha === b.headSha;

/** Why the patch on screen isn't the version under review, with the newer one when it is known. */
export function versionProblem(
  revision: Revision,
  artifact: ArtifactView,
): { text: string; now: Sha256 | null } | null {
  if (artifact.supersededBy)
    return { text: "A newer version replaced this one.", now: artifact.supersededBy };
  if (artifact.hash !== revision.hash)
    return { text: "The patch here isn't the version under review.", now: null };
  if (
    artifact.git &&
    (artifact.git.baseSha !== revision.baseSha || artifact.git.headSha !== revision.headSha)
  )
    return { text: "The branch or its base moved after this was opened.", now: null };
  return null;
}

export type Flags = Pick<Hunk, "id" | "accepted" | "included">;

const requestOf = (reviewed: Revision, hunks: readonly Flags[]): PatchSelection => ({
  reviewed: {
    runId: reviewed.runId,
    hash: reviewed.hash,
    baseSha: reviewed.baseSha,
    headSha: reviewed.headSha,
  },
  acceptedIds: hunks.filter((h) => h.accepted).map((h) => h.id),
  includedIds: hunks.filter((h) => h.accepted && h.included).map((h) => h.id),
});

/**
 * The whole selection after some hunks were set, in the order of the patch, or null when that
 * changes nothing. A locked hunk stays as it is.
 */
function withFlags(
  reviewed: Revision,
  hunks: readonly Hunk[],
  wanted: (h: Hunk) => Omit<Flags, "id"> | undefined,
): PatchSelection | null {
  let changed = false;
  const next = hunks.map((h) => {
    const to = h.locked === null ? wanted(h) : undefined;
    if (!to || (to.accepted === h.accepted && to.included === h.included)) return h;
    changed = true;
    return { ...h, ...to };
  });
  return changed ? requestOf(reviewed, next) : null;
}

/** Accept and reject decide about a hunk. Stage and unstage only say whether it is in the commit. */
export type HunkAction = "accept" | "reject" | "stage" | "unstage";

export function selectHunks(
  reviewed: Revision,
  hunks: readonly Hunk[],
  ids: readonly string[],
  action: HunkAction,
): PatchSelection | null {
  const mine = new Set(ids);
  return withFlags(reviewed, hunks, (h) => {
    if (!mine.has(h.id)) return undefined;
    if (action === "accept") return { accepted: true, included: true };
    if (action === "reject") return { accepted: false, included: false };
    return { accepted: h.accepted, included: h.accepted && action === "stage" };
  });
}

/** Takes the last choice back as a new choice, if the hunks it was about are still there. */
export function undoSelection(
  reviewed: Revision,
  hunks: readonly Hunk[],
  before: readonly Flags[],
): PatchSelection | null {
  const was = new Map(before.map((f) => [f.id, f]));
  if (hunks.filter((h) => was.has(h.id)).length !== was.size) return null;
  return withFlags(reviewed, hunks, (h) => was.get(h.id));
}

/** `asked`: the person asked for a refresh. `loading`: it is under way. */
type Reload = "no" | "asked" | "loading";
export type PatchPhase =
  | { at: "idle" }
  | { at: "saving"; from: Revision }
  | { at: "saved"; from: Revision; to: Revision; sent: PatchSelection; reload: Reload }
  | { at: "conflict" | "unknown"; from: Revision; text: string; reload: Reload }
  | { at: "refused"; from: Revision; text: string };
const IDLE: PatchPhase = { at: "idle" };

/** What the server's answer means for the version that was reviewed. */
export function answerPhase(sent: PatchSelection, result: PatchResult): PatchPhase {
  const from = sent.reviewed;
  if (result.ok) return { at: "saved", from, to: result.revision, sent, reload: "asked" };
  // The HTTP client adds the status to a refusal
  const { error, code, status } = result as ApiError & { status?: number };
  if (code === "stale_binding" || (status === 409 && code === undefined))
    return { at: "conflict", from, text: error, reload: "no" };
  if (code !== undefined || (status !== undefined && status >= 400 && status < 500))
    return { at: "refused", from, text: error };
  return { at: "unknown", from, text: error, reload: "no" };
}

/**
 * Whether what is on screen already shows the outcome. A new version is over once another version
 * is shown. A choice that made no new version, a conflict and an unknown outcome are over once a
 * refresh that was asked for has finished.
 */
export function settlePatch(
  now: PatchPhase,
  view: { revision: Revision; hunks: readonly Flags[]; state: ViewState },
): PatchPhase {
  if (now.at === "idle" || now.at === "saving") return now;
  const { revision, hunks, state } = view;
  const fresh = !state.loading && state.error === null && !state.stale;
  if (!sameRevision(revision, now.from)) return fresh ? IDLE : now;
  if (now.at === "refused") return now;
  if (now.at === "saved") {
    const made = !sameRevision(now.to, now.from);
    const shown = requestOf(now.from, hunks);
    const same =
      shown.acceptedIds.join("\0") === now.sent.acceptedIds.join("\0") &&
      shown.includedIds.join("\0") === now.sent.includedIds.join("\0");
    if (made) return now;
    if (same && fresh) return IDLE;
  }
  if (now.reload === "asked" && state.loading) return { ...now, reload: "loading" };
  if (now.reload === "loading" && !state.loading) return fresh ? IDLE : { ...now, reload: "no" };
  return now;
}

export type PatchLock = { text: string; from: Sha256; to: Sha256 | null };

/** Why nothing decided on the old version counts right now, in every view of the run. */
export function patchLock(phase: PatchPhase): PatchLock | null {
  switch (phase.at) {
    case "idle":
    case "refused":
      return null;
    case "saving":
      return {
        text: "Saving the selection. Approvals and check results are on hold until the server answers.",
        from: phase.from.hash,
        to: null,
      };
    case "saved":
      return {
        text: sameRevision(phase.from, phase.to)
          ? "The selection was saved. Waiting for the current state."
          : "The selection made a new version. Approvals and check results of the old one no longer count.",
        from: phase.from.hash,
        to: phase.to.hash,
      };
    case "conflict":
      return {
        text: "This changed after you opened it, so the selection wasn't saved. Earlier approvals are locked until you load the current version.",
        from: phase.from.hash,
        to: null,
      };
    case "unknown":
      return {
        text: `${phase.text}. The selection may have been saved all the same, so approvals are locked until you reload.`,
        from: phase.from.hash,
        to: null,
      };
  }
}

const phaseKey = (run: RunId) => keyOf("patch", run);

/** The run's lock, for a view that changes no hunks itself. */
export const usePatchLock = (run: RunId): PatchLock | null =>
  patchLock(useKept(phaseKey(run), IDLE)[0]);

/** One choice of hunks at a time per run, shared by every view of it. */
export function usePatch({
  state,
  revision,
  hunks,
  onSelectPatch,
  onReload,
}: Pick<Props, "state" | "revision" | "hunks" | "onSelectPatch" | "onReload">) {
  const [phase, set] = useKept<PatchPhase>(phaseKey(revision.runId), IDLE);
  const [undo, setUndo] = useKept<readonly Flags[] | null>(keyOf("undo", revision.runId), null);
  useEffect(() => set((now) => settlePatch(now, { revision, hunks, state })));
  const lock = patchLock(phase);
  const submit = async (request: PatchSelection | null, before: readonly Hunk[] | null) => {
    if (!request || !onSelectPatch) return;
    // The server refuses anything else, so it isn't worth locking the run for
    if (!parsePatchSelectionRequest(request)) {
      set((now) =>
        patchLock(now)
          ? now
          : { at: "refused", from: revision, text: "This selection isn't valid. Reload the diff." },
      );
      return;
    }
    let taken = false;
    set((now) => {
      taken = patchLock(now) === null;
      return taken ? { at: "saving", from: request.reviewed } : now;
    });
    if (!taken) return;
    let next: PatchPhase;
    try {
      next = answerPhase(request, await onSelectPatch(request));
    } catch {
      next = {
        at: "unknown",
        from: request.reviewed,
        text: "The connection dropped before the factory answered",
        reload: "no",
      };
    }
    set(() => next);
    if (next.at !== "saved") return;
    setUndo(
      () => before?.map(({ id, accepted, included }) => ({ id, accepted, included })) ?? null,
    );
    onReload();
  };
  const reload = () => {
    set((now) => ("reload" in now ? { ...now, reload: "asked" } : now));
    onReload();
  };
  return {
    phase,
    lock,
    /** What was refused, while nothing is locked */
    refused: phase.at === "refused" ? phase.text : null,
    busy: phase.at === "saving",
    choose: (ids: readonly string[], action: HunkAction) =>
      submit(
        selectHunks(revision, hunks, ids, action),
        hunks.filter((h) => ids.includes(h.id)),
      ),
    /** Hunks to include out of a file, the rest of it left out */
    include: (ids: readonly string[], within: readonly string[]) => {
      const inside = new Set(within);
      const on = new Set(ids);
      return submit(
        withFlags(revision, hunks, (h) =>
          inside.has(h.id)
            ? { accepted: h.accepted, included: h.accepted && on.has(h.id) }
            : undefined,
        ),
        hunks.filter((h) => inside.has(h.id)),
      );
    },
    undo: undo && undoSelection(revision, hunks, undo) ? undo : null,
    takeBack: () => undo && submit(undoSelection(revision, hunks, undo), null),
    reload,
  };
}

/** A hash in full. It is never shortened where a person decides on it. */
export function HashLine({
  label,
  hash,
  struck = false,
}: {
  label: string;
  hash: string;
  struck?: boolean;
}) {
  const [copied, setCopied] = useState<"no" | "yes" | "failed">("no");
  return (
    <span className="sf-fv__hash">
      <span className="sf-muted">{label}</span>{" "}
      <code className={struck ? "sf-struck" : undefined}>{hash}</code>
      <IconButton
        size="sm"
        label={`Copy ${label.toLowerCase()}`}
        icon={<Icon name={copied === "yes" ? "check" : "note"} size={12} />}
        onClick={() => {
          const copy = navigator.clipboard?.writeText(hash) ?? Promise.reject(new Error("none"));
          copy.then(
            () => setCopied("yes"),
            () => setCopied("failed"),
          );
        }}
      />
      <span role="status" className={copied === "failed" ? "sf-muted" : "sf-sr"}>
        {copied === "yes" ? "Copied" : copied === "failed" ? "Couldn't copy" : ""}
      </span>
    </span>
  );
}

/** Two versions side by side, and the one way on. */
export function VersionLock({
  text,
  from,
  to,
  label = "Reload",
  onReload,
}: {
  text: string;
  from: Sha256;
  to: Sha256 | null;
  label?: string;
  onReload: () => void;
}) {
  return (
    <div className="sf-fx-note sf-s sf-fv__lock" data-s="stale" role="status">
      <Icon name="lock" />
      <div>
        <p>{text}</p>
        <HashLine label="Previous version" hash={from} struck />
        {to && to !== from ? (
          <HashLine label="Current version" hash={to} />
        ) : (
          <span className="sf-muted">The current version isn't loaded yet.</span>
        )}
      </div>
      <Button size="sm" variant="secondary" onClick={onReload}>
        {label}
      </Button>
    </div>
  );
}

/* ------------------------------------------------------------------ files */

export type FileGroup = {
  path: string;
  previousPath: string | null;
  hunks: readonly Hunk[];
  added: number;
  removed: number;
  protected: boolean;
  comments: number;
};

export const lineTotals = (hunks: readonly Hunk[]): { added: number; removed: number } => {
  let added = 0;
  let removed = 0;
  for (const h of hunks)
    for (const r of h.rows) {
      if (r.kind === "add") added += 1;
      else if (r.kind === "del") removed += 1;
    }
  return { added, removed };
};

const oldPath = (h: Pick<Hunk, "path" | "previousPath">): string => h.previousPath ?? h.path;
const isAbout = (c: DiffLineComment, h: Pick<Hunk, "path" | "previousPath">): boolean =>
  c.path === (c.side === "old" ? oldPath(h) : h.path);

/** Every changed file once, in the order of the patch. A file without readable hunks counts too. */
export function filesOf(
  hunks: readonly Hunk[],
  listed: EvidenceCard["files"],
  comments: readonly DiffLineComment[],
): FileGroup[] {
  const groups = new Map<string, Hunk[]>();
  for (const h of hunks) {
    const group = groups.get(h.path);
    if (group) group.push(h);
    else groups.set(h.path, [h]);
  }
  const known = new Map(listed?.map((f) => [f.path, f]));
  for (const path of known.keys()) if (!groups.has(path)) groups.set(path, []);
  return [...groups].map(([path, mine]) => {
    const file = known.get(path);
    const totals =
      mine.length > 0 ? lineTotals(mine) : { added: file?.added ?? 0, removed: file?.removed ?? 0 };
    const previousPath = mine[0]?.previousPath ?? null;
    return {
      path,
      previousPath,
      hunks: mine,
      ...totals,
      protected: file?.protected === true,
      comments: comments.filter((c) => isAbout(c, { path, previousPath })).length,
    };
  });
}

const TEST_FILE = /(^|\/)(tests?|__tests__|specs?)\/|[._-](test|spec)\.[^/]+$|(^|\/)test_[^/]+$/i;

/** The directories of some paths, folders first, each file by its whole path. */
export function treeOf(files: readonly { path: string; meta: string }[]): TreeNode[] {
  type Dir = { dirs: Map<string, Dir>; files: TreeNode[] };
  const root: Dir = { dirs: new Map(), files: [] };
  for (const f of files) {
    const parts = f.path.split("/");
    const name = parts.pop() ?? f.path;
    let at = root;
    for (const part of parts) {
      const next = at.dirs.get(part) ?? { dirs: new Map(), files: [] };
      at.dirs.set(part, next);
      at = next;
    }
    at.files.push({ id: `file:${f.path}`, label: name, meta: f.meta });
  }
  const nodes = (dir: Dir, prefix: string): TreeNode[] => [
    ...[...dir.dirs]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, d]) => ({
        id: `dir:${prefix}${name}`,
        label: name,
        children: nodes(d, `${prefix}${name}/`),
      })),
    ...dir.files.sort((a, b) => a.label.localeCompare(b.label)),
  ];
  return nodes(root, "");
}

export type Tile = { path: string; x: number; y: number; w: number; h: number };

/** Tiles of a 100 by 100 square, each as large as its file's share of the lines. */
export function tilesOf(files: readonly { path: string; lines: number }[]): Tile[] {
  const sized = files.filter((f) => f.lines > 0).sort((a, b) => b.lines - a.lines);
  const tiles: Tile[] = [];
  const todo = [{ from: 0, to: sized.length, x: 0, y: 0, w: 100, h: 100 }];
  // How many lines come before each file
  const before = [0];
  for (const f of sized) before.push((before[before.length - 1] ?? 0) + f.lines);
  const sum = (from: number, to: number) => (before[to] ?? 0) - (before[from] ?? 0);
  for (let box = todo.pop(); box; box = todo.pop()) {
    const { from, to, x, y, w, h } = box;
    const only = sized[from];
    if (from >= to || !only) continue;
    if (to - from === 1) {
      tiles.push({ path: only.path, x, y, w, h });
      continue;
    }
    const total = sum(from, to);
    let cut = from + 1;
    while (cut < to - 1 && sum(from, cut) < total / 2) cut += 1;
    const share = sum(from, cut) / total;
    if (w >= h)
      todo.push(
        { from: cut, to, x: x + w * share, y, w: w * (1 - share), h },
        { from, to: cut, x, y, w: w * share, h },
      );
    else
      todo.push(
        { from: cut, to, x, y: y + h * share, w, h: h * (1 - share) },
        { from, to: cut, x, y, w, h: h * share },
      );
  }
  return tiles;
}

/* ------------------------------------------------------------------ comments */

export type Side = DiffLineComment["side"];
export type Anchor = Pick<DiffLineComment, "path" | "side" | "line">;

const lineOn = (row: DiffRow, side: Side): number | null => {
  if (row.kind === "hunk" || row.kind === "meta") return null;
  if (side === "old") return row.kind === "add" ? null : row.oldLine;
  return row.kind === "del" ? null : row.newLine;
};

/** Where a comment on a row belongs, or null where there is no line on that side. */
export function anchorOf(hunk: Hunk, row: DiffRow, side: Side): Anchor | null {
  const line = lineOn(row, side);
  if (line === null) return null;
  return { path: side === "old" ? oldPath(hunk) : hunk.path, side, line };
}

/** The hunk that holds every line a comment is about. */
const holderOf = (c: DiffLineComment, hunks: readonly Hunk[]): Hunk | undefined =>
  hunks.find((h) => {
    if (!isAbout(c, h)) return false;
    const lines = new Set(h.rows.map((r) => lineOn(r, c.side)));
    for (let at = c.line; at <= (c.endLine ?? c.line); at += 1) if (!lines.has(at)) return false;
    return true;
  });

/** Why a comment can't be saved, or null. */
export function commentProblem(c: DiffLineComment, hunks: readonly Hunk[]): string | null {
  if (c.body.trim() === "") return "Write the comment first.";
  if (c.body.length > 4000) return "Keep a comment under 4,000 characters.";
  if (c.endLine !== undefined && !(c.endLine >= c.line))
    return "The last line can't come before the first.";
  if (!parseDiffLineComments([c])) return "This line can't be commented on.";
  if (!holderOf(c, hunks)) return "Those lines aren't all in this hunk.";
  return null;
}

/** The comments written on exactly this version, and the others, which stay as they were. */
export function splitComments(
  comments: readonly DiffLineComment[],
  hash: Sha256,
  hunks: readonly Hunk[],
): { here: DiffLineComment[]; elsewhere: DiffLineComment[] } {
  const here: DiffLineComment[] = [];
  const elsewhere: DiffLineComment[] = [];
  for (const c of comments)
    (c.artifactHash === hash && holderOf(c, hunks) ? here : elsewhere).push(c);
  return { here, elsewhere };
}

const sameComment = (a: DiffLineComment, b: DiffLineComment): boolean =>
  a.path === b.path &&
  a.side === b.side &&
  a.line === b.line &&
  a.endLine === b.endLine &&
  a.body === b.body &&
  a.artifactHash === b.artifactHash;

/** The batch without the comments that were sent. One that was edited since stays. */
export const withoutSent = (
  comments: readonly DiffLineComment[],
  sent: readonly DiffLineComment[],
): DiffLineComment[] => comments.filter((c) => !sent.some((s) => sameComment(s, c)));

const sideName = { old: "old", new: "new" } as const;
const whereText = (c: Anchor & { endLine?: number }): string =>
  `${c.path}, ${sideName[c.side]} line ${c.line}${
    c.endLine !== undefined && c.endLine !== c.line ? ` to ${c.endLine}` : ""
  }`;

/** The comment being written. `slot` is the row it was opened on, in either layout. */
type Editing = {
  slot: string;
  replaces: DiffLineComment | null;
  /** The side is a choice only on an unchanged line, which has two */
  sides: { old: number; new: number } | null;
  hunk: string;
  draft: DiffLineComment;
};

function CommentEditor({
  editing,
  hunks,
  full,
  onChange,
  onSave,
  onCancel,
}: {
  editing: Editing;
  hunks: readonly Hunk[];
  full: boolean;
  onChange: (draft: DiffLineComment) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const { draft, sides, replaces } = editing;
  const [tried, setTried] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);
  const problem = full
    ? "A batch holds at most 100 comments. Send these first."
    : commentProblem(draft, hunks);
  const hunk = hunks.find((h) => h.id === editing.hunk);
  const save = () => {
    setTried(true);
    if (!problem) onSave();
  };
  const move = (side: Side | null) => {
    if (!side || !sides || !hunk) return;
    const { endLine: _, ...rest } = draft;
    onChange({
      ...rest,
      side,
      line: sides[side],
      path: side === "old" ? oldPath(hunk) : hunk.path,
    });
  };
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape closes the form from any of its fields
    <div
      className="sf-pd__editor"
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
        e.stopPropagation();
        onCancel();
      }}
    >
      <TextArea
        ref={field}
        label={`Comment on ${whereText(draft)}`}
        minRows={2}
        maxLength={4000}
        value={draft.body}
        error={tried && problem ? problem : undefined}
        onChange={(e) => onChange({ ...draft, body: e.target.value })}
        onSubmitShortcut={save}
      />
      <div className="sf-fx-row">
        {sides && (
          <ToggleGroup<Side>
            type="single"
            size="sm"
            aria-label="Which side the comment is about"
            items={[
              { value: "old", label: `Old line ${sides.old}` },
              { value: "new", label: `New line ${sides.new}` },
            ]}
            value={draft.side}
            onChange={move}
          />
        )}
        <TextField
          size="sm"
          className="sf-pd__through"
          label="Through line"
          type="number"
          inputMode="numeric"
          min={draft.line}
          value={draft.endLine ?? draft.line}
          onChange={(e) => {
            const { endLine: _, ...rest } = draft;
            const to = e.target.valueAsNumber;
            onChange(Number.isNaN(to) || to === draft.line ? rest : { ...rest, endLine: to });
          }}
        />
        <Button size="sm" aria-keyshortcuts="Meta+Enter Control+Enter" onClick={save}>
          {replaces ? "Save changes" : "Save draft"}
        </Button>
        <Button size="sm" variant="ghost" aria-keyshortcuts="Escape" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function CommentNote({
  comment,
  tag,
  children,
}: {
  comment: DiffLineComment;
  tag: string;
  children?: ReactNode;
}) {
  return (
    <article className="sf-pd__comment" aria-label={`Comment on ${whereText(comment)}`}>
      <p className="sf-tw__text">{comment.body}</p>
      <footer className="sf-fx-row sf-muted">
        <span>{tag}</span>
        {children}
      </footer>
    </article>
  );
}

/* ------------------------------------------------------------------ hunks */

/** Removed and added lines beside each other, in the order they come. Null is an empty half. */
export type Pair = { left: DiffRow | null; right: DiffRow | null } | { whole: DiffRow };
export function pairRows(rows: readonly DiffRow[]): Pair[] {
  const pairs: Pair[] = [];
  let dels: DiffRow[] = [];
  let adds: DiffRow[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i += 1)
      pairs.push({ left: dels[i] ?? null, right: adds[i] ?? null });
    dels = [];
    adds = [];
  };
  for (const row of rows) {
    if (row.kind === "del") {
      if (adds.length > 0) flush();
      dels.push(row);
    } else if (row.kind === "add") adds.push(row);
    else {
      flush();
      pairs.push(row.kind === "ctx" ? { left: row, right: row } : { whole: row });
    }
  }
  flush();
  return pairs;
}

const SIGN: Record<DiffRow["kind"], string> = { add: "+", del: "−", ctx: " ", hunk: "", meta: "" };
const KIND_NAME = { add: "added", del: "removed", ctx: "unchanged" } as const;

export function rangeText(rows: readonly DiffRow[]): string {
  const span = (side: Side) => {
    let first: number | undefined;
    let last: number | undefined;
    for (const r of rows) {
      const line = lineOn(r, side);
      if (line === null) continue;
      first ??= line;
      last = line;
    }
    return first === undefined ? "none" : first === last ? `${first}` : `${first}–${last}`;
  };
  return `Old lines ${span("old")}, new lines ${span("new")}`;
}

type LineProps = {
  id: string;
  hunk: Hunk;
  row: DiffRow;
  /** One half of a split row, or both numbers of a unified one */
  half: Side | null;
  canComment: boolean;
  onComment: (hunk: Hunk, row: DiffRow) => void;
};

function Line({ id, hunk, row, half, canComment, onComment }: LineProps) {
  const { kind } = row;
  const line = kind === "del" ? row.oldLine : (row.newLine ?? row.oldLine);
  const named = kind === "hunk" || kind === "meta" ? null : KIND_NAME[kind];
  return (
    <div className="sf-pd__line" data-kind={kind === "ctx" ? undefined : kind} data-half={half}>
      <span className="sf-pd__act">
        {/* An unchanged line stands in both halves, and takes its comments in the new one */}
        {named && line !== null && !(kind === "ctx" && half === "old") && (
          <button
            id={id}
            type="button"
            className="sf-pd__add"
            aria-label={`Comment on ${named} line ${line}`}
            disabled={!canComment}
            onClick={() => onComment(hunk, row)}
          >
            <Icon name="plus" size={12} />
          </button>
        )}
      </span>
      <span className="sf-pd__nums">
        {half !== "new" && <span data-side="old">{row.oldLine}</span>}
        {half !== "old" && <span data-side="new">{row.newLine}</span>}
      </span>
      <span className="sf-pd__sign">{SIGN[kind]}</span>
      <code>{row.text}</code>
    </div>
  );
}

type HunkState = { word: string; tone: "pass" | "neutral" | "waiting" };
export const hunkState = (h: Hunk): HunkState =>
  h.included && h.accepted
    ? { word: "Included", tone: "pass" }
    : h.accepted
      ? { word: "Accepted, not staged", tone: "waiting" }
      : { word: "Excluded", tone: "neutral" };

/* ------------------------------------------------------------------ the map */

function RepoMap({
  id,
  files,
  whole,
  edited,
  path,
  activity,
  onPath,
}: {
  id: string;
  files: readonly { path: string; lines: number }[];
  /** Whether these are all files of the repository, or only the changed ones */
  whole: boolean;
  edited: ReadonlySet<string>;
  path: string | null;
  activity: Props["activity"];
  onPath: (path: string) => void;
}) {
  const [at, setAt] = useState(0);
  const tree = useMemo(
    () =>
      treeOf(
        files.map((f) => ({
          path: f.path,
          meta: `${plural(f.lines, "line")}${edited.has(f.path) && whole ? " · edited" : ""}`,
        })),
      ),
    [files, edited, whole],
  );
  const tiles = useMemo(() => tilesOf(files), [files]);
  const steps = useMemo(
    () => [...activity].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)),
    [activity],
  );
  const step = steps[Math.min(at, steps.length - 1)];
  const open = useMemo(() => {
    const parts = (path ?? "").split("/").slice(0, -1);
    return parts.map((_, i) => `dir:${parts.slice(0, i + 1).join("/")}`);
  }, [path]);
  const title = whole ? "Repository map" : "Changed files";
  return (
    <section id={id} className="sf-pd__map" aria-label={title}>
      <h3>{title}</h3>
      <p className="sf-muted">
        {whole
          ? "Tiles are as large as a file's lines of source."
          : "Tiles are as large as a file's added and removed lines. The rest of the repository isn't shown."}
      </p>
      {/* The tree under it offers the same files to the keyboard */}
      <div className="sf-pd__tiles">
        {tiles.map((t) => (
          <button
            key={t.path}
            type="button"
            tabIndex={-1}
            aria-label={`Open ${t.path}`}
            title={t.path}
            aria-current={t.path === path || undefined}
            data-edited={edited.has(t.path) || undefined}
            data-marked={t.path === step?.path || undefined}
            style={{ left: `${t.x}%`, top: `${t.y}%`, width: `${t.w}%`, height: `${t.h}%` }}
            onClick={() => onPath(t.path)}
          >
            {t.path.split("/").pop()}
            {whole && edited.has(t.path) && " (edited)"}
          </button>
        ))}
      </div>
      <TreeView
        key={open.join("|")}
        aria-label={title}
        items={tree}
        defaultExpanded={open}
        selected={path === null ? null : `file:${path}`}
        onSelect={(node) => node.startsWith("file:") && onPath(node.slice("file:".length))}
      />
      {step && (
        <div className="sf-pd__activity">
          <h4>Recorded activity</h4>
          <p role="status">
            {Math.min(at, steps.length - 1) + 1} of {steps.length}: {step.actor}{" "}
            {step.operation === "edit" ? "edited" : "read"}{" "}
            <button type="button" className="sf-link" onClick={() => onPath(step.path)}>
              {step.path}
            </button>{" "}
            at {clock(Date.parse(step.at))}
          </p>
          <div className="sf-fx-row">
            <Button size="sm" variant="secondary" disabled={at === 0} onClick={() => setAt(at - 1)}>
              Previous
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={at >= steps.length - 1}
              onClick={() => setAt(at + 1)}
            >
              Next
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ the pane */

const NO_COMMENTS: readonly DiffLineComment[] = [];
const NO_MESSAGE = { text: "" };
type Outgoing = { message: { text: string }; hash: Sha256; comments: readonly DiffLineComment[] };

function emptyText(files: readonly FileGroup[], hunks: readonly Hunk[]) {
  if (files.length === 0)
    return { title: "Nothing changed", text: "This version is the same as its base." };
  if (hunks.length === 0)
    return {
      title: "The diff isn't available",
      text: "The files are known, but not their content. They may be binary, or the content was removed.",
    };
  return null;
}

export function PatchDiffPane(props: Props) {
  const { state, revision, artifact, hunks, comments, testWarnings, onReload } = props;
  // Files and approvals of another run or version say nothing about this one
  const evidence =
    props.evidence?.runId === revision.runId &&
    props.evidence.approving.some((a) => a.hash === revision.hash)
      ? props.evidence
      : null;
  const id = useId();
  const guard = useContext(ShellGuardContext);
  const toGates = useTabLink("gates");
  const narrow = useMedia("(max-width: 900px)");
  const phone = useMedia("(max-width: 640px)");
  const [split, setSplit] = useKept(keyOf("split"), false);
  const [map, setMap] = useState(false);
  const [find, setFind] = useState("");
  const patch = usePatch(props);
  const { runId, hash } = revision;
  const [editing, edit] = useKept<Editing | null>(keyOf("comment", runId, hash), null);
  const [message, setMessage] = useKept(keyOf("guide", runId), NO_MESSAGE);
  const [sent, setSent] = useKept(keyOf("sent", runId), NO_COMMENTS);
  const batch = useRef(comments);
  useLayoutEffect(() => {
    batch.current = comments;
  });
  const guide = useHandoff(state, runId, keyOf("guide", runId), (draft) => {
    const out = draft as Outgoing;
    setMessage((now) => (now === out.message ? NO_MESSAGE : now));
    if (out.comments.length === 0) return;
    setSent((now) => [...now, ...out.comments]);
    props.onComments(out.hash, withoutSent(batch.current, out.comments));
  });

  const evidenceFiles = evidence?.files;
  const { here, elsewhere } = useMemo(
    () => splitComments(comments, hash, hunks),
    [comments, hash, hunks],
  );
  const files = useMemo(() => filesOf(hunks, evidenceFiles, here), [hunks, evidenceFiles, here]);
  const path = props.path ?? files[0]?.path ?? null;
  const file = files.find((f) => f.path === path);
  const edited = useMemo(() => new Set(files.map((f) => f.path)), [files]);
  const rowIndex = useMemo(
    () => new Map(hunks.flatMap((h) => h.rows.map((r, i) => [r, i] as const))),
    [hunks],
  );
  const mapped = useMemo(
    () =>
      props.mapFiles ??
      files.map((f) => ({ path: f.path, lines: Math.max(1, f.added + f.removed) })),
    [props.mapFiles, files],
  );

  const version = versionProblem(revision, artifact);
  const hold =
    patch.lock?.text ??
    version?.text ??
    holdReason(guard, state, guide.refused) ??
    (state.pending ? "Waiting for the last request to finish." : undefined);
  const totals = lineTotals(hunks);
  const included = hunks.filter((h) => h.accepted && h.included).length;
  const decided =
    evidence?.approvals?.filter((a) => a.decision === "approve" && a.hash === hash && !a.stale) ??
    [];
  const empty = emptyText(files, hunks);
  const readable = hunks.some((h) => h.rows.some((r) => r.kind === "add" || r.kind === "del"));
  const testsTouched = files.some((f) => TEST_FILE.test(f.path));

  // Each file keeps its place in each version while the pane is open
  const scroller = useRef<HTMLElement>(null);
  const places = useRef(new Map<string, { top: number; left: number }>());
  const place = `${hash} ${path}`;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const at = places.current.get(place);
    el.scrollTo(at?.left ?? 0, at?.top ?? 0);
    const keep = () => places.current.set(place, { top: el.scrollTop, left: el.scrollLeft });
    el.addEventListener("scroll", keep, { passive: true });
    return () => el.removeEventListener("scroll", keep);
  }, [place]);

  const slotOf = (hunk: Hunk, row: DiffRow) => `${hunk.id}-${rowIndex.get(row)}`;
  const back = (slot: string) =>
    requestAnimationFrame(() => document.getElementById(`${id}-${slot}`)?.focus());
  const openEditor = (hunk: Hunk, row: DiffRow) => {
    const slot = slotOf(hunk, row);
    // What was typed for another line isn't thrown away by a click on this one
    if (editing && editing.slot !== slot && editing.draft.body.trim() !== "") {
      const other = hunks.find((h) => h.id === editing.hunk)?.path;
      if (other && other !== path) props.onPath(other);
      back(editing.slot);
      return;
    }
    const anchor = anchorOf(hunk, row, "new") ?? anchorOf(hunk, row, "old");
    if (!anchor) return;
    const sides =
      row.kind === "ctx" && row.oldLine !== null && row.newLine !== null
        ? { old: row.oldLine, new: row.newLine }
        : null;
    edit(() => ({
      slot,
      hunk: hunk.id,
      sides,
      replaces: null,
      draft: { ...anchor, body: "", artifactHash: hash },
    }));
  };
  const saveComment = () => {
    if (!editing) return;
    const { draft, replaces, slot } = editing;
    const next = { ...draft, artifactHash: hash };
    const all = replaces
      ? comments.map((c) => (sameComment(c, replaces) ? next : c))
      : [...comments, next];
    props.onComments(hash, all);
    edit(() => null);
    back(slot);
  };
  const remove = (c: DiffLineComment) => props.onComments(hash, withoutSent(comments, [c]));

  const guideWhy = hold ?? (guide.elsewhere ? "Waiting for the last request to finish." : null);
  const sendable = here.length <= 100;
  const send = () => {
    if (!props.onGuide || guideWhy || guide.blocked || guidanceProblem(message.text)) return;
    const out: Outgoing = { message, hash, comments: here };
    if (guide.start(out)) props.onGuide(revision, message.text, [...here]);
  };

  const notes = (hunk: Hunk, row: DiffRow, half: Side | null) => {
    const sides: Side[] = half ? [half] : ["old", "new"];
    const on = (c: DiffLineComment) =>
      sides.includes(c.side) && isAbout(c, hunk) && lineOn(row, c.side) === (c.endLine ?? c.line);
    const mine = here.filter(on);
    const gone = sent.filter((c) => c.artifactHash === hash && on(c));
    return { mine, gone };
  };
  /** What is written about one row, or about the two halves of a split one */
  const under = (hunk: Hunk, rows: readonly { row: DiffRow; half: Side | null }[]) => {
    if (here.length === 0 && sent.length === 0 && editing?.hunk !== hunk.id) return null;
    const found = rows.map(({ row, half }) => notes(hunk, row, half));
    const mine = found.flatMap((f) => f.mine);
    const gone = found.flatMap((f) => f.gone);
    const first = rows[0];
    if (!first) return null;
    const open =
      editing?.hunk === hunk.id && rows.some(({ row }) => slotOf(hunk, row) === editing.slot);
    if (mine.length === 0 && gone.length === 0 && !open) return null;
    const slot = open && editing ? editing.slot : slotOf(hunk, first.row);
    return (
      <div className="sf-pd__under">
        {mine.map((c) =>
          editing?.replaces && sameComment(editing.replaces, c) ? null : (
            <CommentNote
              key={`${whereText(c)}|${c.body}`}
              comment={c}
              tag={
                guide.waiting
                  ? "Sending"
                  : guide.phase === "unsure"
                    ? "May have been sent"
                    : "Draft"
              }
            >
              <Button
                size="sm"
                variant="ghost"
                disabled={guide.blocked || hold !== undefined}
                onClick={() =>
                  edit(() => ({ slot, hunk: hunk.id, sides: null, replaces: c, draft: c }))
                }
              >
                Edit
              </Button>
              <Button size="sm" variant="ghost" disabled={guide.blocked} onClick={() => remove(c)}>
                Remove
              </Button>
            </CommentNote>
          ),
        )}
        {gone.map((c) => (
          <CommentNote key={`sent ${whereText(c)}|${c.body}`} comment={c} tag="Sent to the agent" />
        ))}
        {open && editing && (
          <CommentEditor
            key={slot}
            editing={editing}
            hunks={hunks}
            full={editing.replaces === null && comments.length >= 100}
            onChange={(draft) => edit((now) => now && { ...now, draft })}
            onSave={saveComment}
            onCancel={() => {
              edit(() => null);
              back(slot);
            }}
          />
        )}
      </div>
    );
  };

  const lineProps = { canComment: hold === undefined && !guide.blocked, onComment: openEditor };
  const two = split && !phone;
  const shown = files.filter((f) => f.path.toLowerCase().includes(find.trim().toLowerCase()));

  return (
    <div className="sf-fv sf-pd" data-locked={hold !== undefined || undefined}>
      <header className="sf-pd__head">
        <div className="sf-fx-row">
          <h2>Diff & Review</h2>
          {testWarnings === null ? (
            testsTouched && <Badge>Tests changed, not analyzed</Badge>
          ) : testWarnings.length > 0 ? (
            <Badge tone="warning">Possible test tampering</Badge>
          ) : (
            testsTouched && <Badge>Tests changed</Badge>
          )}
          <span className="sf-fv__push" />
          {!phone && (
            <ToggleGroup<"unified" | "split">
              type="single"
              size="sm"
              aria-label="Diff layout"
              items={[
                { value: "unified", label: "Unified" },
                { value: "split", label: "Split" },
              ]}
              value={split ? "split" : "unified"}
              onChange={(v) => v && setSplit(() => v === "split")}
            />
          )}
          <Button
            size="sm"
            variant="secondary"
            aria-expanded={map}
            aria-controls={`${id}-map`}
            disabled={mapped.length === 0}
            onClick={() => setMap(!map)}
          >
            {props.mapFiles ? "Repo map" : "File map"}
          </Button>
        </div>
        <div className="sf-fv__hashes">
          <HashLine label="Artifact" hash={hash} struck={patch.lock !== null || version !== null} />
          <span className="sf-fv__hash">
            <span className="sf-muted">Base</span> <code>{revision.baseSha}</code>
          </span>
          <span className="sf-fv__hash">
            <span className="sf-muted">Head</span> <code>{revision.headSha}</code>
          </span>
        </div>
      </header>

      {patch.lock ? (
        <VersionLock {...patch.lock} onReload={patch.reload} />
      ) : version ? (
        <VersionLock text={version.text} from={hash} to={version.now} onReload={onReload} />
      ) : state.stale || guard.stale ? (
        <VersionLock
          text="This view is out of date. Drafts are kept."
          from={hash}
          to={null}
          onReload={onReload}
        />
      ) : (
        state.error !== null &&
        !guide.refused && <LoadError text={state.error} onReload={onReload} />
      )}
      {patch.lock && decided.length > 0 && (
        <p className="sf-fx-note sf-s" data-s="stale">
          <Icon name="lock" />
          <span>
            {plural(decided.length, "approval")} on {shortHash(patch.lock.from)} locked:{" "}
            {decided.map((a) => a.by.displayName ?? a.by.id).join(", ")}.
          </span>
        </p>
      )}
      {patch.refused && (
        <p className="sf-fx-note sf-s" data-s="fail" role="alert">
          <Icon name="warn" /> <span>The selection wasn't saved: {patch.refused}</span>
        </p>
      )}
      {testWarnings && testWarnings.length > 0 && (
        <section className="sf-fx-note sf-s" data-s="waiting" aria-label="Possible test tampering">
          <Icon name="warn" />
          <div>
            <strong>Possible test tampering</strong>
            <ul className="sf-fv__plain">
              {testWarnings.map((w) => (
                <li key={`${w.path}:${w.line}:${w.message}`}>
                  {w.path && (
                    <button
                      type="button"
                      className="sf-link"
                      onClick={() => w.path && props.onPath(w.path)}
                    >
                      {w.path}
                      {w.line !== undefined && `:${w.line}`}
                    </button>
                  )}{" "}
                  {w.message}
                </li>
              ))}
            </ul>
          </div>
          {toGates && (
            <Button size="sm" variant="secondary" onClick={toGates}>
              See the check
            </Button>
          )}
        </section>
      )}

      {state.loading && files.length === 0 ? (
        <Loading label="Loading the diff" className="sf-fv__stack">
          <Skeleton height={32} />
          <Skeleton height={240} />
        </Loading>
      ) : empty && files.length === 0 ? (
        <EmptyState title={empty.title} text={empty.text} />
      ) : (
        <>
          <ChangeSummary
            title="This version"
            changes={[
              { label: "Files", change: plural(files.length, "file"), tone: "neutral" },
              {
                label: "Lines",
                change: readable
                  ? `${totals.added} added, ${totals.removed} removed`
                  : "Not counted",
                tone: "neutral",
              },
              {
                label: "Selection",
                change:
                  hunks.length === 0
                    ? "No hunks to choose"
                    : `${included} of ${plural(hunks.length, "hunk")} included`,
                tone: "neutral",
              },
            ]}
          />
          {files.length > 8 && (
            <TextField
              label="Find a file"
              value={find}
              clearable
              onClear={() => setFind("")}
              onChange={(e) => setFind(e.target.value)}
            />
          )}
          {narrow ? (
            <Select
              label="File"
              value={path}
              options={shown.map((f) => ({
                value: f.path,
                label: f.path,
                description: fileNote(f),
              }))}
              onChange={props.onPath}
            />
          ) : (
            // biome-ignore lint/a11y/useSemanticElements: a row of toggles isn't a form's fieldset
            <div className="sf-pd__files" role="group" aria-label="Changed files">
              {shown.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  className="sf-pd__file"
                  aria-pressed={f.path === path}
                  onClick={() => props.onPath(f.path)}
                >
                  <span>{f.path}</span>
                  <span className="sf-muted">{fileNote(f)}</span>
                </button>
              ))}
              {shown.length === 0 && <p className="sf-muted">No file matches.</p>}
            </div>
          )}

          <div className="sf-pd__body" data-map={map || undefined}>
            {map && (
              <RepoMap
                id={`${id}-map`}
                files={mapped}
                whole={props.mapFiles !== null}
                edited={edited}
                path={path}
                activity={props.activity}
                onPath={props.onPath}
              />
            )}
            <section
              ref={scroller}
              className="sf-pd__diff"
              data-split={two || undefined}
              aria-label={path ? `Diff of ${path}` : "Diff"}
              aria-busy={state.loading || patch.busy}
              // biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, so the keyboard has to reach it
              tabIndex={0}
            >
              {file && file.previousPath !== null && file.previousPath !== file.path && (
                <p className="sf-pd__renamed">
                  Renamed from <code>{file.previousPath}</code>
                </p>
              )}
              {!file ? (
                <EmptyState
                  bare
                  title="This file isn't changed here"
                  text={path ?? "Choose a changed file."}
                />
              ) : file.hunks.length === 0 ? (
                <EmptyState
                  bare
                  title="No diff for this file"
                  text="It may be binary, or its content was removed. Its lines can't be chosen one by one."
                />
              ) : (
                file.hunks.map((h, n) => {
                  const now = hunkState(h);
                  const off = hold !== undefined || !props.onSelectPatch || h.locked !== null;
                  const label = `hunk ${n + 1} of ${file.hunks.length}`;
                  return (
                    <section
                      key={h.id}
                      className="sf-pd__hunk"
                      data-out={!(h.accepted && h.included) || undefined}
                      aria-label={`${label}. ${rangeText(h.rows)}`}
                    >
                      <header className="sf-pd__bar">
                        <span className="sf-pd__range">{rangeText(h.rows)}</span>
                        <Status tone={now.tone}>{now.word}</Status>
                        <span className="sf-fv__push" />
                        {h.locked !== null ? (
                          <span className="sf-muted">
                            <Icon name="lock" size={12} /> {h.locked}
                          </span>
                        ) : (
                          <>
                            <Button
                              size="sm"
                              variant="secondary"
                              aria-label={`Accept ${label}`}
                              aria-pressed={h.accepted}
                              disabled={off}
                              onClick={() => void patch.choose([h.id], "accept")}
                            >
                              Accept
                            </Button>
                            <Button
                              size="sm"
                              variant="secondary"
                              aria-label={`Reject ${label}`}
                              aria-pressed={!h.accepted}
                              disabled={off}
                              onClick={() => void patch.choose([h.id], "reject")}
                            >
                              Reject
                            </Button>
                          </>
                        )}
                      </header>
                      <div className="sf-pd__rows">
                        {two
                          ? pairRows(h.rows).map((p, i) => {
                              if ("whole" in p)
                                return (
                                  <Line
                                    // biome-ignore lint/suspicious/noArrayIndexKey: a patch's rows have no other name and never move
                                    key={i}
                                    id={`${id}-${slotOf(h, p.whole)}`}
                                    hunk={h}
                                    row={p.whole}
                                    half={null}
                                    {...lineProps}
                                  />
                                );
                              return (
                                // biome-ignore lint/suspicious/noArrayIndexKey: as above
                                <div key={i} className="sf-pd__pair">
                                  {(["old", "new"] as const).map((half) => {
                                    const row = half === "old" ? p.left : p.right;
                                    return row ? (
                                      <Line
                                        key={half}
                                        id={`${id}-${slotOf(h, row)}`}
                                        hunk={h}
                                        row={row}
                                        half={half}
                                        {...lineProps}
                                      />
                                    ) : (
                                      <div key={half} className="sf-pd__line" data-kind="none" />
                                    );
                                  })}
                                  {under(h, [
                                    ...(p.left ? [{ row: p.left, half: "old" as const }] : []),
                                    ...(p.right ? [{ row: p.right, half: "new" as const }] : []),
                                  ])}
                                </div>
                              );
                            })
                          : h.rows.map((row, i) => (
                              // biome-ignore lint/suspicious/noArrayIndexKey: as above
                              <div key={i}>
                                <Line
                                  id={`${id}-${h.id}-${i}`}
                                  hunk={h}
                                  row={row}
                                  half={null}
                                  {...lineProps}
                                />
                                {under(h, [{ row, half: null }])}
                              </div>
                            ))}
                      </div>
                    </section>
                  );
                })
              )}
            </section>
          </div>

          <div className="sf-fx-row">
            {!props.onSelectPatch && hunks.length > 0 && (
              <span className="sf-muted">Hunks can't be chosen on this factory yet.</span>
            )}
            {hunks.length > 0 && !readable && (
              <span className="sf-muted">Only binary content or file details changed here.</span>
            )}
            {hunks.length > 0 && included === 0 && (
              <div className="sf-fx-note sf-s" data-s="waiting">
                <Icon name="warn" />
                <span>Every hunk is left out, so there is nothing to commit.</span>
                {props.onSelectPatch && hunks.some((h) => h.locked === null) && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={hold !== undefined}
                    onClick={() =>
                      void patch.choose(
                        hunks.map((h) => h.id),
                        "accept",
                      )
                    }
                  >
                    Accept every hunk
                  </Button>
                )}
              </div>
            )}
            {patch.undo && (
              <Button
                size="sm"
                variant="secondary"
                disabled={hold !== undefined}
                onClick={() => void patch.takeBack()}
              >
                Undo the last choice
              </Button>
            )}
            <span role="status" className="sf-sr">
              {patch.busy ? "Saving the selection" : ""}
            </span>
          </div>
        </>
      )}

      {elsewhere.length > 0 && (
        <section className="sf-fv__stack" aria-label="Comments on other versions">
          <h3>Written on another version</h3>
          <p className="sf-muted">
            These stay with the version they were written on. Check the line before you move one.
          </p>
          {elsewhere.map((c) => {
            const moved = { ...c, artifactHash: hash };
            const fits = holderOf(moved, hunks) !== undefined;
            return (
              <CommentNote
                key={`${whereText(c)}|${c.artifactHash}|${c.body}`}
                comment={c}
                tag={`${whereText(c)} · ${c.artifactHash ? shortHash(c.artifactHash) : "no version recorded"}`}
              >
                {fits && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={hold !== undefined}
                    onClick={() =>
                      props.onComments(
                        hash,
                        comments.map((x) => (x === c ? moved : x)),
                      )
                    }
                  >
                    Move to this version
                  </Button>
                )}
                <Button size="sm" variant="ghost" onClick={() => remove(c)}>
                  Remove
                </Button>
              </CommentNote>
            );
          })}
        </section>
      )}

      {(here.length > 0 || message.text !== "" || guide.phase !== "idle") && (
        <section className="sf-pd__send" aria-label="Send comments">
          <p>
            {here.length === 0
              ? "No unsent comments on this version."
              : `${plural(here.length, "unsent comment")} on this version. They also go with your decision when you review.`}
          </p>
          {props.onGuide ? (
            <>
              <TextArea
                label="Message to the agent"
                minRows={2}
                value={message.text}
                disabled={guide.waiting}
                onChange={(e) => setMessage(() => ({ text: e.target.value }))}
              />
              {guide.refused && state.error !== null && (
                <p className="sf-fx-note sf-s" data-s="fail" role="alert">
                  <Icon name="warn" /> <span>{state.error} Your comments are kept.</span>
                </p>
              )}
              <OutcomeNote
                outcome={guide.unsure}
                state={state}
                onReload={onReload}
                onArrived={guide.arrived}
                onLost={guide.lost}
              />
              <div className="sf-fx-row">
                <Tooltip content={guideWhy ?? guidanceProblem(message.text) ?? ""}>
                  <Button
                    size="sm"
                    loading={guide.waiting}
                    disabled={
                      !!guideWhy ||
                      guide.blocked ||
                      !sendable ||
                      guidanceProblem(message.text) !== undefined
                    }
                    onClick={send}
                  >
                    Send to agent
                  </Button>
                </Tooltip>
                {guide.phase === "sent" && (
                  <Button size="sm" variant="ghost" onClick={guide.stopWaiting}>
                    Stop waiting
                  </Button>
                )}
              </div>
            </>
          ) : (
            <p className="sf-muted">Messages can't be sent to the agent from here.</p>
          )}
        </section>
      )}
    </div>
  );
}

const fileNote = (f: FileGroup): string =>
  [
    f.hunks.length > 0 && f.hunks.every((h) => h.rows.length === 0)
      ? "no line diff"
      : `+${f.added} −${f.removed}`,
    f.protected && "protected",
    f.comments > 0 && plural(f.comments, "draft"),
  ]
    .filter(Boolean)
    .join(" · ");
