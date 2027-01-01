import { existsSync, statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { SIMULATION_KIND, simulationPlan } from "@agentrail/verifier";
import {
  type CompileError,
  compileFactory,
  type FactoryDocument,
  type FloorRaise,
  readFactoryDir,
  type TeamPolicyView,
} from "@agentrail/workflow";
import { agentLoader } from "./agent-loader.ts";
import { agentFiles, agentsApply, checkAgentFiles, checkAgentReferences } from "./checks/agents.ts";
import { checkCel } from "./checks/cel.ts";
import {
  builtinEntries,
  type Effective,
  extendsBuiltin,
  resolveExtends,
} from "./checks/extends.ts";
import { checkNames } from "./checks/names.ts";
import { checkReferences } from "./checks/references.ts";
import { checkSchema } from "./checks/schema.ts";
import { checkStageIds } from "./checks/stages.ts";
import {
  asPolicyProblem,
  isPolicyError,
  leftOutProblem,
  loadTeamPolicy,
  raiseError,
  type TeamPolicyReport,
} from "./checks/team-policy.ts";
import { hintFor } from "./hints.ts";
import { finalizeProblems, type Problem } from "./problems.ts";
import { Reporter } from "./report.ts";
import { KINDS, type Kind, type Seams } from "./seams.ts";
import { type AdmissionInput, compileUnderPolicy, effectorNames } from "./up-admission.ts";
import { isRec, type Rec } from "./util.ts";
import {
  at,
  type DocEntry,
  entriesOf,
  FACTORY_FILE,
  findFactoryDir,
  loadSingleFile,
  loadWorkspace,
  type Workspace,
} from "./workspace.ts";

export interface ValidationReport {
  ok: boolean;
  /** The `.factory` directory that was checked, or the path given when none was found. */
  root: string;
  files: string[];
  problems: Problem[];
  summary: { errors: number; warnings: number; files: number };
  seams: { schemas: { name: string; stub: boolean }; cel: { name: string; stub: boolean } };
  /**
   * Wave 4 (ADR-0019 §5): the team policy the workflows were checked against
   * (`--team-policy`), or null: without the flag no floors are checked.
   */
  teamPolicy: TeamPolicyReport | null;
}

export interface ValidateOptions {
  /** The path argument as given (a directory or one file), or undefined to search upward. */
  dir: string | undefined;
  /** For a single file: the schema to check it against. */
  kind?: Kind | undefined;
  cwd: string;
  seams: Seams;
  /**
   * Wave 4 (ADR-0019 §5): `--team-policy <file|->`, as read: where from (`-` for standard
   * input) and the text. Only `validateAndCompile` checks it.
   */
  teamPolicy?: { source: string; text: string };
}

function describeSeams(seams: Seams): ValidationReport["seams"] {
  return {
    schemas: { name: seams.schemas.name, stub: seams.schemas.stub },
    cel: { name: seams.cel.name, stub: seams.cel.stub },
  };
}

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

export function validateFactory(options: ValidateOptions): ValidationReport {
  const { seams } = options;
  if (options.dir !== undefined && isFile(resolve(options.cwd, options.dir))) {
    const abs = resolve(options.cwd, options.dir);
    const display = relative(options.cwd, abs).split(sep).join("/") || options.dir;
    return check(loadSingleFile(abs, display, options.kind), seams);
  }
  const found = findFactoryDir(options.dir, options.cwd);
  if (!found.ok) {
    const problem: Problem = {
      severity: "error",
      code: "no-factory-dir",
      message: found.error,
      file: options.dir ?? ".",
      line: null,
      column: null,
    };
    return {
      ok: false,
      root: options.dir ?? ".",
      files: [],
      problems: [withHint(problem)],
      summary: { errors: 1, warnings: 0, files: 0 },
      seams: describeSeams(seams),
      teamPolicy: null,
    };
  }

  return check(loadWorkspace(found.root), seams);
}

function withHint(p: Problem): Problem {
  const hint = hintFor(p);
  return hint === undefined ? p : { ...p, hint };
}

function check(ws: Workspace, seams: Seams): ValidationReport {
  const problems: Problem[] = [...ws.problems];
  const reporters = new Map<DocEntry, Reporter>();
  for (const e of ws.entries) reporters.set(e, new Reporter(problems));

  if (!ws.single && !ws.entries.some((e) => e.dirKind === "Factory")) {
    problems.push({
      severity: "error",
      code: "missing-factory-yaml",
      message: `${ws.rootDisplay}/${FACTORY_FILE} not found`,
      file: `${ws.rootDisplay}/${FACTORY_FILE}`,
      line: null,
      column: null,
    });
  }

  // 1. Each file against its schema.
  const kinds = new Map<DocEntry, ReturnType<typeof checkSchema>>();
  for (const e of ws.entries) {
    kinds.set(e, checkSchema(e, seams.schemas, reporters.get(e) as Reporter));
  }

  // Only well-formed documents go on to the semantic checks.
  const usable = (e: DocEntry) => kinds.get(e) !== undefined && isRec(e.data);
  const usableEntries = new Set(ws.entries.filter(usable));
  const scoped: typeof ws = { ...ws, entries: ws.entries.filter((e) => usableEntries.has(e)) };

  // 2. Names, `extends:` chains and overlays.
  checkNames(scoped, reporters);
  const effective = resolveExtends(scoped, reporters);

  // 3. Per-document checks.
  const world = { ws: scoped, effective };
  const agents = agentsApply(ws);
  for (const e of scoped.entries) {
    const kind = kinds.get(e);
    if (kind === undefined) continue;
    const r = reporters.get(e) as Reporter;
    if (kind === "WorkflowTemplate") checkStageIds(e, r);
    const checkSimulation = (gate: unknown, path: string[]) => {
      if (!isRec(gate) || gate.kind !== SIMULATION_KIND) return;
      const parsed = simulationPlan(gate.with, gate.enforcement);
      if (!parsed.ok) r.error(e, "schema", parsed.error, [...path, parsed.field]);
    };
    if (kind === "Gate" && isRec(e.data)) checkSimulation(e.data.spec, ["spec"]);
    const gates = kind === "WorkflowTemplate" ? effective.get(e)?.spec.gates : undefined;
    if (isRec(gates))
      for (const [name, gate] of Object.entries(gates))
        checkSimulation(gate, ["spec", "gates", name]);
    checkReferences(scoped, e, kind, effective.get(e), r);
    checkCel(e, kind, seams.cel, world, r);
    if (agents && kind === "WorkflowTemplate") checkAgentReferences(scoped, e, effective.get(e), r);
  }

  // 4. Agent files (.factory/agents/*.md), with the loader a run uses.
  if (agents) checkAgentFiles(ws, problems);

  return report(ws, problems, seams, agents ? [...agentFiles(ws).values()] : []);
}

function report(
  ws: Workspace,
  problems: Problem[],
  seams: Seams,
  extraFiles: string[],
  teamPolicy: TeamPolicyReport | null = null,
): ValidationReport {
  const final = finalizeProblems(problems).map(withHint);
  const errors = final.filter((p) => p.severity === "error").length;
  const warnings = final.length - errors;
  const files = [...new Set([...ws.entries.map((e) => e.file), ...extraFiles])].sort();
  return {
    ok: errors === 0,
    root: ws.rootDisplay,
    files,
    problems: final,
    summary: { errors, warnings, files: files.length },
    seams: describeSeams(seams),
    teamPolicy,
  };
}

/** Whether compiling needs the built-in templates: a workflow extends one, or intake names one. */
function needsBuiltins(ws: Workspace): boolean {
  const own = new Set(entriesOf(ws, "WorkflowTemplate").flatMap((e) => (e.name ? [e.name] : [])));
  if (entriesOf(ws, "WorkflowTemplate").some((e) => extendsBuiltin(ws, e))) return true;
  const factory = entriesOf(ws, "Factory")[0]?.data;
  const intake = isRec(factory) && isRec(factory.spec) ? factory.spec.intake : undefined;
  const sources = isRec(intake) && Array.isArray(intake.sources) ? intake.sources : [];
  const builtinNames = new Set(builtinEntries().flatMap((b) => (b.name ? [b.name] : [])));
  return sources.some((s) => {
    const name = isRec(s) && typeof s.workflow === "string" ? s.workflow.split("@")[0] : "";
    return name !== undefined && builtinNames.has(name) && !own.has(name);
  });
}

/** The configuration documents of a workspace, for `compileFactory`, named by display path. */
export function factoryDocuments(ws: Workspace): FactoryDocument[] {
  return ws.entries
    .filter((e) => e.parsed && e.kind !== undefined && e.kind === e.dirKind && isRec(e.data))
    .filter((e) => KINDS.some((k) => k === e.kind))
    .map((e) => ({ file: e.file, data: e.data, typed: e.typed }));
}

/**
 * Compiles a workspace's workflows the way `factory up` does: agents from its agents/, else the
 * default agents built into `factory`.
 */
export function compileWorkspace(
  ws: Workspace,
  options: {
    builtins?: boolean;
    teamPolicy?: TeamPolicyView;
    policyLabel?: string;
    onFloor?: (raise: FloorRaise) => void;
  } = {},
) {
  return compileFactory(factoryDocuments(ws), {
    loadAgent: agentLoader(ws.root),
    builtins: options.builtins ?? needsBuiltins(ws),
    ...(options.teamPolicy === undefined ? {} : { teamPolicy: options.teamPolicy }),
    ...(options.policyLabel === undefined ? {} : { policyLabel: options.policyLabel }),
    ...(options.onFloor === undefined ? {} : { onFloor: options.onFloor }),
  });
}

/**
 * What `factory up` compiles a workspace from: `.factory/` as `readFactoryDir` reads it (the
 * validated documents when it can't: this is reached only once they all check), its agents, and
 * the effectors it installs.
 */
function coordinatorInput(ws: Workspace): AdmissionInput {
  const read = readFactoryDir(ws.root);
  const documents = read.ok ? read.value : factoryDocuments(ws);
  return { documents, loadAgent: agentLoader(ws.root), effectors: effectorNames(documents) };
}

const COMPILE_HINT =
  "Fix what the message names. This is what the workflow engine reports when it loads the workflow, as `factory up` does.";

function decodePointer(pointer: string): Array<string | number> {
  if (pointer === "") return [];
  return pointer
    .slice(1)
    .split("/")
    .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"))
    .map((s) => (/^\d+$/.test(s) ? Number(s) : s));
}

/**
 * The stage ids of a workflow as `compile` numbers them: after `extends:`, with an agent stage's
 * inline `approval:` expanded into a stage right after it.
 */
function compiledStageIds(effective: Effective | undefined): string[] {
  const stages = Array.isArray(effective?.spec.stages) ? effective.spec.stages : [];
  return stages.flatMap((s) => {
    const id = isRec(s) && typeof s.id === "string" ? s.id : "";
    return isRec(s) && s.kind === "agent" && s.approval !== undefined
      ? [id, `${id}_approval`]
      : [id];
  });
}

/**
 * A compile pointer in the document's own terms. `compile` points into the merged workflow; an
 * overlay's own `spec.stages` hold only the stages it patches, so `/spec/stages/<i>/…` is mapped
 * to that stage in the overlay, or to `extends` when the stage comes from the base.
 */
function ownPath(
  entry: DocEntry,
  path: Array<string | number>,
  effective: Effective | undefined,
): Array<string | number> {
  const data = isRec(entry.data) ? entry.data : {};
  if (data.extends === undefined || path[0] !== "spec" || path[1] !== "stages") return path;
  if (typeof path[2] !== "number") return path;
  const id = compiledStageIds(effective)[path[2]];
  const own = isRec(data.spec) && Array.isArray(data.spec.stages) ? data.spec.stages : [];
  const i = own.findIndex((s) => isRec(s) && s.id === id);
  if (i === -1) return ["extends"];
  const rest = path.slice(3);
  // A field the overlay doesn't set comes from the base: point at the stage's id.
  const field = rest[0];
  const declared = isRec(own[i]) && typeof field === "string" && field in (own[i] as Rec);
  return ["spec", "stages", i, ...(declared ? rest : ["id"])];
}

/** A compile error as a problem, with the line and column when the file is the workspace's. */
export function compileProblem(
  ws: Workspace,
  error: CompileError,
  effective?: Map<DocEntry, Effective>,
): Problem {
  const entry = ws.entries.find((e) => e.file === error.file);
  const path = decodePointer(error.path);
  const pos = entry ? at(entry, ownPath(entry, path, effective?.get(entry))) : undefined;
  return {
    severity: "error",
    code: `compile-${error.code}`,
    message: error.message,
    file: error.file,
    line: pos?.line ?? null,
    column: pos?.column ?? null,
    ...(error.path === "" ? {} : { pointer: error.path }),
    hint: COMPILE_HINT,
  };
}

/**
 * Compile errors as problems. The built-in template is compiled as a workflow of its own, so a
 * problem it shares with a repository workflow (an agent's missing profile, say) is reported once,
 * on the repository's file.
 */
export function compileProblems(ws: Workspace, errors: CompileError[]): Problem[] {
  const quiet = new Map(ws.entries.map((e) => [e, new Reporter([])] as const));
  const effective = resolveExtends(ws, quiet);
  const problems = errors.map((e) => compileProblem(ws, e, effective));
  const repo = new Set(
    problems.filter((p) => !p.file.startsWith("builtin:")).map((p) => `${p.code}\n${p.message}`),
  );
  return problems.filter(
    (p) => !p.file.startsWith("builtin:") || !repo.has(`${p.code}\n${p.message}`),
  );
}

/**
 * `validateFactory`, then, for a factory that runs agent work and has no errors, compiles its
 * workflows with `compileFactory` from @agentrail/workflow, so what the engine would refuse
 * (an `extends:` chain, a reference, a CEL expression, an agent) is reported here too.
 */
export async function validateAndCompile(options: ValidateOptions): Promise<ValidationReport> {
  const policy =
    options.teamPolicy === undefined
      ? undefined
      : loadTeamPolicy(options.teamPolicy.source, options.teamPolicy.text);
  const checked = validateFactory(options);
  /** The report with the policy's own problems and what it says about the policy. */
  const withPolicy = (r: ValidationReport, extra: Problem[] = []): ValidationReport => {
    if (policy === undefined) return r;
    const final = finalizeProblems([...r.problems, ...extra]);
    const errors = final.filter((p) => p.severity === "error").length;
    return {
      ...r,
      ok: errors === 0,
      problems: final,
      summary: { ...r.summary, errors, warnings: final.length - errors },
      teamPolicy: policy.report,
    };
  };
  if (policy !== undefined && !policy.ok) return withPolicy(checked, policy.problems);
  if (!checked.ok) return withPolicy(checked);
  if (options.dir !== undefined && isFile(resolve(options.cwd, options.dir)))
    return withPolicy(
      checked,
      policy === undefined
        ? []
        : [
            {
              severity: "error",
              code: "team-policy-single-file",
              message:
                "--team-policy checks a whole .factory directory, as the coordinator compiles it, not one file",
              file: checked.root,
              line: null,
              column: null,
            },
          ],
    );
  const found = findFactoryDir(options.dir, options.cwd);
  if (!found.ok) return withPolicy(checked);
  const ws = loadWorkspace(found.root);
  const agents = agentsApply(ws);
  const view = policy?.ok ? policy.view : undefined;
  if (!agents && view === undefined) return withPolicy(checked);
  const raises: FloorRaise[] = [];
  const leftOut: Problem[] = [];
  // Under a policy, exactly the coordinator's compile (P2-R1 M1): factory up's documents, agents
  // and effectors, and its template selection, the built-ins included whether or not anything
  // uses them, so what validate reports is what the coordinator would refuse.
  const compiled =
    view === undefined
      ? await compileWorkspace(ws, { onFloor: (r) => raises.push(r) })
      : await compileUnderPolicy(coordinatorInput(ws), view, {
          ...(policy?.ok ? { policyLabel: policy.label } : {}),
          onFloor: (r) => raises.push(r),
          // A built-in the policy refuses is left out, as on the coordinator: a warning.
          onLeftOut: (left) => leftOut.push(leftOutProblem(left)),
        });
  // A factory that runs no agents isn't compiled for its own sake: only the policy's problems.
  const errors = compiled.ok ? [] : compiled.error.filter((e) => agents || isPolicyError(e));
  const all: CompileError[] = [...errors, ...raises.map(raiseError)];
  if (all.length === 0) return withPolicy(checked, leftOut);
  const problems = [
    ...checked.problems,
    ...leftOut,
    ...compileProblems(ws, all).map((p) =>
      p.code.startsWith("compile-team_policy_")
        ? asPolicyProblem(p, p.code.slice("compile-".length))
        : p,
    ),
  ];
  return withPolicy(report(ws, problems, options.seams, checked.files, policy?.report ?? null));
}
