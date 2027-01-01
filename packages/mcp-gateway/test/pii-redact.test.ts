import { randomBytes, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { createPiiRedactor, generateGatewayConfig } from "../src/index.ts";
import { spikeDeployment } from "./fixtures.ts";

const mask = "[REDACTED]";
const pii = createPiiRedactor();

it("scrubs nested keys, credentials, numbers and adjacent identifiers without mutating input", () => {
  const data = {
    list: [true, null, 7, "4111111111111111", 123456789, 2125550100],
    details: { "test@example.com": { apiKey: "test-token-key", access_token: "test-token-auth" } },
    text: "123-45-6789 4111 1111 1111 1111 +1 (212) 555-0100",
    other: "API_KEY=test-token-hidden; +44 20 7946 0958",
  };
  const safe = pii.redact(data);
  expect(safe).toEqual({
    list: [true, null, 7, mask, 123456789, 2125550100],
    details: { [mask]: { apiKey: mask, access_token: mask } },
    text: [mask, mask, mask].join(" "),
    other: `${mask}; ${mask}`,
  });
  expect(pii.redact(safe)).toEqual(safe);
  expect(data.details["test@example.com"].apiKey).toBe("test-token-key");
  expect(pii.redact("4111111111111112")).toBe("4111111111111112");
  expect(pii.redact("3782-822463-10005")).toBe(mask);
  expect(pii.redact("Bearer test-token-example")).toBe(mask);
});

it("limits exceptions to trusted whole repository identifiers", () => {
  const repo = "team/project-212-555-0100";
  const configured = createPiiRedactor({ safeRepoIdentifiers: [repo] });
  expect(configured.redact(repo)).toBe(repo);
  expect(configured.redact(`${repo} test@example.com`)).toBe(`team/project-${mask} ${mask}`);
  expect(configured.redact({ api_key: repo })).toEqual({ api_key: mask });
  for (const input of [
    "*",
    "test@example.com",
    "team/123-45-6789",
    "team/4111111111111111",
    "team/sk-test-token",
  ]) {
    const policy = { safeRepoIdentifiers: [input] };
    expect(() => createPiiRedactor(policy)).toThrow();
    expect(generateGatewayConfig({ ...spikeDeployment, pii: policy }).ok).toBe(false);
  }
});

async function readStream(stream: Readable) {
  let output = "";
  for await (const chunk of stream) output += chunk;
  return output;
}

function filter(body: string, format: "json" | "sse" | "text") {
  const chunks = Array.from(Buffer.from(body), (byte) => Buffer.from([byte]));
  return readStream(Readable.from(chunks).pipe(pii.stream(format)));
}

it("handles split UTF-8, escaped JSON, batches, CRLF and multiline event data", async () => {
  const result = '{"jsonrpc":"2.0","id":123456789,"result":{"text":"é name\\u0040example.com"}}';
  const expected = { jsonrpc: "2.0", id: 123456789, result: { text: `é ${mask}` } };
  expect(JSON.parse(await filter(`[${result}]`, "json"))).toEqual([expected]);
  const events = await filter(
    "event: message\r\ndata: " +
      result.replace(',"result"', ',\r\ndata: "result"') +
      "\r\n\r\ndata: Bearer test-token-value\n\n",
    "sse",
  );
  expect(events).toContain("event: message\ndata: ");
  expect(JSON.parse(events.split("\n")[1]?.slice(6) ?? "")).toEqual(expected);
  expect(events.endsWith(`data: ${mask}\n\n`)).toBe(true);
});

it("never forwards malformed JSON or ambiguous redacted keys", async () => {
  await expect(filter('{"email":"test@example.com"', "json")).rejects.toThrow(
    "invalid MCP message",
  );
  await expect(filter('{"test@example.com":1,"other@example.com":2}', "json")).rejects.toThrow(
    "invalid MCP message",
  );
});

it("preserves repository identifiers and numeric data across 1,000 random records", async () => {
  const records = Array.from({ length: 1000 }, (_, i) => ({
    sha: randomBytes(20).toString("hex"),
    uuid: randomUUID(),
    seconds: 1800000000 + i,
    milliseconds: 1800000000000 + i,
    comment_id: 2345678901,
    clone: "git@github.com:org/repo.git",
    version: "pkg@10.0.1",
    ids: ["123456789", "2125550100", "12125550100", "a4111111111111111b"],
  }));
  expect(pii.redact(records)).toEqual(records);
  const result = await filter(
    '{"id":1234567890123456789,"result":{"issue_id":9876543210987654321}}',
    "json",
  );
  expect(result).toContain('"id":1234567890123456789');
  expect(result).toContain('"issue_id":9876543210987654321');
});

it("keeps bracket-prefixed text readable while rejecting malformed JSON", async () => {
  for (const body of ["[upstream unavailable]", "{error}", '"unclosed']) {
    expect(await filter(`${body} test@example.com`, "text")).toBe(`${body} ${mask}`);
    await expect(filter(body, "json")).rejects.toThrow("invalid MCP message");
  }
});

const credentials = ["password", "client_secret", "clientSecret", "client-secret"];

it("masks credentials in tool arguments and results including inline assignments", async () => {
  for (const key of credentials) {
    const args = {
      [key]: "test-value",
      detail: `${key}=test-value`,
      quoted: `${key}: "test value; with punctuation" after`,
    };
    const expected = { [key]: mask, detail: mask, quoted: `${mask} after` };
    const request = { method: "tools/call", params: { arguments: args } };
    const response = { result: { structuredContent: args } };
    expect(JSON.parse(await filter(JSON.stringify(request), "json")).params.arguments).toEqual(
      expected,
    );
    expect(
      JSON.parse(await filter(JSON.stringify(response), "json")).result.structuredContent,
    ).toEqual(expected);
  }
});

it("preserves tools/list schemas and masks string values under sensitive keys", async () => {
  const keys = [
    "token",
    "api_key",
    "authorization",
    "access_token",
    "auth_token",
    "secret",
    ...credentials,
  ];
  const properties = Object.fromEntries(
    keys.map((key) => [key, { type: "string", description: "optional" }]),
  );
  const schema = {
    jsonrpc: "2.0",
    id: 2,
    result: { tools: [{ name: "read", inputSchema: { type: "object", properties } }] },
  };
  expect(JSON.parse(await filter(JSON.stringify(schema), "json"))).toEqual(schema);
  for (const key of keys)
    expect(pii.redact({ [key]: "test-token-value" })).toEqual({ [key]: mask });
});

it("scrubs bare and labeled credentials and formatted domestic phone numbers", () => {
  for (const value of [
    "eyJtest.eyJtest-token.test-signature",
    "glpat-test-token",
    `AKIA${"TEST".repeat(4)}`,
    "sk_live_test_token",
    "access_token=test-token-1",
    "api_key: test-token-example",
    "Bearer abc123def456",
    "Bearer abcdefghijklmnop",
    "access_token=test-token",
    "Basic dGVzdDp0ZXN0",
    "Basic dXNlcjpwYXNz",
    "Basic dGVzdDp0ZXN0MTIz",
    "Basic abcdefghijklmnop",
    "Bearer test-token-value",
    "212-555-0100",
    "(212) 555-0100",
    "+12125550100",
  ])
    expect(pii.redact(value)).toBe(mask);
});

it("keeps punctuation around Basic credentials in text and streamed JSON", async () => {
  const auth = "Basic dXNlcjpwYXNzd29yZA==";
  expect(pii.redact(`\`${auth}\``)).toBe(`\`${mask}\``);
  for (const suffix of [".", ")", "]", "}", ":", "|"]) {
    expect(pii.redact(`Authorization: ${auth}${suffix}`)).toBe(`Authorization: ${mask}${suffix}`);
  }
  const message = { result: { text: `Authorization: ${auth}. Basic dXNlcjpwYXNz)` } };
  expect(JSON.parse(await filter(JSON.stringify(message), "json"))).toEqual({
    result: { text: `Authorization: ${mask}. ${mask})` },
  });
});

it("preserves authentication prose and type declarations", () => {
  for (const text of [
    "This is a basic example",
    "Basic auth is supported",
    "uses bearer tokens",
    "Basic authentication",
    "Basic authentication/authorization",
    "Basic example",
    "Basic AAo6AA==",
    "Basic invalid-base64-token",
    "access_token: string",
    "interface Grant { access_token: string; api_key: string; }",
  ])
    expect(pii.redact(text)).toBe(text);
  expect(pii.redact("Basic auth is supported. Bearer test-token-example")).toBe(
    `Basic auth is supported. ${mask}`,
  );
  expect(pii.redact("Basic token=test%2Fvalue:tail")).toBe(`Basic ${mask}`);
});

it("masks full assignment values including URL escapes and internal punctuation", () => {
  for (const key of ["access_token", "api_key", "auth_token", "secret", "token"]) {
    for (const separator of ["=", ": "]) {
      const text = `${key}${separator}test%2Fshort:tail&other=value`;
      expect(pii.redact(text)).toBe(`${mask}&other=value`);
    }
    for (const word of [
      "string",
      "number",
      "boolean",
      "null",
      "undefined",
      "object",
      "unknown",
      "any",
    ]) {
      expect(pii.redact(`${key}: ${word}`)).toBe(`${key}: ${word}`);
      expect(pii.redact(`${key}=${word}`)).toBe(mask);
    }
    expect(pii.redact(`${key}: alpha`)).toBe(mask);
  }
});

it("finds JWTs embedded inside token runs", () => {
  const jwt = "eyJheader.eyJpayload.test-signature";
  for (const prefix of ["", "x-", "x_", "text:"]) {
    expect(pii.redact(`${prefix}${jwt} next`)).toBe(`${prefix}${mask} next`);
  }
  expect(pii.redact("eyJdoc.example.com")).toBe("eyJdoc.example.com");
});

it("preserves SSH Git remotes while redacting email addresses in the same text", () => {
  for (const remote of [
    "ssh://git@github.com/o/r",
    "git@gitlab.com:o/r",
    "git@bitbucket.org:o/r",
    "ssh://git@code.example.com:2222/o/r.git",
  ]) {
    for (const quote of ["'", '"', "`", ""]) {
      const quoted = `${quote}${remote}${quote}`;
      expect(pii.redact(quoted)).toBe(quoted);
      const url = `url=${quoted}`;
      expect(pii.redact(url)).toBe(url);
    }
    expect(pii.redact(`clone ${remote} for test@example.com`)).toBe(`clone ${remote} for ${mask}`);
  }
  expect(pii.redact("git@example.com")).toBe(mask);
  expect(pii.redact("git@example.com: contact")).toBe(`${mask}: contact`);
});

it("preserves a Luhn-valid millisecond timestamp in text and masks a 13-digit Visa", () => {
  expect(pii.redact('{"at":1700000000004}')).toBe('{"at":1700000000004}');
  expect(pii.redact("4222222222222")).toBe(mask);
});

it("scans 160 KiB of repeated JWT prefixes within 10 ms", () => {
  const text = "eyJ-".repeat(40 * 1024);
  const start = performance.now();
  const output = pii.redact(text);
  const elapsed = performance.now() - start;
  expect(output === text).toBe(true);
  expect(elapsed).toBeLessThan(10);
});

it("redacts multi-megabyte JSON and SSE messages and bounds individual messages", async () => {
  const data = "x".repeat(2 * 1024 * 1024);
  for (const format of ["json", "sse"] as const) {
    const message = JSON.stringify({ result: { data, email: "test@example.com" } });
    const body = format === "sse" ? `data: ${message}\n\n` : message;
    const stream = Readable.from([body.slice(0, 900000), body.slice(900000)]).pipe(
      pii.stream(format),
    );
    const output = await readStream(stream);
    expect(output === body.replace("test@example.com", mask)).toBe(true);
  }
  const stream = Readable.from([JSON.stringify({ result: data.repeat(4) })]).pipe(
    pii.stream("json"),
  );
  await expect(readStream(stream)).rejects.toThrow("invalid MCP message");
});
