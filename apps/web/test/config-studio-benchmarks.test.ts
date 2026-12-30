import { validate } from "@agentrail/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createFixtureStudio } from "../src/data/fixture-studio.ts";
import {
  buildParetoPlotLayout,
  formatBenchmarkCost,
  formatBenchmarkLatency,
  variantDeltaVsBaseline,
} from "../src/model/benchmarks.ts";
import {
  addRouterRule,
  buildPromoteConfigPatch,
  defaultRouterDraft,
  groupConfigTree,
  readRouterForm,
  routerTarget,
  serializeRouterDraft,
  setRouterDefaultHarness,
  setRouterDefaultModel,
  setRouterName,
  setRouterRule,
  setRouterStrategy,
} from "../src/model/config-studio.ts";

describe("Config Studio pure model & fixture client", () => {
  it("serializes a ModelRouter draft into valid YAML and builds promotion patches", () => {
    const draft = defaultRouterDraft("coding-tier");
    const yaml = serializeRouterDraft(draft);
    expect(yaml).toContain("kind: ModelRouter");
    expect(yaml).toContain("name: coding-tier");
    expect(yaml).toContain("strategy: rules");
    expect(yaml).toContain("anthropic/claude-opus-4-5");

    const promoted = buildPromoteConfigPatch({
      variantId: "opus",
      label: "Claude Opus 4.5",
      model: "anthropic/claude-opus-4-5",
      harness: "claude-code",
    });
    expect(promoted.path).toBe("routers/promoted-opus.yaml");
    expect(promoted.content).toContain("anthropic/claude-opus-4-5");
  });

  it("supports tree grouping, validation, filter/router simulation, atomic apply, and PR proposal", async () => {
    const { configStudio } = createFixtureStudio();
    const tree = await configStudio.tree();
    expect(tree.ok).toBe(true);
    if (!tree.ok) return;
    const grouped = groupConfigTree(tree.value.entries);
    expect(grouped.map((g) => g.category)).toContain("routers");
    expect(grouped.map((g) => g.category)).toContain("benchmarks");

    const sim = await configStudio.testFilter({
      source: "github.issue",
      payload: { labels: ["bug"] },
      workItem: { riskTier: "high", labels: ["bug"] },
      stage: { id: "implement", attempt: 1, retryCount: 0 },
    });
    expect(sim.ok).toBe(true);
    if (sim.ok) {
      expect(sim.value.matches.find((m) => m.id === "github_bugs")?.matched).toBe(true);
      expect(sim.value.routers[0]?.decision?.resolvedModel).toBe("anthropic/claude-opus-4-5");
    }

    const pr = await configStudio.apply({
      mode: "pr",
      branch: "factory/test-router",
      files: [
        { path: "routers/new.yaml", content: serializeRouterDraft(defaultRouterDraft("new")) },
      ],
    });
    expect(pr.ok).toBe(true);
    if (pr.ok) expect(pr.value.pr?.branch).toBe("factory/test-router");
  });
});

