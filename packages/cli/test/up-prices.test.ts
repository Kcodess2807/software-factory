import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { costEstimator } from "@agentrail/budgets";
import {
  DEFAULT_PRICE_TABLE,
  normalizePriceTable,
  type Provider,
  priceFor,
} from "@agentrail/model-proxy";
import type { CompiledFactory, CompiledWorkflow } from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseUpArgs, UP_USAGE, UP_USAGE_LINE } from "../src/up-args.ts";
import {
  DEFAULT_RUN_MAX_TOKENS,
  findUnpricedModels,
  loadPricesFile,
  resolvePriceTable,
  spendOf,
  startModelProxy,
  warnUnpricedModels,
  workflowModels,
} from "../src/up-model-proxy.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-p1-35-cli-prices-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function fakeFactory(
  workflows: Array<{
    name: string;
    version?: number;
    factoryMaxCostUsd?: number;
    workflowMaxCostUsd?: number;
    factoryModel?: string;
    workflowModel?: string;
    stages: Array<{ id: string; model?: string; agentModel?: string; maxCostUsd?: number }>;
  }>,
): CompiledFactory {
  const compiled: CompiledWorkflow[] = workflows.map((w) => ({
    pin: { name: w.name, version: w.version ?? 1, digest: `sha256:${"0".repeat(64)}` },
    configDigest: `sha256:${"1".repeat(64)}`,
    source: { file: `.factory/workflows/${w.name}.yaml` },
    definition: {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name: w.name, version: w.version ?? 1 },
      spec: {
        defaults: {
          ...(w.workflowModel === undefined ? {} : { model: w.workflowModel }),
          ...(w.workflowMaxCostUsd === undefined
            ? {}
            : { limits: { max_cost_usd: w.workflowMaxCostUsd } }),
        },
        stages: w.stages.map((s) => ({
          id: s.id,
          kind: "agent" as const,
          permissions: "read_only" as const,
          outputs: [],
          ...(s.model === undefined ? {} : { model: s.model }),
          ...(s.maxCostUsd === undefined ? {} : { limits: { max_cost_usd: s.maxCostUsd } }),
        })),
      },
    },
    gates: {},
    approvals: {},
    agents: Object.fromEntries(
      w.stages.map((s) => [
        s.id,
        {
          meta: {
            name: s.id,
            description: `${s.id} agent`,
            ...(s.agentModel === undefined ? {} : { model: s.agentModel }),
          },
          instructions: "Do work.",
          digest: `sha256:${"2".repeat(64)}`,
          source: `agents/${s.id}.md`,
        },
      ]),
    ),
    profiles: {},
    runners: {},
    pools: {},
    routing: [],
    factoryDefaults: {
      ...(w.factoryModel === undefined ? {} : { model: w.factoryModel }),
      ...(w.factoryMaxCostUsd === undefined
        ? {}
        : { limits: { max_cost_usd: w.factoryMaxCostUsd } }),
    },
  }));
  return {
    workflows: compiled,
    intake: [],
    get: (name, version) =>
      compiled.find(
        (c) => c.pin.name === name && (version === undefined || c.pin.version === version),
      ),
  };
}

