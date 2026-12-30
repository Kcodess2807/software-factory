import { readFileSync } from "node:fs";
import { isLocalProvider, type Price, type Provider, type Usage } from "./types.ts";

/** Price in USD per million tokens for one model id or `vendor/prefix*` pattern. */
export interface ModelPrice {
  readonly inputPerMTok: number;
  readonly outputPerMTok: number;
  readonly cacheReadPerMTok?: number;
  readonly cacheWritePerMTok?: number;
}

/**
 * Unified price table shared by the model proxy, cost estimator, and harness drivers.
 * Maps an exact model id (such as `"anthropic/claude-sonnet-5-5"` or `"claude-sonnet-5-5"`)
 * or a prefix wildcard ending in `*` (such as `"anthropic/claude-sonnet-*"`, `"claude-haiku-*"`,
 * or `"*"`) to USD per million tokens.
 */
export type PriceTable = Readonly<Record<string, ModelPrice>>;

/** Default $0 price applied to unpriced models on local / self-hosted providers. */
export const ZERO_PRICE: ModelPrice = Object.freeze({ inputPerMTok: 0, outputPerMTok: 0 });

/**
 * Built-in prices for the common Anthropic, OpenAI and Gemini models, in USD per million tokens.
 *
 * The model proxy enforces a run's `max_cost_usd` only for models it has a price for, so this
 * table is what makes dollar caps work out of the box. A `--prices <file>` entry wins for every
 * model it prices; `factory up --no-default-prices` drops the table for an operator who prices
 * models only in their own file.
 *
 * The values are the vendors' standard list prices, read in December 2026 from
 * https://platform.claude.com/docs/en/about-claude/pricing,
 * https://developers.openai.com/api/docs/pricing and https://ai.google.dev/gemini-api/docs/pricing.
 * Keys are version-scoped, because a family's price changes between versions (Opus 5.5 is
 * $4/$20, Opus 5 is $5/$25, Opus 4.1 is $15/$75); a model outside them stays unpriced, so the
 * startup warning still names it. Every key is a wildcard: the judge catalog offers a price
 * table's exact model ids as judges, and only the operator's table should add to it.
 *
 * What the table cannot see is charged on the safe side or left as a known gap:
 * - Cache writes: Anthropic's usage gives one write count without its TTL (5m or 1h), so every
 *   write is charged the 1h rate, which overcharges 5m writes instead of undercounting 1h ones.
 *   A request reserves its input at that write rate too, since any input token may be written.
 *   OpenAI's entries leave out their write rate: the proxy reads no OpenAI write count, so those
 *   writes settle as input, and a write rate would only make every OpenAI request over-reserve.
 *   Gemini has no write charge.
 * - Long prompts: the rates are the standard-context ones. A request over the vendor's threshold
 *   (Claude Haiku 5.5 over 100k input tokens, OpenAI over 272k, Gemini Pro over 200k) is billed
 *   higher than this table charges it.
 */
const listPrice = (
  inputPerMTok: number,
  outputPerMTok: number,
  cacheReadPerMTok: number,
  cacheWritePerMTok?: number,
): ModelPrice => ({
  inputPerMTok,
  outputPerMTok,
  cacheReadPerMTok,
  ...(cacheWritePerMTok === undefined ? {} : { cacheWritePerMTok }),
});

