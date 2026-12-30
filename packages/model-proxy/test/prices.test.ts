import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createModelProxy,
  DEFAULT_PRICE_TABLE,
  estimateReserveUsd,
  loadPriceTableFile,
  type PriceTable,
  parsePriceTable,
  priceFor,
  RunRegistry,
  type UsageRecord,
  usageCostUsd,
} from "../src/index.ts";
import { jsonSyntaxError } from "../src/prices.ts";

const UPSTREAM = { baseUrl: "https://provider.test", apiKey: "test-key-provider-prices-0001" };

describe("price table parsing and file loading", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sf-p1-35-prices-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("accepts a valid price file with exact ids, vendor/prefix* wildcards, and cache rates", () => {
    const file = join(dir, "prices.json");
    writeFileSync(
      file,
      JSON.stringify({
        "anthropic/claude-sonnet-*": {
          inputPerMTok: 1.0,
          outputPerMTok: 5.0,
          cacheReadPerMTok: 0.1,
          cacheWritePerMTok: 1.25,
        },
        "openai/gpt-example": {
          inputPerMTok: 2.0,
          outputPerMTok: 8.0,
        },
        "claude-haiku-*": {
          inputPerMTok: 0.5,
          outputPerMTok: 2.0,
        },
        "*": {
          inputPerMTok: 0,
          outputPerMTok: 0,
        },
      }),
    );

    const loaded = loadPriceTableFile(file);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.value).toEqual({
      "anthropic/claude-sonnet-*": {
        inputPerMTok: 1.0,
        outputPerMTok: 5.0,
        cacheReadPerMTok: 0.1,
        cacheWritePerMTok: 1.25,
      },
      "openai/gpt-example": {
        inputPerMTok: 2.0,
        outputPerMTok: 8.0,
      },
      "claude-haiku-*": {
        inputPerMTok: 0.5,
        outputPerMTok: 2.0,
      },
      "*": {
        inputPerMTok: 0,
        outputPerMTok: 0,
      },
    });
  });

  it("accepts an empty JSON object", () => {
    expect(parsePriceTable({})).toEqual({ ok: true, value: {} });
  });

  it("rejects missing files and invalid JSON with clear errors", () => {
    const missing = loadPriceTableFile(join(dir, "does-not-exist.json"));
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe("read_failed");
      expect(missing.error.message).toContain("does-not-exist.json");
    }

    const broken = join(dir, "broken.json");
    writeFileSync(broken, "{ not valid json");
    const badJson = loadPriceTableFile(broken);
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) {
      expect(badJson.error.code).toBe("invalid_json");
      expect(badJson.error.message).toContain("not valid JSON");
    }
  });

  it("reports a malformed file by its line, column and reason, never its text", () => {
    const secret = "test-token-0123456789abcdef";
    const cases: Array<[string, number, number, string]> = [
      [`{\n  "anthropic/x": { "inputPerMTok": ${secret} }\n}`, 2, 36, "unexpected character"],
      [`{ "${secret}": 1, }`, 1, 37, "expected a string key"],
      [`{ "a": "${secret}`, 1, 8, "unterminated string"],
      [`{ "a": 1 } ${secret}`, 1, 12, "unexpected text after the JSON value"],
      [`{ "a": [1, 2 "${secret}"] }`, 1, 14, "expected ',' or ']'"],
      [`{ "a": -${secret} }`, 1, 8, "invalid number"],
      [`{ "a": "\\q${secret}" }`, 1, 9, "invalid escape in a string"],
      ["{", 1, 2, "unexpected end of input"],
    ];
    for (const [text, line, column, reason] of cases) {
      const file = join(dir, "malformed.json");
      writeFileSync(file, text);
      const res = loadPriceTableFile(file);
      expect(res.ok).toBe(false);
      if (res.ok) continue;
      expect(res.error.code).toBe("invalid_json");
      expect(res.error.message).toBe(
        `price file ${file} is not valid JSON: line ${line}, column ${column}: ${reason}`,
      );
      expect(JSON.stringify(res.error)).not.toContain("test-token");
    }
    // Valid JSON has no syntax error.
    expect(jsonSyntaxError(' { "a": [1, -2.5e3, true, null, "\\u00e9\\n"] } ')).toBeUndefined();
  });

  it("doesn't echo a key or a field name that fails validation", () => {
    const secret = "test-token-0123456789abcdef";
    const res = parsePriceTable(
      {
        "anthropic/claude-*": { inputPerMTok: 1, outputPerMTok: 2, [`x ${secret}`]: 1 },
        [`Bearer ${secret}`]: { inputPerMTok: 1, outputPerMTok: 2 },
        [`${secret}/a//b`]: { inputPerMTok: 1, outputPerMTok: 2 },
      },
      "bad.json",
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.problems).toEqual([
      'model "anthropic/claude-*": unknown field (a name that isn\'t shown) (allowed: inputPerMTok, outputPerMTok, cacheReadPerMTok, cacheWritePerMTok)',
      "entry #2: invalid model pattern: must not contain whitespace",
      'entry #3: invalid model pattern: every "/" segment after the vendor must be a non-empty name, not "." or ".."',
    ]);
    expect(res.error.message).not.toContain("test-token");
  });

  it("rejects non-object top levels, bad patterns, unknown fields, and bad numbers", () => {
    for (const bad of [null, [], "nope", 42]) {
      const res = parsePriceTable(bad);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe("invalid_price_table");
    }

    const res = parsePriceTable(
      {
        "": { inputPerMTok: 1, outputPerMTok: 2 },
        "anthropic/*/sonnet": { inputPerMTok: 1, outputPerMTok: 2 },
        "anthropic/": { inputPerMTok: 1, outputPerMTok: 2 },
        "a/b//c": { inputPerMTok: 1, outputPerMTok: 2 },
        "a/../c": { inputPerMTok: 1, outputPerMTok: 2 },
        "bad space": { inputPerMTok: 1, outputPerMTok: 2 },
        "openai/bad-entry": "not-an-object",
        "openai/missing-output": { inputPerMTok: 1 },
        "openai/negative": { inputPerMTok: -1, outputPerMTok: 2, cacheReadPerMTok: -0.5 },
        "openai/unknown-key": { inputUsdPerMTok: 1, outputPerMTok: 2 },
      },
      "bad.json",
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("invalid_price_table");
    expect(res.error.message).toContain("bad.json");
    expect(res.error.problems.some((p) => p.includes("must not be empty"))).toBe(true);
    expect(res.error.problems.some((p) => p.includes("single trailing wildcard"))).toBe(true);
    expect(res.error.problems.some((p) => p.includes('missing model id or prefix after "/"'))).toBe(
      true,
    );
    expect(
      res.error.problems.filter((p) => p.includes('every "/" segment after the vendor')),
    ).toHaveLength(2);
    expect(res.error.problems.some((p) => p.includes("whitespace"))).toBe(true);
    expect(res.error.problems.some((p) => p.includes("expected an object"))).toBe(true);
    expect(
      res.error.problems.some((p) => p.includes('missing required field "outputPerMTok"')),
    ).toBe(true);
    expect(res.error.problems.some((p) => p.includes("non-negative finite number"))).toBe(true);
    expect(res.error.problems.some((p) => p.includes('unknown field "inputUsdPerMTok"'))).toBe(
      true,
    );
  });
});