describe("factory up --prices argument parsing", () => {
  it("parses --prices with --agents (space and equals forms)", () => {
    expect(parseUpArgs(["--agents", "--prices", "prices.json"])).toMatchObject({
      ok: true,
      args: { agents: true, prices: "prices.json" },
    });
    expect(parseUpArgs(["--agents", "--prices=/etc/factory/prices.json"])).toMatchObject({
      ok: true,
      args: { agents: true, prices: "/etc/factory/prices.json" },
    });
    expect(UP_USAGE_LINE).toContain("--prices <file>");
    expect(UP_USAGE).toContain("--prices <file>");
  });

  it("parses --no-default-prices with --agents and rejects it anywhere else", () => {
    expect(parseUpArgs(["--agents", "--no-default-prices"])).toMatchObject({
      ok: true,
      args: { agents: true, noDefaultPrices: true },
    });
    expect(parseUpArgs(["--no-default-prices"])).toMatchObject({ ok: false });
    expect(parseUpArgs(["--demo", "--no-default-prices"])).toMatchObject({ ok: false });
    expect(UP_USAGE_LINE).toContain("--no-default-prices");
    expect(UP_USAGE).toContain("--no-default-prices");
  });

  it("rejects --prices without a value, without --agents, or with --demo", () => {
    for (const bad of [
      ["--agents", "--prices"],
      ["--agents", "--prices", "--owner", "octocat"],
      ["--prices", "prices.json"],
      ["--demo", "--prices", "prices.json"],
      ["--verify", "--prices", "prices.json"],
    ]) {
      expect(parseUpArgs(bad), bad.join(" ")).toMatchObject({ ok: false });
    }
  });
});

describe("loading and validating --prices <file>", () => {
  it("loads a valid relative price file and rejects invalid files with clear errors", () => {
    writeFileSync(
      join(dir, "prices.json"),
      JSON.stringify({
        "anthropic/claude-sonnet-*": {
          inputPerMTok: 1,
          outputPerMTok: 5,
          cacheReadPerMTok: 0.1,
          cacheWritePerMTok: 1.25,
        },
        "openai/gpt-example": { inputPerMTok: 2, outputPerMTok: 8 },
      }),
    );
    const loaded = loadPricesFile("prices.json", dir);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.value["anthropic/claude-sonnet-*"]).toEqual({
      inputPerMTok: 1,
      outputPerMTok: 5,
      cacheReadPerMTok: 0.1,
      cacheWritePerMTok: 1.25,
    });

    writeFileSync(
      join(dir, "bad.json"),
      JSON.stringify({ "anthropic/*/bad": { inputPerMTok: -3 } }),
    );
    const invalid = loadPricesFile("bad.json", dir);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error.message).toContain("bad.json");
      expect(invalid.error.problems.length).toBeGreaterThan(0);
    }
  });
});

describe("startup warnings for unpriced models with max_cost_usd", () => {
  it("warns once at startup naming the unpriced models when max_cost_usd is set", () => {
    const factory = fakeFactory([
      {
        name: "dev.issue-to-pr",
        workflowMaxCostUsd: 15,
        stages: [
          { id: "triage", model: "anthropic/claude-haiku-5-5" },
          { id: "plan", agentModel: "anthropic/claude-sonnet-5-5" },
          { id: "implement", model: "openai/gpt-6.2-sol" },
        ],
      },
    ]);
    const warnings: string[] = [];
    const prices = { "anthropic/claude-sonnet-*": { inputPerMTok: 1, outputPerMTok: 5 } };

    const msg = warnUnpricedModels(factory, prices, (m) => warnings.push(m));
    expect(warnings).toHaveLength(1);
    expect(msg).toBe(warnings[0]);
    expect(msg).toContain("dev.issue-to-pr@1");
    expect(msg).toContain("anthropic/claude-haiku-5-5");
    expect(msg).toContain("openai/gpt-6.2-sol");
    expect(msg).not.toContain("claude-sonnet-5-5");
    expect(msg).toContain(DEFAULT_RUN_MAX_TOKENS.toLocaleString("en-US"));
    expect(msg).toContain("--prices");
  });

  it("warns when max_cost_usd is set and no price file was passed", () => {
    const factory = fakeFactory([
      {
        name: "dev.issue-to-pr",
        factoryMaxCostUsd: 10,
        stages: [{ id: "implement" }],
      },
    ]);
    const warnings: string[] = [];
    const msg = warnUnpricedModels(factory, undefined, (m) => warnings.push(m));
    expect(warnings).toHaveLength(1);
    expect(msg).toContain("no --prices file was supplied");
    expect(msg).toContain("dev.issue-to-pr@1");
  });

  it("stays silent when every declared model is priced or no workflow sets max_cost_usd", () => {
    const pricedFactory = fakeFactory([
      {
        name: "dev.issue-to-pr",
        workflowMaxCostUsd: 15,
        stages: [
          { id: "triage", model: "anthropic/claude-haiku-5-5" },
          { id: "implement", model: "anthropic/claude-sonnet-5-5" },
        ],
      },
    ]);
    const prices = { "anthropic/claude-*": { inputPerMTok: 1, outputPerMTok: 5 } };
    const warnings: string[] = [];
    expect(warnUnpricedModels(pricedFactory, prices, (m) => warnings.push(m))).toBeUndefined();
    expect(warnings).toEqual([]);

    const uncappedFactory = fakeFactory([
      {
        name: "dev.issue-to-pr",
        stages: [{ id: "implement", model: "anthropic/claude-opus-5-5" }],
      },
    ]);
    expect(findUnpricedModels(uncappedFactory, undefined).workflows).toEqual([]);
    expect(warnUnpricedModels(uncappedFactory, undefined, (m) => warnings.push(m))).toBeUndefined();
    expect(warnings).toEqual([]);
  });
});

