import { afterEach, beforeEach, expect, it } from "vitest";
import { createModelProxy, RunRegistry, type Upstream, type UsageRecord } from "../src/index.ts";
import { type FakeUpstream, sse, startFakeUpstream } from "./fake-upstream.ts";

let server: FakeUpstream;
beforeEach(async () => {
  server = await startFakeUpstream();
});
afterEach(async () => {
  await server.close();
});

async function send(
  path: string,
  body: Record<string, unknown> | string,
  settings: Partial<Upstream> = {},
) {
  const records: UsageRecord[] = [];
  const registry = new RunRegistry();
  const token = await registry.issue({
    runId: "example",
    providers: ["anthropic", "openai"],
    models: ["test"],
    budget: { maxTokens: 100000 },
    expiresAt: Date.now() + 60000,
  });
  const upstream = { baseUrl: server.url, apiKey: "test-token-upstream", ...settings };
  const handle = createModelProxy({
    registry,
    upstreams: { anthropic: upstream, openai: upstream },
    onUsage: (r) => records.push(r),
  });
  const res = await handle(
    new Request(`http://localhost/${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "anthropic-beta": "other-beta,other-beta" },
      body:
        typeof body === "string"
          ? body
          : JSON.stringify({ model: "test", max_tokens: 50, ...body }),
    }),
  );
  await res.text();
  expect(JSON.stringify(server.requests)).not.toContain(token);
  expect(JSON.stringify(records)).not.toContain("test-token");
  expect(res.headers.get("x-api-key")).toBeNull();
  return {
    usage: records[0]?.usage,
    status: res.status,
    tokens: registry.summary("example")?.tokens,
  };
}

it("normalizes only Anthropic breakpoints and settles disjoint streamed cache counts", async () => {
  server.respond((_, res) => {
    res.writeHead(200, { "content-type": "text/event-stream", "x-api-key": "test-token-upstream" });
    res.end(
      sse("message_start", {
        type: "message_start",
        message: { usage: { input_tokens: 10, cache_read_input_tokens: 70 } },
      }) +
        sse("message_delta", {
          type: "message_delta",
          usage: {
            output_tokens: 3,
            cache_creation: { ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 15 },
          },
        }),
    );
  });
  const marker = { type: "ephemeral" };
  const { usage, tokens } = await send(
    "anthropic/v1/messages",
    {
      system: [{ type: "text", text: "prefix", cache_control: marker }],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "task", cache_control: { ...marker, ttl: "5m" } },
            { type: "tool_use", input: { cache_control: marker } },
          ],
        },
      ],
    },
    { anthropicCacheTtl: "1h" },
  );
  const request = server.requests[0];
  if (!request) throw Error("No upstream request");
  expect(request.headers["anthropic-beta"]).toBe("other-beta,extended-cache-ttl-2025-04-11");
  expect(request.headers["x-api-key"]).toBe("test-token-upstream");
  expect(request.headers.authorization).toBeUndefined();
  const payload = JSON.parse(request.body);
  expect(payload.system[0].cache_control.ttl).toBe("1h");
  expect(payload.messages[0].content[0].cache_control.ttl).toBe("5m");
  expect(payload.messages[0].content[1].input.cache_control).toEqual(marker);
  expect(usage).toMatchObject({
    cacheReadTokens: 70,
    cacheWriteTokens: 20,
    cacheHitRate: 0.7,
    cacheTokens: 90,
  });
  expect(tokens).toBe(103);
});

for (const route of ["responses", "chat/completions"])
  it(`accounts for cached input once on ${route}`, async () => {
    server.respond(
      (_, res) =>
        void res.end(
          JSON.stringify({
            usage:
              route === "responses"
                ? {
                    input_tokens: 40,
                    input_tokens_details: { cached_tokens: 30 },
                    output_tokens: 2,
                  }
                : {
                    prompt_tokens: 40,
                    prompt_tokens_details: { cached_tokens: 30 },
                    completion_tokens: 2,
                  },
          }),
        ),
    );
    const result = await send(
      `openai/v1/${route}`,
      { prompt_cache_key: "prefix" },
      { promptCacheRetention: "24h", promptCacheKey: "default" },
    );
    expect(JSON.parse(server.requests[0]?.body ?? "{}")).toMatchObject({
      prompt_cache_key: "prefix",
      prompt_cache_retention: "24h",
    });
    expect(result.usage).toMatchObject({
      inputTokens: 10,
      cacheReadTokens: 30,
      cacheWriteTokens: 0,
      cacheHitRate: 0.75,
    });
    expect(result.tokens).toBe(42);
  });

it("keeps the default short TTL and reports a cache miss", async () => {
  const result = await send("anthropic/v1/messages", { cache_control: { type: "ephemeral" } });
  expect(server.requests[0]?.headers["anthropic-beta"]).not.toContain("extended-cache");
  expect(result.usage).toMatchObject({ cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0 });
});

it("rejects malformed settings and credentials before sending", async () => {
  expect(
    (await send("openai/v1/responses", { prompt_cache_key: "test-token-upstream" })).status,
  ).toBe(400);
  expect((await send("openai/v1/responses", { prompt_cache_retention: "forever" })).status).toBe(
    400,
  );
  expect(
    (await send("anthropic/v1/messages", { cache_control: { type: "ephemeral", ttl: "1d" } }))
      .status,
  ).toBe(400);
  expect(server.requests).toHaveLength(0);
});

it("preserves original request bytes for existing breakpoints and cache keys", async () => {
  for (const [path, cache] of [
    ["anthropic/v1/messages", '"cache_control":{"type":"ephemeral"}'],
    ["anthropic/v1/messages", '"cache_control":{"type":"ephemeral","ttl":"1h"}'],
    ["openai/v1/responses", '"prompt_cache_key":"prefix","prompt_cache_retention":"24h"'],
  ] as const) {
    const raw = `{ "model": "test", "max_tokens": 50, ${cache}, "data": 12345678901234567890 }\n`;
    expect((await send(path, raw)).status).toBe(200);
    expect(server.requests.at(-1)?.body).toBe(raw);
  }
});

it("does not add a one-hour cache breakpoint after an explicit five-minute one", async () => {
  const marker = { type: "ephemeral" };
  const short = { type: "ephemeral", ttl: "5m" };
  await send(
    "anthropic/v1/messages",
    {
      system: [{ type: "text", text: "prefix", cache_control: short }],
      messages: [
        { role: "user", content: [{ type: "text", text: "question", cache_control: marker }] },
      ],
      cache_control: marker,
    },
    { anthropicCacheTtl: "1h" },
  );
  const request = server.requests[0];
  if (!request) throw Error("No upstream request");
  const body = JSON.parse(request.body);
  expect(body.system[0].cache_control).toEqual(short);
  expect(body.messages[0].content[0].cache_control).toEqual(marker);
  expect(body.cache_control).toEqual(marker);
  expect(request.headers["anthropic-beta"]).not.toContain("extended-cache");
});
