/**
 * The `extends:` merge lives in @agentrail/workflow (P1-18), shared with the engine. This file
 * adapts it to the CLI's workspace and reporters, so problems keep their file, line and column.
 *
 * The built-in templates (`dev.issue-to-pr@1`) are bases here too, as they are for `compile`,
 * unless the repository defines the same name and version. They are never checked themselves:
 * they only supply what an overlay inherits.
 */
import {
  builtinTemplates,
  type Effective,
  type ExtendsRef,
  findBaseIn,
  isListOp,
  parseExtends,
  resolveExtendsIn,
  versionOf,
} from "@agentrail/workflow";
import { stringify } from "yaml";
import type { Reporter } from "../report.ts";
import { parseSource, typedData } from "../source.ts";
import { isRec } from "../util.ts";
import { type DocEntry, entriesOf, type Workspace } from "../workspace.ts";

export type { Effective };
export { isListOp, parseExtends, versionOf };

/** The display path of a built-in template, as `compile` names it. */
export const builtinFile = (name: string, version: number | string) => `builtin:${name}@${version}`;

export function isBuiltin(entry: DocEntry): boolean {
  return entry.file.startsWith("builtin:");
}

let builtins: DocEntry[] | undefined;

/** The built-in templates as workspace entries, parsed once. */
export function builtinEntries(): DocEntry[] {
  if (builtins) return builtins;
  builtins = builtinTemplates().map((t) => {
    const file = builtinFile(t.metadata.name, t.metadata.version);
    const { src } = parseSource(file, stringify(t));
    return {
      file,
      abs: "",
      src,
      dirKind: "WorkflowTemplate",
      kind: "WorkflowTemplate",
      data: src.doc.toJS(),
      typed: typedData(src),
      index: 0,
      name: t.metadata.name,
      parsed: true,
    };
  });
  return builtins;
}

/** The workspace's workflows plus the built-ins it doesn't shadow (same name and version). */
function withBuiltins(ws: Workspace): DocEntry[] {
  const own = entriesOf(ws, "WorkflowTemplate");
  const shadowed = (b: DocEntry) =>
    own.some((e) => e.name === b.name && versionOf(e) === versionOf(b));
  return [...own, ...builtinEntries().filter((b) => !shadowed(b))];
}

/** The template an `extends:` names: that version, or the highest one when none is given. */
export function findBase(ws: Workspace, ref: ExtendsRef): DocEntry | undefined {
  return findBaseIn(withBuiltins(ws), ref);
}

/** Whether `entry` extends a built-in template (directly). */
export function extendsBuiltin(ws: Workspace, entry: DocEntry): boolean {
  const ext = (entry.data as { extends?: unknown } | undefined)?.extends;
  const ref = typeof ext === "string" ? parseExtends(ext) : undefined;
  const base = ref === undefined ? undefined : findBase(ws, ref);
  return base !== undefined && isBuiltin(base);
}

/** Whether compiling needs the built-in templates: a workflow extends one, or intake names one. */
export function needsBuiltins(ws: Workspace): boolean {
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

export function resolveExtends(
  ws: Workspace,
  reporters: Map<DocEntry, Reporter>,
): Map<DocEntry, Effective> {
  return resolveExtendsIn(
    withBuiltins(ws),
    (entry, p) => {
      const r = reporters.get(entry);
      if (r === undefined) return; // a built-in template: not ours to report on
      if (p.severity === "error") r.error(entry, p.code, p.message, p.path, p.where);
      else r.warn(entry, p.code, p.message, p.path, p.where);
    },
    { single: ws.single },
  );
}