describe("one price table wired to both model proxy and cost estimator", () => {
  it("after a restart, issues only what is left of the run's caps, by its recorded spend", async () => {
    const spent = new Map([
      [
        "r_restarted",
        spendOf([{ costUsd: 3 }, { costUsd: 1.5, inputTokens: 300, outputTokens: 100 }]),
      ],
    ]);
    const proxy = await startModelProxy({
      env: { ANTHROPIC_API_KEY: "test-token-real-key" },
      prices: { "*": { inputPerMTok: 3, outputPerMTok: 15 } },
      maxTokensPerRun: 1000,
      spentBy: async (runId) => spent.get(runId),
    });
    try {
      const models = ["anthropic/claude-sonnet-5-5"];
      await proxy.tokens.tokenFor("r_restarted", { max_cost_usd: 5, max_tokens: 750 }, models);
      expect(proxy.registry.maxUsd("r_restarted")).toBeCloseTo(0.5, 9);
      expect(proxy.registry.maxTokens("r_restarted")).toBe(350);
      // A run with no recorded spend gets its full caps.
      await proxy.tokens.tokenFor("r_fresh", { max_cost_usd: 5 }, models);
      expect(proxy.registry.maxUsd("r_fresh")).toBe(5);
      expect(proxy.registry.maxTokens("r_fresh")).toBe(1000);
      // Spend past the cap leaves nothing, never a negative budget.
      spent.set("r_over", { usd: 9, tokens: 5000 });
      await proxy.tokens.tokenFor("r_over", { max_cost_usd: 5 }, models);
      expect(proxy.registry.maxUsd("r_over")).toBe(0);
      expect(proxy.registry.maxTokens("r_over")).toBe(0);
    } finally {
      await proxy.close();
    }
    expect(spendOf([{ costUsd: Number.NaN, inputTokens: -1 }, { costUsd: 0.25 }])).toEqual({
      usd: 0.25,
      tokens: 0,
    });
  });

  it("enforces dollar budgets on priced models, keeps token cap on unpriced models, and feeds costEstimator", async () => {
    writeFileSync(
      join(dir, "prices.json"),
      JSON.stringify({
        "anthropic/claude-sonnet-*": {
          inputPerMTok: 10,
          outputPerMTok: 50,
          cacheReadPerMTok: 1,
          cacheWritePerMTok: 12.5,
        },
      }),
    );
    const loaded = loadPricesFile("prices.json", dir);
    if (!loaded.ok) throw new Error(loaded.error.message);
    const prices = loaded.value;

    // 1. Model proxy enforces dollar cap on priced model, fails open on dollars (keeps token cap) on unpriced model.
    const warnings: string[] = [];
    const proxy = await startModelProxy({
      env: { ANTHROPIC_API_KEY: "test-token-real-key" },
      prices,
      maxTokensPerRun: 500,
      onWarn: (m) => warnings.push(m),
      fetch: (async () =>
        Response.json({
          usage: { input_tokens: 100, output_tokens: 100 },
        })) as unknown as typeof fetch,
    });
    try {
      const token = await proxy.tokens.tokenFor("r_budget", { max_cost_usd: 0.005 }, [
        "anthropic/claude-sonnet-5-5",
        "anthropic/claude-haiku-5-5",
      ]);
      const post = (model: string, maxTokens: number) =>
        fetch(`${proxy.url}/anthropic/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": token },
          body: JSON.stringify({ model, max_tokens: maxTokens, messages: [] }),
        });

      // Priced model: reserving 200 output tokens at $50/MTok = $0.01 > $0.005 -> 402.
      expect((await post("claude-sonnet-5-5", 200)).status).toBe(402);

      // Unpriced model: fails open on dollars, warns once, still bounded by 500-token cap.
      expect((await post("claude-haiku-5-5", 100)).status).toBe(200);
      expect((await post("claude-haiku-5-5", 100)).status).toBe(200);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("anthropic/claude-haiku-5-5");
      // 400 tokens settled -> next call reserving 200 exceeds 500-token cap -> 402.
      expect((await post("claude-haiku-5-5", 200)).status).toBe(402);
    } finally {
      await proxy.close();
    }

    // 2. Without prices, startModelProxy keeps the token cap and does not refuse on dollars.
    const noPricesProxy = await startModelProxy({
      env: { ANTHROPIC_API_KEY: "test-token-real-key" },
      maxTokensPerRun: 300,
      fetch: (async () =>
        Response.json({
          usage: { input_tokens: 100, output_tokens: 100 },
        })) as unknown as typeof fetch,
    });
    try {
      const token = await noPricesProxy.tokens.tokenFor("r_tokens_only", { max_cost_usd: 0.0001 }, [
        "anthropic/claude-sonnet-5-5",
      ]);
      const post = (maxTokens: number) =>
        fetch(`${noPricesProxy.url}/anthropic/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": token },
          body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: maxTokens, messages: [] }),
        });
      expect((await post(100)).status).toBe(200);
      expect((await post(200)).status).toBe(402);
    } finally {
      await noPricesProxy.close();
    }

    // 3. The exact same PriceTable feeds costEstimator's price fallback.
    const estimator = costEstimator({ prices });
    const estimate = estimator.estimate({
      workflow: { name: "dev.issue-to-pr", version: 1, digest: `sha256:${"0".repeat(64)}` },
      stages: [
        { id: "implement", kind: "agent", model: "anthropic/claude-sonnet-5-5" },
        { id: "verify", kind: "gate" },
      ],
      workItem: { class: "bugfix" },
      history: [],
    });
    expect(estimate.basis.kind).toBe("prices");
    // 150k * $10/MTok + 6k * $50/MTok = $1.50 + $0.30 = $1.80
    expect(estimate.usd.expected).toBeCloseTo(1.8, 6);
    expect(estimate.byStage[0]?.usd).toBeCloseTo(1.8, 6);
  });
});