export const DEFAULT_PRICE_TABLE: PriceTable = Object.freeze({
  "anthropic/claude-opus-5-6*": listPrice(4, 20, 0.2, 8),
  "anthropic/claude-opus-5-5*": listPrice(4, 20, 0.2, 8),
  // Opus 5, and any other 5.x id the lines above don't name.
  "anthropic/claude-opus-5*": listPrice(5, 25, 0.5, 10),
  "anthropic/claude-opus-4-8*": listPrice(5, 25, 0.5, 10),
  "anthropic/claude-opus-4-7*": listPrice(5, 25, 0.5, 10),
  "anthropic/claude-opus-4-6*": listPrice(5, 25, 0.5, 10),
  "anthropic/claude-opus-4-5*": listPrice(5, 25, 0.5, 10),
  // Opus 4 and 4.1, and any other 4.x id the lines above don't name.
  "anthropic/claude-opus-4*": listPrice(15, 75, 1.5, 30),
  "anthropic/claude-sonnet-5-6*": listPrice(2, 10, 0.1, 4),
  "anthropic/claude-sonnet-5-5*": listPrice(2, 10, 0.1, 4),
  // Sonnet 5 reads its cache at $0.20, twice the 5.5 and 5.6 rate.
  "anthropic/claude-sonnet-5*": listPrice(2, 10, 0.2, 4),
  "anthropic/claude-sonnet-4*": listPrice(3, 15, 0.3, 6),
  "anthropic/claude-haiku-5-5*": listPrice(0.1, 0.5, 0.01, 0.2),
  "anthropic/claude-haiku-4-5*": listPrice(1, 5, 0.1, 2),
  "openai/gpt-6.2-sol*": listPrice(2, 10, 0.1),
  "openai/gpt-6.2-astra*": listPrice(8, 40, 0.4),
  "openai/gpt-6.2-cyber*": listPrice(40, 200, 2),
  // `gpt-6.2` itself, the codex harness default: OpenAI lists no such alias, so it is charged
  // Astra's rates, the highest of the general GPT-6.2 models, rather than left without a dollar cap.
  "openai/gpt-6.2*": listPrice(8, 40, 0.4),
  "openai/gpt-6.1-terra*": listPrice(1, 5, 0.05),
  "openai/gpt-6-luna*": listPrice(0.1, 0.5, 0.01),
  // Text, image and video input; audio input costs more. Gemini 3 Pro is no longer listed.
  "gemini/gemini-3.1-pro*": listPrice(2, 12, 0.2),
  "gemini/gemini-3-flash*": listPrice(0.5, 3, 0.05),
});

/** Either a unified `PriceTable` or the legacy `Record<string, Price>` shape. */
export type PriceInput = Readonly<Record<string, ModelPrice | Price>>;

export interface PriceTableError {
  readonly code: "read_failed" | "invalid_json" | "invalid_price_table";
  readonly message: string;
  readonly problems: readonly string[];
}

export type PriceTableResult =
  | { readonly ok: true; readonly value: PriceTable }
  | { readonly ok: false; readonly error: PriceTableError };

const ALLOWED_FIELDS = new Set([
  "inputPerMTok",
  "outputPerMTok",
  "cacheReadPerMTok",
  "cacheWritePerMTok",
]);

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VENDOR_PATTERN = /^[A-Za-z0-9._-]+$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Why `key` isn't a valid model pattern, if it isn't. The message names the entry by its position
 * (`entry #3`), never by the key's text: a key that fails validation could be anything pasted
 * into the file, a credential included, and errors reach the terminal and logs.
 */
function validatePattern(key: string, index: number): string | undefined {
  const at = `entry #${index + 1}`;
  if (key.length === 0) return `${at}: model pattern must not be empty`;
  if (FORBIDDEN_KEYS.has(key)) return `${at}: invalid model pattern`;
  if (/\s/.test(key)) return `${at}: invalid model pattern: must not contain whitespace`;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a control character in a key is exactly what this refuses.
  if (/[\u0000-\u001f\u007f]/.test(key)) {
    return `${at}: invalid model pattern: must not contain control characters`;
  }

  const firstStar = key.indexOf("*");
  if (firstStar !== -1 && firstStar !== key.length - 1) {
    return `${at}: invalid model pattern: "*" is allowed only as a single trailing wildcard`;
  }

  const slash = key.indexOf("/");
  if (slash !== -1) {
    const vendor = key.slice(0, slash);
    const model = key.slice(slash + 1);
    if (!VENDOR_PATTERN.test(vendor)) {
      return `${at}: invalid model pattern: vendor before "/" must be non-empty alphanumeric (., _, - allowed)`;
    }
    if (model.length === 0) {
      return `${at}: invalid model pattern: missing model id or prefix after "/"`;
    }
    // Namespaced upstream ids keep every segment after the vendor (openai/Qwen/Qwen2.5-Coder-7B).
    for (const segment of model.split("/")) {
      if (segment.length === 0 || segment === "." || segment === "..") {
        return `${at}: invalid model pattern: every "/" segment after the vendor must be a non-empty name, not "." or ".."`;
      }
    }
  }
  return undefined;
}

