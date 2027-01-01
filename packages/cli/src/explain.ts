/**
 * `factory explain <workflow | run id>`: every effective value of a workflow, and which layer and
 * file set it (architecture plan §3.3).
 *
 * A workflow's values come from more places than its own file:
 *
 * | Section | Values | Set by |
 * |---|---|---|
 * | workflow | metadata, artifacts, risk rules, params, … | the workflow, or a template it extends |
 * | intake | the sources that start it | factory.yaml |
 * | defaults | permissions, limits, runner, harness, model | factory.yaml, overridden field by field by the workflow |
 * | stages | each stage's fields, and the runner it ends up with | the workflow or a base; a default |
 * | gates | each gate the stages name | the workflow's `gates` first, else `.factory/gates/<name>.yaml`; the engine's default timeout |
 * | approvals | each policy the stages name | the workflow's `approvals` first, else `.factory/approvals/` |
 * | runners, profiles | each one named | its file |
 * | run | a run's parameters | the run |
 *
 * Offline, the layers above the repository (pack defaults, team policy) aren't visible; the
 * output says so rather than guessing.
 *
 * Given a run id, the run's `run.created` event names the workflow version and the digests it was
 * pinned to. Use the first verification pass's base commit when available in local Git history.
 *
 * A run compiled under a team policy (ADR-0019 §3–§4) also says which: the policy's version and
 * digest from `run.created`, and what each of its floors raised (`RunConfig.floors`), read from
 * the run's compiled configuration in the state directory's blob store (`evidence/`, where
 * `factory up` keeps it under its digest). Those are the values the run ran with, whatever the
 * working tree's files say now.
 */

import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { type RunCreatedPayload, validate } from "@agentrail/contracts";
import { DEFAULT_GATE_TIMEOUT_MS, digestOf } from "@agentrail/gates";
import { directoryBlobStore, resolveVerifyPlan } from "@agentrail/verify";
import type { FloorRaise } from "@agentrail/workflow";
import {
  type EffectiveConfig,
  type EffectiveDoc,
  effectiveConfig,
  flatten,
  type Leaf,
  type LeafValue,
  type Origin,
  type Role,
} from "./effective.ts";
import { EXPLAIN_EXIT, type ExplainArgs, RUN_ID } from "./explain-args.ts";
import { refusal, refusalMessage } from "./findings.ts";
import { loadFactoryConfig } from "./gate-config.ts";
import { gitTop, readTreeAt, type TreeCopy } from "./git-config.ts";
import type { StoreRuntime } from "./ledger.ts";
import { diagnosticDirs, diagnosticStore } from "./replay.ts";
import type { DocumentKind, Seams } from "./seams.ts";
import { resolveDefaultStorePath } from "./store-path.ts";
import { hasTemplate, isRec, type Rec, str } from "./util.ts";
import { compileWorkspace } from "./validate.ts";
import { findFactoryDir, loadWorkspace } from "./workspace.ts";

export type Section =
  | "workflow"
  | "factory"
  | "intake"
  | "defaults"
  | "stages"
  | "gates"
  | "approvals"
  | "runners"
  | "profiles"
  | "pools"
  | "run";

export interface ExplainedValue {
  section: Section;
  /** Readable path inside the section, such as `tests.run` or `implement.runner`. */
  path: string;
  value: LeafValue;
  origin: Origin;
  /** Set when the value isn't written at this path but inherited, such as `defaults.runner`. */
  inheritedFrom: string | null;
}

export interface RunPin {
  id: string;
  template: { name: string; version: number; digest: string };
  configDigest: string;
  /** Git revision used for the explanation, or null for the working tree. */
  revision: string | null;
  /** Whether this workflow still has the digest the run is pinned to. */
  workflowUnchanged: boolean;
  /** The same for the whole configuration digest; null when it can't be computed offline. */
  configUnchanged: boolean | null;
  /** The team policy the run was compiled under (`run.created`); null for none (solo mode). */
  teamPolicy: { version: number; digest: string } | null;
  /**
   * What the policy's floors raised in this run's configuration (`RunConfig.floors`), in compile
   * order: empty when none did; null when the run's compiled configuration isn't in this state
   * directory's blob store.
   */
  floors: FloorRaise[] | null;
}