describe("price matching and cache-rate accounting", () => {
  const prices: PriceTable = {
    "anthropic/claude-sonnet-5-5": {
      inputPerMTok: 3,
      outputPerMTok: 15,
      cacheReadPerMTok: 0.3,
      cacheWritePerMTok: 3.75,
    },
    "anthropic/claude-sonnet-*": { inputPerMTok: 2, outputPerMTok: 10 },
    "anthropic/*": { inputPerMTok: 1, outputPerMTok: 5 },
    "openai/gpt-6.2-*": { inputPerMTok: 2, outputPerMTok: 8 },
    "bare-prefix-*": { inputPerMTok: 4, outputPerMTok: 16 },
  };

  it("prefers exact match over longest wildcard and qualifies bare models with provider", () => {
    expect(priceFor(prices, "claude-sonnet-5-5", "anthropic")?.inputPerMTok).toBe(3);
    expect(priceFor(prices, "claude-sonnet-5-6", "anthropic")?.inputPerMTok).toBe(2);
    expect(priceFor(prices, "claude-haiku-5-5", "anthropic")?.inputPerMTok).toBe(1);
    expect(priceFor(prices, "gpt-6.2-sol", "openai")?.inputPerMTok).toBe(2);
    // Does not cross-match a different provider's prefix
    expect(priceFor(prices, "claude-sonnet-5-5", "openai")).toBeUndefined();
    expect(priceFor(prices, "claude-haiku-5-5", "openai")).toBeUndefined();
    // Bare pattern matches on any provider
    expect(priceFor(prices, "bare-prefix-v1", "openai")?.inputPerMTok).toBe(4);
    expect(priceFor(prices, "openai/bare-prefix-v1")?.inputPerMTok).toBe(4);
    // Without provider, unique vendor/prefix* with non-empty prefix matches, vendor/* does not
    expect(priceFor(prices, "gpt-6.2-sol")?.inputPerMTok).toBe(2);
    expect(priceFor(prices, "claude-haiku-5-5")).toBeUndefined();
    // Specific bare wildcard beats catch-all "*" even when provider is given
    const withCatchAll: PriceTable = {
      "*": { inputPerMTok: 99, outputPerMTok: 99 },
      "claude-sonnet-*": { inputPerMTok: 3, outputPerMTok: 15 },
    };
    expect(priceFor(withCatchAll, "claude-sonnet-5-5", "anthropic")?.inputPerMTok).toBe(3);
    expect(priceFor(withCatchAll, "gpt-6.2", "openai")?.inputPerMTok).toBe(99);
  });

  it("bills cache-read and cache-write tokens at their configured rates", () => {
    const p = priceFor(prices, "claude-sonnet-5-5", "anthropic");
    expect(p).toBeDefined();
    if (!p) return;
    const usd = usageCostUsd(p, {
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cacheTokens: 700_000,
      cacheReadTokens: 500_000,
      cacheWriteTokens: 200_000,
    });
    // 1M*3 + 0.5M*0.3 + 0.2M*3.75 + 0.1M*15 = 3 + 0.15 + 0.75 + 1.5 = 5.4
    expect(usd).toBeCloseTo(5.4, 8);
  });
});

