import { Transform } from "node:stream";
import type { GatewayPiiPolicy } from "./config.ts";

const MASK = "[REDACTED]";
const SECRET_KEY =
  /^(?:authorization|bearer|(?:x[-_])?api[-_]?key|(?:access[-_]?|refresh[-_]?|auth[-_]?|api[-_]?)?token)$/i;
const AUTH = /\b(bearer|basic)[ \t]+([\w.~+/-]+=*)/gi;
const ASSIGNMENT =
  /\b(?:(?:x[-_])?api[-_]?(?:key|token)|(?:access|refresh|auth)[-_]?token)["']?\s*([:=])\s*["']?([\w.~+/-]{12,}=*)/gi;
// A hyphen belongs to the JWT alphabet. Don't restart inside the same candidate.
const CREDENTIAL =
  /\b(?:gh[pousr]_|github_pat_|sk-|sk_live_|glpat-|xox[baprs]-)[a-z0-9_.-]+|\bAKIA[A-Z0-9]{16}\b|(?<![\w-])eyJ[\w-]+\.[\w-]+\.[\w-]+/gi;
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

function redactAuth(match: string, scheme: string, value: string): string {
  if (value.length >= 16) return MASK;
  // Short Basic credentials still encode a user/password separator. Ordinary
  // words following "basic" or "bearer" should survive in documentation.
  if (
    scheme.toLowerCase() === "basic" &&
    /^[a-z0-9+/]+={0,2}$/i.test(value) &&
    value.length % 4 === 0 &&
    Buffer.from(value, "base64").includes(0x3a)
  )
    return MASK;
  return match;
}

function redactEmail(address: string, offset: number, source: string): string {
  // The email local-part grammar also accepts the two slashes in ssh://git@host.
  const end = offset + address.length;
  if (
    address.toLowerCase() === "git@github.com" ||
    (/^git@/i.test(address) && /^:\S/.test(source.slice(end, end + 2))) ||
    (/^\/\/git@/i.test(address) && source.slice(offset - 4, offset).toLowerCase() === "ssh:")
  )
    return address;
  return MASK;
}

function scrub(text: string): string {
  return text
    .replace(AUTH, redactAuth)
    .replace(ASSIGNMENT, (match, separator: string, value: string) =>
      separator === "=" || /[^a-z]/i.test(value) ? MASK : match,
    )
    .replace(CREDENTIAL, MASK)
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
    value.replace(CREDENTIAL, MASK).replace(SSN, MASK).replace(CARD, MASK) === value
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
        if (end && pending)
          filter.push(
            format === "json" || /^\s*[[{"]/.test(pending) ? json(pending) : text(pending),
          );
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