/** A field name, quoted, when it looks like one; anything else isn't echoed. */
function fieldName(field: string): string {
  return /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(field) ? `"${field}"` : "(a name that isn't shown)";
}

/** Where a JSON text stops being valid, and why, without any of the text itself. */
type JsonSyntaxError = { line: number; column: number; reason: string };

/**
 * Finds the first JSON syntax error in `text`: its line and column (1-based) and a fixed reason.
 * Runtimes' own `JSON.parse` messages quote the input around the error, which could be a
 * credential pasted into the wrong file, so price-file errors use this instead.
 */
export function jsonSyntaxError(text: string): JsonSyntaxError | undefined {
  let i = 0;
  const stop = (reason: string, at = i): never => {
    throw { jsonAt: at, reason };
  };
  const space = () => {
    while (i < text.length && " \t\n\r".includes(text[i] as string)) i++;
  };
  const end = () => (i >= text.length ? stop("unexpected end of input") : undefined);
  const string = () => {
    const start = i;
    i++;
    for (;;) {
      if (i >= text.length) stop("unterminated string", start);
      const c = text.charCodeAt(i);
      if (c === 0x22) {
        i++;
        return;
      }
      if (c === 0x5c) {
        const e = text[i + 1];
        if (e !== undefined && '"\\/bfnrt'.includes(e)) i += 2;
        else if (e === "u" && /^[0-9A-Fa-f]{4}$/.test(text.slice(i + 2, i + 6))) i += 6;
        else stop("invalid escape in a string");
      } else if (c < 0x20) {
        stop("control character in a string");
      } else {
        i++;
      }
    }
  };
  const value = (): void => {
    space();
    end();
    const c = text[i];
    if (c === "{") {
      i++;
      space();
      if (text[i] === "}") {
        i++;
        return;
      }
      for (;;) {
        space();
        end();
        if (text[i] !== '"') stop("expected a string key");
        string();
        space();
        end();
        if (text[i] !== ":") stop("expected ':' after a key");
        i++;
        value();
        space();
        end();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "}") {
          i++;
          return;
        }
        stop("expected ',' or '}'");
      }
    }
    if (c === "[") {
      i++;
      space();
      if (text[i] === "]") {
        i++;
        return;
      }
      for (;;) {
        value();
        space();
        end();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "]") {
          i++;
          return;
        }
        stop("expected ',' or ']'");
      }
    }
    if (c === '"') {
      string();
      return;
    }
    if (c === "-" || (c !== undefined && c >= "0" && c <= "9")) {
      const m = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
      m.lastIndex = i;
      if (!m.exec(text)) stop("invalid number");
      i = m.lastIndex;
      return;
    }
    for (const word of ["true", "false", "null"]) {
      if (text.startsWith(word, i)) {
        i += word.length;
        return;
      }
    }
    stop("unexpected character");
  };
  try {
    value();
    space();
    if (i < text.length) stop("unexpected text after the JSON value");
    return undefined;
  } catch (e) {
    const { jsonAt, reason } = e as { jsonAt: number; reason: string };
    if (typeof jsonAt !== "number") throw e;
    const before = text.slice(0, jsonAt);
    const line = before.split("\n").length;
    const column = jsonAt - (before.lastIndexOf("\n") + 1) + 1;
    return { line, column, reason };
  }
}

function checkRate(
  key: string,
  field: string,
  value: unknown,
  required: boolean,
  problems: string[],
): number | undefined {
  if (value === undefined) {
    if (required) problems.push(`model "${key}": missing required field "${field}"`);
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    problems.push(`model "${key}": "${field}" must be a non-negative finite number`);
    return undefined;
  }
  return value;
}

/**
 * Validates a parsed JSON value as a `PriceTable`. No built-in prices are supplied: callers
 * provide their own table and get clear errors for every invalid entry.
 */