describe("dollar budgets through the proxy", () => {
  it("enforces maxUsd using vendor/prefix* from a PriceTable and bills cache tokens", async () => {
    const prices: PriceTable = {
      "anthropic/claude-sonnet-*": {
        inputPerMTok: 10,
        outputPerMTok: 50,
        cacheReadPerMTok: 1,
        cacheWritePerMTok: 12.5,
      },
    };
    const registry = new RunRegistry({ now: () => 1, prices });
    const handler = createModelProxy({
      registry,
      upstreams: { anthropic: UPSTREAM },
      now: () => 1,
      fetch: (async () =>
        Response.json({
          usage: {
            input_tokens: 100_000,
            output_tokens: 10_000,
            cache_read_input_tokens: 100_000,
            cache_creation_input_tokens: 0,
          },
        })) as unknown as typeof fetch,
    });
    const token = await registry.issue({
      runId: "r-priced",
      providers: ["anthropic"],
      models: ["*"],
      budget: { maxTokens: 10_000_000, maxUsd: 2.0 },
      expiresAt: 10_000,
    });

    const call = (maxTokens: number) =>
      handler(
        new Request("https://proxy.test/anthropic/v1/messages", {
          method: "POST",
          headers: { "x-api-key": token },
          body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: maxTokens, messages: [] }),
        }),
      );

    // Reserves ~0.05 USD, settles at: 0.1M*10 + 0.1M*1 + 0.01M*50 = 1.0 + 0.1 + 0.5 = 1.6 USD.
    expect((await call(1_000)).status).toBe(200);
    expect(registry.summary("r-priced")?.usd).toBeCloseTo(1.6, 6);

    // Next call reserving 10_000 output tokens ($0.50) pushes total past $2.00 -> 402.
    const refused = await call(10_000);
    expect(refused.status).toBe(402);
    expect(await refused.json()).toMatchObject({ error: { type: "budget_exceeded" } });
  });

  it("fails open on dollars for unpriced models when unpricedModel is 'allow', keeping the token cap", async () => {
    const warned: string[] = [];
    const records: UsageRecord[] = [];
    const prices: PriceTable = {
      "anthropic/claude-sonnet-*": { inputPerMTok: 10, outputPerMTok: 100 },
    };
    const registry = new RunRegistry({
      now: () => 1,
      prices,
      unpricedModel: "allow",
      onUnpricedModel: (model, provider) => warned.push(`${provider ?? ""}/${model}`),
    });
    const handler = createModelProxy({
      registry,
      upstreams: { anthropic: UPSTREAM },
      now: () => 1,
      onUsage: (r) => records.push(r),
      fetch: (async () =>
        Response.json({
          usage: { input_tokens: 100, output_tokens: 100 },
        })) as unknown as typeof fetch,
    });
    const token = await registry.issue({
      runId: "r-fail-open",
      providers: ["anthropic"],
      models: ["*"],
      budget: { maxTokens: 500, maxUsd: 0.01 },
      expiresAt: 10_000,
    });

    const call = (model: string, maxTokens: number) =>
      handler(
        new Request("https://proxy.test/anthropic/v1/messages", {
          method: "POST",
          headers: { "x-api-key": token },
          body: JSON.stringify({ model, max_tokens: maxTokens, messages: [] }),
        }),
      );

    // Priced model exceeding $0.01 is still refused (402).
    expect((await call("claude-sonnet-5-5", 200)).status).toBe(402);

    // Unpriced model fails open on dollars, warns once, and keeps enforcing maxTokens (500).
    expect((await call("claude-haiku-5-5", 100)).status).toBe(200);
    expect((await call("claude-haiku-5-5", 100)).status).toBe(200);
    expect(warned).toEqual(["anthropic/claude-haiku-5-5"]);
    // 400 tokens settled; next call reserving >100 tokens breaches the 500-token cap -> 402.
    expect((await call("claude-haiku-5-5", 200)).status).toBe(402);
    expect(records.at(-1)?.outcome).toBe("refused_budget");
  });

  it("cuts a stream in flight when reported usage crosses maxUsd", async () => {
    const prices: PriceTable = {
      "anthropic/claude-sonnet-*": { inputPerMTok: 1000, outputPerMTok: 10_000 },
    };
    const registry = new RunRegistry({ now: () => 1, prices });
    const records: UsageRecord[] = [];
    const handler = createModelProxy({
      registry,
      upstreams: { anthropic: UPSTREAM },
      now: () => 1,
      onUsage: (r) => records.push(r),
      fetch: (async () => {
        const enc = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              enc.encode(
                `event: message_start\ndata: ${JSON.stringify({
                  type: "message_start",
                  message: { usage: { input_tokens: 10, output_tokens: 1 } },
                })}\n\n`,
              ),
            );
            controller.enqueue(
              enc.encode(
                `event: message_delta\ndata: ${JSON.stringify({
                  type: "message_delta",
                  usage: { output_tokens: 500 },
                })}\n\n`,
              ),
            );
            controller.enqueue(
              enc.encode(
                `event: content_block_delta\ndata: ${JSON.stringify({
                  type: "content_block_delta",
                  delta: { text: "never seen" },
                })}\n\n`,
              ),
            );
            controller.close();
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }) as unknown as typeof fetch,
    });
    const token = await registry.issue({
      runId: "r-stream-usd",
      providers: ["anthropic"],
      models: ["*"],
      budget: { maxTokens: 1_000_000, maxUsd: 2.0 },
      expiresAt: 10_000,
    });
    const res = await handler(
      new Request("https://proxy.test/anthropic/v1/messages", {
        method: "POST",
        headers: { "x-api-key": token },
        body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 100, stream: true }),
      }),
    );
    const text = await res.text();
    expect(text).toContain("budget_exceeded");
    expect(text).not.toContain("never seen");
    expect(records.at(-1)?.outcome).toBe("cut_budget");
  });
});

