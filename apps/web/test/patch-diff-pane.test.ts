/**
 * The diff pane: which selection a choice sends, how long the old version stays locked, where a
 * comment may stand, and what is shown for a state. No DOM: markup and pure functions only.
 */
import {
  type ApiError,
  type DiffLineComment,
  parsePatchSelectionRequest,
} from "@agentrail/contracts";
import * as fc from "fast-check";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  anchorOf,
  answerPhase,
  commentProblem,
  type DiffRow,
  filesOf,
  type Hunk,
  hunkState,
  PatchDiffPane,
  type PatchPhase,
  type Props,
  pairRows,
  patchLock,
  rangeText,
  selectHunks,
  settlePatch,
  splitComments,
  tilesOf,
  treeOf,
  undoSelection,
  versionProblem,
  withoutSent,
} from "../src/components/factory/PatchDiffPane.tsx";
import { HASH, HASH2 } from "./helpers.ts";
import { textOf } from "./wave4-render.ts";

const revision = { runId: "r_1", hash: HASH, baseSha: "1".repeat(40), headSha: "2".repeat(40) };
const newer = { ...revision, hash: HASH2, headSha: "3".repeat(40) };
const idle = { loading: false, pending: false, error: null, stale: false };
const row = (
  kind: DiffRow["kind"],
  oldLine: number | null,
  newLine: number | null,
  text = "x",
) => ({
  kind,
  oldLine,
  newLine,
  text,
});
const rows = [
  row("ctx", 10, 10, "before"),
  row("del", 11, null, "gone"),
  row("add", null, 11, "one"),
  row("add", null, 12, "two"),
  row("ctx", 12, 13, "after"),
  row("meta", null, null, "\\ No newline at end of file"),
];
const hunk = (id: string, over: Partial<Hunk> = {}): Hunk => ({
  id,
  path: "src/refund.ts",
  previousPath: null,
  accepted: true,
  included: true,
  rows,
  locked: null,
  ...over,
});
const hunks = [hunk("h1"), hunk("h2"), hunk("h3", { path: "test/refund.test.ts" })];
const comment = (over: Partial<DiffLineComment> = {}): DiffLineComment => ({
  path: "src/refund.ts",
  side: "new",
  line: 11,
  body: "Why this limit?",
  artifactHash: HASH,
  ...over,
});
const props = (over: Partial<Props> = {}): Props => ({
  state: idle,
  revision,
  artifact: {
    name: "change",
    type: "git/change",
    hash: HASH,
    stage: { id: "implement", attempt: 1 },
    createdAt: "2026-11-24T15:00:00Z",
  },
  evidence: null,
  hunks,
  path: null,
  comments: [],
  testWarnings: [],
  mapFiles: null,
  activity: [],
  onPath: () => {},
  onSelectPatch: async () => ({ ok: false, error: "unused" }),
  onComments: () => {},
  onReload: () => {},
  ...over,
});
const html = (over: Partial<Props> = {}) =>
  renderToStaticMarkup(createElement(PatchDiffPane, props(over)));
