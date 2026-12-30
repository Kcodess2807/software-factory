import { stripVTControlCharacters } from "node:util";
import { compile, evaluate, fromValue, toVariables } from "@agentrail/cel";
import { failureFingerprint, type GateContext, type GateEvaluator } from "@agentrail/gates";
import { VerifierError } from "./checkout.ts";
import { inExecution, RUNNER_IMAGE_HINT, redactCredentials } from "./workspace.ts";

export function shellQuote(arg: string) {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function render(template: string, bindings: Record<string, unknown>): string {
  const expression = /\{\{([\s\S]*?)\}\}/g;
  const literals = template.replace(expression, "");
  if (literals.includes("{{") || literals.includes("}}")) {
    throw new VerifierError("Malformed command template");
  }
  const { variables } = toVariables(
    Object.fromEntries(Object.entries(bindings).map(([name, value]) => [name, fromValue(value)])),
  );
  return template.replace(expression, (_match, source: string) => {
    const compiled = compile(source.trim(), { variables, expect: "any" });
    if (!compiled.ok) throw new VerifierError("Invalid CEL in command template");
    const result = evaluate(compiled.program, bindings);
    if (!result.ok || !["string", "number", "bigint", "boolean"].includes(typeof result.value)) {
      throw new VerifierError("Command template must resolve to a scalar value");
    }
    return String(result.value);
  });
}

/** The workspace keeps this much of each stream, from the start. */
const STREAM_LIMIT = 64 * 1024;
/** Per stream, so a noisy one can't push the other out. Both fit the engine's cap on `detail`. */
const EXCERPT_CHARS = 3_500;

/**
 * Output has plain words after "basic" and "bearer", such as a test named "basic addition works".
 * So this takes any value after "Authorization:" on the same line, with any scheme or none. Elsewhere
 * it takes only 16 or more characters with a digit before a letter, four digits in a row, or base64
 * padding. The first lookahead only saves the lookbehind from running at every space or quote, which
 * takes seconds on a long line of them.
 */
const AUTHORIZATION =
  /(?=[\w.~+/=:%-])(?<=\bauthorization[\\"']*[^\S\r\n]*[:=][^\S\r\n]*[\\"']*)(?:[\w.-]+[^\S\r\n]+)?[\w.~+/=:%-]+|\b(?:Bearer|Basic)\s+(?=[\w.~+/=-]*(?:\d[a-z]|\d{4}|[a-z\d]={1,2}(?![\w.~+/=-])))[\w.~+/=-]{16,}/gi;

/**
 * Whether a bare "Basic" value is padded base64 of `user:password`. Nearly every word decodes to
 * noise. The padding rules out most of the rest, such as "closeTo".
 */
function isUserPassword(value: string): boolean {
  const bytes = Buffer.from(value, "base64");
  const text = bytes.toString();
  return (
    bytes.toString("base64") === value &&
    text.includes(":") &&
    !/\p{C}/u.test(text) &&
    Buffer.from(text).equals(bytes)
  );
}

/**
 * A URL that ends the text inside its password, so its `@` is missing: `https://user:secr`.
 * Not `http://localhost:3000`. A password's first digits look like a port, so those stay.
 */
const CUT_URL =
  /(?<=[a-z][a-z0-9+.-]*):\/\/[^/?#\s@:"`<>[\]{}\\]+:(?!\d{1,5}(?:[?#]|\W*$))[^/\s@"`<>\\]+$/i;

/** A stream without colors or credentials. Redacts before anything else cuts the text. */
function cleanOutput(stream: string): string {
  let text = stripVTControlCharacters(stream);
  // A full stream may end in half a credential, which no pattern matches. Drop its last line, or
  // its last word when it is all one line.
  if (Buffer.byteLength(stream) >= STREAM_LIMIT - 8)
    text = text.slice(0, text.lastIndexOf("\n") + 1 || text.search(/\s\S*$/) + 1);
  // Private keys and GitHub's newer tokens, which the shared patterns don't have.
  text = text
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      "[redacted]",
    )
    .replace(/\bgithub_pat_\w+/g, "[redacted]")
    .replace(/\bBasic\s+([a-z\d+/]{4,}={0,2})(?![\w+/=-])/gi, (match, value) =>
      isUserPassword(value) ? "[redacted]" : match,
    );
  return redactCredentials(text, AUTHORIZATION).trim().replace(CUT_URL, "://***");
}

/** The end of a stream, where a log usually says what went wrong, from the start of a line. */
function excerpt(text: string): string {
  if (text.length <= EXCERPT_CHARS) return text;
  const end = text.slice(-EXCERPT_CHARS);
  return `[earlier output omitted]\n${end.slice(end.indexOf("\n") + 1)}`;
}

/** Blanks what changes between two runs of the same failure. */
function normalizeLine(line: string): string {
  return (
    line
      .replace(/(?:\/private)?(?:\/var)?\/tmp\/[^\s/:()'"]+/g, "<tmp>")
      .replace(/(?:\/private)?\/var\/folders\/[^\s/]+\/[^\s/]+\/T\/[^\s/:()'"]+/g, "<tmp>")
      .replace(/\b[A-Z]:\\[^\s:]*?\\Temp\\[^\s\\:()'"]+/gi, "<tmp>")
      .replace(/\b(?:0x[0-9a-f]+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/gi, "<id>")
      .replace(/\b(?=[a-f]*\d)(?=\d*[a-f])[0-9a-f]{7,}\b/gi, "<id>")
      .replace(/\b(?:\d{4}-\d\d-\d\d[T ])?\d\d:\d\d:\d\d(?:[.,]\d+)?Z?/g, "<time>")
      .replace(/\b\d+(?:\.\d+)?\s?(?:ns|[uµμ]s|ms|s|secs?|seconds?|m|mins?|minutes?)\b/gi, "<time>")
      // `a.ts:4:7`, `a.ts(4,7)`, `line 4`, ESLint's `4:7  error` and a code frame's `4 | code`.
      .replace(/(\.\w+):\d+(?::\d+)?/g, "$1")
      .replace(/\(\d+,\d+\)/g, "")
      .replace(/\bline \d+/gi, "line")
      .replace(/^\s*\d+:\d+(?=\s)/, "")
      .replace(/^(\W*)\d+(?=\s*\|)/, "$1")
      .replace(/\s+/g, " ")
      .trim()
  );
}

export function createCommandEvaluator(
  options: {
    /** Trusted shell fragments only. The resolved runner is always provided separately. */
    bindings?: (context: GateContext) => Record<string, unknown>;
  } = {},
): GateEvaluator {
  return {
    kinds: ["command"],
    tier: "execution",
    evaluate(ctx) {
      return inExecution(ctx, async (workspace, signal) => {
        const spec = ctx.gate.spec;
        if (spec.kind !== "command" || !("run" in spec) || typeof spec.run !== "string") {
          throw new VerifierError("Command gate requires a run template");
        }
        const reproduce = render(spec.run, {
          ...options.bindings?.(ctx),
          runner: { verify_commands: workspace.verifyCommands ?? {} },
        });
        if (!reproduce.trim())
          throw new VerifierError("Command template resolved to an empty command");
        const result = await workspace.exec(
          "head",
          {
            argv: ["/bin/sh", "-c", reproduce],
            timeoutMs: ctx.gate.timeoutMs,
          },
          signal,
        );
        if (result.reason !== "exit" && result.reason !== "timeout")
          return { result: "error", summary: "Command did not exit normally", reproduce };
        const streams = [result.stdout, result.stderr].map(cleanOutput).filter(Boolean);
        const detail = streams.length > 0 ? { detail: streams.map(excerpt).join("\n") } : {};
        if (result.reason === "timeout")
          return {
            result: "fail",
            summary: "Command timed out",
            ...detail,
            reproduce,
            // As the engine's own gate timeout. Where the output stopped is chance.
            fingerprint: await failureFingerprint(ctx.gate.name, ["timeout"]),
          };
        const failed = result.code !== 0 && {
          ...detail,
          fingerprint: await failureFingerprint(ctx.gate.name, [
            `exit:${result.code}`,
            ...streams.flatMap((text) =>
              text
                .split(/[\r\n]+/)
                .map(normalizeLine)
                .filter((line) => line.length > 0)
                .map((line) => `out:${line}`),
            ),
          ]),
        };
        return {
          result: result.code === 0 ? "pass" : "fail",
          summary:
            result.code === 126 || result.code === 127
              ? `Command exited with code ${result.code}. ${RUNNER_IMAGE_HINT}.`
              : `Command exited with code ${result.code}`,
          reproduce,
          ...failed,
          metrics: { durationMs: result.durationMs },
        };
      });
    },
  };
}
