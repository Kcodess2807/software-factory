// SPDX-License-Identifier: Apache-2.0
/**
 * Where a factory is set up: what its machine has, the files under `.factory/`, prompts to start
 * from, and what the models cost.
 *
 * Every change to a file is a draft until the server took it. A draft is validated, rehearsed and
 * saved as exactly the same text, against exactly the version it was reviewed on. Nothing here
 * installs a tool, runs a command or writes to the repository by itself.
 */
import {
  type BudgetsResponse,
  type ConfigApplyRequest,
  type ConfigDiagnostic,
  type ConfigRehearsal,
  type ConfigRehearseRequest,
  type ConfigRehearseResponse,
  type ConfigSaveMode,
  type ConfigTestFilterRequest,
  type ConfigTestFilterResponse,
  type ConfigValidateRequest,
  type ConfigValidateResponse,
  type ConnectionsResponse,
  isRepositoryRelativePath,
  isSha256,
  type LedgerResponse,
  type Sha256,
  type WorkflowsResponse,
  type WorkItemCreateRequest,
  type WorktreeHookConfig,
} from "@agentrail/contracts";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ConfigStudioClient } from "../../data/client.ts";
import type { ConfigTreeWithRevision } from "../../data/config-rehearse.ts";
import { money, plural } from "../../lib/format.ts";
import { scopeName, windowRows } from "../../model/budgets.ts";
import { groupConfigTree } from "../../model/config-studio.ts";
import { diffLines } from "../../model/line-diff.ts";
import { safeHref } from "../../model/links.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Card, CardContent, CardHeader } from "../ui/card.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { CodeBlock } from "../ui/code-block.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Select } from "../ui/select.tsx";
import { Loading, Skeleton } from "../ui/skeleton.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { TagInput } from "../ui/tag-input.tsx";
import { TextArea } from "../ui/text-area.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TreeView } from "../ui/tree-view.tsx";
import { TabStrip } from "./ApprovalHashDrawer.tsx";
import type { ViewState } from "./FactoryShell.tsx";
import {
  hasMod,
  holdReason,
  Icon,
  isMac,
  keyOf,
  LoadError,
  OutcomeNote,
  pressOf,
  ShellGuardContext,
  StaleNote,
  Status,
  type Tone,
  useHandoff,
  useKept,
  useMedia,
} from "./ThreadWorkspace.tsx";

export type Level = 0 | 1 | 2 | 3 | 4 | 5;
export type Draft = ConfigValidateRequest["files"];
export type Prompt = {
  id: string;
  name: string;
  goal: string;
  scope: string;
  verification: string;
  doNotTouch: string[];
};
/** Everything that writes files for review. The owner answers with whole files and changes none. */
export type Generate =
  | { kind: "init" }
  | { kind: "import-symphony"; workflowMarkdown: string }
  | { kind: "preset"; level: Level }
  | { kind: "template"; prompt: Prompt };
export type Generated = { files: Draft; diagnostics: ConfigDiagnostic[] };
export type Check = {
  id: string;
  label: string;
  state: "ready" | "missing" | "unknown" | "checking";
  detail: string;
  remedy: string | null;
};
export type StudioTab = "environment" | "yaml" | "prompts" | "usage";
export interface Props {
  state: ViewState;
  repo: string;
  tab: StudioTab;
  client: ConfigStudioClient | null;
  checks: readonly Check[];
  selectedTool: string | null;
  /** The ways of saving this viewer has */
  modes: readonly ConfigSaveMode[];
  /** Null: this factory doesn't serve the worktree file */
  hooks: { digest: Sha256 | null; value: WorktreeHookConfig } | null;
  presets: readonly { level: Level; label: string; effects: string[] }[];
  workflows: WorkflowsResponse;
  prompts: readonly Prompt[];
  connections: ConnectionsResponse | null;
  /** Null: no usage was reported, which is not the same as none */
  ledger: LedgerResponse | null;
  budgets: BudgetsResponse | null;
  onTab: (tab: StudioTab) => void;
  onGenerate?: (request: Generate) => Promise<Generated>;
  onEnvCopy?: (expected: Sha256 | null, paths: string[]) => void;
  onRemedy?: (toolId: string) => void;
  onUsePrompt: (draft: WorkItemCreateRequest) => void;
  onReturnToGate?: () => void;
  onReload: () => void;
}

/* ------------------------------------------------------------------ files being edited */

/** The server refuses a larger request. A reviewed change is never cut in two to fit. */
export const MAX_REQUEST_BYTES = 512 * 1024;
export const PROTECTED_PATHS = "policy/protected-paths.txt";
const EDITABLE = /\.(ya?ml|md|json)$/i;

/** Why the server won't take a file under this path, or null. */
export function configPathProblem(path: string): string | null {
  if (!isRepositoryRelativePath(path)) return "Use a path inside .factory/, without .. in it.";
  if (path.toLowerCase() === "worktree.yaml")
    return "This file has its own editor under Setup & Environments.";
  if (path !== PROTECTED_PATHS && !EDITABLE.test(path))
    return "Only YAML, Markdown and JSON files are edited here.";
  return null;
}

/**
 * `base` is the saved text the edit began on. Null: there was no such file. `baseDigest` is the
 * version of all of `.factory/` it was read from, null on a server that names none. Both stay as
 * they are while the file is edited: validating or reloading looks at newer files, but the edit
 * was still made on these. Only settling a difference moves them.
 */
export type Buffer = {
  path: string;
  base: string | null;
  baseDigest: string | null;
  content: string;
};
export type Conflict = {
  /** The version the differences were found in */
  digest: string | null;
  /** Files somebody else saved in the meantime, with what is saved now */
  files: readonly { path: string; saved: string | null }[];
};
export type Said = { tone: Tone; text: string; url?: string };
type Checked = { print: string; result: ConfigValidateResponse };
type Rehearsed = { print: string; result: ConfigRehearseResponse };
export type StudioState = {
  tree: ConfigTreeWithRevision | null;
  busy: null | "tree" | "file" | "validate" | "rehearse" | "route" | "save";
  error: string | null;
  open: string | null;
  buffers: readonly Buffer[];
  checked: Checked | null;
  rehearsed: Rehearsed | null;
  routed: { print: string; result: ConfigTestFilterResponse } | null;
  conflict: Conflict | null;
  said: Said | null;
};
const FRESH: StudioState = {
  tree: null,
  busy: null,
  error: null,
  open: null,
  buffers: [],
  checked: null,
  rehearsed: null,
  routed: null,
  conflict: null,
  said: null,
};

export const isDirty = (b: Buffer): boolean => b.content !== b.base;
export const dirtyFiles = (buffers: readonly Buffer[]): Draft =>
  buffers.filter(isDirty).map(({ path, content }) => ({ path, content }));
/** What a result was made for. The same print means the same files with the same text. */
export const printOf = (files: Draft): string =>
  JSON.stringify([...files].sort((a, b) => a.path.localeCompare(b.path)));
/** The same for a rehearsal or a routing test, which also depends on what was asked. */
export const stampOf = (files: Draft, request: object | null): string =>
  JSON.stringify([printOf(files), request]);
const bytesOf = (request: unknown): number =>
  new TextEncoder().encode(JSON.stringify(request)).length;

const MODE_NAME: Record<ConfigSaveMode, string> = {
  atomic: "Saving straight to this checkout",
  pr: "Proposing a pull request",
};

/** Why the drafts can't be saved this way right now, or null. */
export function saveBlock(
  s: Pick<StudioState, "tree" | "busy" | "buffers" | "checked" | "conflict">,
  mode: ConfigSaveMode,
  modes: readonly ConfigSaveMode[],
): string | null {
  if (!s.tree) return "The saved files aren't loaded.";
  if (!s.tree.writable) return "This factory's configuration is read only here.";
  if (!s.tree.supportedModes.includes(mode)) return `${MODE_NAME[mode]} isn't available here.`;
  if (!modes.includes(mode)) return "Your role doesn't include changing the configuration.";
  if (s.busy) return "Waiting for the last request to finish.";
  const files = dirtyFiles(s.buffers);
  if (files.length === 0) return "Nothing has changed.";
  if (s.conflict) return "Settle the files that changed underneath first.";
  if (mode === "atomic" && files.some((f) => f.path === PROTECTED_PATHS))
    return "The list of protected paths only changes through a pull request.";
  if (!s.checked || s.checked.print !== printOf(files))
    return "Validate exactly these files first.";
  const { result } = s.checked;
  if (!result.ok || result.diagnostics.some((d) => d.severity === "error"))
    return "The files don't validate.";
  if (result.policyImpacts?.some((i) => i.status === "refused"))
    return "Team policy refuses this change.";
  return null;
}

export type Proposal = { branch: string; title: string; body: string };
export type ConfigSession = ReturnType<typeof createConfigSession>;

/**
 * One person's unsaved work on one repository's `.factory/`. It outlives the view, does one thing
 * at a time, and never drops a draft because a request failed.
 */