const text = (over: Partial<Props> = {}) => textOf(html(over));
/** Whether the button with this name can be pressed */
const enabled = (markup: string, label: string) => {
  const tag = markup.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`))?.[0];
  expect(tag).toBeDefined();
  return !/ disabled=/.test(tag ?? "");
};

describe("choosing hunks", () => {
  it("sends the whole selection in the patch's order, bound to the reviewed version", () => {
    expect(selectHunks(revision, hunks, ["h2"], "reject")).toEqual({
      reviewed: revision,
      acceptedIds: ["h1", "h3"],
      includedIds: ["h1", "h3"],
    });
    expect(selectHunks(revision, hunks, ["h2"], "unstage")).toEqual({
      reviewed: revision,
      acceptedIds: ["h1", "h2", "h3"],
      includedIds: ["h1", "h3"],
    });
  });

  it("asks for nothing when nothing changes, or when the hunk is locked", () => {
    expect(selectHunks(revision, hunks, ["h1"], "accept")).toBeNull();
    const out = [hunk("h1", { accepted: false, included: false })];
    expect(selectHunks(revision, out, ["h1"], "reject")).toBeNull();
    // A rejected hunk can only come back through Accept
    expect(selectHunks(revision, out, ["h1"], "stage")).toBeNull();
    expect(selectHunks(revision, [hunk("h1", { locked: "Binary" })], ["h1"], "reject")).toBeNull();
  });

  it("can leave everything out", () => {
    expect(selectHunks(revision, hunks, ["h1", "h2", "h3"], "reject")).toMatchObject({
      acceptedIds: [],
      includedIds: [],
    });
  });

  it("always makes a request the server's own check accepts", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(
          fc.string({ minLength: 1 }).filter((s) => s.trim() !== "" && !s.includes("\0")),
          {
            minLength: 1,
            maxLength: 8,
          },
        ),
        fc.array(fc.tuple(fc.boolean(), fc.boolean()), { minLength: 8, maxLength: 8 }),
        fc.constantFrom("accept" as const, "reject" as const, "stage" as const, "unstage" as const),
        (ids, flags, action) => {
          const some = ids.map((id, i) =>
            hunk(id, { accepted: flags[i]?.[0] ?? true, included: flags[i]?.[1] ?? true }),
          );
          const request = selectHunks(revision, some, ids.slice(0, 3), action);
          if (request) expect(parsePatchSelectionRequest(request)).toEqual(request);
        },
      ),
    );
  });

  it("takes the last choice back on the version it made, and only while the hunks exist", () => {
    const after = [hunk("h1"), hunk("h2", { accepted: false, included: false })];
    const before = [{ id: "h2", accepted: true, included: false }];
    expect(undoSelection(newer, after, before)).toEqual({
      reviewed: newer,
      acceptedIds: ["h1", "h2"],
      includedIds: ["h1"],
    });
    expect(undoSelection(newer, [hunk("other")], before)).toBeNull();
  });

  it("tells a staged, an unstaged and a rejected hunk apart", () => {
    expect(hunkState(hunk("a")).word).toBe("Included");
    expect(hunkState(hunk("a", { included: false })).word).toBe("Accepted, not staged");
    expect(hunkState(hunk("a", { accepted: false, included: false })).word).toBe("Excluded");
  });
});

describe("the lock on the old version", () => {
  const sent = selectHunks(revision, hunks, ["h2"], "reject");
  if (!sent) throw new Error("no request");
  const at = (over: Partial<Parameters<typeof settlePatch>[1]> = {}) => ({
    revision,
    hunks,
    state: idle,
    ...over,
  });
  const reloaded = (phase: PatchPhase, view = at()) =>
    settlePatch(settlePatch(phase, { ...view, state: { ...idle, loading: true } }), view);

  it("holds from the moment a choice is sent", () => {
    const saving: PatchPhase = { at: "saving", from: revision };
    expect(patchLock(saving)).toMatchObject({ from: HASH, to: null });
    // Nothing the view does ends it. Only the server's answer does.
    expect(settlePatch(saving, at({ revision: newer }))).toBe(saving);
  });

  it("holds after a new version was made until that version is on screen", () => {
    const saved = answerPhase(sent, { ok: true, revision: newer, artifact: props().artifact });
    expect(patchLock(saved)).toMatchObject({ from: HASH, to: HASH2 });
    expect(patchLock(saved)?.text).toContain("no longer count");
    expect(patchLock(reloaded(saved))).not.toBeNull();
    const fresh = at({ revision: newer });
    expect(
      patchLock(settlePatch(saved, { ...fresh, state: { ...idle, stale: true } })),
    ).not.toBeNull();
    expect(patchLock(settlePatch(saved, fresh))).toBeNull();
  });

  it("holds after a choice that made no new version until the hunks show it", () => {
    const saved = answerPhase(sent, { ok: true, revision, artifact: props().artifact });
    expect(patchLock(settlePatch(saved, at()))).not.toBeNull();
    const shown = hunks.map((h) =>
      h.id === "h2" ? { ...h, accepted: false, included: false } : h,
    );
    expect(patchLock(settlePatch(saved, at({ hunks: shown })))).toBeNull();
  });

  it("holds after a conflict until the person has loaded the current version", () => {
    for (const refusal of [
      { ok: false, error: "moved", code: "stale_binding" },
      { ok: false, error: "moved", status: 409 },
    ] as (ApiError & { status?: number })[]) {
      const phase = answerPhase(sent, refusal);
      expect(phase.at).toBe("conflict");
      expect(patchLock(phase)?.text).toContain("Earlier approvals are locked");
      expect(patchLock(settlePatch(phase, at()))).not.toBeNull();
      expect(patchLock(settlePatch(phase, at({ revision: newer })))).toBeNull();
      expect(patchLock(reloaded({ ...phase, reload: "asked" } as PatchPhase))).toBeNull();
    }
  });

  it("holds when nobody knows whether it arrived, also after a refresh that failed", () => {
    const phase = answerPhase(sent, { ok: false, error: "offline" });
    expect(phase.at).toBe("unknown");
    const asked = { ...phase, reload: "asked" } as PatchPhase;
    const loading = settlePatch(asked, at({ state: { ...idle, loading: true } }));
    const failed = settlePatch(loading, at({ state: { ...idle, error: "offline" } }));
    expect(patchLock(failed)).not.toBeNull();
  });

  it("doesn't hold after a refusal that changed nothing", () => {
    const phase = answerPhase(sent, { ok: false, error: "no", code: "not_applicable" });
    expect(phase.at).toBe("refused");
    expect(patchLock(phase)).toBeNull();
  });

  it("knows a patch that isn't the one under review", () => {
    const { artifact } = props();
    expect(versionProblem(revision, artifact)).toBeNull();
    expect(versionProblem(revision, { ...artifact, supersededBy: HASH2 })?.now).toBe(HASH2);
    expect(versionProblem(newer, artifact)).not.toBeNull();
    const git = { repo: "a/b", ref: "x", baseSha: "9".repeat(40), headSha: revision.headSha };
    expect(versionProblem(revision, { ...artifact, git })).not.toBeNull();
  });
});

describe("comments on lines", () => {
  const renamed = hunk("h1", { previousPath: "src/refunds.ts" });
  const at = (i: number) => rows[i] as DiffRow;

  it("puts a removed line on the old path and an added one on the new path", () => {
    expect(anchorOf(renamed, at(1), "old")).toEqual({
      path: "src/refunds.ts",
      side: "old",
      line: 11,
    });
    expect(anchorOf(renamed, at(2), "new")).toEqual({
      path: "src/refund.ts",
      side: "new",
      line: 11,
    });
    expect(anchorOf(renamed, at(0), "old")?.path).toBe("src/refunds.ts");
  });

  it("never stands on a side the line doesn't have", () => {
    expect(anchorOf(renamed, at(1), "new")).toBeNull();
    expect(anchorOf(renamed, at(2), "old")).toBeNull();
    expect(anchorOf(renamed, at(5), "new")).toBeNull();
    expect(anchorOf(renamed, row("hunk", 1, 1), "new")).toBeNull();
  });

  it("needs a body, a real range and lines of one hunk", () => {
    expect(commentProblem(comment(), hunks)).toBeNull();
    expect(commentProblem(comment({ endLine: 13 }), hunks)).toBeNull();
    expect(commentProblem(comment({ body: "  " }), hunks)).toContain("Write");
    expect(commentProblem(comment({ body: "x".repeat(4001) }), hunks)).toContain("4,000");
    expect(commentProblem(comment({ endLine: 10 }), hunks)).toContain("before the first");
    expect(commentProblem(comment({ endLine: 14 }), hunks)).toContain("in this hunk");
    expect(commentProblem(comment({ path: "../secret" }), hunks)).not.toBeNull();
    expect(commentProblem(comment({ artifactHash: "sha256:short" }), hunks)).not.toBeNull();
  });

  it("keeps a comment with the version it was written on", () => {
    const old = comment({ artifactHash: HASH2 });
    const loose = comment({ artifactHash: undefined });
    const { here, elsewhere } = splitComments([comment(), old, loose], HASH, hunks);
    expect(here).toEqual([comment()]);
    expect(elsewhere).toEqual([old, loose]);
    const shown = text({ comments: [comment(), old] });
    expect(shown).toContain("Written on another version");
    expect(shown).toContain("1 unsent comment on this version");
  });

  it("takes only what was sent out of the batch", () => {
    const edited = comment({ body: "Changed since" });
    expect(withoutSent([edited, comment()], [comment()])).toEqual([edited]);
  });
});

describe("the layout of a diff", () => {
  it("pairs removed and added lines and keeps every line once", () => {
    const pairs = pairRows(rows);
    expect(pairs[1]).toEqual({ left: rows[1], right: rows[2] });
    expect(pairs[2]).toEqual({ left: null, right: rows[3] });
    expect(pairs[4]).toEqual({ whole: rows[5] });
  });

  it("names the old and new lines of a hunk", () => {
    expect(rangeText(rows)).toBe("Old lines 10–12, new lines 10–13");
    expect(rangeText([row("add", null, 1)])).toBe("Old lines none, new lines 1");
  });

  it("lists a file whose content isn't known without inventing hunks for it", () => {
    const files = filesOf(
      hunks,
      [{ path: "logo.png", added: 0, removed: 0, protected: true }],
      [comment()],
    );
    expect(files.map((f) => [f.path, f.hunks.length, f.comments])).toEqual([
      ["src/refund.ts", 2, 1],
      ["test/refund.test.ts", 1, 0],
      ["logo.png", 0, 0],
    ]);
    expect(files[0]).toMatchObject({ added: 4, removed: 2, protected: false });
    expect(files[2]?.protected).toBe(true);
  });

  it("gives every file a tile as large as its share", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 5000 }), { minLength: 1, maxLength: 60 }),
        (n) => {
          const files = n.map((lines, i) => ({ path: `f${i}`, lines }));
          const total = n.reduce((a, b) => a + b, 0);
          const tiles = tilesOf(files);
          expect(tiles.length).toBe(files.length);
          for (const t of tiles) {
            const lines = files.find((f) => f.path === t.path)?.lines ?? 0;
            expect((t.w * t.h) / 10_000).toBeCloseTo(lines / total, 6);
          }
        },
      ),
    );
  });

  it("nests files under their directories", () => {
    const tree = treeOf([
      { path: "b.ts", meta: "" },
      { path: "src/z/a.ts", meta: "" },
    ]);
    expect(tree.map((n) => n.id)).toEqual(["dir:src", "file:b.ts"]);
    expect(tree[0]?.children?.[0]?.children?.[0]?.id).toBe("file:src/z/a.ts");
  });
});

describe("what the pane shows", () => {
  it("shows the full hash, both commits and a sign on every changed line", () => {
    const shown = text();
    expect(shown).toContain(HASH);
    expect(shown).toContain(revision.baseSha);
    expect(shown).toContain(revision.headSha);
    expect(html()).toContain('data-kind="add"');
    expect(html()).toContain(">+</span>");
    expect(html()).toContain(">−</span>");
  });

  it("offers Accept and Reject only on a current version it can change", () => {
    const reject = "Reject hunk 1 of 2";
    expect(enabled(html(), reject)).toBe(true);
    expect(enabled(html({ onSelectPatch: undefined }), reject)).toBe(false);
    for (const state of [
      { ...idle, stale: true },
      { ...idle, loading: true },
      { ...idle, pending: true },
      { ...idle, error: "offline" },
    ])
      expect(enabled(html({ state }), reject)).toBe(false);
    const { artifact } = props();
    const replaced = html({ artifact: { ...artifact, supersededBy: HASH2 } });
    expect(enabled(replaced, reject)).toBe(false);
    expect(textOf(replaced)).toContain(HASH2);
    expect(enabled(replaced, "Comment on added line 11")).toBe(false);
  });

  it("takes files only from this run's evidence of this version", () => {
    const evidence = (runId: string, hash: string) =>
      ({
        runId,
        approving: [{ name: "change", type: "git/change", hash }],
        files: [{ path: "logo.png", added: 0, removed: 0 }],
      }) as unknown as Props["evidence"];
    expect(text({ evidence: evidence("r_1", HASH) })).toContain("logo.png");
    expect(text({ evidence: evidence("r_2", HASH) })).not.toContain("logo.png");
    expect(text({ evidence: evidence("r_1", HASH2) })).not.toContain("logo.png");
  });

  it("says why a locked hunk can't be chosen", () => {
    const shown = html({ hunks: [hunk("h1", { locked: "Binary file", rows: [] })] });
    expect(shown).toContain("Binary file");
    expect(shown).not.toContain("Reject hunk");
    expect(textOf(shown)).toContain("no line diff");
  });

  it("only speaks of tampering when an analysis found it", () => {
    expect(text({ testWarnings: null })).toContain("Tests changed, not analyzed");
    expect(text()).toContain("Tests changed");
    expect(text()).not.toContain("tampering");
    const found = [{ severity: "medium" as const, message: "An assertion was removed" }];
    expect(text({ testWarnings: found })).toContain("Possible test tampering");
  });

  it("tells nothing changed from nothing known from nothing chosen", () => {
    expect(text({ hunks: [] })).toContain("Nothing changed");
    const out = hunks.map((h) => ({ ...h, accepted: false, included: false }));
    expect(text({ hunks: out })).toContain("there is nothing to commit");
    expect(text({ path: "src/other.ts" })).toContain("isn't changed here");
  });

  it("never calls anything by itself", () => {
    const spies = {
      onSelectPatch: vi.fn(),
      onComments: vi.fn(),
      onGuide: vi.fn(),
      onReload: vi.fn(),
    };
    html({ ...spies, comments: [comment()] } as unknown as Partial<Props>);
    for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled();
  });
});