describe("router form", () => {
  const router = `# Owned by the platform team.
apiVersion: factory/v1beta1
kind: ModelRouter
metadata:
  name: house-router
spec:
  strategy: rules
  default:
    model: anthropic/claude-haiku-4-5 # cheap on purpose

  fallbacks:
    - model: openai/gpt-5.1-codex
  rules:
    # Security asked for this.
    - id: auth_paths
      description: Auth changes always get the strongest model
      when: "work.labels.exists(l, l == 'auth')"
      target: { model: anthropic/claude-opus-4-5, harness: claude-code }
`;
  const isValid = (content: string) => validate("ModelRouter", parse(content)).ok;

  it("shows the router in the file", () => {
    expect(readRouterForm(router)).toEqual({
      name: "house-router",
      strategy: "rules",
      defaultModel: "anthropic/claude-haiku-4-5",
      defaultHarness: "",
      rules: [
        {
          id: "auth_paths",
          when: "work.labels.exists(l, l == 'auth')",
          model: "anthropic/claude-opus-4-5",
        },
      ],
    });
  });

  it("changes only the edited field and keeps the rest of the file", () => {
    expect(setRouterDefaultModel(router, "openai/gpt-5.1-codex")).toBe(
      router.replace("anthropic/claude-haiku-4-5", "openai/gpt-5.1-codex"),
    );
    expect(setRouterName(router, "auth-router")).toBe(
      router.replace("house-router", "auth-router"),
    );
    expect(setRouterRule(router, 0, "id", "auth")).toBe(router.replace("auth_paths", "auth"));
    expect(setRouterRule(router, 0, "when", "true")).toBe(
      router.replace("work.labels.exists(l, l == 'auth')", "true"),
    );
    expect(setRouterRule(router, 0, "model", "openai/gpt-5.1")).toBe(
      router.replace("anthropic/claude-opus-4-5", "openai/gpt-5.1"),
    );
  });

  it("adds a harness, and removes it when it's emptied", () => {
    const withHarness = setRouterDefaultHarness(router, "codex");
    expect(readRouterForm(withHarness)?.defaultHarness).toBe("codex");
    expect(isValid(withHarness)).toBe(true);
    expect(setRouterDefaultHarness(withHarness, "")).toBe(router);
  });

  it("adds a classifier once and keeps an existing one", () => {
    const classifier = setRouterStrategy(router, "classifier");
    expect(isValid(classifier)).toBe(true);
    const edited = classifier.replace("timeout: 5s", "timeout: 9s");
    expect(edited).not.toBe(classifier);
    const back = setRouterStrategy(setRouterStrategy(edited, "rules"), "classifier");
    expect(back).toBe(edited);
  });

  it("adds rules with ids that aren't taken", () => {
    const taken = setRouterRule(router, 0, "id", "rule_2");
    const added = addRouterRule(taken);
    expect(readRouterForm(added)?.rules.map((r) => r.id)).toEqual(["rule_2", "rule_3"]);
    expect(isValid(added)).toBe(true);
    const noRules = addRouterRule("kind: ModelRouter\nspec:\n  rules: [] # none yet\n");
    expect(readRouterForm(noRules)?.rules).toHaveLength(1);
    expect(noRules).toContain("# none yet");
    expect(readRouterForm(addRouterRule("kind: ModelRouter\n"))?.rules).toHaveLength(1);
  });

  it("leaves files it can't edit safely alone", () => {
    for (const content of [
      "",
      "# only a comment\n",
      "kind: Factory\nmetadata: { name: acme }\n",
      "---\nname: reviewer\n---\nReview the diff.\n",
      `${router}  rules: [\n`,
      JSON.stringify(parse(router), null, 2),
      "kind: ModelRouter\nspec: { default: gpt }\n",
      "kind: ModelRouter\nspec: { rules: [first] }\n",
      "kind: ModelRouter\nspec: { default: &d { model: a/b }, fallbacks: [*d] }\n",
      "%YAML 1.1\n---\nkind: ModelRouter\n<<: { metadata: { name: a, description: b } }\n",
    ]) {
      expect(readRouterForm(content)).toBeUndefined();
      expect(setRouterDefaultModel(content, "a/b")).toBe(content);
      expect(addRouterRule(content)).toBe(content);
    }
  });

  it("names the file that applying a router writes", () => {
    const entry = (path: string, name: string) => ({
      path,
      name,
      category: "routers" as const,
      kind: "ModelRouter",
      format: path.endsWith(".json") ? ("json" as const) : ("yaml" as const),
      digest: `sha256:${"0".repeat(64)}` as const,
      sizeBytes: 1,
    });
    const entries = [entry("routers/a.json", "gamma"), entry("routers/legacy.yml", "beta")];
    expect(routerTarget("beta", entries)).toBe("routers/legacy.yml");
    expect(routerTarget("alpha", entries)).toBe("routers/alpha.yaml");
    expect(routerTarget("gamma", entries)).toBe("routers/gamma.yaml");
    expect(routerTarget(" ", entries)).toBe("routers/custom-router.yaml");
  });

  it("reads back exactly what was typed, in any YAML style", () => {
    const folded = router.replace(
      `"work.labels.exists(l, l == 'auth')"`,
      ">-\n        risk.tier == 'high' ||\n        stage.retry_count > 0",
    );
    const literal = folded.replace(">-", "|");
    const plain = router.replace(`"work.labels.exists(l, l == 'auth')"`, "work.draft");
    const typed = fc.oneof(
      fc.string(),
      fc.string({ unit: fc.constantFrom(..."a:#-'\" \n{}|>&*!%@`") }),
    );
    fc.assert(
      fc.property(fc.constantFrom(router, folded, literal, plain), typed, (content, value) => {
        const next = setRouterRule(
          setRouterDefaultModel(setRouterName(content, value), value),
          0,
          "when",
          value,
        );
        const form = readRouterForm(next);
        expect(form).toMatchObject({ name: value, defaultModel: value });
        expect(form?.rules).toEqual([
          { id: "auth_paths", when: value, model: "anthropic/claude-opus-4-5" },
        ]);
        expect(next).toContain("# Security asked for this.");
      }),
      {
        numRuns: 40,
        examples: [
          [plain, "work.draft ? false :\nrisk.tier == 'high'"],
          [literal, " "],
        ],
      },
    );
  });
});

describe("Benchmarks Pareto layout & fixture client", () => {
  it("computes Pareto plot coordinates, frontier polyline, baseline deltas, and case addition", async () => {
    const { benchmarks } = createFixtureStudio();
    const detail = await benchmarks.get("issue-to-pr-core");
    expect(detail.ok).toBe(true);
    if (!detail.ok || !detail.value.report) return;
    const report = detail.value.report;

    const costPlot = buildParetoPlotLayout(report, "cost_vs_quality");
    expect(costPlot.points).toHaveLength(5);
    expect(costPlot.frontierPolyline.split(" ").length).toBe(3);

    const latencyPlot = buildParetoPlotLayout(report, "latency_vs_quality");
    expect(latencyPlot.xLabel).toContain("latency");

    const baseline = report.variants.find((v) => v.baseline);
    const routerVariant = report.variants.find((v) => v.id === "tiered_router")!;
    const delta = variantDeltaVsBaseline(routerVariant, baseline);
    expect(delta.qualityPts).toBeGreaterThan(0);
    expect(delta.costPct).toBeLessThan(0);
    expect(formatBenchmarkCost(routerVariant.medianCostUsd)).toBe("$1.18");
    expect(formatBenchmarkLatency(routerVariant.medianLatencyMs)).toBe("16.5s");

    const added = await benchmarks.addCase("issue-to-pr-core", {
      title: "Fix preview cleanup leak",
      sourceRunId: "r_999",
      expectedGates: { unit_tests: "pass" },
    });
    expect(added.ok).toBe(true);
    if (added.ok) expect(added.value.cases).toHaveLength(4);
  });
});
