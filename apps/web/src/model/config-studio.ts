/**
 * Pure models for the Web Config Studio (ADR-0028).
 * Zero React/DOM imports so unit tests run identically under Node 24 Vitest and Bun.
 */
import type { ConfigFileCategory, ConfigTreeEntry } from "@agentrail/contracts";
import { type Document, isMap, isScalar, isSeq, parseDocument, visit } from "yaml";

export interface RouterRuleDraft {
  id: string;
  description: string;
  when: string;
  model: string;
  harness: string;
}

export interface RouterFormDraft {
  name: string;
  description: string;
  strategy: "rules" | "classifier";
  defaultModel: string;
  defaultHarness: string;
  fallbacks: Array<{ model: string; harness: string }>;
  rules: RouterRuleDraft[];
  classifierModel: string;
  classifierPrompt: string;
  classifierRoutes: Array<{ label: string; model: string; harness: string }>;
}

export const CATEGORY_ORDER: readonly ConfigFileCategory[] = [
  "factory",
  "routers",
  "workflows",
  "agents",
  "benchmarks",
  "gates",
  "approvals",
  "runners",
  "profiles",
  "pools",
  "other",
];

export const CATEGORY_LABELS: Record<ConfigFileCategory, string> = {
  factory: "Factory",
  routers: "Model routers",
  workflows: "Workflows",
  agents: "Agents",
  benchmarks: "Benchmarks",
  gates: "Gates",
  approvals: "Approvals",
  runners: "Runners",
  profiles: "Profiles",
  pools: "Pools",
  other: "Other",
};

export function groupConfigTree(
  entries: readonly ConfigTreeEntry[],
): Array<{ category: ConfigFileCategory; label: string; entries: ConfigTreeEntry[] }> {
  const byCat = new Map<ConfigFileCategory, ConfigTreeEntry[]>();
  for (const entry of entries) {
    const list = byCat.get(entry.category) ?? [];
    list.push(entry);
    byCat.set(entry.category, list);
  }
  return CATEGORY_ORDER.filter((cat) => (byCat.get(cat)?.length ?? 0) > 0).map((cat) => ({
    category: cat,
    label: CATEGORY_LABELS[cat],
    entries: [...(byCat.get(cat) ?? [])].sort((a, b) => a.path.localeCompare(b.path)),
  }));
}

export function defaultRouterDraft(name = "tiered-coding"): RouterFormDraft {
  return {
    name,
    description: "Route routine tasks to fast models and escalate high-risk or retried stages.",
    strategy: "rules",
    defaultModel: "anthropic/claude-sonnet-4-5",
    defaultHarness: "claude-code",
    fallbacks: [{ model: "openai/gpt-5.1-codex", harness: "codex" }],
    rules: [
      {
        id: "escalate_high_or_retry",
        description: "Escalate high-risk work or gate retries",
        when: "risk.tier == 'high' || stage.retry_count > 0",
        model: "anthropic/claude-opus-4-5",
        harness: "claude-code",
      },
      {
        id: "docs_fast",
        description: "Fast path for documentation tasks",
        when: "'docs' in work.labels",
        model: "openai/gpt-4.1-mini",
        harness: "",
      },
    ],
    classifierModel: "openai/gpt-4.1-mini",
    classifierPrompt: "Classify the task complexity as simple or complex.",
    classifierRoutes: [
      { label: "simple", model: "openai/gpt-4.1-mini", harness: "" },
      { label: "complex", model: "anthropic/claude-opus-4-5", harness: "claude-code" },
    ],
  };
}

function yamlStr(value: string): string {
  return JSON.stringify(value);
}

