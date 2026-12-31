/**
 * Files for review: the six maturity levels and saved prompt templates, as edits to the files the
 * repository already has. Pure. Everything here goes through the same validation, rehearsal and
 * review as an edit by hand, and none of it is applied by itself.
 *
 * A level only says how much may be approved without a person. It never touches a gate. The mode
 * is a ceiling: the factory keeps asking people until its own record earns more, and it always
 * asks for high-risk work, protected paths and changes to the factory itself (ADR-0026).
 */
import type { QuickCommandView, WorkflowsResponse } from "@agentrail/contracts";
import { type Document, isMap, isSeq, parseDocument, stringify } from "yaml";
import type { Level, Prompt, YamlConfigStudioProps } from "../../components/factory/index.tsx";
import { assemblePrompt, readPrompt } from "../../components/factory/YamlConfigStudio.tsx";

type File = { path: string; content: string };
type Files = File[];

const CHORES = ["docs", "deps", "ci", "test"];
const RECORD = { min_runs: 30, human_agreement: ">=0.95", reverts_14d: 0 };
const DEMOTE = ["revert", "incident", "failed_audit", "policy_tightening", "audit_backlog"];

const AUTONOMY: Record<Exclude<Level, 0>, object> = {
  1: { scope: { tiers: ["low"], classes: CHORES }, mode: "approve" },
  2: {
    scope: { tiers: ["low"], classes: CHORES },
    mode: "approve",
    promote_when: RECORD,
    demote_on: DEMOTE,
  },
  3: {
    scope: { tiers: ["low"], classes: CHORES },
    mode: "shadow",
    promote_when: RECORD,
    demote_on: DEMOTE,
  },
  4: {
    scope: { tiers: ["low"], classes: CHORES },
    mode: "auto",
    promote_when: RECORD,
    demote_on: DEMOTE,
    audit_sample: 0.2,
  },
  5: {
    scope: { tiers: ["low", "medium"], classes: CHORES },
    mode: "auto",
    promote_when: RECORD,
    demote_on: DEMOTE,
    audit_sample: 0.2,
  },
};

const GATES = "Checks stay exactly as they are.";
export const PRESETS: YamlConfigStudioProps["presets"] = [
  {
    level: 0,
    label: "Checks only",
    effects: [
      "Issues, schedules and webhooks start no agent. Their intake sources are removed.",
      "Pull requests are still checked. A person can still start a task by hand.",
      GATES,
    ],
  },
  {
    level: 1,
    label: "A person approves everything",
    effects: ["Every change waits for a person.", "Nothing is recorded toward more.", GATES],
  },
  {
    level: 2,
    label: "Approved, with a record",
    effects: [
      "Every change waits for a person.",
      "Low-risk docs, dependency, CI and test changes build up a record: 30 runs, 95% agreement, no revert.",
      GATES,
    ],
  },
  {
    level: 3,
    label: "Shadow",
    effects: [
      "Every change still waits for a person.",
      "The factory also records what it would have approved, and compares.",
      GATES,
    ],
  },
  {
    level: 4,
    label: "Low-risk chores by themselves",
    effects: [
      "Low-risk docs, dependency, CI and test changes may be approved without a person, once their record earns it.",
      "One in five of them is audited afterwards. A revert, an incident or a failed audit brings the person back.",
      GATES,
    ],
  },
  {
    level: 5,
    label: "Chores up to medium risk by themselves",
    effects: [
      "The same for medium-risk docs, dependency, CI and test changes.",
      "High risk, protected paths and the factory's own files always wait for a person.",
      GATES,
    ],
  },
];

const read = (content: string): Document | null => {
  const doc = parseDocument(content);
  return doc.errors.length === 0 && isMap(doc.contents) ? doc : null;
};
const write = (doc: Document): string => doc.toString({ lineWidth: 0 });
const PULLS = "github.pull_request";

/**
 * The version of each workflow that new runs get, which is the highest. A repository's file and the
 * template it extends are both compiled under one name, and only the file can be edited.
 */
function newestOf(workflows: WorkflowsResponse): WorkflowsResponse {
  const newest = new Map<string, WorkflowsResponse[number]>();
  for (const w of workflows)
    if (w.version > (newest.get(w.name)?.version ?? Number.NEGATIVE_INFINITY))
      newest.set(w.name, w);
  return [...newest.values()];
}