export interface Explanation {
  workflow: { name: string; version: string | null; file: string };
  /** Root first: the templates the workflow extends, then the workflow. */
  chain: Array<{ file: string; source: string; role: "own" | "base" }>;
  /** False when a base template isn't available, so its values are missing. */
  complete: boolean;
  /** Digest of the workflow's effective spec, and of everything a verification runs under. */
  digests: { workflow: string; config: string | null };
  run: RunPin | null;
  values: ExplainedValue[];
  notes: string[];
}

export interface ExplainRuntime extends StoreRuntime {
  seams?: Seams;
}

const ENGINE_DEFAULT: Origin = {
  layer: "engine",
  role: "default",
  file: null,
  line: null,
  column: null,
  source: null,
};

const stripPrefix = (key: string, prefix: string) =>
  key === prefix ? "" : key.startsWith(`${prefix}.`) ? key.slice(prefix.length + 1) : key;

const join2 = (a: string, b: string) =>
  b === "" ? a : b.startsWith("[") ? `${a}${b}` : `${a}.${b}`;

/** A leaf's key under `spec.<section>`, or undefined when it sits elsewhere. */
function under(leaf: Leaf, ...path: string[]): string | undefined {
  if (path.some((seg, i) => leaf.path[i] !== seg)) return undefined;
  const prefix = path.join(".");
  return leaf.key === prefix ||
    leaf.key.startsWith(`${prefix}.`) ||
    leaf.key.startsWith(`${prefix}[`)
    ? leaf.key.slice(prefix.length).replace(/^\./, "")
    : undefined;
}

function findWorkflow(config: EffectiveConfig, ref: string): EffectiveDoc | undefined {
  const [name, version] = ref.split("@");
  return config.docs
    .filter(
      (d) =>
        d.kind === "WorkflowTemplate" &&
        d.name === name &&
        (version === undefined || d.version === version),
    )
    .sort((a, b) => Number(b.version ?? 0) - Number(a.version ?? 0))[0];
}