export function parsePriceTable(raw: unknown, source?: string): PriceTableResult {
  const prefix = source ? `price file ${source}` : "price table";
  if (!isPlainObject(raw)) {
    const problem =
      "expected a JSON object mapping model ids or vendor/prefix* patterns to price objects";
    return {
      ok: false,
      error: {
        code: "invalid_price_table",
        message: `${prefix}: ${problem}`,
        problems: [problem],
      },
    };
  }

  const problems: string[] = [];
  const table: Record<string, ModelPrice> = Object.create(null) as Record<string, ModelPrice>;

  for (const [index, [key, entry]] of Object.entries(raw).entries()) {
    const keyError = validatePattern(key, index);
    if (keyError) {
      problems.push(keyError);
      continue;
    }
    if (!isPlainObject(entry)) {
      problems.push(
        `model "${key}": expected an object with inputPerMTok and outputPerMTok (USD per million tokens)`,
      );
      continue;
    }

    for (const field of Object.keys(entry)) {
      if (!ALLOWED_FIELDS.has(field)) {
        problems.push(
          `model "${key}": unknown field ${fieldName(field)} (allowed: inputPerMTok, outputPerMTok, cacheReadPerMTok, cacheWritePerMTok)`,
        );
      }
    }

    const inputPerMTok = checkRate(key, "inputPerMTok", entry.inputPerMTok, true, problems);
    const outputPerMTok = checkRate(key, "outputPerMTok", entry.outputPerMTok, true, problems);
    const cacheReadPerMTok = checkRate(
      key,
      "cacheReadPerMTok",
      entry.cacheReadPerMTok,
      false,
      problems,
    );
    const cacheWritePerMTok = checkRate(
      key,
      "cacheWritePerMTok",
      entry.cacheWritePerMTok,
      false,
      problems,
    );

    if (inputPerMTok !== undefined && outputPerMTok !== undefined) {
      table[key] = {
        inputPerMTok,
        outputPerMTok,
        ...(cacheReadPerMTok === undefined ? {} : { cacheReadPerMTok }),
        ...(cacheWritePerMTok === undefined ? {} : { cacheWritePerMTok }),
      };
    }
  }

  if (problems.length > 0) {
    return {
      ok: false,
      error: {
        code: "invalid_price_table",
        message: `${prefix} is invalid:\n${problems.map((p) => `  - ${p}`).join("\n")}`,
        problems,
      },
    };
  }

  return { ok: true, value: { ...table } };
}