it("resolves stage, agent, workflow and factory selectors and the configured judge", () => {
  const workflow = fakeFactory([
    {
      name: "models",
      workflowModel: "anthropic/workflow-model",
      factoryModel: "anthropic/factory-model",
      stages: [
        { id: "a", model: "anthropic/stage", agentModel: "anthropic/overridden" },
        { id: "b", agentModel: "anthropic/agent" },
        { id: "c" },
      ],
    },
  ]).workflows[0];
  if (!workflow) throw new Error("missing workflow");
  workflow.definition.spec.stages.push({
    id: "d",
    kind: "agent",
    outputs: [],
    harness: "codex",
    model: "openai/*",
  });
  workflow.gates.review = {
    kind: "llm_judge",
    enforcement: "advisory",
    rubric: "review",
    model: "anthropic/judge-*",
  };
  expect(workflowModels(workflow, [{ vendor: "anthropic", model: "judge-a" }])).toEqual([
    "anthropic/stage",
    "anthropic/agent",
    "anthropic/workflow-model",
    "openai/*",
    "anthropic/judge-a",
  ]);
  expect(workflowModels(workflow, [])).not.toContain("anthropic/judge-*");
  delete workflow.definition.spec.defaults;
  expect(workflowModels(workflow)).toContain("anthropic/factory-model");
});