/** The explanation of one workflow, from a loaded configuration. No output, no store. */
export function explainWorkflow(config: EffectiveConfig, wf: EffectiveDoc): Explanation {
  const values: ExplainedValue[] = [];
  const notes: string[] = [];
  const add = (
    section: Section,
    path: string,
    value: LeafValue,
    origin: Origin,
    inheritedFrom: string | null = null,
  ) => values.push({ section, path, value, origin, inheritedFrom });
  const spec = isRec(wf.value.spec) ? wf.value.spec : {};
  const doc = (kind: DocumentKind, name: string) =>
    config.docs.find((d) => d.kind === kind && d.name === name);
  /** Another document's `spec` leaves, as values of `section` under `name`. */
  const addFile = (section: Section, role: Role, file: EffectiveDoc) => {
    for (const leaf of file.leaves) {
      const rest = under(leaf, "spec");
      if (rest === undefined) continue;
      add(section, join2(file.name, rest), leaf.value, { ...leaf.origin, role });
    }
  };

  if (!wf.complete)
    notes.push(
      `${wf.name} extends a template that isn't in .factory/workflows (pack templates aren't available offline), so the values that template sets are missing here.`,
    );
  notes.push(
    "Layers above the repository (pack defaults, team policy on the coordinator) aren't visible offline; a team-policy floor can still tighten a value shown here.",
  );

  // workflow: everything in the workflow's own document that no other section shows.
  const elsewhere = ["stages", "gates", "approvals", "defaults"];
  for (const leaf of wf.leaves) {
    if (leaf.path[0] === "spec" && elsewhere.includes(String(leaf.path[1]))) continue;
    add("workflow", leaf.key, leaf.value, leaf.origin);
  }

  // intake: the factory.yaml sources that start this workflow.
  const factory = config.docs.find((d) => d.kind === "Factory");
  const factorySpec = factory && isRec(factory.value.spec) ? factory.value.spec : {};
  const intake = isRec(factorySpec.intake) ? factorySpec.intake : {};
  const sources = Array.isArray(intake.sources) ? intake.sources : [];
  const mine = new Set<number>();
  sources.forEach((source, i) => {
    const ref = isRec(source) ? str(source.workflow) : undefined;
    if (ref === undefined) return;
    if (findWorkflow(config, ref) === wf) mine.add(i);
  });
  for (const leaf of factory?.leaves ?? []) {
    const p = leaf.path;
    if (p[0] !== "spec") continue;
    if (p[1] !== "intake") {
      if (p[1] !== "defaults")
        add("factory", stripPrefix(leaf.key, "spec"), leaf.value, {
          ...leaf.origin,
          role: "factory",
        });
      continue;
    }
    if (p[2] === "sources" && !mine.has(p[3] as number)) continue;
    if (p[2] === "admission" && mine.size === 0) continue;
    add("intake", stripPrefix(leaf.key, "spec.intake"), leaf.value, {
      ...leaf.origin,
      role: "factory",
    });
  }
  if (factory && mine.size === 0)
    notes.push(`No intake source in ${factory.file} starts ${wf.name}.`);

  // defaults: factory.yaml's, overridden field by field by the workflow's.
  const defaults = new Map<string, { value: LeafValue; origin: Origin }>();
  for (const source of [factory, wf]) {
    for (const leaf of source?.leaves ?? []) {
      const path = under(leaf, "spec", "defaults");
      if (path !== undefined)
        defaults.set(path, {
          value: leaf.value,
          origin: source === factory ? { ...leaf.origin, role: "factory" } : leaf.origin,
        });
    }
  }
  for (const [path, d] of defaults) add("defaults", path, d.value, d.origin);
  const defaultRunner = defaults.get("runner");

  // stages: every field, and the runner a stage inherits when it names none.
  const stages = Array.isArray(spec.stages) ? spec.stages.filter(isRec) : [];
  for (const leaf of wf.leaves) {
    const rest = under(leaf, "spec", "stages");
    if (rest !== undefined)
      add("stages", rest.replace(/^\[([^\]]+)\]/, "$1"), leaf.value, leaf.origin);
  }
  const RUNS_IN_A_SANDBOX = new Set(["agent", "gate", "verify_live"]);
  for (const stage of stages) {
    const id = String(stage.id ?? "?");
    if (stage.runner !== undefined || !defaultRunner || !RUNS_IN_A_SANDBOX.has(String(stage.kind)))
      continue;
    // After the stage's own values, so each stage reads as one block.
    let last = -1;
    values.forEach((v, i) => {
      if (v.section === "stages" && (v.path === id || v.path.startsWith(`${id}.`))) last = i;
    });
    values.splice(last === -1 ? values.length : last + 1, 0, {
      section: "stages",
      path: `${id}.runner`,
      value: defaultRunner.value,
      origin: defaultRunner.origin,
      inheritedFrom: "defaults.runner",
    });
  }

  // gates: the workflow's own first, then .factory/gates/<name>.yaml.
  const inlineGates = isRec(spec.gates) ? spec.gates : {};
  const gateNames = new Set<string>(Object.keys(inlineGates));
  for (const stage of stages)
    for (const g of Array.isArray(stage.gates) ? stage.gates : [])
      if (typeof g === "string" && !hasTemplate(g)) gateNames.add(g);
  const runnerNames = new Set<string>();
  const noteRunner = (v: unknown) => {
    if (typeof v === "string" && v !== "" && !hasTemplate(v)) runnerNames.add(v);
  };
  if (defaultRunner) noteRunner(defaultRunner.value);
  for (const stage of stages) noteRunner(stage.runner);
  for (const name of gateNames) {
    const inline = inlineGates[name];
    const file = doc("Gate", name);
    let gateSpec: Rec | undefined;
    if (isRec(inline)) {
      gateSpec = inline;
      for (const leaf of wf.leaves) {
        const rest = under(leaf, "spec", "gates", name);
        if (rest !== undefined) add("gates", join2(name, rest), leaf.value, leaf.origin);
      }
      if (file)
        notes.push(
          `Gate ${name} is defined in the workflow and in ${file.file}; the workflow's definition wins and the file is not used.`,
        );
    } else if (file) {
      gateSpec = isRec(file.value.spec) ? file.value.spec : {};
      addFile("gates", "gate", file);
    } else {
      notes.push(
        `Gate ${name} is named by a stage but defined nowhere (run \`factory validate\`).`,
      );
      continue;
    }
    if (gateSpec.timeout === undefined)
      add("gates", `${name}.timeout`, `${DEFAULT_GATE_TIMEOUT_MS / 60_000}m`, ENGINE_DEFAULT);
    noteRunner(gateSpec.runner);
  }

  // approvals: the workflow's own first, then .factory/approvals/<name>.yaml.
  const inlineApprovals = isRec(spec.approvals) ? spec.approvals : {};
  const approvalNames = new Set<string>(Object.keys(inlineApprovals));
  for (const stage of stages)
    for (const field of ["approval", "policy"] as const) {
      const v = stage[field];
      if (typeof v !== "string") continue;
      if (hasTemplate(v))
        notes.push(`Stage ${String(stage.id)} picks its approval policy when it runs: ${v}`);
      else approvalNames.add(v);
    }
  for (const name of approvalNames) {
    if (isRec(inlineApprovals[name])) {
      for (const leaf of wf.leaves) {
        const rest = under(leaf, "spec", "approvals", name);
        if (rest !== undefined) add("approvals", join2(name, rest), leaf.value, leaf.origin);
      }
      continue;
    }
    const file = doc("ApprovalPolicy", name);
    if (file) addFile("approvals", "approval", file);
    else
      notes.push(
        `Approval policy ${name} is named by a stage but defined nowhere (run \`factory validate\`).`,
      );
  }

  // runners and profiles: the files named.
  for (const name of runnerNames) {
    const file = doc("Runner", name);
    if (file) addFile("runners", "runner", file);
    else notes.push(`Runner ${name} is named but .factory/runners/ has no such runner.`);
  }
  // Routing and runner pins can name a standalone pool document.
  const poolNames = new Set<string>();
  for (const rule of Array.isArray(factorySpec.routing) ? factorySpec.routing : []) {
    if (isRec(rule)) {
      const pool = str(rule.pool) ?? str(rule.default);
      if (pool) poolNames.add(pool);
    }
  }
  for (const name of runnerNames) {
    const runner = doc("Runner", name)?.value.spec;
    if (isRec(runner) && typeof runner.pool === "string") poolNames.add(runner.pool);
  }
  for (const name of poolNames) {
    const file = doc("Pool", name);
    if (file) addFile("pools", "pool", file);
  }
  const profileNames = new Set<string>();
  const defaultProfile = isRec(spec.defaults) ? spec.defaults.profile : undefined;
  for (const v of [defaultProfile, ...stages.map((s) => s.profile)]) {
    if (typeof v !== "string") continue;
    if (!hasTemplate(v)) profileNames.add(v);
  }
  for (const stage of stages)
    if (typeof stage.profile === "string" && hasTemplate(stage.profile))
      notes.push(`Stage ${String(stage.id)} picks its profile when it runs: ${stage.profile}`);
  for (const name of profileNames) {
    const file = doc("TaskProfile", name);
    if (file) addFile("profiles", "profile", file);
    else notes.push(`Profile ${name} is named but .factory/profiles/ has no such profile.`);
  }

  return {
    workflow: { name: wf.name, version: wf.version, file: wf.file },
    chain: wf.chain,
    complete: wf.complete,
    digests: { workflow: "", config: null },
    run: null,
    values,
    notes,
  };
}