/** Deterministic YAML serializer for a new router's draft. */
export function serializeRouterDraft(draft: RouterFormDraft): string {
  const lines: string[] = [
    "apiVersion: factory/v1beta1",
    "kind: ModelRouter",
    "metadata:",
    `  name: ${draft.name.trim() || "custom-router"}`,
  ];
  if (draft.description.trim()) {
    lines.push(`  description: ${yamlStr(draft.description.trim())}`);
  }
  lines.push("spec:");
  lines.push(`  strategy: ${draft.strategy}`);
  lines.push("  default:");
  lines.push(`    model: ${draft.defaultModel.trim() || "anthropic/claude-sonnet-4-5"}`);
  if (draft.defaultHarness.trim()) {
    lines.push(`    harness: ${draft.defaultHarness.trim()}`);
  }
  const cleanFallbacks = draft.fallbacks.filter((f) => f.model.trim().length > 0);
  if (cleanFallbacks.length > 0) {
    lines.push("  fallbacks:");
    for (const fb of cleanFallbacks) {
      lines.push(`    - model: ${fb.model.trim()}`);
      if (fb.harness.trim()) lines.push(`      harness: ${fb.harness.trim()}`);
    }
  }
  const cleanRules = draft.rules.filter((r) => r.id.trim() && r.when.trim() && r.model.trim());
  if (cleanRules.length > 0) {
    lines.push("  rules:");
    for (const rule of cleanRules) {
      lines.push(`    - id: ${rule.id.trim()}`);
      if (rule.description.trim()) {
        lines.push(`      description: ${yamlStr(rule.description.trim())}`);
      }
      lines.push(`      when: ${yamlStr(rule.when.trim())}`);
      lines.push("      target:");
      lines.push(`        model: ${rule.model.trim()}`);
      if (rule.harness.trim()) lines.push(`        harness: ${rule.harness.trim()}`);
    }
  }
  if (draft.strategy === "classifier") {
    lines.push("  classifier:");
    lines.push(`    model: ${draft.classifierModel.trim() || "openai/gpt-4.1-mini"}`);
    lines.push(`    prompt: ${yamlStr(draft.classifierPrompt.trim() || "Classify complexity.")}`);
    lines.push("    timeout: 5s");
    lines.push("    max_tokens: 128");
    lines.push("    routes:");
    const routes = draft.classifierRoutes.filter((r) => r.label.trim() && r.model.trim());
    for (const route of routes.length > 0
      ? routes
      : [{ label: "default_tier", model: draft.defaultModel.trim(), harness: "" }]) {
      lines.push(`      - label: ${route.label.trim()}`);
      lines.push("        target:");
      lines.push(`          model: ${route.model.trim()}`);
      if (route.harness.trim()) lines.push(`          harness: ${route.harness.trim()}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** What the router form shows of a ModelRouter file. */
export interface RouterForm {
  name: string;
  strategy: "rules" | "classifier";
  defaultModel: string;
  defaultHarness: string;
  rules: Array<{ id: string; when: string; model: string }>;
}

/** The file as a document the form can edit in place, or undefined when it can't. */
function routerDocument(content: string): Document | undefined {
  const doc = parseDocument(content);
  if (doc.errors.length > 0 || !isMap(doc.contents) || doc.get("kind") !== "ModelRouter")
    return undefined;
  // JSON, which additions in YAML style would break.
  if (doc.contents.flow) return undefined;
  // An alias or a merge key shares values between places, and an edit here would only see one.
  let shared = false;
  const stop = () => {
    shared = true;
    return visit.BREAK;
  };
  visit(doc, {
    Alias: stop,
    Pair: (_, { key }) => (isScalar(key) && key.source === "<<" ? stop() : undefined),
  });
  if (shared) return undefined;
  const mapOrAbsent = (path: (string | number)[]) => !doc.hasIn(path) || isMap(doc.getIn(path));
  if (!["metadata", "spec"].every((key) => mapOrAbsent([key]))) return undefined;
  if (!["default", "classifier"].every((key) => mapOrAbsent(["spec", key]))) return undefined;
  const rules = doc.getIn(["spec", "rules"]);
  if (rules == null) return doc;
  if (!isSeq(rules)) return undefined;
  const editable = rules.items.every(
    (rule, i) => isMap(rule) && mapOrAbsent(["spec", "rules", i, "target"]),
  );
  return editable ? doc : undefined;
}

/** The form's fields read from a router file, or undefined when it has to be edited as YAML. */
export function readRouterForm(content: string): RouterForm | undefined {
  const doc = routerDocument(content);
  if (!doc) return undefined;
  const text = (...path: (string | number)[]) => String(doc.getIn(path) ?? "");
  const rules = doc.getIn(["spec", "rules"]);
  return {
    name: text("metadata", "name"),
    strategy: text("spec", "strategy") === "classifier" ? "classifier" : "rules",
    defaultModel: text("spec", "default", "model"),
    defaultHarness: text("spec", "default", "harness"),
    rules: (isSeq(rules) ? rules.items : []).map((_, i) => ({
      id: text("spec", "rules", i, "id"),
      when: text("spec", "rules", i, "when"),
      model: text("spec", "rules", i, "target", "model"),
    })),
  };
}

/** Applies a form change to a router file. Everything it doesn't touch, comments too, is kept. */
function editRouter(content: string, edit: (doc: Document) => void): string {
  const doc = routerDocument(content);
  if (!doc) return content;
  edit(doc);
  return doc.toString({ lineWidth: 0 });
}

/**
 * Sets a value in the style the file already uses, and quotes it when it wouldn't read back the
 * same: unquoted, `a :` followed by a line break is a key, for example.
 */
function setText(doc: Document, path: (string | number)[], value: string): void {
  doc.setIn(path, value);
  const node = doc.getIn(path, true);
  if (isScalar(node) && parseDocument(doc.toString({ lineWidth: 0 })).getIn(path) !== value)
    node.type = "QUOTE_DOUBLE";
}

export const setRouterName = (content: string, name: string) =>
  editRouter(content, (doc) => setText(doc, ["metadata", "name"], name));

export const setRouterDefaultModel = (content: string, model: string) =>
  editRouter(content, (doc) => setText(doc, ["spec", "default", "model"], model));

/** The harness is optional, so an empty one is removed. */
export const setRouterDefaultHarness = (content: string, harness: string) =>
  editRouter(content, (doc) => {
    const path = ["spec", "default", "harness"];
    if (harness) setText(doc, path, harness);
    else doc.deleteIn(path);
  });

/** Choosing the classifier adds a starting one when the router has none. */
export const setRouterStrategy = (content: string, strategy: RouterForm["strategy"]) =>
  editRouter(content, (doc) => {
    doc.setIn(["spec", "strategy"], strategy);
    if (strategy !== "classifier" || doc.hasIn(["spec", "classifier"])) return;
    const start = parseDocument(
      serializeRouterDraft({ ...defaultRouterDraft(), strategy: "classifier" }),
    );
    doc.setIn(["spec", "classifier"], start.getIn(["spec", "classifier"]));
  });

export const setRouterRule = (
  content: string,
  index: number,
  field: "id" | "when" | "model",
  value: string,
) =>
  editRouter(content, (doc) =>
    setText(
      doc,
      ["spec", "rules", index, ...(field === "model" ? ["target", field] : [field])],
      value,
    ),
  );

export const addRouterRule = (content: string) =>
  editRouter(content, (doc) => {
    const path = ["spec", "rules"];
    const rules = doc.getIn(path);
    const items = isSeq(rules) ? rules.items : [];
    const taken = new Set(items.map((_, i) => doc.getIn([...path, i, "id"])));
    let n = items.length + 1;
    while (taken.has(`rule_${n}`)) n++;
    const rule = doc.createNode({
      id: `rule_${n}`,
      when: "risk.tier == 'medium'",
      target: { model: "openai/gpt-5.1-codex", harness: "codex" },
    });
    if (!isSeq(rules)) return doc.setIn(path, doc.createNode([rule]));
    if (items.length === 0) rules.flow = false;
    rules.add(rule);
  });

/**
 * The file applying a router writes. The server goes by the router's name, not by the path in the
 * editor: it's the file that already holds that name, or a new one named after it.
 */
export function routerTarget(name: string, entries: readonly ConfigTreeEntry[]): string {
  const holder = entries.findLast(
    (e) => e.category === "routers" && e.format === "yaml" && e.name === name,
  );
  return holder?.path ?? `routers/${name.trim() || "custom-router"}.yaml`;
}

export function newAgentTemplate(name = "reviewer", router?: string): string {
  return `---
name: ${name}
description: Reviews changes and verifies acceptance criteria
${router ? `router: ${router}` : "model: anthropic/claude-sonnet-4-5"}
permissions: read_only
---
Inspect the diff against the work item and report blocking findings with file and line numbers.
`;
}

export function newBenchmarkTemplate(name = "issue-to-pr-bench"): string {
  return `apiVersion: factory/v1beta1
kind: BenchmarkSuite
metadata:
  name: ${name}
  description: Compare model and router tradeoffs on representative tasks
spec:
  workflow: dev.issue-to-pr
  repetitions: 3
  variants:
    - id: baseline_sonnet
      label: Sonnet baseline
      baseline: true
      harness: claude-code
      model: anthropic/claude-sonnet-4-5
    - id: tiered_router
      label: Tiered router
      harness: claude-code
      router: coding-tier
  cases:
    - id: sample-auth-bug
      title: Fix token expiry edge case
      split: test
      expected_gates:
        unit_tests: pass
        secret_scan: pass
`;
}

/** Builds a ready-to-validate router file when promoting a winning variant from Benchmarks. */
export function buildPromoteConfigPatch(input: {
  variantId: string;
  label: string;
  model?: string;
  router?: string;
  harness?: string;
}): { path: string; content: string } {
  if (input.router) {
    return {
      path: `routers/${input.router}.yaml`,
      content: serializeRouterDraft(defaultRouterDraft(input.router)),
    };
  }
  const safeName = `promoted-${input.variantId.replace(/[^a-z0-9_-]/gi, "-").toLowerCase()}`;
  const draft = defaultRouterDraft(safeName);
  draft.description = `Promoted from benchmark winner ${input.label}`;
  draft.defaultModel = input.model ?? draft.defaultModel;
  draft.defaultHarness = input.harness ?? "";
  return {
    path: `routers/${safeName}.yaml`,
    content: serializeRouterDraft(draft),
  };
}