/** The files a level changes, or why it can't be written for this repository. */
export function presetFiles(
  level: Level,
  saved: readonly File[],
  workflows: WorkflowsResponse,
): { ok: true; files: Files } | { ok: false; error: string } {
  if (level === 0) {
    const factory = saved.find((f) => f.path === "factory.yaml");
    const doc = factory && read(factory.content);
    if (!factory || !doc)
      return { ok: false, error: "factory.yaml is missing or can't be read. Fix that first." };
    const at = ["spec", "intake", "sources"];
    const sources = doc.getIn(at);
    if (!isSeq(sources)) return { ok: false, error: "factory.yaml names no intake sources." };
    const keep = sources.items.filter((s) => isMap(s) && s.get("type") === PULLS);
    if (keep.length === sources.items.length)
      return { ok: false, error: "Nothing but pull requests starts work already." };
    sources.items = keep;
    return { ok: true, files: [{ path: factory.path, content: write(doc) }] };
  }
  const autonomy = AUTONOMY[level];
  // Only a workflow in which an agent works and a person decides has anything to give up
  const about = newestOf(workflows).filter(
    (w) => w.stages.some((s) => s.kind === "agent") && w.stages.some((s) => s.approval),
  );
  if (about.length === 0)
    return { ok: false, error: "No running workflow has both an agent and an approval." };
  const docs = saved
    .filter((f) => /^workflows\/.*\.ya?ml$/.test(f.path))
    .flatMap((f) => {
      const doc = read(f.content);
      return doc?.get("kind") === "WorkflowTemplate" ? [{ path: f.path, doc }] : [];
    });
  const used = new Set<string>(saved.map((f) => f.path));
  const files = about.map((w): File => {
    const own = docs
      .filter(({ doc }) => doc.getIn(["metadata", "name"]) === w.name)
      .sort(
        (a, b) =>
          Number(b.doc.getIn(["metadata", "version"])) -
          Number(a.doc.getIn(["metadata", "version"])),
      )[0];
    if (own) {
      own.doc.setIn(["spec", "autonomy"], own.doc.createNode(autonomy));
      // Runs that are under way stay on the version they started with
      const version = Number(own.doc.getIn(["metadata", "version"]));
      own.doc.setIn(["metadata", "version"], Math.max(version, w.version) + 1);
      used.add(own.path);
      return { path: own.path, content: write(own.doc) };
    }
    const overlay = {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name: w.name, version: w.version + 1 },
      extends: `${w.name}@${w.version}`,
      spec: { autonomy },
    };
    // Another workflow or existing file may already occupy the default or versioned filename.
    let candidate = `workflows/${w.name}.yaml`;
    if (used.has(candidate)) {
      candidate = `workflows/${w.name}-v${w.version + 1}.yaml`;
      let suffix = 2;
      while (used.has(candidate)) {
        candidate = `workflows/${w.name}-v${w.version + 1}-${suffix++}.yaml`;
      }
    }
    used.add(candidate);
    return { path: candidate, content: stringify(overlay, { lineWidth: 0 }) };
  });
  return { ok: true, files };
}

const slug = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");

/** A template kept where the factory keeps its quick commands. One with the same id is replaced. */
export function templateFile(
  prompt: Prompt,
  factory: File | undefined,
): { ok: true; files: Files } | { ok: false; error: string } {
  const doc = factory && read(factory.content);
  if (!factory || !doc)
    return { ok: false, error: "Templates are kept in factory.yaml, which can't be read here." };
  const id = prompt.id || slug(prompt.name);
  if (!id) return { ok: false, error: "The name needs a letter or a digit." };
  const at = ["spec", "quick_commands"];
  const list = doc.getIn(at);
  const text = assemblePrompt(prompt);
  const index = isSeq(list) ? list.items.findIndex((c) => isMap(c) && c.get("id") === id) : -1;
  if (index >= 0) {
    // Its workflow, labels and risk aren't shown in the form, so they stay as they are
    doc.setIn([...at, index, "label"], prompt.name.trim());
    doc.setIn([...at, index, "prompt"], text);
  } else {
    const entry = doc.createNode({ id, label: prompt.name.trim(), prompt: text });
    if (isSeq(list)) list.add(entry);
    else doc.setIn(at, doc.createNode([entry]));
  }
  return { ok: true, files: [{ path: factory.path, content: write(doc) }] };
}

export const promptsOf = (commands: readonly QuickCommandView[]): Prompt[] =>
  commands.map((c) => ({ id: c.id, name: c.label, ...readPrompt(c.prompt) }));