const ROLE_WORDS: Record<Role, string> = {
  own: "workflow",
  base: "base",
  factory: "factory.yaml",
  gate: "gate file",
  approval: "approval file",
  runner: "runner file",
  profile: "profile file",
  pool: "pool file",
  default: "engine default",
  params: "run parameters",
};

/** The layer and what in it set the value: `repo: gate file  .factory/gates/tests.yaml:9:8`. */
function originLabel(o: Origin): string {
  const what = o.role === "base" && o.source ? `base ${o.source}` : ROLE_WORDS[o.role];
  if (o.file === null) return o.layer === "run" && o.source ? `${what} of ${o.source}` : what;
  return `${o.layer}: ${what}  ${o.file}${o.line === null ? "" : `:${o.line}:${o.column ?? 1}`}`;
}

const SECTIONS: Section[] = [
  "run",
  "workflow",
  "factory",
  "intake",
  "defaults",
  "stages",
  "gates",
  "approvals",
  "runners",
  "profiles",
  "pools",
];

const shown = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

/** The run's team policy, and each value one of its floors raised (ADR-0019 §4). */
function policyLines(r: RunPin): string[] {
  if (r.teamPolicy === null) return ["  Compiled under no team policy."];
  const policy = `team policy v${r.teamPolicy.version}`;
  const lines = [`  Compiled under ${policy} (${r.teamPolicy.digest}).`];
  if (r.floors === null)
    lines.push(
      "  Its compiled configuration isn't in this state directory, so which floors raised which values can't be shown.",
    );
  else if (r.floors.length === 0) lines.push(`  No floor of ${policy} raised a value.`);
  else {
    lines.push(`  Raised by ${policy}'s floors:`);
    for (const f of r.floors)
      lines.push(
        `    ${f.subject}: ${shown(f.from)} in ${f.file}${f.path === "" ? "" : `#${f.path}`}, raised to ${shown(f.to)} by ${policy} (floor ${f.floor})`,
        `      ${f.message}`,
      );
  }
  return lines;
}