export function createConfigSession(client: ConfigStudioClient) {
  let state = FRESH;
  const listeners = new Set<() => void>();
  const set = (change: Partial<StudioState>) => {
    state = { ...state, ...change };
    for (const changed of listeners) changed();
  };
  /** One request at a time. Whatever it throws becomes an answer, and the drafts stay. */
  async function run(busy: NonNullable<StudioState["busy"]>, work: () => Promise<void>) {
    if (state.busy) return;
    set({ busy, error: null });
    try {
      await work();
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e) });
    }
    set({ busy: null });
  }
  const digestOf = (tree: ConfigTreeWithRevision): string | null => tree.revision?.saved ?? null;
  async function readTree(): Promise<ConfigTreeWithRevision | null> {
    const r = await client.tree();
    if (r.ok) {
      set({ tree: r.value });
      return r.value;
    }
    set({ error: r.error });
    return null;
  }
  /** The saved text of a file, null when there is none, undefined when it can't be read. */
  async function savedText(
    path: string,
    tree: ConfigTreeWithRevision,
  ): Promise<string | null | undefined> {
    if (!tree.entries.some((e) => e.path === path)) return null;
    const r = await client.readFile(path);
    return r.ok ? r.value.content : undefined;
  }
  /** Reads back what is saved, so that a draft counts as saved only when it really is. */
  async function readBack(files: Draft): Promise<{ written: string[]; left: string[] } | null> {
    const tree = await readTree();
    if (!tree) return null;
    const saved = await Promise.all(files.map((f) => savedText(f.path, tree)));
    if (saved.includes(undefined)) return null;
    const now = new Map(files.map((f, i) => [f.path, saved[i] ?? null]));
    set({
      buffers: state.buffers.map((b) => {
        const text = now.get(b.path);
        const sent = files.find((f) => f.path === b.path)?.content;
        return text !== undefined && text !== null && text === sent
          ? { ...b, base: text, baseDigest: digestOf(tree) }
          : b;
      }),
    });
    const isWritten = (f: Draft[number]) => now.get(f.path) === f.content;
    return {
      written: files.filter(isWritten).map((f) => f.path),
      left: files.filter((f) => !isWritten(f)).map((f) => f.path),
    };
  }
  /** Which drafts no longer stand on what is saved. Null: it couldn't be found out. */
  async function drifted(files: Draft): Promise<Conflict | null> {
    const tree = await readTree();
    if (!tree) return null;
    const out: { path: string; saved: string | null }[] = [];
    for (const f of files) {
      const saved = await savedText(f.path, tree);
      if (saved === undefined) return null;
      if (saved !== state.buffers.find((b) => b.path === f.path)?.base)
        out.push({ path: f.path, saved });
    }
    return { digest: digestOf(tree), files: out };
  }
  async function conflicted(files: Draft) {
    const found = await drifted(files);
    const moved = new Set(found?.files.map((f) => f.path));
    const sent = new Set(files.map((f) => f.path));
    set({
      checked: null,
      conflict: found && moved.size > 0 ? found : null,
      // A draft whose own file is still what it began on stands on the newer version just as well
      buffers: state.buffers.map((b) =>
        found && sent.has(b.path) && !moved.has(b.path) ? { ...b, baseDigest: found.digest } : b,
      ),
      said: {
        tone: "stale",
        text: !found
          ? "The saved files changed, so nothing was saved. Your edits are kept. Reload to compare them."
          : moved.size > 0
            ? "Somebody saved these files after you opened them, so nothing was saved. Your edits are kept."
            : "Another file in .factory/ changed since you began, so nothing was saved. Your edits are kept. Validate again.",
      },
    });
  }

  return {
    client,
    get: () => state,
    subscribe(changed: () => void) {
      listeners.add(changed);
      return () => void listeners.delete(changed);
    },
    /** Reads the saved files again. Open files without an edit follow them; edited ones stay. */
    load: () =>
      run("tree", async () => {
        const tree = await readTree();
        if (!tree) return;
        const clean = state.buffers.filter((b) => !isDirty(b));
        const saved = await Promise.all(clean.map((b) => savedText(b.path, tree)));
        const now = new Map(clean.map((b, i) => [b, saved[i]]));
        set({
          buffers: state.buffers.flatMap((b) => {
            const text = now.get(b);
            // Edited in the meantime, or unreadable: it stays on what it was read from
            if (text === undefined) return [b];
            const { path } = b;
            return text === null
              ? []
              : [{ path, base: text, baseDigest: digestOf(tree), content: text }];
          }),
        });
      }),
    open: (path: string) => {
      const buffer = state.buffers.find((b) => b.path === path);
      if (buffer && isDirty(buffer)) {
        set({ open: path });
        return Promise.resolve();
      }
      return run("file", async () => {
        // The version is read before the text: a save in between makes the version too old, which
        // the server refuses, and never too new
        const tree = await readTree();
        if (!tree) return;
        const r = await client.readFile(path);
        if (!r.ok) return set({ error: r.error });
        const { content } = r.value;
        const read = { path, base: content, baseDigest: digestOf(tree), content };
        const now = state.buffers.find((b) => b.path === path);
        set({
          open: path,
          buffers: !now
            ? [...state.buffers, read]
            : state.buffers.map((b) => (b === now && !isDirty(b) ? read : b)),
        });
      });
    },
    edit: (path: string, content: string) =>
      set({
        said: null,
        buffers: state.buffers.map((b) => (b.path === path ? { ...b, content } : b)),
      }),
    discard: (path: string) => {
      const rest = state.conflict?.files.filter((f) => f.path !== path) ?? [];
      set({
        conflict: state.conflict && rest.length > 0 ? { ...state.conflict, files: rest } : null,
        open: state.open === path ? null : state.open,
        buffers: state.buffers.filter((b) => b.path !== path),
      });
    },
    /** Puts whole files into the drafts, each on top of what is saved now. Nothing is written. */
    take: (files: Draft) =>
      run("file", async () => {
        const tree = await readTree();
        if (!tree) return;
        const bases = await Promise.all(files.map((f) => savedText(f.path, tree)));
        const bad = files.find((_, i) => bases[i] === undefined);
        if (bad) return set({ error: `${bad.path} couldn't be read, so nothing was loaded.` });
        const next = files.map(({ path, content }, i) => ({
          path,
          content,
          base: bases[i] ?? null,
          baseDigest: digestOf(tree),
        }));
        const names = new Set(next.map((b) => b.path));
        set({
          open: next[0]?.path ?? state.open,
          buffers: [...state.buffers.filter((b) => !names.has(b.path)), ...next],
          said: {
            tone: "neutral",
            text: `${plural(next.length, "file")} loaded as a draft. Nothing is saved yet.`,
          },
        });
      }),
    validate: () =>
      run("validate", async () => {
        const files = dirtyFiles(state.buffers);
        if (files.length === 0) return;
        const request: ConfigValidateRequest = { files, checkTeamPolicy: true };
        if (bytesOf(request) > MAX_REQUEST_BYTES)
          return set({ error: "These files are too large to check in one request." });
        const r = await client.validate(request);
        if (!r.ok) return set({ error: r.error });
        set({
          said: null,
          checked: {
            print: printOf(files),
            result: r.value,
          },
        });
      }),
    rehearse: (sample: Omit<ConfigRehearseRequest, "files">) =>
      run("rehearse", async () => {
        const files = dirtyFiles(state.buffers);
        const r = await client.rehearse({ ...sample, ...(files.length > 0 ? { files } : {}) });
        if (!r.ok) return set({ error: r.error });
        set({ rehearsed: { print: stampOf(files, sample), result: r.value } });
      }),
    route: (request: Omit<ConfigTestFilterRequest, "overrides">) =>
      run("route", async () => {
        const overrides = dirtyFiles(state.buffers);
        const r = await client.testFilter({
          ...request,
          ...(overrides.length > 0 ? { overrides } : {}),
        });
        if (!r.ok) return set({ error: r.error });
        set({ routed: { print: stampOf(overrides, request), result: r.value } });
      }),
    /** Settles one file that changed underneath. The result has to be validated again. */
    resolve: (path: string, keep: "mine" | "saved") => {
      const file = state.conflict?.files.find((f) => f.path === path);
      if (!file) return;
      const baseDigest = state.conflict?.digest ?? null;
      const rest = state.conflict?.files.filter((f) => f.path !== path) ?? [];
      set({
        checked: null,
        conflict: rest.length > 0 ? { digest: baseDigest, files: rest } : null,
        said: rest.length > 0 ? state.said : null,
        buffers: state.buffers.flatMap((b) => {
          if (b.path !== path) return [b];
          if (keep === "mine") return [{ ...b, base: file.saved, baseDigest }];
          return file.saved === null
            ? []
            : [{ path, base: file.saved, baseDigest, content: file.saved }];
        }),
      });
    },
    save: (mode: ConfigSaveMode, modes: readonly ConfigSaveMode[], proposal?: Proposal) => {
      const block = saveBlock(state, mode, modes);
      if (block) {
        set({ said: { tone: "blocked", text: block } });
        return Promise.resolve();
      }
      return run("save", async () => {
        const files = dirtyFiles(state.buffers);
        // What the edits were made on, never what is newest: that is the server's to compare
        const [began, ...others] = new Set(state.buffers.filter(isDirty).map((b) => b.baseDigest));
        if (others.length > 0) return conflicted(files);
        const request: ConfigApplyRequest = {
          files,
          mode,
          ...(isSha256(began) ? { expectedDigest: began } : {}),
          ...(proposal && mode === "pr"
            ? { branch: proposal.branch, prTitle: proposal.title, prBody: proposal.body }
            : {}),
        };
        if (bytesOf(request) > MAX_REQUEST_BYTES)
          return set({ error: "These files are too large to save in one request." });
        if (!request.expectedDigest) {
          // An older server compares nothing, so look at least once before writing
          const found = await drifted(files);
          if (!found || found.files.length > 0) return conflicted(files);
        }
        const r = await client.apply(request);
        if (!r.ok && r.status === 409) return conflicted(files);
        if (r.ok && r.value.mode === "pr") {
          const { pr } = r.value;
          const url = safeHref(pr?.url);
          return set({
            said: !pr
              ? { tone: "waiting", text: "The server didn't say what became of the proposal." }
              : pr.status === "opened"
                ? {
                    tone: "pass",
                    text: `Proposed on ${pr.branch}${pr.number ? ` as #${pr.number}` : ""}. Nothing here changes until it is merged.`,
                    ...(url ? { url } : {}),
                  }
                : {
                    tone: "waiting",
                    text: `The branch ${pr.branch} is prepared. No pull request is open yet.`,
                    ...(url ? { url } : {}),
                  },
          });
        }
        const back = await readBack(files);
        if (back && back.left.length === 0) {
          const running = state.tree?.revision;
          return set({
            checked: null,
            said: {
              tone: "pass",
              text: `Saved ${plural(files.length, "file")}.${
                running && !running.inSync ? " The factory uses them after a restart." : ""
              }`,
            },
          });
        }
        const why = r.ok ? "The server took the change" : r.error;
        // Markdown is written after YAML, so a failure can leave some of the files saved
        set({
          ...(back && back.written.length > 0 ? { checked: null } : {}),
          said: {
            tone: "fail",
            text: !back
              ? `${why}, and the files couldn't be read back. Some may be saved. Reload to compare them.`
              : back.written.length > 0
                ? `${why}. Saved: ${back.written.join(", ")}. Not saved: ${back.left.join(", ")}.`
                : `Nothing was saved: ${why}`,
          },
        });
      });
    },
  };
}

