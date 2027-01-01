import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { createPiiRedactor, generateGatewayConfig } from "../src/index.ts";
import { spikeDeployment } from "./fixtures.ts";

const mask = "[REDACTED]";
const pii = createPiiRedactor();

it("scrubs nested keys, credentials, numbers and adjacent identifiers without mutating input", () => {
  const data = {
    list: [true, null, 7, 4111111111111111, 123456789, 2125550100],
    details: { "test@example.com": { apiKey: "test-token-key", access_token: "test-token-auth" } },
    text: "123-45-6789 4111 1111 1111 1111 +1 (212) 555-0100",
    other: "API_KEY=test-token-hidden; +44 20 7946 0958",
  };
  const safe = pii.redact(data);
  expect(safe).toEqual({
    list: [true, null, 7, mask, mask, mask],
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
  const repo = "team/project-2125550100";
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

async function filter(body: string, format: "json" | "sse") {
  const chunks = Array.from(Buffer.from(body), (byte) => Buffer.from([byte]));
  const stream = Readable.from(chunks).pipe(pii.stream(format));
  let output = "";
  for await (const chunk of stream) output += chunk;
  return output;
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