const FLOORS: ReadonlySet<string> = new Set([
  "gates.enforcement",
  "approvals.exclude",
  "approvals.min_count",
  "never_auto",
  "allow.profiles",
]);

/** `RunConfig.floors` as stored, or null when it isn't a list of raises. */
function floorsOf(config: unknown): FloorRaise[] | null {
  if (!isRec(config)) return null;
  const floors = config.floors;
  if (floors === undefined) return [];
  if (!Array.isArray(floors)) return null;
  const out: FloorRaise[] = [];
  for (const f of floors) {
    if (
      !isRec(f) ||
      !FLOORS.has(String(f.floor)) ||
      typeof f.file !== "string" ||
      typeof f.path !== "string" ||
      typeof f.subject !== "string" ||
      typeof f.message !== "string"
    )
      return null;
    out.push({
      floor: f.floor as FloorRaise["floor"],
      file: f.file,
      path: f.path,
      subject: f.subject,
      from: f.from,
      to: f.to,
      message: f.message,
    });
  }
  return out;
}

/** What the floors raised, from the run's compiled configuration in `factory up`'s blob store. */
async function runConfigFloors(stateDir: string, digest: string): Promise<FloorRaise[] | null> {
  const dir = join(
    stateDir,
    basename(resolveDefaultStorePath(stateDir)) === "replica.sqlite" ? "blobs" : "evidence",
  );
  if (!existsSync(dir)) return null;
  try {
    const blob = await directoryBlobStore(dir).get(digest);
    if (!blob) return null;
    return floorsOf(JSON.parse(new TextDecoder().decode(blob.content)));
  } catch {
    return null;
  }
}