/* ------------------------------------------------------------------ paths for new worktrees */

export const MAX_COPIES = 64;

/** Why the daemon wouldn't copy this path into a new worktree, or null. The daemon's own rules. */
export function copyPathProblem(path: string): string | null {
  if (/[*?[\]{}]/.test(path)) return "Patterns aren't supported. Name each file or folder.";
  if (path.startsWith("!")) return "Exclusions aren't supported. Leave the path out instead.";
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return "Use a path inside the repository.";
  if (path.includes("\\")) return "Use / between folders.";
  if (/^\.git(?:\/|$)/i.test(path)) return "Nothing under .git is ever copied.";
  if (/[\r\n]/.test(path) || !path.trim() || !isRepositoryRelativePath(path))
    return "This isn't a plain path inside the repository.";
  return null;
}

export type IncludeList = {
  paths: string[];
  repeated: string[];
  problems: { line: number; text: string; why: string }[];
};
/** Reads a pasted include list. A line that isn't a plain path is reported and never guessed at. */
export function readIncludeList(text: string): IncludeList {
  const paths = new Set<string>();
  const repeated: string[] = [];
  const problems: IncludeList["problems"] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    if (raw.trim() === "" || raw.startsWith("#")) return;
    // A folder may be written with its slash. Anything else around the name could be part of it.
    const path = raw.length > 1 ? raw.replace(/\/$/, "") : raw;
    const why =
      raw !== raw.trim()
        ? "It begins or ends with a space. Remove it, or it is part of the name."
        : copyPathProblem(path);
    if (why) problems.push({ line: i + 1, text: raw, why });
    else if (paths.has(path)) repeated.push(path);
    else paths.add(path);
  });
  return { paths: [...paths], repeated, problems };
}

/* ------------------------------------------------------------------ prompts */

export const NEW_PROMPT: Prompt = {
  id: "",
  name: "",
  goal: "",
  scope: "",
  verification: "",
  doNotTouch: [],
};
const HEADINGS = [
  ["goal", "Goal"],
  ["scope", "Scope"],
  ["verification", "Verification"],
] as const;
const KEEP_OUT = "Do NOT touch";

/** The task exactly as an agent gets it. What must stay as it is comes last and in full. */
export function assemblePrompt(p: Omit<Prompt, "id" | "name">): string {
  const parts = HEADINGS.flatMap(([key, title]) =>
    p[key].trim() ? [`## ${title}\n${p[key].trim()}`] : [],
  );
  if (p.doNotTouch.length > 0)
    parts.push(`## ${KEEP_OUT}\n${p.doNotTouch.map((x) => `- ${x}`).join("\n")}`);
  return parts.join("\n\n");
}

/** The other way around. Text without our headings is all goal. */
export function readPrompt(text: string): Omit<Prompt, "id" | "name"> {
  const out = { goal: "", scope: "", verification: "", doNotTouch: [] as string[] };
  const names = [...HEADINGS.map(([, title]) => title), KEEP_OUT].join("|");
  const parts = text.split(new RegExp(`^## (${names})[ \\t]*$`, "m"));
  out.goal = (parts[0] ?? "").trim();
  for (let i = 1; i < parts.length; i += 2) {
    const body = (parts[i + 1] ?? "").trim();
    const key = HEADINGS.find(([, title]) => title === parts[i])?.[0];
    if (key) out[key] = [out[key], body].filter(Boolean).join("\n\n");
    else
      out.doNotTouch.push(
        ...body.split("\n").flatMap((l) => {
          const item = l.replace(/^\s*-\s+/, "").trim();
          return item ? [item] : [];
        }),
      );
  }
  return out;
}

/** Places somebody still has to fill in. */
export const openPlaceholders = (text: string): string[] => [
  ...new Set(text.match(/\{\{[^{}]*\}\}|<[A-Z][A-Z0-9_ -]*>|\bTODO\b/g) ?? []),
];

export const promptTask = (p: Prompt, repo: string): WorkItemCreateRequest => ({
  title: p.name.trim(),
  body: assemblePrompt(p),
  ...(repo ? { repo } : {}),
});

/* ------------------------------------------------------------------ usage */

export type ModelUse = {
  model: string;
  runs: number;
  usd: number;
  /** Null: at least one run didn't report it, so a total would be too low */
  inputTokens: number | null;
  outputTokens: number | null;
};
/** What each model cost in the window, counting only the newest version of every entry. */
export function modelUse(ledger: LedgerResponse, since: number | null): ModelUse[] {
  const newest = new Map<string, LedgerResponse[number]>();
  for (const e of ledger) {
    const was = newest.get(e.id);
    if (!was || e.version > was.version) newest.set(e.id, e);
  }
  const use = new Map<string, ModelUse>();
  const plus = (sum: number | null, n: number | undefined) =>
    sum === null || n === undefined ? null : sum + n;
  for (const e of newest.values()) {
    if (since !== null && Date.parse(e.finishedAt ?? e.updatedAt) < since) continue;
    for (const c of e.cost.byModel) {
      const was = use.get(c.model) ?? {
        model: c.model,
        runs: 0,
        usd: 0,
        inputTokens: 0,
        outputTokens: 0,
      };
      use.set(c.model, {
        model: c.model,
        runs: was.runs + 1,
        usd: was.usd + c.usd,
        inputTokens: plus(was.inputTokens, c.inputTokens),
        outputTokens: plus(was.outputTokens, c.outputTokens),
      });
    }
  }
  return [...use.values()].sort((a, b) => b.usd - a.usd || a.model.localeCompare(b.model));
}

/* ------------------------------------------------------------------ small views */

function Lines({ lines, label }: { lines: readonly string[]; label: string }) {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: a region that scrolls has to be reachable
    <section className="sf-yc__diff" aria-label={label} tabIndex={0}>
      {lines.map((line, i) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one text, in their order
          key={i}
          data-kind={line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : undefined}
        >
          {line || " "}
        </div>
      ))}
    </section>
  );
}

/** The changed lines between two texts, each with a sign, so the color only repeats it. */
export const changedLines = (before: string, after: string): string[] =>
  diffLines(before, after).flatMap((l) =>
    l.kind === "same" ? [] : [`${l.kind === "add" ? "+" : "-"} ${l.text}`],
  );