describe("built-in default price table", () => {
  it("prices the common Anthropic, OpenAI and Gemini models with their cache rates", () => {
    // Cache writes carry the longest TTL's rate (Anthropic 1h, 2x input): usage has no TTL.
    expect(priceFor(DEFAULT_PRICE_TABLE, "anthropic/claude-sonnet-5-5")).toEqual({
      inputPerMTok: 2,
      outputPerMTok: 10,
      cacheReadPerMTok: 0.1,
      cacheWritePerMTok: 4,
    });
    expect(priceFor(DEFAULT_PRICE_TABLE, "anthropic/claude-sonnet-5")).toMatchObject({
      cacheReadPerMTok: 0.2,
    });
    expect(priceFor(DEFAULT_PRICE_TABLE, "anthropic/claude-opus-5-5")).toEqual({
      inputPerMTok: 4,
      outputPerMTok: 20,
      cacheReadPerMTok: 0.2,
      cacheWritePerMTok: 8,
    });
    expect(priceFor(DEFAULT_PRICE_TABLE, "anthropic/claude-opus-4-5-20251101")).toMatchObject({
      inputPerMTok: 5,
      outputPerMTok: 25,
    });
    // Opus 4 and 4.1 kept their higher list price.
    expect(priceFor(DEFAULT_PRICE_TABLE, "anthropic/claude-opus-4-1-20250805")).toMatchObject({
      inputPerMTok: 15,
      outputPerMTok: 75,
    });
    // A cache read costs a fraction of the input rate, so a priced run is not charged the input
    // rate for every cached token it reuses.
    expect(priceFor(DEFAULT_PRICE_TABLE, "anthropic/claude-haiku-5-5")).toEqual({
      inputPerMTok: 0.1,
      outputPerMTok: 0.5,
      cacheReadPerMTok: 0.01,
      cacheWritePerMTok: 0.2,
    });
    expect(priceFor(DEFAULT_PRICE_TABLE, "openai/gpt-6.2-sol")).toMatchObject({
      inputPerMTok: 2,
      outputPerMTok: 10,
      cacheReadPerMTok: 0.1,
    });
    // The codex harness default has no list price of its own; it is charged GPT-6.2 Astra's.
    expect(priceFor(DEFAULT_PRICE_TABLE, "openai/gpt-6.2")).toMatchObject({
      inputPerMTok: 8,
      outputPerMTok: 40,
      cacheReadPerMTok: 0.4,
    });
    expect(priceFor(DEFAULT_PRICE_TABLE, "openai/gpt-6.2-cyber")).toMatchObject({
      inputPerMTok: 40,
      outputPerMTok: 200,
    });
    expect(priceFor(DEFAULT_PRICE_TABLE, "gemini/gemini-3.1-pro-preview")).toEqual({
      inputPerMTok: 2,
      outputPerMTok: 12,
      cacheReadPerMTok: 0.2,
    });
    expect(priceFor(DEFAULT_PRICE_TABLE, "gemini/gemini-3-flash-preview")).toEqual({
      inputPerMTok: 0.5,
      outputPerMTok: 3,
      cacheReadPerMTok: 0.05,
    });
  });

  it("charges cached Gemini and Anthropic tokens at their cache rates", () => {
    const flash = priceFor(DEFAULT_PRICE_TABLE, "gemini/gemini-3-flash-preview");
    const sonnet = priceFor(DEFAULT_PRICE_TABLE, "anthropic/claude-sonnet-5-5");
    if (!flash || !sonnet) throw new Error("expected built-in prices");
    const million = 1_000_000;
    expect(
      usageCostUsd(flash, {
        inputTokens: 0,
        outputTokens: 0,
        cacheTokens: million,
        cacheReadTokens: million,
      }),
    ).toBeCloseTo(0.05, 10);
    expect(
      usageCostUsd(sonnet, {
        inputTokens: 0,
        outputTokens: 0,
        cacheTokens: 2 * million,
        cacheReadTokens: million,
        cacheWriteTokens: million,
      }),
    ).toBeCloseTo(0.1 + 4, 10);
  });

  it("reserves input at the cache-write rate, so a write cannot settle past maxUsd", async () => {
    const sonnet = priceFor(DEFAULT_PRICE_TABLE, "anthropic/claude-sonnet-5-5");
    if (!sonnet) throw new Error("expected built-in prices");
    // 300k input tokens: $0.60 at the input rate, $1.20 if all are written to the cache.
    expect(estimateReserveUsd(sonnet, 300_000, 0)).toBeCloseTo(1.2, 10);
    // OpenAI entries carry no write rate (the proxy reads no OpenAI write count): input rate only.
    const sol = priceFor(DEFAULT_PRICE_TABLE, "openai/gpt-6.2-sol");
    if (!sol) throw new Error("expected built-in prices");
    expect(sol.cacheWritePerMTok).toBeUndefined();
    expect(estimateReserveUsd(sol, 300_000, 0)).toBeCloseTo(0.6, 10);

    const registry = new RunRegistry({ now: () => 1, prices: DEFAULT_PRICE_TABLE });
    const handler = createModelProxy({
      registry,
      upstreams: { anthropic: UPSTREAM },
      now: () => 1,
      fetch: (async () =>
        Response.json({
          usage: { input_tokens: 0, output_tokens: 1, cache_creation_input_tokens: 300_000 },
        })) as unknown as typeof fetch,
    });
    const token = await registry.issue({
      runId: "r-cache-write",
      providers: ["anthropic"],
      models: ["*"],
      budget: { maxTokens: 10_000_000, maxUsd: 1 },
      expiresAt: 10_000,
    });
    // ~300k estimated input tokens (3 bytes per token): $0.60 fits $1, the $1.20 write does not.
    const body = JSON.stringify({
      model: "claude-sonnet-5-5",
      max_tokens: 1,
      messages: [{ role: "user", content: "x".repeat(900_000) }],
    });
    const res = await handler(
      new Request("https://proxy.test/anthropic/v1/messages", {
        method: "POST",
        headers: { "x-api-key": token },
        body,
      }),
    );
    expect(res.status).toBe(402);
    expect(registry.summary("r-cache-write")?.usd ?? 0).toBe(0);
  });

  it("names no exact model, so it adds no model to the judge catalog", () => {
    expect(Object.keys(DEFAULT_PRICE_TABLE).filter((key) => !key.endsWith("*"))).toEqual([]);
  });

  it("leaves a model outside those families unpriced", () => {
    expect(priceFor(DEFAULT_PRICE_TABLE, "acme/mystery-1")).toBeUndefined();
    expect(priceFor(DEFAULT_PRICE_TABLE, "gemini/gemini-3-pro-image")).toBeUndefined();
  });
});