describe("the built-in price table with --prices as overrides", () => {
  it("prices a standard workflow out of the box, with no startup warning", () => {
    const factory = fakeFactory([
      {
        name: "dev.issue-to-pr",
        factoryMaxCostUsd: 10,
        stages: [
          { id: "triage", model: "anthropic/claude-haiku-5-5" },
          { id: "implement", model: "openai/gpt-6.2-sol" },
        ],
      },
    ]);
    const prices = resolvePriceTable(DEFAULT_PRICE_TABLE, undefined, undefined);
    const warnings: string[] = [];

    expect(findUnpricedModels(factory, prices).missingModels).toEqual([]);
    expect(warnUnpricedModels(factory, prices, (m) => warnings.push(m))).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  /** The price `factory up` charges `model` when `file` is the `--prices` table. */
  const charged = (file: Record<string, { inputPerMTok: number; outputPerMTok: number }>) => {
    const prices = resolvePriceTable(DEFAULT_PRICE_TABLE, undefined, normalizePriceTable(file));
    return (model: string, provider?: Provider) => priceFor(prices ?? {}, model, provider);
  };
  const MINE = { inputPerMTok: 10, outputPerMTok: 50 };
  const STRAY = { inputPerMTok: 1, outputPerMTok: 5 };

  it("lets a file entry win for every model it prices, whatever shape its key takes", () => {
    for (const key of [
      "anthropic/claude-sonnet-*",
      "anthropic/claude-sonnet-5*",
      "claude-sonnet-*",
      "claude-sonnet-5*",
      "anthropic/*",
      "*",
    ]) {
      const price = charged({ [key]: MINE });
      expect(price("anthropic/claude-sonnet-5-5"), key).toMatchObject(MINE);
      expect(price("claude-sonnet-5-5", "anthropic"), key).toMatchObject(MINE);
    }
    // The rest of the built-in table still answers for what the file doesn't price.
    expect(charged({ "claude-sonnet-*": MINE })("openai/gpt-6.2-sol")).toMatchObject({
      inputPerMTok: 2,
      outputPerMTok: 10,
    });
  });

  it("lets a bare wildcard over a vendor prefix win over the built-in keys it matches", () => {
    for (const key of ["anth*", "anthropic*"]) {
      const price = charged({ [key]: MINE });
      expect(price("anthropic/claude-opus-4-6"), key).toMatchObject(MINE);
      expect(price("claude-opus-4-6", "anthropic"), key).toMatchObject(MINE);
      expect(price("openai/gpt-6.2-sol"), key).toMatchObject({ inputPerMTok: 2 });
    }
    expect(charged({ "openai*": MINE })("openai/gpt-6.2")).toMatchObject(MINE);
  });

  it("keeps an explicit file entry beside a broader one, in either order", () => {
    for (const file of [
      { "*": STRAY, "openai/gpt-6.2-sol": MINE },
      { "openai/gpt-6.2-sol": MINE, "*": STRAY },
      { "openai/*": STRAY, "openai/gpt-6.2-sol": MINE },
    ]) {
      const price = charged(file);
      expect(price("openai/gpt-6.2-sol"), JSON.stringify(file)).toMatchObject(MINE);
      expect(price("openai/gpt-6.1-terra"), JSON.stringify(file)).toMatchObject(STRAY);
    }
  });

  it("keeps the built-in price for models a narrower file entry does not name", () => {
    for (const key of [
      "anthropic/claude-sonnet-5-5",
      "claude-sonnet-5-5",
      "claude-sonnet-5-5*",
      "anthropic/claude-sonnet-5-5*",
    ]) {
      const price = charged({ [key]: MINE });
      expect(price("anthropic/claude-sonnet-5-5"), key).toMatchObject(MINE);
      expect(price("anthropic/claude-sonnet-5-6"), key).toMatchObject({
        inputPerMTok: 2,
        outputPerMTok: 10,
      });
      expect(price("anthropic/claude-sonnet-5"), key).toMatchObject({ cacheReadPerMTok: 0.2 });
    }
  });

  it("lets a bare file key override the vendor-scoped built-in entry that prices it", () => {
    const price = charged({ "claude-opus-5": MINE });
    expect(price("anthropic/claude-opus-5")).toMatchObject(MINE);
    expect(price("anthropic/claude-opus-5-5")).toMatchObject({ inputPerMTok: 4 });

    const exact = resolvePriceTable({ "acme/model-1": STRAY }, undefined, { "model-1": MINE });
    expect(priceFor(exact ?? {}, "acme/model-1")).toMatchObject(MINE);
  });

  it("keeps the file's own precedence between its qualified and bare keys", () => {
    const price = charged({
      "anthropic/claude-opus-4-5*": MINE,
      "claude-opus-4-5-20251101*": STRAY,
    });
    expect(price("anthropic/claude-opus-4-5-20251101")).toMatchObject(MINE);
    expect(price("claude-opus-4-5-20251101", "anthropic")).toMatchObject(MINE);
    // Where the file's bare key is the only one that answers, it still beats the built-in table.
    expect(price("openai/claude-opus-4-5-20251101")).toMatchObject(STRAY);
    expect(
      charged({ "claude-opus-4-5-20251101*": STRAY })("anthropic/claude-opus-4-5-20251101"),
    ).toMatchObject(STRAY);
  });

  it("adds no exact model id the file doesn't name, so the judge catalog stays the file's", () => {
    const file = normalizePriceTable({ "claude-sonnet-5-5": MINE, "claude-opus-5-5-x*": STRAY });
    const prices = resolvePriceTable(DEFAULT_PRICE_TABLE, undefined, file) ?? {};
    const exact = Object.keys(prices).filter((key) => !key.endsWith("*"));
    expect(exact).toEqual(["claude-sonnet-5-5"]);
  });

  it("does not let another vendor's file entry displace a built-in price", () => {
    const price = charged({ "openai/claude-sonnet-*": MINE });
    expect(price("anthropic/claude-sonnet-5-5")).toMatchObject({ inputPerMTok: 2 });
  });

  it("uses the --prices file instead of the runtime's prices, as without the built-in table", () => {
    const runtime = { "anthropic/claude-sonnet-5-5": MINE };
    const file = normalizePriceTable({ "anthropic/claude-opus-5-5": STRAY });
    const prices = resolvePriceTable(DEFAULT_PRICE_TABLE, runtime, file) ?? {};
    expect(priceFor(prices, "anthropic/claude-opus-5-5")).toMatchObject(STRAY);
    expect(priceFor(prices, "anthropic/claude-sonnet-5-5")).toMatchObject({ inputPerMTok: 2 });
    expect(resolvePriceTable(undefined, runtime, file)).toBe(file);
  });

  it("warns about a model only the built-in table priced once --no-default-prices drops it", () => {
    const factory = fakeFactory([
      {
        name: "dev.issue-to-pr",
        factoryMaxCostUsd: 10,
        stages: [{ id: "implement", model: "openai/gpt-6.2-sol" }],
      },
    ]);
    const prices = resolvePriceTable(undefined, undefined, undefined);

    const msg = warnUnpricedModels(factory, prices, () => {});
    expect(msg).toContain("openai/gpt-6.2-sol");
  });
});