function Diagnostics({
  id,
  items,
  onOpen,
}: {
  id: string;
  items: readonly ConfigDiagnostic[];
  onOpen: (path: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <ul id={id} className="sf-fv__plain" aria-label="Problems">
      {items.map((d) => (
        <li key={`${d.path}|${d.pointer}|${d.code}|${d.message}`} className="sf-fx-row">
          <Status tone={d.severity === "error" ? "fail" : "waiting"}>
            {d.severity === "error" ? "Error" : "Warning"}
          </Status>
          <button type="button" className="sf-link" onClick={() => onOpen(d.path)}>
            {d.path}
            {d.pointer && ` ${d.pointer}`}
          </button>
          <span>
            {d.message} <code>{d.code}</code>
          </span>
        </li>
      ))}
    </ul>
  );
}

function SaidNote({ said }: { said: Said | null }) {
  if (!said) return null;
  return (
    <div
      className="sf-fx-note sf-s"
      data-s={said.tone}
      role={said.tone === "fail" || said.tone === "stale" ? "alert" : "status"}
    >
      <Icon name={said.tone === "pass" ? "check" : said.tone === "neutral" ? "note" : "warn"} />
      <span>{said.text}</span>
      {said.url && (
        <a href={said.url} target="_blank" rel="noreferrer">
          Open it
        </a>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ setup and environments */

const CHECK_TEXT: Record<Check["state"], { tone: Tone; text: string }> = {
  ready: { tone: "pass", text: "Ready" },
  missing: { tone: "fail", text: "Missing" },
  unknown: { tone: "neutral", text: "Not known" },
  checking: { tone: "running", text: "Checking" },
};

function Environment({ props, hold }: { props: Props; hold: string | null }) {
  const { checks, selectedTool, onRemedy, onReturnToGate, onReload } = props;
  const [picked, setPicked] = useState<string | null>(selectedTool);
  const row = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!selectedTool) return;
    setPicked(selectedTool);
    row.current?.focus();
  }, [selectedTool]);
  const check = checks.find((c) => c.id === picked) ?? checks[0];
  const open = checks.filter((c) => c.state === "missing").length;
  return (
    <>
      <p role="status">
        {checks.length === 0
          ? "Nothing about this machine was reported."
          : open > 0
            ? `${plural(open, "thing")} missing.`
            : "Nothing is known to be missing."}
      </p>
      <div className="sf-yc__setup">
        <ul className="sf-yc__checks" aria-label="Setup checks">
          {checks.map((c) => (
            <li key={c.id}>
              <button
                ref={c.id === selectedTool ? row : undefined}
                type="button"
                aria-current={c === check ? "true" : undefined}
                onClick={() => setPicked(c.id)}
              >
                <span>{c.label}</span>
                <Status tone={CHECK_TEXT[c.state].tone}>{CHECK_TEXT[c.state].text}</Status>
              </button>
            </li>
          ))}
        </ul>
        {check && (
          <Card as="section" aria-label={check.label}>
            <CardHeader
              title={check.label}
              action={
                <Status tone={CHECK_TEXT[check.state].tone}>{CHECK_TEXT[check.state].text}</Status>
              }
            />
            <CardContent className="sf-fv__stack">
              <p>{check.detail}</p>
              {check.remedy && check.state !== "ready" && (
                <>
                  <CodeBlock code={check.remedy} language="bash" wrap filename="Run it yourself" />
                  <p className="sf-muted">
                    This page installs nothing. Run it on the machine where the checks run, then
                    check again.
                  </p>
                </>
              )}
              <div className="sf-fx-row">
                {onRemedy && check.remedy && check.state !== "ready" && (
                  <Button size="sm" onClick={() => onRemedy(check.id)}>
                    Open the guide
                  </Button>
                )}
                <Button size="sm" variant="secondary" onClick={onReload}>
                  Check again
                </Button>
                {onReturnToGate && (
                  <Button size="sm" variant="ghost" onClick={onReturnToGate}>
                    Back to the check that needs it
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>
        )}
      </div>
      <WorktreeFile props={props} hold={hold} />
    </>
  );
}

type CopyDraft = { base: Sha256 | null; paths: readonly string[] };
const NOTHING: readonly string[] = [];

function WorktreeFile({ props, hold }: { props: Props; hold: string | null }) {
  const { hooks, repo, state, onEnvCopy, onReload } = props;
  const [draft, write] = useKept<CopyDraft | null>(keyOf("env-copy", repo), null);
  const [importing, setImporting] = useState(false);
  const saving = useHandoff(state, "config", keyOf("env-copy", repo), (sent) =>
    write((d) => (d === sent ? null : d)),
  );
  if (!hooks)
    return (
      <Card as="section" aria-label="New worktrees">
        <CardHeader title="New worktrees" description=".factory/worktree.yaml" />
        <CardContent>
          <p className="sf-muted">This factory doesn't serve the worktree file.</p>
        </CardContent>
      </Card>
    );
  const saved = hooks.value.envCopy ?? NOTHING;
  const paths = draft?.paths ?? saved;
  const added = paths.filter((p) => !saved.includes(p));
  const removed = saved.filter((p) => !paths.includes(p));
  const changed = added.length + removed.length > 0 || paths.join("\0") !== saved.join("\0");
  const moved = draft !== null && draft.base !== hooks.digest;
  const tooMany = paths.length > MAX_COPIES;
  const why = !onEnvCopy
    ? "This file is read only here."
    : (hold ??
      (moved
        ? "The file changed since you began. Look at both lists first."
        : tooMany
          ? `At most ${MAX_COPIES} paths. Take ${paths.length - MAX_COPIES} out.`
          : null));
  const edit = (next: readonly string[]) =>
    write((d) => ({ base: d ? d.base : hooks.digest, paths: next }));
  const kept: { name: string; items: readonly string[] }[] = [
    { name: "Run after it is created", items: hooks.value.postCreate ?? [] },
    { name: "Run before it is removed", items: hooks.value.preRemove ?? [] },
    {
      name: "Shared caches",
      items: (hooks.value.sharedCaches ?? []).map((c) =>
        c.strategy ? `${c.path} (${c.strategy})` : c.path,
      ),
    },
  ];
  return (
    <Card as="section" aria-label="New worktrees">
      <CardHeader
        title="New worktrees"
        description={
          hooks.digest
            ? ".factory/worktree.yaml"
            : ".factory/worktree.yaml, which doesn't exist yet"
        }
      />
      <CardContent className="sf-fv__stack">
        <TagInput
          label="Copy into each new worktree"
          hint="Untracked files such as .env. Only the names are shown here, never what is in them."
          value={[...paths]}
          disabled={!onEnvCopy || saving.blocked}
          placeholder="Add a path"
          validate={(p) => copyPathProblem(p) ?? true}
          onChange={edit}
        />
        <div className="sf-fx-row">
          <Button
            size="sm"
            variant="secondary"
            disabled={!onEnvCopy || saving.blocked}
            onClick={() => setImporting(true)}
          >
            Import .worktreeinclude
          </Button>
        </div>
        {moved && (
          <div className="sf-fx-note sf-s" data-s="stale" role="alert">
            <Icon name="warn" />
            <div>
              <p>Somebody saved this file after you began. Your list is kept.</p>
              <p>Saved now: {saved.join(", ") || "nothing"}</p>
              <p>Yours: {paths.join(", ") || "nothing"}</p>
            </div>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => write((d) => d && { ...d, base: hooks.digest })}
            >
              Keep my list
            </Button>
            <Button size="sm" variant="ghost" onClick={() => write(() => null)}>
              Use the saved list
            </Button>
          </div>
        )}
        {changed && (
          <Lines
            label="Changes to the list"
            lines={[...removed.map((p) => `- ${p}`), ...added.map((p) => `+ ${p}`)]}
          />
        )}
        {saving.refused && (
          <p className="sf-fx-note sf-s" data-s="fail" role="alert">
            <Icon name="warn" /> <span>Nothing was saved: {state.error}</span>
          </p>
        )}
        <OutcomeNote
          outcome={saving.unsure}
          state={state}
          onReload={onReload}
          onArrived={saving.arrived}
          onLost={saving.lost}
        />
        <div className="sf-fx-row">
          <Button
            size="sm"
            loading={saving.waiting}
            disabled={!changed || why !== null || saving.blocked}
            onClick={() => {
              if (!onEnvCopy || why || !changed) return;
              const sent = draft ?? { base: hooks.digest, paths };
              write(() => sent);
              if (saving.start(sent)) onEnvCopy(sent.base, [...sent.paths]);
            }}
          >
            Save the list
          </Button>
          {draft && (
            <Button size="sm" variant="ghost" onClick={() => write(() => null)}>
              Discard
            </Button>
          )}
          {changed && why && <span className="sf-muted">{why}</span>}
        </div>
        <p className="sf-muted">It applies to worktrees made from now on.</p>
        <dl className="sf-yc__kept">
          {kept.map(({ name, items }) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>
                {items.length === 0 ? (
                  <span className="sf-muted">None</span>
                ) : (
                  <ul className="sf-fv__plain">
                    {items.map((x) => (
                      <li key={x}>
                        <code>{x}</code>
                      </li>
                    ))}
                  </ul>
                )}
              </dd>
            </div>
          ))}
        </dl>
        <p className="sf-muted">
          Commands and caches are kept exactly as they are when you save the list. Commands run on
          your machine, so they only change in the repository.
        </p>
      </CardContent>
      {importing && (
        <ImportPaths
          have={paths}
          onClose={() => setImporting(false)}
          onTake={(more) => {
            setImporting(false);
            edit([...paths, ...more]);
          }}
        />
      )}
    </Card>
  );
}

function FilePick({ label, onText }: { label: string; onText: (text: string) => void }) {
  const id = useId();
  return (
    <p className="sf-yc__pick">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="file"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void file.text().then(onText, () => {});
        }}
      />
    </p>
  );
}

