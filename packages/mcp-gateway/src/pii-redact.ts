import { Transform } from "node:stream";
import type { GatewayPiiPolicy } from "./config.ts";

const MASK = "[REDACTED]";
const SECRET_KEY =
  /^(?:authorization|bearer|password|(?:client[-_]?)?secret|(?:x[-_])?api[-_]?key|(?:access[-_]?|refresh[-_]?|auth[-_]?|api[-_]?)?token)$/i;
const TYPE_WORDS = new Set([
  "string",
  "number",
  "boolean",
  "null",
  "undefined",
  "object",
  "unknown",
  "any",
]);

// Consume a candidate header even when it has no JWT tail. Searching again at
// each embedded eyJ in the same base64url run would repeatedly scan its suffix.
const CREDENTIAL = new RegExp(
  [
    // A quoted assignment can contain spaces and punctuation, including an escaped quote.
    /\b(?:(?:x[-_])?api[-_]?(?:key|token)|(?:access[-_]?|refresh[-_]?|auth[-_]?)?token|password|(?:client[-_]?)?secret)["']?\s*(?<separator>[:=])\s*/
      .source +
      /(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|(?<quote>["']?)(?<value>[^\s"',;&<>]+))/
        .source,
    /\bbearer[ \t]+(?=(?<bearer>[^\s"',;&<>]+))/.source,
    /\bbasic[ \t]+(?=(?<basic>[a-z0-9+/]+={0,2}))/.source,
    /\b(?:gh[pousr]_|github_pat_|sk-|sk_live_|glpat-|xox[baprs]-)[a-z0-9_.-]+|\bAKIA[A-Z0-9]{16}\b/
      .source,
    /(?<header>eyJ[\w-]+)(?<tail>\.eyJ[\w-]+\.[\w-]+)?/.source,
  ].join("|"),
  "gi",
);
const EMAIL =
  /(?<![\w.+%-])[\w.!#$%&'*+/=?^`{|}~-]{1,64}@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,63}(?![\w-])/gi;
const SSN = /(?<![a-z0-9])\d{3}([- ])\d{2}\1\d{4}(?![a-z0-9])/gi;
// Only free-standing card strings. Never match a digit sequence inside a hash.
const CARD =
  /(?<![a-z0-9])(?:4\d{12}|\d{14,19}|\d{4}([ -])\d{4}\1\d{4}\1\d{4}|\d{4}([ -])\d{6}\2\d{5})(?![a-z0-9])/gi;
const PHONE =
  /(?<![a-z0-9])(?:\+\d(?:[ ().-]?\d){7,14}|(?:\+?1[ .-]?)?(?:\(\d{3}\)[ .-]?|\d{3}[ .-])\d{3}[ .-]\d{4})(?![a-z0-9])/gi;

// Both supported runtimes implement source-preserving JSON. The workspace targets ES2023.
const lossless = JSON as typeof JSON & {
  rawJSON(source: string): object;
  isRawJSON(value: unknown): boolean;
};

function luhn(number: string): boolean {
  const digits = number.replaceAll(/\D/g, "");
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2) digit *= 2;
    sum += digit > 9 ? digit - 9 : digit;
  }
  return sum % 10 === 0;
}

function isBasic(value: string): boolean {
  // Short values and prose like "authentication/authorization" need evidence
  // of a printable user:password pair. Invalid UTF-8 decodes to U+FFFD.
  if (value.length >= 16 && !/^[a-z]+(?:\/[a-z]+)+$/i.test(value)) return true;
  const decoded = Buffer.from(value, "base64").toString("utf8");
  return decoded.includes(":") && !/[\p{C}\p{Zl}\p{Zp}\uFFFD]/u.test(decoded);
}

function scrubCredentials(text: string): string {
  let output = "";
  let start = 0;
  const scanner = new RegExp(CREDENTIAL);
  for (let match = scanner.exec(text); match; match = scanner.exec(text)) {
    const { separator, quote, value, basic, bearer, header, tail } = match.groups ?? {};
    if (header && !tail) continue;
    if (separator === ":" && !quote && value && TYPE_WORDS.has(value)) continue;
    const auth = basic ?? bearer;
    if (auth) {
      const credential = basic ? isBasic(basic) : auth.length >= 16 || /\d/.test(auth);
      // Only consume the next word if it is a credential. It may itself be
      // a label such as "token=" following ordinary prose.
      if (!credential) continue;
      scanner.lastIndex += auth.length;
    }
    output += text.slice(start, match.index) + MASK;
    start = scanner.lastIndex;
  }
  return start ? output + text.slice(start) : text;
}

function redactEmail(address: string, offset: number, source: string): string {
  // The email local-part grammar also accepts the two slashes in ssh://git@host.
  const end = offset + address.length;
  if (
    address.toLowerCase() === "git@github.com" ||
    (/(?:^|[='"`])git@/i.test(address) && /^:\S/.test(source.slice(end, end + 2))) ||
    (/^\/\/git@/i.test(address) && source.slice(offset - 4, offset).toLowerCase() === "ssh:")
  )
    return address;
  return MASK;
}

function scrub(text: string): string {
  return scrubCredentials(text)
    .replace(EMAIL, redactEmail)
    .replace(SSN, MASK)
    .replace(CARD, (candidate) => (luhn(candidate) ? MASK : candidate))
    .replace(PHONE, MASK);
}

/** Only exact, non-secret owner/repository identifiers can be exempted from phone matching. */
export function safeRepoIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/i.test(value) &&
    scrubCredentials(value).replace(SSN, MASK).replace(CARD, MASK) === value
  );
}

export function createPiiRedactor(policy: GatewayPiiPolicy = {}) {
  const allow = new Set(policy.safeRepoIdentifiers ?? []);
  if (![...allow].every(safeRepoIdentifier))
    throw new TypeError("invalid safe repository identifier");
  const text = (value: string) => (allow.has(value) ? value : scrub(value));

  function redact(value: unknown): unknown {
    if (typeof value === "string") return text(value);
    if (!value || typeof value !== "object" || lossless.isRawJSON(value)) return value;
    if (Array.isArray(value)) return value.map(redact);
    const result: Record<string, unknown> = Object.create(null);
    for (const [key, item] of Object.entries(value)) {
      const safeKey = text(key);
      if (Object.hasOwn(result, safeKey)) throw new Error("ambiguous redacted keys");
      result[safeKey] = SECRET_KEY.test(key) && typeof item === "string" ? MASK : redact(item);
    }
    return result;
  }

  function rpc(message: unknown): unknown {
    if (Array.isArray(message)) return message.map(rpc);
    if (!message || typeof message !== "object" || lossless.isRawJSON(message))
      return redact(message);
    // Keep JSON-RPC correlation IDs intact. Free-form keys and nested IDs are payload data.
    const { id, ...body } = message as Record<string, unknown>;
    const safe = redact(body) as Record<string, unknown>;
    if (typeof id === "string" && text(id) !== id) throw new Error("sensitive RPC identifier");
    if (typeof id === "string" || typeof id === "number" || id === null || lossless.isRawJSON(id))
      safe.id = id;
    return safe;
  }

  function json(value: string): string {
    // JSON.parse alone rounds large numeric IDs before we can forward them.
    const parsed = JSON.parse(value, (_key, item, context?: { source?: string }) =>
      typeof item === "number" && !Number.isSafeInteger(item) && context?.source
        ? lossless.rawJSON(context.source)
        : item,
    );
    return JSON.stringify(rpc(parsed));
  }

  function event(lines: string[]): string {
    const data: string[] = [];
    const output: string[] = [];
    for (const line of lines) {
      if (line === "data" || line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      else output.push(text(line));
    }
    if (data.length) {
      const value = data.join("\n");
      // MCP transports JSON-RPC. Plain-text keepalives must not acquire JSON quoting.
      const safe = /^\s*[[{"]/.test(value) ? json(value) : text(value);
      for (const line of safe.split("\n")) output.push(`data: ${line}`);
    }
    return `${output.join("\n")}\n\n`;
  }

  /** Reassemble UTF-8 and JSON escapes before matching. Flush each SSE event immediately. */
  function stream(format: "json" | "sse" | "text"): Transform {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let pending = "";
    let lines: string[] = [];
    let afterCR = false;
    let bytes = 0;
    // Bound each JSON body or SSE event independently. SSE streams can stay open.
    const checkSize = (length: number) => {
      if (length > 8 * 1024 * 1024) throw new Error("MCP message too large");
    };
    function consume(chunk: string, end: boolean) {
      if (format !== "sse") {
        bytes += Buffer.byteLength(chunk);
        checkSize(bytes);
        pending += chunk;
        if (end && pending) filter.push(format === "json" ? json(pending) : text(pending));
        return;
      }
      // Scan each chunk once. A CR at a chunk boundary may be half of a CRLF.
      if (!chunk) return;
      if (afterCR && chunk.startsWith("\n")) chunk = chunk.slice(1);
      afterCR = chunk.endsWith("\r");
      let start = 0;
      for (const match of chunk.matchAll(/\r\n|\r|\n/g)) {
        const part = chunk.slice(start, match.index);
        start = match.index + match[0].length;
        const line = pending + part;
        pending = "";
        if (line) {
          bytes += Buffer.byteLength(part) + 1;
          checkSize(bytes);
          lines.push(line);
        } else {
          if (lines.length) filter.push(event(lines));
          lines = [];
          bytes = 0;
        }
      }
      const part = chunk.slice(start);
      bytes += Buffer.byteLength(part);
      checkSize(bytes);
      pending += part;
      // SSE discards unfinished events at EOF.
    }
    const filter = new Transform({
      transform(chunk, _encoding, done) {
        try {
          consume(decoder.decode(chunk, { stream: true }), false);
          done();
        } catch {
          done(new Error("invalid MCP message"));
        }
      },
      flush(done) {
        try {
          consume(decoder.decode(), true);
          done();
        } catch {
          done(new Error("invalid MCP message"));
        }
      },
    });
    return filter;
  }

  return { redact, stream };
}