/** Reads and validates a JSON price table file from disk. */
export function loadPriceTableFile(filePath: string): PriceTableResult {
  let rawText: string;
  try {
    rawText = readFileSync(filePath, "utf8");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const problem = `cannot read price file ${filePath}: ${detail}`;
    return {
      ok: false,
      error: { code: "read_failed", message: problem, problems: [problem] },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    // Not the runtime's message: it quotes the input around the error (see jsonSyntaxError).
    const at = jsonSyntaxError(rawText);
    const problem = at
      ? `price file ${filePath} is not valid JSON: line ${at.line}, column ${at.column}: ${at.reason}`
      : `price file ${filePath} is not valid JSON`;
    return {
      ok: false,
      error: { code: "invalid_json", message: problem, problems: [problem] },
    };
  }

  return parsePriceTable(parsed, filePath);
}

function nonNegRate(v: number | undefined): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/** Normalizes either a `ModelPrice` or legacy `Price` entry into a `ModelPrice`. */
export function normalizePrice(entry: ModelPrice | Price): ModelPrice {
  if ("inputPerMTok" in entry) {
    const cacheRead = nonNegRate(entry.cacheReadPerMTok);
    const cacheWrite = nonNegRate(entry.cacheWritePerMTok);
    return {
      inputPerMTok: nonNegRate(entry.inputPerMTok) ?? 0,
      outputPerMTok: nonNegRate(entry.outputPerMTok) ?? 0,
      ...(cacheRead === undefined ? {} : { cacheReadPerMTok: cacheRead }),
      ...(cacheWrite === undefined ? {} : { cacheWritePerMTok: cacheWrite }),
    };
  }
  const cacheRead = nonNegRate(entry.cacheReadUsdPerMTok);
  const cacheWrite = nonNegRate(entry.cacheWriteUsdPerMTok);
  return {
    inputPerMTok: nonNegRate(entry.inputUsdPerMTok) ?? 0,
    outputPerMTok: nonNegRate(entry.outputUsdPerMTok) ?? 0,
    ...(cacheRead === undefined ? {} : { cacheReadPerMTok: cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWritePerMTok: cacheWrite }),
  };
}

/** Normalizes any `PriceInput` (unified `PriceTable` or legacy `Record<string, Price>`) into a `PriceTable`. */
export function normalizePriceTable(prices: PriceInput | undefined): PriceTable {
  if (!prices) return {};
  const out: Record<string, ModelPrice> = {};
  for (const [key, entry] of Object.entries(prices)) {
    if (entry) out[key] = normalizePrice(entry);
  }
  return out;
}

function longestWildcard(
  prices: PriceInput,
  candidate: string,
  requireBarePattern: boolean,
): ModelPrice | undefined {
  let bestLen = 0;
  let best: ModelPrice | Price | undefined;
  for (const [pattern, entry] of Object.entries(prices)) {
    if (!pattern.endsWith("*")) continue;
    if (requireBarePattern && pattern.includes("/")) continue;
    const prefix = pattern.slice(0, -1);
    if (prefix.length === 0) continue;
    if (candidate.startsWith(prefix) && prefix.length > bestLen) {
      bestLen = prefix.length;
      best = entry;
    }
  }
  return best ? normalizePrice(best) : undefined;
}

/**
 * Matches a bare model id (no vendor) against `vendor/prefix*` entries whose model prefix
 * after `/` is non-empty, picking the unique longest match. Entries like `anthropic/*` have
 * an empty model prefix and do not match a bare model when the provider is unknown.
 */
function uniqueVendorWildcard(prices: PriceInput, bareModel: string): ModelPrice | undefined {
  let bestLen = -1;
  let matches: Array<ModelPrice | Price> = [];
  for (const [pattern, entry] of Object.entries(prices)) {
    if (!pattern.endsWith("*")) continue;
    const slash = pattern.indexOf("/");
    if (slash < 0) continue;
    const modelPrefix = pattern.slice(slash + 1, -1);
    if (modelPrefix.length === 0) continue;
    if (!bareModel.startsWith(modelPrefix)) continue;
    if (modelPrefix.length > bestLen) {
      bestLen = modelPrefix.length;
      matches = [entry];
    } else if (modelPrefix.length === bestLen) {
      matches.push(entry);
    }
  }
  if (matches.length === 1 && matches[0]) return normalizePrice(matches[0]);
  return undefined;
}

/**
 * Looks up a model's price in a `PriceTable` (or legacy `Record<string, Price>`).
 *
 * Resolution order:
 * 1. Exact match on the qualified id: `${provider}/${model}` when `provider` is supplied (the
 *    whole raw upstream id keeps its owner segment), else `model` as given.
 * 2. Exact match on `model` itself when `provider` already qualifies it, so a caller may pass
 *    either representation and get the same answer.
 * 3. Exact match on the provider-independent name, which only a key without a `/` can answer:
 *    a key that carries one is scoped to its own vendor.
 * 4. When `model` has no `/` and `provider` is unknown, a unique `vendor/${model}` exact match.
 * 5. Longest prefix wildcard matching the qualified id (e.g. `anthropic/claude-sonnet-*`,
 *    `anthropic/*`, `*`).
 * 6. Longest bare prefix wildcard (no `/`) matching the bare model id (e.g. `claude-sonnet-*`).
 * 7. When `model` has no `/` and `provider` is unknown, a unique longest `vendor/prefix*` match
 *    with a non-empty model prefix.
 * 8. Catch-all `*` entry, if present in `prices`.
 * 9. If no explicit entry matched and the model belongs to a local / self-hosted provider
 *    (`ollama` or `openai-compatible`), returns `ZERO_PRICE` ($0/MTok) so workflows with
 *    `max_cost_usd` do not fail on unpriced local models. Explicit entries in `prices` still win.
 */
export function priceFor(
  prices: PriceInput,
  model: string,
  provider?: Provider,
): ModelPrice | undefined {
  const trimmed = model.trim();
  if (trimmed === "") return undefined;

  const slash = trimmed.indexOf("/");
  const hasSlash = slash >= 0;
  /**
   * With a known provider the argument is the raw upstream id, so its own '/' separates the
   * model's owner from its name and the configured key is the provider plus the whole id. A
   * caller may instead pass a selector this provider already qualifies (`selfQualified`). Both
   * are looked up, rather than inferring from the text which representation arrived: an owner
   * can be named after a provider, as in the raw id `openai/gpt-4o` under the `openai` route.
   */
  const qualified = provider === undefined ? trimmed : `${provider}/${trimmed}`;
  const selfQualified =
    provider !== undefined && trimmed.startsWith(`${provider}/`) ? trimmed : undefined;
  const bare =
    provider === undefined
      ? hasSlash
        ? trimmed.slice(slash + 1)
        : trimmed
      : (selfQualified?.slice(provider.length + 1) ?? trimmed);

  for (const key of selfQualified === undefined ? [qualified] : [qualified, selfQualified]) {
    if (Object.hasOwn(prices, key)) {
      const exact = prices[key];
      if (exact) return normalizePrice(exact);
    }
  }
  // Only a key with no '/' is provider-independent. One that carries a '/' belongs to the vendor
  // it names, so it must never price another vendor's model that happens to share a name.
  if (bare !== "" && !bare.includes("/") && bare !== qualified && Object.hasOwn(prices, bare)) {
    const exactBare = prices[bare];
    if (exactBare) return normalizePrice(exactBare);
  }
  if (!hasSlash && !provider) {
    const suffix = `/${bare}`;
    const suffixMatches = Object.entries(prices).filter(([k]) => k.endsWith(suffix));
    if (suffixMatches.length === 1 && suffixMatches[0]?.[1]) {
      return normalizePrice(suffixMatches[0][1]);
    }
  }

  for (const key of selfQualified === undefined ? [qualified] : [qualified, selfQualified]) {
    const wildQualified = longestWildcard(prices, key, false);
    if (wildQualified) return wildQualified;
  }

  if (bare !== "") {
    const wildBare = longestWildcard(prices, bare, true);
    if (wildBare) return wildBare;
  }

  if (!hasSlash && !provider) {
    const wildVendor = uniqueVendorWildcard(prices, bare);
    if (wildVendor) return wildVendor;
  }

  if (Object.hasOwn(prices, "*")) {
    const catchAll = prices["*"];
    if (catchAll) return normalizePrice(catchAll);
  }

  const effectiveProvider = provider ?? (hasSlash ? trimmed.slice(0, slash) : undefined);
  if (isLocalProvider(effectiveProvider)) {
    return ZERO_PRICE;
  }

  return undefined;
}

/** Worst-case reservation USD for a request before the provider answers. */
export function estimateReserveUsd(
  price: ModelPrice,
  estInputTokens: number,
  maxOutputTokens: number,
): number {
  // Any input token can settle as a cache write, so reserve at the higher of the two rates.
  const inputRate = Math.max(price.inputPerMTok, price.cacheWritePerMTok ?? 0);
  return (estInputTokens * inputRate + maxOutputTokens * price.outputPerMTok) / 1_000_000;
}

/** USD cost for settled (or streaming) token usage, using cache rates when configured. */
export function usageCostUsd(price: ModelPrice, usage: Usage): number {
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  const otherCache = Math.max(0, usage.cacheTokens - cacheRead - cacheWrite);
  const cacheReadRate = price.cacheReadPerMTok ?? price.inputPerMTok;
  const cacheWriteRate = price.cacheWritePerMTok ?? price.inputPerMTok;
  return (
    ((usage.inputTokens + otherCache) * price.inputPerMTok +
      cacheRead * cacheReadRate +
      cacheWrite * cacheWriteRate +
      usage.outputTokens * price.outputPerMTok) /
    1_000_000
  );
}