export function formatExplanation(e: Explanation): string {
  const lines: string[] = [];
  const label =
    e.workflow.version === null ? e.workflow.name : `${e.workflow.name}@${e.workflow.version}`;
  lines.push(`factory explain: workflow ${label}  ${e.workflow.file}`);
  if (e.chain.length > 1)
    lines.push(`extends: ${e.chain.map((c) => `${c.source} (${c.file})`).join(" → ")}`);
  lines.push(`workflow digest: ${e.digests.workflow}`);
  if (e.digests.config !== null) lines.push(`config digest:   ${e.digests.config}`);
  if (e.run) {
    const r = e.run;
    lines.push("");
    lines.push(
      `run ${r.id}: pinned to ${r.template.name}@${r.template.version} (${r.template.digest})`,
    );
    lines.push(`  Values from ${r.revision ?? "the working tree"}.`);
    lines.push(
      r.workflowUnchanged
        ? "  Workflow digest matches the run."
        : "  Workflow digest differs from the run.",
    );
    lines.push(
      r.configUnchanged === null
        ? "  Configuration digest unavailable."
        : r.configUnchanged
          ? "  Verification configuration digest matches the run."
          : "  Verification configuration digest differs from the run.",
    );
    lines.push(...policyLines(r));
  }
  const width = Math.min(
    64,
    e.values.reduce((w, v) => Math.max(w, v.path.length + JSON.stringify(v.value).length + 3), 0),
  );
  for (const section of SECTIONS) {
    const rows = e.values.filter((v) => v.section === section);
    if (rows.length === 0) continue;
    lines.push("");
    lines.push(section);
    for (const v of rows) {
      const left = `${v.path} = ${JSON.stringify(v.value)}`;
      const via = v.inheritedFrom === null ? "" : `  (from ${v.inheritedFrom})`;
      lines.push(`  ${left.padEnd(width)}  ${originLabel(v.origin)}${via}`);
    }
  }
  if (e.notes.length > 0) {
    lines.push("");
    for (const note of e.notes) lines.push(`note: ${note}`);
  }
  return `${lines.join("\n")}\n`;
}