function ImportPaths({
  have,
  onClose,
  onTake,
}: {
  have: readonly string[];
  onClose: () => void;
  onTake: (paths: string[]) => void;
}) {
  const [text, setText] = useState("");
  const list = readIncludeList(text);
  const fresh = list.paths.filter((p) => !have.includes(p));
  const over = have.length + fresh.length - MAX_COPIES;
  return (
    <Dialog
      open
      className="sf-fsh__dialog"
      width={620}
      title="Import .worktreeinclude"
      description="Paste the file or choose it. It is read here and sent nowhere."
      onOpenChange={(open) => !open && onClose()}
      footer={
        <>
          <Button size="sm" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={fresh.length === 0 || over > 0} onClick={() => onTake(fresh)}>
            {list.problems.length > 0
              ? `Add ${plural(fresh.length, "path")}, leave ${plural(list.problems.length, "line")} out`
              : `Add ${plural(fresh.length, "path")}`}
          </Button>
        </>
      }
    >
      <div className="sf-fv">
        <FilePick label="File" onText={setText} />
        <TextArea
          label="Paths, one on each line"
          minRows={6}
          maxRows={12}
          value={text}
          inputClassName="sf-yc__code"
          onChange={(e) => setText(e.target.value)}
        />
        {fresh.length > 0 && <Lines label="Paths to add" lines={fresh.map((p) => `+ ${p}`)} />}
        {list.problems.length > 0 && (
          <ul className="sf-fv__plain" aria-label="Lines that can't be used">
            {list.problems.map((p) => (
              <li key={p.line} className="sf-fx-row">
                <Status tone="fail">Line {p.line}</Status>
                <span>
                  <code>{p.text}</code> {p.why}
                </span>
              </li>
            ))}
          </ul>
        )}
        {(list.repeated.length > 0 || fresh.length < list.paths.length) && (
          <p className="sf-muted">
            {plural(list.repeated.length + list.paths.length - fresh.length, "path")} already in the
            list.
          </p>
        )}
        {over > 0 && (
          <p className="sf-fx-note sf-s" data-s="fail" role="alert">
            <Icon name="warn" /> At most {MAX_COPIES} paths fit. Take {over} out.
          </p>
        )}
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ the files */

function GeneratedFiles({
  title,
  generated,
  session,
  onClose,
}: {
  title: string;
  generated: Generated;
  session: ConfigSession;
  onClose: () => void;
}) {
  const { tree, buffers } = session.get();
  const rows = generated.files.map((f) => {
    const problem = configPathProblem(f.path);
    const exists = tree?.entries.some((e) => e.path === f.path) ?? false;
    const edited = buffers.some((b) => b.path === f.path && isDirty(b));
    return { ...f, problem, exists, edited };
  });
  // Nothing that exists is replaced without a click on it
  const [chosen, choose] = useState<readonly string[]>(() =>
    rows.filter((r) => !r.problem && !r.exists && !r.edited).map((r) => r.path),
  );
  const [shown, show] = useState(rows[0]?.path ?? null);
  const file = rows.find((r) => r.path === shown);
  return (
    <Dialog
      open
      className="sf-fsh__dialog"
      width={820}
      title={title}
      description="A preview. Nothing is written until you validate and save."
      onOpenChange={(open) => !open && onClose()}
      footer={
        <>
          <Button size="sm" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={chosen.length === 0}
            onClick={() => {
              onClose();
              void session.take(
                rows
                  .filter((r) => chosen.includes(r.path))
                  .map(({ path, content }) => ({ path, content })),
              );
            }}
          >
            Load {plural(chosen.length, "file")} as a draft
          </Button>
        </>
      }
    >
      <div className="sf-fv">
        <Diagnostics id="generated-problems" items={generated.diagnostics} onOpen={show} />
        {rows.length === 0 && <p>No files were generated.</p>}
        <ul className="sf-fv__plain" aria-label="Generated files">
          {rows.map((r) => (
            <li key={r.path} className="sf-fx-row">
              <Checkbox
                label={r.path}
                description={
                  r.problem ??
                  (r.edited
                    ? "Replaces your unsaved edits"
                    : r.exists
                      ? "Replaces the saved file"
                      : "New")
                }
                checked={chosen.includes(r.path)}
                disabled={r.problem !== null}
                onChange={(e) =>
                  choose((now) =>
                    e.target.checked ? [...now, r.path] : now.filter((p) => p !== r.path),
                  )
                }
              />
              <Button size="sm" variant="ghost" onClick={() => show(r.path)}>
                Show
              </Button>
            </li>
          ))}
        </ul>
        {file && <CodeBlock code={file.content} filename={file.path} maxHeight="40vh" />}
      </div>
    </Dialog>
  );
}

function ConflictPanel({ session, conflict }: { session: ConfigSession; conflict: Conflict }) {
  const { buffers } = session.get();
  return (
    <section className="sf-fv__stack" aria-label="Files that changed underneath">
      {conflict.files.map(({ path, saved }) => {
        const mine = buffers.find((b) => b.path === path)?.content ?? "";
        return (
          <Card key={path} as="section" aria-label={path}>
            <CardHeader
              title={path}
              description={
                saved === null
                  ? "It was deleted after you opened it"
                  : "What saving yours would change in the version that is saved now"
              }
              action={<Status tone="stale">Changed</Status>}
            />
            <CardContent className="sf-fv__stack">
              <Lines label={`Changes in ${path}`} lines={changedLines(saved ?? "", mine)} />
              <div className="sf-fx-row">
                <Button size="sm" variant="secondary" onClick={() => session.resolve(path, "mine")}>
                  Replace it with mine
                </Button>
                <Button size="sm" variant="ghost" onClick={() => session.resolve(path, "saved")}>
                  Drop mine, keep the saved one
                </Button>
              </div>
            </CardContent>
          </Card>
        );
      })}
    </section>
  );
}

const outcomeTone = (status: ConfigRehearsal["status"]): Tone =>
  status === "succeeded" ? "pass" : status === "blocked" ? "blocked" : "waiting";

function RehearsalResult({ rehearsal: r }: { rehearsal: ConfigRehearsal }) {
  const last = r.risk[r.risk.length - 1];
  return (
    <div className="sf-fv__stack">
      <p className="sf-fx-row" role="status">
        <Status tone={outcomeTone(r.status)}>{r.status.replaceAll("_", " ")}</Status>
        <span>
          {r.workflow.name} v{r.workflow.version}
          {last && ` · ${last.tier} risk, set by ${last.setBy}`}
          {r.reason && ` · ${r.reason}`}
        </span>
      </p>
      {r.blocked && (
        <p className="sf-fx-note sf-s" data-s="blocked">
          <Icon name="lock" />
          <span>
            Stops{r.blocked.stage ? ` at ${r.blocked.stage}` : ""}: {r.blocked.detail}
          </span>
        </p>
      )}
      {!r.replayMatches && (
        <p className="sf-fx-note sf-s" data-s="fail" role="alert">
          <Icon name="warn" /> Replaying the events gave another result. Don't rely on this one.
        </p>
      )}
      <div className="sf-fx-scroll">
        <table className="sf-table">
          <thead>
            <tr>
              <th scope="col">Stage</th>
              <th scope="col">Kind</th>
              <th scope="col">What happens</th>
            </tr>
          </thead>
          <tbody>
            {r.stages.map((s) => {
              const gates = r.gatePasses.find(
                (g) => g.stage === s.stage && g.attempt === s.attempt,
              );
              const asks = r.approvals.filter(
                (a) => a.stage === s.stage && a.attempt === s.attempt,
              );
              const again = r.retries.find((x) => x.stage === s.stage && x.attempt === s.attempt);
              return (
                <tr key={`${s.stage}|${s.attempt}`}>
                  <th scope="row">
                    {s.stage}
                    {s.attempt > 1 && ` (attempt ${s.attempt})`}
                  </th>
                  <td>{s.kind?.replaceAll("_", " ") ?? "Not known"}</td>
                  <td>
                    {!s.entered &&
                      `Skipped: ${s.skippedReason?.replaceAll("_", " ") ?? "no reason"}`}
                    {s.entered && !gates && asks.length === 0 && !again && "Runs"}
                    {again && <p>Tried again after {again.gate ?? again.cause}</p>}
                    {gates && (
                      <p>
                        {gates.results.map((g) => `${g.gate}: ${g.result}`).join(", ") ||
                          gates.outcome}
                        {gates.stoppedAt && `. Stops at ${gates.stoppedAt}`}
                      </p>
                    )}
                    {asks.map((a) => (
                      <div key={a.policy}>
                        <p>
                          {a.policy}:{" "}
                          {a.required
                            .map(
                              (q) =>
                                `${q.count} from ${q.group} (${q.eligible.join(", ") || "nobody is eligible"})`,
                            )
                            .join("; ")}
                        </p>
                        {a.excluded.length > 0 && (
                          <p className="sf-muted">Can't decide it: {a.excluded.join(", ")}</p>
                        )}
                        {a.blocked && <p>Can't open: {a.blocked}</p>}
                      </div>
                    ))}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="sf-muted">A simulation. No agent ran and nothing was written.</p>
    </div>
  );
}

type Sample = {
  title: string;
  body: string;
  labels: string[];
  workflow: string;
  scenario: string;
};
const NO_SAMPLE: Sample = { title: "", body: "", labels: [], workflow: "", scenario: "" };
/** The rehearsal the form asks for as it stands. */
export const sampleOf = (form: Sample, repo: string): Omit<ConfigRehearseRequest, "files"> => ({
  title: form.title.trim(),
  ...(form.body.trim() ? { body: form.body } : {}),
  ...(form.labels.length > 0 ? { labels: form.labels } : {}),
  ...(repo ? { repo } : {}),
  ...(form.workflow ? { workflow: form.workflow } : {}),
  ...(form.scenario.trim() ? { scenario: form.scenario } : {}),
});

function Rehearse({
  props,
  session,
  s,
  files,
}: {
  props: Props;
  session: ConfigSession;
  s: StudioState;
  files: Draft;
}) {
  const [form, setForm] = useKept<Sample>(keyOf("sample", props.repo), NO_SAMPLE);
  const edit = (change: Partial<Sample>) => setForm((f) => ({ ...f, ...change }));
  const off = s.busy !== null || !form.title.trim();
  const sample = sampleOf(form, props.repo);
  const start = () => {
    if (!off) void session.rehearse(sample);
  };
  const old = s.rehearsed !== null && s.rehearsed.print !== stampOf(files, sample);
  return (
    <Card as="section" aria-label="Rehearse">
      <CardHeader
        title="Rehearse"
        description="Walks a made-up task through these files. No agent runs."
      />
      <CardContent className="sf-fv__stack">
        <form
          className="sf-fv__stack"
          onSubmit={(e) => {
            e.preventDefault();
            start();
          }}
          onKeyDown={(e) => {
            const press = pressOf(e);
            if (press.key !== "Enter" || !hasMod(press, isMac()) || press.repeat) return;
            e.preventDefault();
            start();
          }}
        >
          <TextField
            label="Title of the task"
            value={form.title}
            onChange={(e) => edit({ title: e.target.value })}
          />
          <div className="sf-fsh__pair">
            <Select
              label="Workflow"
              value={form.workflow}
              options={[
                { value: "", label: "The one its labels start" },
                ...props.workflows.map((w) => ({
                  value: `${w.name}@${w.version}`,
                  label: `${w.name} v${w.version}`,
                })),
              ]}
              onChange={(workflow) => edit({ workflow })}
            />
            <TagInput
              label="Labels"
              optional
              value={form.labels}
              onChange={(labels) => edit({ labels })}
            />
          </div>
          <TextArea
            label="Details"
            optional
            minRows={2}
            value={form.body}
            onChange={(e) => edit({ body: e.target.value })}
          />
          <TextArea
            label="Scenario"
            optional
            hint="What the simulated agents, checks and people do, for example gates: [failed, satisfied]"
            minRows={2}
            value={form.scenario}
            inputClassName="sf-yc__code"
            onChange={(e) => edit({ scenario: e.target.value })}
          />
          <div className="sf-fx-row">
            <Button
              type="submit"
              size="sm"
              variant="secondary"
              loading={s.busy === "rehearse"}
              disabled={off}
              aria-keyshortcuts="Meta+Enter Control+Enter"
            >
              Rehearse
            </Button>
          </div>
        </form>
        {s.rehearsed && (
          <div data-stale={old || undefined} className="sf-fv__stack">
            {old && (
              <p className="sf-fx-note sf-s" data-s="stale" role="status">
                <Icon name="warn" /> The files or the task changed since this was rehearsed.
              </p>
            )}
            <Diagnostics
              id="rehearsal-problems"
              items={s.rehearsed.result.diagnostics}
              onOpen={(path) => void session.open(path)}
            />
            {s.rehearsed.result.rehearsal ? (
              <RehearsalResult rehearsal={s.rehearsed.result.rehearsal} />
            ) : (
              <p role="alert">The files don't compile, so nothing was rehearsed.</p>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

type Route = { source: string; payload: string; labels: string[]; risk: string };
const NO_ROUTE: Route = { source: "github.issue_labeled", payload: "{}", labels: [], risk: "" };
const RISKS = ["low", "medium", "high"] as const;
/** The test the form asks for as it stands, or null while the event can't be read. */
export function routeOf(form: Route): Omit<ConfigTestFilterRequest, "overrides"> | null {
  let payload: unknown;
  try {
    payload = JSON.parse(form.payload);
  } catch {
    return null;
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const risk = RISKS.find((r) => r === form.risk);
  return {
    source: form.source,
    payload: payload as Record<string, unknown>,
    workItem: { labels: form.labels, ...(risk ? { riskTier: risk } : {}) },
  };
}

function Routing({
  props,
  session,
  s,
  files,
}: {
  props: Props;
  session: ConfigSession;
  s: StudioState;
  files: Draft;
}) {
  const [form, setForm] = useKept<Route>(keyOf("route", props.repo), NO_ROUTE);
  const [problem, setProblem] = useState<string | null>(null);
  const edit = (change: Partial<Route>) => setForm((f) => ({ ...f, ...change }));
  const sources = [
    ...new Set([NO_ROUTE.source, ...props.workflows.flatMap((w) => w.intake.map((i) => i.source))]),
  ];
  const request = routeOf(form);
  const start = () => {
    setProblem(request ? null : "The event has to be a JSON object.");
    if (request) void session.route(request);
  };
  const old = s.routed !== null && s.routed.print !== stampOf(files, request);
  return (
    <Card as="section" aria-label="Test routing">
      <CardHeader
        title="Test routing"
        description="Which workflow an event starts, and which model each router picks."
      />
      <CardContent className="sf-fv__stack">
        <div className="sf-fsh__pair">
          <Select
            label="Event"
            value={form.source}
            options={sources.map((x) => ({ value: x, label: x }))}
            onChange={(source) => edit({ source })}
          />
          <Select
            label="Risk"
            value={form.risk}
            options={[
              { value: "", label: "Not set" },
              ...RISKS.map((r) => ({ value: r, label: r })),
            ]}
            onChange={(risk) => edit({ risk })}
          />
        </div>
        <TagInput
          label="Labels"
          optional
          value={form.labels}
          onChange={(labels) => edit({ labels })}
        />
        <TextArea
          label="What the event carries"
          hint="JSON"
          minRows={2}
          value={form.payload}
          error={problem}
          inputClassName="sf-yc__code"
          onChange={(e) => edit({ payload: e.target.value })}
        />
        <Button
          size="sm"
          variant="secondary"
          loading={s.busy === "route"}
          disabled={s.busy !== null}
          onClick={start}
        >
          Test routing
        </Button>
        {s.routed && (
          <div className="sf-fv__stack" data-stale={old || undefined}>
            {old && (
              <p className="sf-fx-note sf-s" data-s="stale" role="status">
                <Icon name="warn" /> The files or the event changed since this was tested.
              </p>
            )}
            <ul className="sf-fv__plain" aria-label="Intake">
              {s.routed.result.matches.map((m) => (
                <li key={m.id} className="sf-fx-row">
                  <Status tone={m.matched ? "pass" : "neutral"}>
                    {m.matched ? "Matches" : "No match"}
                  </Status>
                  <span>
                    <strong>{m.id}</strong> starts {m.workflow}.{" "}
                    <span className="sf-muted">{m.reasons.join(". ")}</span>
                  </span>
                </li>
              ))}
              {s.routed.result.matches.length === 0 && (
                <li className="sf-muted">No intake source is configured.</li>
              )}
            </ul>
            <ul className="sf-fv__plain" aria-label="Routers">
              {s.routed.result.routers.map((r) => (
                <li key={r.router} className="sf-fx-row">
                  <Status tone={r.ok ? "pass" : "fail"}>{r.ok ? "Resolved" : "Failed"}</Status>
                  <span>
                    <strong>{r.router}</strong>{" "}
                    {r.decision
                      ? `picks ${r.decision.resolvedModel}${r.decision.resolvedHarness ? ` in ${r.decision.resolvedHarness}` : ""}. ${r.decision.reason}`
                      : r.error}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function Presets({
  presets,
  off,
  onPick,
}: {
  presets: Props["presets"];
  off: string | null;
  onPick: (level: Level) => void;
}) {
  const [level, setLevel] = useState<Level | null>(null);
  const preset = presets.find((p) => p.level === level) ?? presets[0];
  if (!preset) return null;
  return (
    <Card as="section" aria-label="Maturity presets">
      <CardHeader
        title="How much runs without you"
        description="Six starting points. Choosing one only writes a draft for you to review."
      />
      <CardContent className="sf-fv__stack">
        <SegmentedControl
          aria-label="Maturity level"
          value={String(preset.level)}
          options={presets.map((p) => ({ value: String(p.level), label: `L${p.level}` }))}
          onChange={(v) => setLevel(presets.find((p) => String(p.level) === v)?.level ?? null)}
        />
        <h4>
          L{preset.level} · {preset.label}
        </h4>
        <ul className="sf-yc__effects">
          {preset.effects.map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ul>
        <div className="sf-fx-row">
          <Button
            size="sm"
            variant="secondary"
            disabled={off !== null}
            onClick={() => onPick(preset.level)}
          >
            Preview the changes
          </Button>
          {off && <span className="sf-muted">{off}</span>}
        </div>
      </CardContent>
    </Card>
  );
}

const newBranch = () => `factory/config-${Date.now().toString(36)}`;

function ProposeDialog({
  files,
  onClose,
  onSend,
}: {
  files: Draft;
  onClose: () => void;
  onSend: (proposal: Proposal) => void;
}) {
  const [form, setForm] = useState<Proposal>(() => ({
    branch: newBranch(),
    title: `chore(factory): update ${files.length === 1 ? files[0]?.path : `${files.length} configuration files`}`,
    body: files.map((f) => `- .factory/${f.path}`).join("\n"),
  }));
  const ready = form.branch.trim() !== "" && form.title.trim() !== "";
  return (
    <Dialog
      open
      className="sf-fsh__dialog"
      width={620}
      title="Propose as a pull request"
      description="The files saved here stay as they are until it is merged."
      onOpenChange={(open) => !open && onClose()}
      footer={
        <>
          <Button size="sm" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={!ready} onClick={() => onSend(form)}>
            Propose {plural(files.length, "file")}
          </Button>
        </>
      }
    >
      <div className="sf-fv">
        <TextField
          label="Branch"
          value={form.branch}
          onChange={(e) => setForm({ ...form, branch: e.target.value })}
        />
        <TextField
          label="Title"
          value={form.title}
          onChange={(e) => setForm({ ...form, title: e.target.value })}
        />
        <TextArea
          label="Description"
          minRows={3}
          value={form.body}
          onChange={(e) => setForm({ ...form, body: e.target.value })}
        />
      </div>
    </Dialog>
  );
}

type Making = { title: string; generated: Generated };

function Files({
  props,
  session,
  hold,
  generate,
}: {
  props: Props;
  session: ConfigSession;
  hold: string | null;
  generate: (request: Generate, title: string) => void;
}) {
  const id = useId();
  const s = useSyncExternalStore(session.subscribe, session.get, session.get);
  const narrow = useMedia("(max-width: 900px)");
  const [dialog, setDialog] = useState<"import" | "new" | "propose" | "save" | null>(null);
  const files = dirtyFiles(s.buffers);
  const print = printOf(files);
  const checked = s.checked?.print === print ? s.checked.result : null;
  const problems = checked?.diagnostics ?? [];
  const buffer = s.buffers.find((b) => b.path === s.open);
  const mine = problems.filter((d) => d.path === buffer?.path);
  const revision = s.tree?.revision;
  const offline = hold ?? (props.onGenerate ? null : "This factory can't generate files.");
  const validate = () => {
    if (!hold && files.length > 0) void session.validate();
  };
  const onKey = (e: ReactKeyboardEvent) => {
    const press = pressOf(e);
    if (press.key.toLowerCase() !== "s" || !hasMod(press, isMac()) || press.altKey) return;
    e.preventDefault();
    if (!press.repeat) validate();
  };
  const nodes = useMemo(() => {
    const drafts = new Map(s.buffers.filter(isDirty).map((b) => [b.path, b]));
    const saved = groupConfigTree(s.tree?.entries ?? []).map((g) => ({
      id: `group:${g.category}`,
      label: g.label,
      children: g.entries.map((entry) => ({
        id: entry.path,
        label: entry.path,
        ...(drafts.has(entry.path) ? { meta: "Edited" } : {}),
      })),
    }));
    const known = new Set(s.tree?.entries.map((e) => e.path));
    const fresh = [...drafts.keys()].filter((p) => !known.has(p));
    return fresh.length === 0
      ? saved
      : [
          {
            id: "group:new",
            label: "Not saved yet",
            children: fresh.map((p) => ({ id: p, label: p, meta: "New" })),
          },
          ...saved,
        ];
  }, [s.tree, s.buffers]);

  const atomic = hold ?? saveBlock(s, "atomic", props.modes);
  const propose = hold ?? saveBlock(s, "pr", props.modes);
  const offersPr = s.tree?.supportedModes.includes("pr") && props.modes.includes("pr");
  const tree = (
    <TreeView
      aria-label="Files in .factory/"
      items={nodes}
      defaultExpanded={nodes.map((n) => n.id)}
      key={nodes.map((n) => n.id).join("|")}
      selected={s.open}
      emptyText="No files"
      onSelect={(path) => {
        if (!path.startsWith("group:")) void session.open(path);
      }}
    />
  );

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: catches the save key of everything inside
    <div className="sf-fv__stack" onKeyDown={onKey}>
      <div className="sf-fx-row">
        {revision && (
          <Status tone={revision.inSync ? "pass" : "stale"}>
            {revision.inSync ? "The factory runs these files" : "Restart required"}
          </Status>
        )}
        {revision && !revision.inSync && (
          <span className="sf-muted">
            Saved but not running yet: {revision.changedPaths.join(", ")}
          </span>
        )}
        {s.tree && !s.tree.writable && <Status tone="blocked">Read only</Status>}
        <span className="sf-fv__push" />
        <Button
          size="sm"
          variant="ghost"
          loading={s.busy === "tree"}
          disabled={s.busy !== null}
          onClick={() => void session.load()}
        >
          Reload
        </Button>
        <Button
          size="sm"
          variant="secondary"
          disabled={offline !== null}
          title={offline ?? undefined}
          onClick={() => generate({ kind: "init" }, "Starter .factory/")}
        >
          Generate starter .factory/
        </Button>
        <Button
          size="sm"
          variant="secondary"
          disabled={offline !== null}
          title={offline ?? undefined}
          onClick={() => setDialog("import")}
        >
          Import WORKFLOW.md
        </Button>
        <Button size="sm" variant="secondary" onClick={() => setDialog("new")}>
          New file
        </Button>
      </div>
      {s.error && (
        <p className="sf-fx-note sf-s" data-s="fail" role="alert">
          <Icon name="warn" /> <span>{s.error}</span>
        </p>
      )}
      <SaidNote said={s.said} />
      {s.conflict && <ConflictPanel session={session} conflict={s.conflict} />}
      {!s.tree && s.busy === "tree" ? (
        <Loading label="Loading the files">
          <Skeleton height={320} />
        </Loading>
      ) : s.tree && s.tree.entries.length === 0 && s.buffers.length === 0 ? (
        <EmptyState
          title="There is no .factory/ yet"
          text={
            s.tree.writable
              ? "Generate a starter from this repository, or import a workflow you already have."
              : "This factory serves no configuration from here, and it is read only."
          }
        />
      ) : (
        <div className="sf-yc__files">
          {narrow ? (
            <details className="sf-yc__tree">
              <summary>{s.open ?? "Choose a file"}</summary>
              {tree}
            </details>
          ) : (
            <div className="sf-yc__tree">{tree}</div>
          )}
          <section className="sf-yc__editor" aria-label="Editor">
            {buffer ? (
              <>
                <div className="sf-yc__name">
                  <code>.factory/{buffer.path}</code>
                  {isDirty(buffer) && <Badge tone="warning">Edited</Badge>}
                  <span className="sf-fv__push" />
                  {isDirty(buffer) && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={s.busy !== null}
                      onClick={() => {
                        session.discard(buffer.path);
                        if (buffer.base !== null) void session.open(buffer.path);
                      }}
                    >
                      Discard my edits
                    </Button>
                  )}
                </div>
                <TextArea
                  aria-label={`Text of ${buffer.path}`}
                  aria-invalid={mine.some((d) => d.severity === "error") || undefined}
                  aria-describedby={mine.length > 0 ? `${id}-problems` : undefined}
                  aria-keyshortcuts="Meta+S Control+S"
                  spellCheck={false}
                  autoCapitalize="off"
                  minRows={narrow ? 13 : 20}
                  maxRows={narrow ? 24 : 34}
                  inputClassName="sf-yc__code"
                  readOnly={s.tree?.writable === false}
                  value={buffer.content}
                  onChange={(e) => session.edit(buffer.path, e.target.value)}
                />
              </>
            ) : (
              <EmptyState title="No file is open" text="Choose one, or generate a starter." />
            )}
          </section>
        </div>
      )}
      <Card as="section" aria-label="Review and save" className="sf-yc__review">
        <CardHeader
          title={files.length === 0 ? "Nothing to save" : `${plural(files.length, "edited file")}`}
          description={files.map((f) => f.path).join(", ") || "Edits show up here."}
          action={
            checked ? (
              <Status tone={checked.ok ? "pass" : "fail"}>
                {checked.ok ? "Valid" : "Not valid"}
              </Status>
            ) : (
              files.length > 0 && <Status tone="waiting">Not validated</Status>
            )
          }
        />
        <CardContent className="sf-fv__stack">
          <Diagnostics
            id={`${id}-problems`}
            items={problems}
            onOpen={(path) => void session.open(path)}
          />
          {checked?.policyImpacts?.map((i) => (
            <p key={`${i.repo}|${i.workflow}`} className="sf-fx-row">
              <Status
                tone={i.status === "ok" ? "pass" : i.status === "raised" ? "waiting" : "fail"}
              >
                {i.status === "ok" ? "Allowed" : i.status === "raised" ? "Raised" : "Refused"}
              </Status>
              <span>
                {i.workflow}
                {i.status === "raised" && `: ${i.raised.join(", ")}`}
                {i.status === "refused" && `: ${i.reasons.join(", ")}`}
              </span>
            </p>
          ))}
          {checked?.changes
            .filter((c) => c.action !== "unchanged")
            .map((c) => (
              <details key={c.path} open={checked.changes.length < 4}>
                <summary>
                  {c.action === "create" ? "New" : "Changed"}: {c.path}
                </summary>
                <Lines label={`Changes in ${c.path}`} lines={c.diff.split("\n")} />
              </details>
            ))}
          <div className="sf-fx-row">
            <Button
              size="sm"
              variant="secondary"
              loading={s.busy === "validate"}
              disabled={hold !== null || files.length === 0 || s.busy !== null}
              aria-keyshortcuts="Meta+S Control+S"
              onClick={validate}
            >
              Validate
            </Button>
            <Button
              size="sm"
              loading={s.busy === "save"}
              disabled={atomic !== null}
              onClick={() => setDialog("save")}
            >
              Save to this checkout
            </Button>
            {offersPr && (
              <Button
                size="sm"
                variant="secondary"
                disabled={propose !== null}
                onClick={() => setDialog("propose")}
              >
                Propose as PR
              </Button>
            )}
          </div>
          {files.length > 0 && (atomic ?? propose) && (
            <p className="sf-muted">
              {atomic && propose && atomic !== propose
                ? `${atomic} ${offersPr ? propose : ""}`
                : (atomic ?? propose)}
            </p>
          )}
        </CardContent>
      </Card>
      <Rehearse props={props} session={session} s={s} files={files} />
      <Routing props={props} session={session} s={s} files={files} />
      <Presets
        presets={props.presets}
        off={offline}
        onPick={(level) =>
          generate({ kind: "preset", level }, `L${level} for this repository's workflows`)
        }
      />
      {dialog === "save" && (
        <Dialog
          open
          className="sf-fsh__dialog"
          width={470}
          title={`Save ${plural(files.length, "file")}?`}
          description={files.map((f) => f.path).join(", ")}
          onOpenChange={() => setDialog(null)}
          footer={
            <>
              <Button size="sm" variant="secondary" onClick={() => setDialog(null)}>
                Cancel
              </Button>
              <Button
                size="sm"
                disabled={atomic !== null}
                onClick={() => {
                  setDialog(null);
                  void session.save("atomic", props.modes);
                }}
              >
                Save exactly this
              </Button>
            </>
          }
        >
          <p>
            It replaces the files in this checkout. The factory keeps running what it loaded until
            it is restarted.
          </p>
        </Dialog>
      )}
      {dialog === "propose" && (
        <ProposeDialog
          files={files}
          onClose={() => setDialog(null)}
          onSend={(proposal) => {
            setDialog(null);
            void session.save("pr", props.modes, proposal);
          }}
        />
      )}
      {dialog === "new" && (
        <NewFile
          taken={[...(s.tree?.entries.map((e) => e.path) ?? []), ...s.buffers.map((b) => b.path)]}
          onClose={() => setDialog(null)}
          onCreate={(path) => {
            setDialog(null);
            void session.take([{ path, content: "" }]);
          }}
        />
      )}
      {dialog === "import" && (
        <ImportWorkflow
          onClose={() => setDialog(null)}
          onImport={(workflowMarkdown) => {
            setDialog(null);
            generate({ kind: "import-symphony", workflowMarkdown }, "From WORKFLOW.md");
          }}
        />
      )}
    </div>
  );
}

function NewFile({
  taken,
  onClose,
  onCreate,
}: {
  taken: readonly string[];
  onClose: () => void;
  onCreate: (path: string) => void;
}) {
  const [path, setPath] = useState("");
  const name = path.trim();
  const problem =
    name === "" ? null : taken.includes(name) ? "This file exists." : configPathProblem(name);
  return (
    <Dialog
      open
      className="sf-fsh__dialog"
      width={470}
      title="New file"
      onOpenChange={(open) => !open && onClose()}
      footer={
        <>
          <Button size="sm" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={!name || problem !== null} onClick={() => onCreate(name)}>
            Start the draft
          </Button>
        </>
      }
    >
      <TextField
        label="Path"
        prefix=".factory/"
        placeholder="workflows/docs.yaml"
        hint={`The list of protected paths is ${PROTECTED_PATHS}.`}
        value={path}
        error={problem}
        onChange={(e) => setPath(e.target.value)}
      />
    </Dialog>
  );
}

function ImportWorkflow({
  onClose,
  onImport,
}: {
  onClose: () => void;
  onImport: (text: string) => void;
}) {
  const [text, setText] = useState("");
  return (
    <Dialog
      open
      className="sf-fsh__dialog"
      width={620}
      title="Import WORKFLOW.md"
      description="It is turned into files for you to review. Nothing in it is run."
      onOpenChange={(open) => !open && onClose()}
      footer={
        <>
          <Button size="sm" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={!text.trim()} onClick={() => onImport(text)}>
            Preview the files
          </Button>
        </>
      }
    >
      <div className="sf-fv">
        <FilePick label="File" onText={setText} />
        <TextArea
          label="Text of WORKFLOW.md"
          minRows={8}
          maxRows={16}
          inputClassName="sf-yc__code"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ the prompt library */

function Prompts({
  props,
  hold,
  generate,
}: {
  props: Props;
  hold: string | null;
  generate: (request: Generate, title: string) => void;
}) {
  const [find, setFind] = useState("");
  const [draft, write] = useKept<Prompt | null>(keyOf("prompt", props.repo), null);
  const words = find.toLowerCase().split(/\s+/).filter(Boolean);
  const found = props.prompts.filter((p) => words.every((w) => p.name.toLowerCase().includes(w)));
  const edit = (change: Partial<Prompt>) => write((p) => ({ ...(p ?? NEW_PROMPT), ...change }));
  const p = draft ?? NEW_PROMPT;
  const text = assemblePrompt(p);
  const gaps = openPlaceholders(`${p.name}\n${text}`);
  const missing = !p.name.trim()
    ? "Give it a name."
    : !p.goal.trim()
      ? "Say what the goal is."
      : null;
  return (
    <div className="sf-yc__prompts">
      <section className="sf-fv__stack" aria-label="Templates">
        <TextField
          aria-label="Search templates"
          placeholder="Search templates"
          prefix={<Icon name="search" />}
          value={find}
          onChange={(e) => setFind(e.target.value)}
        />
        <Button size="sm" variant="secondary" onClick={() => write(() => NEW_PROMPT)}>
          New template
        </Button>
        <ul className="sf-yc__checks">
          {found.map((x) => (
            <li key={x.id}>
              <button
                type="button"
                aria-current={x.id === draft?.id ? "true" : undefined}
                onClick={() => write(() => x)}
              >
                <span>{x.name}</span>
                {x.id === draft?.id && x !== draft && <Status tone="waiting">Edited</Status>}
              </button>
            </li>
          ))}
        </ul>
        {found.length === 0 && (
          <p className="sf-muted">
            {props.prompts.length === 0
              ? "This repository has no templates yet."
              : "No template has that name."}
          </p>
        )}
      </section>
      <section className="sf-fv__stack" aria-label="Template">
        <TextField
          label="Name"
          hint="It becomes the title of the task."
          value={p.name}
          maxLength={200}
          onChange={(e) => edit({ name: e.target.value })}
        />
        <TextArea
          label="Goal"
          minRows={3}
          value={p.goal}
          onChange={(e) => edit({ goal: e.target.value })}
        />
        <TextArea
          label="Scope"
          optional
          minRows={2}
          value={p.scope}
          onChange={(e) => edit({ scope: e.target.value })}
        />
        <TextArea
          label="Verification"
          optional
          minRows={2}
          value={p.verification}
          onChange={(e) => edit({ verification: e.target.value })}
        />
        <TagInput
          label={KEEP_OUT}
          optional
          hint="A request to the agent. Only protected paths stop a change from landing."
          value={p.doNotTouch}
          onChange={(doNotTouch) => edit({ doNotTouch })}
        />
        {text && <CodeBlock code={text} filename="What the agent gets" wrap maxHeight="40vh" />}
        {gaps.length > 0 && (
          <p className="sf-fx-note sf-s" data-s="waiting" role="status">
            <Icon name="warn" /> Still to fill in: {gaps.join(", ")}
          </p>
        )}
        <div className="sf-fx-row">
          <Button
            size="sm"
            disabled={missing !== null}
            onClick={() => props.onUsePrompt(promptTask(p, props.repo))}
          >
            Use in thread
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={missing !== null || !props.onGenerate || hold !== null}
            title={props.onGenerate ? undefined : "This factory can't save templates."}
            onClick={() => generate({ kind: "template", prompt: p }, "Save this template")}
          >
            Save as a template
          </Button>
          {draft && (
            <Button size="sm" variant="ghost" onClick={() => write(() => null)}>
              Discard
            </Button>
          )}
          {missing && draft && <span className="sf-muted">{missing}</span>}
        </div>
        <p className="sf-muted">
          Using it fills in a new task and sends nothing. Saving it is a change to factory.yaml that
          you review like any other.
        </p>
      </section>
    </div>
  );
}

/* ------------------------------------------------------------------ models and usage */

const PERIODS = [
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "all", label: "All" },
];
const count = (n: number | null) => (n === null ? "Not reported" : n.toLocaleString("en-US"));

function Usage({ props }: { props: Props }) {
  const { ledger, budgets, connections, workflows, state } = props;
  const [period, setPeriod] = useState("30");
  const [now] = useState(() => Date.now());
  const since = period === "all" ? null : now - Number(period) * 86_400_000;
  const use = useMemo(() => (ledger ? modelUse(ledger, since) : []), [ledger, since]);
  const windows = budgets ? windowRows(budgets.windows) : [];
  return (
    <div className="sf-yc__usage">
      <Card as="section" aria-label="Models">
        <CardHeader
          title="Models"
          description="What finished runs cost, by the model that did it."
        />
        <CardContent className="sf-fv__stack">
          <SegmentedControl
            aria-label="Period"
            size="sm"
            value={period}
            options={PERIODS}
            onChange={setPeriod}
          />
          {!ledger ? (
            state.loading ? (
              <Loading label="Loading usage">
                <Skeleton height={80} />
              </Loading>
            ) : (
              <p className="sf-muted">No usage was reported. That isn't the same as none.</p>
            )
          ) : use.length === 0 ? (
            <p className="sf-muted">No finished run in this period named a model.</p>
          ) : (
            <div className="sf-fx-scroll">
              <table className="sf-table">
                <thead>
                  <tr>
                    <th scope="col">Model</th>
                    <th scope="col">Runs</th>
                    <th scope="col">Cost</th>
                    <th scope="col">Tokens in</th>
                    <th scope="col">Tokens out</th>
                  </tr>
                </thead>
                <tbody>
                  {use.map((u) => (
                    <tr key={u.model}>
                      <th scope="row">
                        <code>{u.model}</code>
                      </th>
                      <td>{u.runs}</td>
                      <td>{money(u.usd)}</td>
                      <td>{count(u.inputTokens)}</td>
                      <td>{count(u.outputTokens)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
      <Card as="section" aria-label="Budgets">
        <CardHeader
          title="Budgets"
          description="Each window stands by itself. A run counts in every one it falls under."
        />
        <CardContent className="sf-fv__stack">
          {!budgets ? (
            <p className="sf-muted">
              {state.loading ? <Spinner /> : "No budgets were reported here."}
            </p>
          ) : windows.length === 0 ? (
            <p className="sf-muted">Nothing has a spend limit.</p>
          ) : (
            <ul className="sf-fv__plain">
              {windows.map((w, i) => (
                <li key={w.key}>
                  <p className="sf-fx-row">
                    <Status
                      tone={w.state === "full" ? "fail" : w.state === "near" ? "waiting" : "pass"}
                    >
                      {w.state === "full" ? "Full" : w.state === "near" ? "Nearly full" : "Room"}
                    </Status>
                    <strong>
                      {scopeName(
                        budgets.windows.find(
                          (x) => w.key === `${JSON.stringify(x.scope)}:${x.window}:${x.from}`,
                        )?.scope ?? { kind: "factory" },
                      )}
                      , {w.window}
                    </strong>
                  </p>
                  <p>{w.text}</p>
                  {i === 0 && <p className="sf-muted">Days and months begin at 00:00 UTC.</p>}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
      <Card as="section" aria-label="Connections">
        <CardHeader title="Connections" description="Services the agents can reach. No secrets." />
        <CardContent>
          {!connections || connections.servers.length === 0 ? (
            <p className="sf-muted">
              {connections ? "No server is configured." : "No connections were reported here."}
            </p>
          ) : (
            <ul className="sf-fv__plain">
              {connections.servers.map((x) => {
                const grants = connections.connections.filter((c) => c.server === x.name);
                return (
                  <li key={x.name} className="sf-fx-row">
                    <Status tone={grants.length > 0 ? "pass" : "neutral"}>
                      {grants.length > 0 ? "Connected" : "Not connected"}
                    </Status>
                    <span>
                      {x.name}
                      {grants.length > 0 && (
                        <span className="sf-muted">
                          {" "}
                          for{" "}
                          {[...new Set(grants.map((g) => g.scope))]
                            .map((g) => (g === "own" ? "you" : "the team"))
                            .join(" and ")}
                        </span>
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>
      <Card as="section" aria-label="Where models are chosen">
        <CardHeader
          title="Where models are chosen"
          description="Workflows, agents and routers under .factory/ name them."
        />
        <CardContent className="sf-fv__stack">
          {workflows.length > 0 && (
            <p>{workflows.map((w) => `${w.name} v${w.version}`).join(", ")}</p>
          )}
          <Button size="sm" variant="secondary" onClick={() => props.onTab("yaml")}>
            Test routing
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}

/* ------------------------------------------------------------------ the studio */

const TABS: readonly { id: StudioTab; label: string }[] = [
  { id: "environment", label: "Setup & Environments" },
  { id: "yaml", label: "YAML Config" },
  { id: "prompts", label: "Prompt library" },
  { id: "usage", label: "Models & Usage" },
];

/** The unsaved work on this repository, kept with the viewer's other drafts. */
function useSession(client: ConfigStudioClient | null, repo: string): ConfigSession | null {
  const [kept, keep] = useKept<ConfigSession | null>(keyOf("config", repo), null);
  const session = useMemo(
    () => (kept && kept.client === client ? kept : client && createConfigSession(client)),
    [kept, client],
  );
  useEffect(() => {
    if (session !== kept) keep(() => session);
    if (session && !session.get().tree) void session.load();
  }, [session, kept, keep]);
  return session;
}

export function YamlConfigStudio(props: Props) {
  const { state, tab, client, repo, onTab, onReload, onGenerate } = props;
  const id = useId();
  const guard = useContext(ShellGuardContext);
  const session = useSession(client, repo);
  const [making, setMaking] = useState<Making | null>(null);
  const [working, setWorking] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  // Its own refusal of the worktree list is no reason to hold everything else back
  const hold = holdReason(guard, state, true) ?? (working ? "Generating files." : null);

  const generate = async (request: Generate, title: string) => {
    if (!onGenerate || working) return;
    setWorking(true);
    setFailed(null);
    try {
      const generated = await onGenerate(request);
      onTab("yaml");
      setMaking({ title, generated });
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    }
    setWorking(false);
  };
  const start = (request: Generate, title: string) => void generate(request, title);

  return (
    <div className="sf-fv sf-yc" aria-busy={state.loading || working}>
      <h2>Setup, prompts and usage</h2>
      <TabStrip id={id} label="Setup views" tabs={TABS} value={tab} onChange={onTab} />
      {(state.stale || guard.stale) && <StaleNote onReload={onReload} />}
      {state.error !== null && tab !== "environment" && (
        <LoadError text={state.error} onReload={onReload} />
      )}
      {failed !== null && (
        <p className="sf-fx-note sf-s" data-s="fail" role="alert">
          <Icon name="warn" /> <span>No files were generated: {failed}</span>
        </p>
      )}
      {working && (
        <p role="status" className="sf-muted">
          <Spinner /> Generating files
        </p>
      )}
      <div
        id={`${id}-panel`}
        role="tabpanel"
        aria-labelledby={`${id}-tab-${tab}`}
        className="sf-fv__stack"
      >
        {tab === "environment" && <Environment props={props} hold={hold} />}
        {tab === "yaml" &&
          (session ? (
            <Files props={props} session={session} hold={hold} generate={start} />
          ) : (
            <NoFiles />
          ))}
        {tab === "prompts" && <Prompts props={props} hold={hold} generate={start} />}
        {tab === "usage" && <Usage props={props} />}
      </div>
      {making && session && (
        <GeneratedFiles
          title={making.title}
          generated={making.generated}
          session={session}
          onClose={() => setMaking(null)}
        />
      )}
    </div>
  );
}

const NoFiles = (): ReactNode => (
  <EmptyState
    title="No configuration here"
    text="This factory doesn't serve its .factory/ files. Edit them in the repository."
  />
);