export async function explain(args: ExplainArgs, rt: ExplainRuntime): Promise<number> {
  let ref = args.subject;
  let baseSha: string | undefined;
  let pin:
    | Omit<RunPin, "workflowUnchanged" | "configUnchanged" | "revision" | "floors">
    | undefined;
  let floors: FloorRaise[] | null = null;
  let params: Rec | undefined;

  let agentRun = false;
  if (RUN_ID.test(args.subject)) {
    const dirs = diagnosticDirs(rt.cwd, args);
    for (const dir of dirs) {
      const path = resolveDefaultStorePath(dir);
      if (!existsSync(path)) {
        rt.err(
          `factory: no event store in ${dir}; a run is explained from the store \`factory up\` or \`factory gate run --state-dir\` wrote (pass --state-dir)\n`,
        );
        return EXPLAIN_EXIT.error;
      }
      const opened = await diagnosticStore(rt.openStore, path);
      if (!opened.ok) {
        rt.err(refusalMessage("explain", path, opened, ", then run explain again"));
        return EXPLAIN_EXIT.error;
      }
      try {
        const created = await opened.store.transaction(async (tx) => {
          let cursor: number | string = 0;
          let run: RunCreatedPayload | undefined;
          for (;;) {
            const page = await tx.historyPage(cursor, 256);
            for (const { event, position } of page) {
              cursor = position;
              if (
                event.stream !== `run:${args.subject}` ||
                (event.type !== "run.created" && event.type !== "gate.pass_started")
              )
                continue;
              const parsed = validate("Event", event);
              if (!parsed.ok) continue;
              const e = parsed.value;
              if (e.type === "run.created") run = e.payload;
              if (e.type === "gate.pass_started" && run) {
                if (e.payload.trigger === "verify_only") baseSha = e.payload.baseSha;
                return run;
              }
            }
            if (page.length < 256) return run;
          }
        });
        if (!created) continue;
        const policy = created.teamPolicy;
        agentRun = created.initiator.kind !== "system" || created.initiator.id !== "verify";
        pin = {
          id: created.runId,
          template: created.template,
          configDigest: created.configDigest,
          teamPolicy: policy ? { version: policy.version, digest: policy.digest } : null,
        };
        params = isRec(created.params) ? created.params : undefined;
      } catch (error) {
        rt.err(refusalMessage("explain", path, refusal(error), ", then run explain again"));
        return EXPLAIN_EXIT.error;
      } finally {
        await opened.store.close();
      }
      floors = await runConfigFloors(dir, pin.configDigest);
      ref = `${pin.template.name}@${pin.template.version}`;
      break;
    }
    if (!pin) {
      rt.err(`factory: no run ${args.subject} in ${dirs.join(" or ")}\n`);
      return EXPLAIN_EXIT.notFound;
    }
  }

  const found = findFactoryDir(args.dir, rt.cwd);
  let root = found.ok ? found.root : undefined;
  let revision: string | null = null;
  let tree: TreeCopy | undefined;
  try {
    if (baseSha && /^[a-f0-9]{40,64}$/.test(baseSha)) {
      const top = await gitTop(resolve(rt.cwd, args.dir ?? "."));
      if (top) {
        const copy = await readTreeAt(top, baseSha, ".factory");
        if (copy.ok) {
          tree = copy.value;
          if (tree.dir) {
            root = tree.dir;
            revision = baseSha;
          }
        }
      }
    }
    if (!root) {
      rt.err("factory: no local configuration available to explain\n");
      return EXPLAIN_EXIT.notFound;
    }
    const config = effectiveConfig(loadWorkspace(root));
    const wf = findWorkflow(config, ref);
    if (!wf) {
      const names = config.docs
        .filter((d) => d.kind === "WorkflowTemplate")
        .map((d) => (d.version === null ? d.name : `${d.name}@${d.version}`));
      rt.err(
        `factory: no workflow ${ref} in ${config.ws.rootDisplay}/workflows${
          pin ? ` (run ${pin.id} is pinned to it; it has been removed or renamed since)` : ""
        }. Workflows: ${names.join(", ") || "none"}\n`,
      );
      return EXPLAIN_EXIT.notFound;
    }

    const explanation = explainWorkflow(config, wf);
    explanation.digests.workflow = await digestOf(wf.value.spec);
    // The configuration digest covers the workflow, its gates and its runners. It is defined for
    // workflows the verify pipeline runs: one gate stage, in a directory that validates.
    const loaded = loadFactoryConfig(root, rt.seams);
    // Agent runs pin the entire compiled definition (including expanded gate
    // stages), while verify-only runs pin just the merged spec at the base.
    if (agentRun && pin) {
      const compiled = await compileWorkspace(config.ws);
      const workflow = compiled.ok && compiled.value.get(pin.template.name, pin.template.version);
      if (workflow) explanation.digests.workflow = workflow.pin.digest;
    } else if (loaded.ok && loaded.config) {
      const resolved = await resolveVerifyPlan(
        loaded.config,
        wf.version === null ? wf.name : `${wf.name}@${wf.version}`,
      );
      if (resolved.ok) explanation.digests.config = resolved.plan.configDigest;
    } else if (!loaded.ok)
      explanation.notes.push(
        `${config.ws.rootDisplay}/ does not validate: run \`factory validate\`.`,
      );

    if (pin) {
      explanation.run = {
        ...pin,
        floors,
        revision,
        workflowUnchanged: explanation.digests.workflow === pin.template.digest,
        configUnchanged:
          explanation.digests.config === null
            ? null
            : explanation.digests.config === pin.configDigest,
      };
      const runOrigin: Origin = {
        layer: "run",
        role: "params",
        file: null,
        line: null,
        column: null,
        source: pin.id,
      };
      if (params) {
        const { leaves } = flatten({ params }, () => runOrigin);
        explanation.values.unshift(
          ...leaves.map((leaf) => ({
            section: "run" as const,
            path: leaf.key,
            value: leaf.value,
            origin: runOrigin,
            inheritedFrom: null,
          })),
        );
      }
    }

    rt.out(
      args.json ? `${JSON.stringify(explanation, null, 2)}\n` : formatExplanation(explanation),
    );
    return EXPLAIN_EXIT.ok;
  } finally {
    await tree?.dispose();
  }
}
