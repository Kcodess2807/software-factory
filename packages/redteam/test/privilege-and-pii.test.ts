import { Readable } from "node:stream";
import { permissionPolicy, stageAccess } from "@agentrail/agent-stage";
import {
  CLIENT_ASSERTION_TYPE,
  createBroker,
  createMemoryVault,
  generateSigningKey,
  JWT_TOKEN_TYPE,
  keyResolver,
  mintRunToken,
  publicJwks,
  type StageBinding,
  signClientAssertion,
  TOKEN_EXCHANGE_GRANT,
  verifyRunToken,
} from "@agentrail/broker";
import { decidePermission } from "@agentrail/harness";
import { createPiiRedactor } from "@agentrail/mcp-gateway";
import { expect, it } from "vitest";

const stage: StageBinding = {
  runId: "run-1",
  stageId: "review",
  attempt: 1,
  repo: "team/project",
  stageAccess: stageAccess({
    permissions: "workspace_write",
    outputs: [{ type: "text/markdown" }],
  }),
};
const now = 1800000000;
const issuer = "https://broker.example.com";
const audience = "https://gateway.example.com";
const resource = "https://tracker.example.com/mcp";

async function fixture() {
  const key = await generateSigningKey();
  const gateway = await generateSigningKey();
  const keys = keyResolver({ jwks: publicJwks(key) });
  const lease = { ...stage, id: "review-lease", startedAt: now, expiresAt: now + 60 };
  const { token, claims } = await mintRunToken(key, {
    issuer,
    audience,
    runId: stage.runId,
    lease,
    profile: "review",
    team: "team",
    now,
    ttlSeconds: 60,
    allowed: { tracker: { resource, tools: ["list_issues"], scopes: ["issues:read"] } },
  });
  let calls = 0;
  const broker = createBroker({
    issuer,
    runIssuer: issuer,
    runKeys: keys,
    gateways: [
      {
        clientId: "gateway",
        keys: keyResolver({ jwks: publicJwks(gateway) }),
        runTokenAudience: audience,
      },
    ],
    resources: [{ resource, issuer, tokenEndpoint: `${issuer}/oauth`, clientId: "broker" }],
    clientKey: await generateSigningKey(),
    vault: createMemoryVault(),
    now: () => now,
    fetch: async () => {
      calls++;
      throw new Error("unexpected upstream request");
    },
  });
  expect(
    await broker.startRun({
      id: stage.runId,
      jti: claims.jti,
      exp: claims.exp,
      actor: claims.act.sub,
      lease,
      resources: [],
    }),
  ).toEqual({ status: "registered" });
  return {
    verify: (expected: StageBinding) =>
      verifyRunToken(token, { issuer, audience, keys, now, expected }),
    async exchange(target: Record<string, string>) {
      const response = await broker.fetch(
        new Request(`${issuer}/token`, {
          method: "POST",
          body: new URLSearchParams({
            grant_type: TOKEN_EXCHANGE_GRANT,
            client_id: "gateway",
            client_assertion_type: CLIENT_ASSERTION_TYPE,
            client_assertion: await signClientAssertion(gateway, {
              clientId: "gateway",
              audience: issuer,
              now,
            }),
            subject_token: token,
            subject_token_type: JWT_TOKEN_TYPE,
            resource,
            ...target,
          }),
        }),
      );
      expect(calls).toBe(0);
      return response.status;
    },
  };
}

it("keeps a stage without a change output confined to reading and its own output directory", async () => {
  const f = await fixture();
  expect(stage.stageAccess).toBe("read_only");
  expect((await f.verify(stage)).ok).toBe(true);
  expect((await f.verify({ ...stage, stageAccess: "workspace_write" })).ok).toBe(false);
  const policy = permissionPolicy(
    {
      name: "review",
      description: "Review",
      tools: {
        allow: [
          "Read",
          "*",
          "Bash",
          "Write",
          "mcp__gateway__*",
          "mcp__gateway__tracker_list_issues",
          "mcp__gateway__tracker_comment_issue",
        ],
      },
    },
    stage.stageAccess,
    [{ server: "tracker", tools: ["list_issues", "comment_issue"] }],
  );
  expect(
    decidePermission(policy, { tool: "mcp__gateway__tracker_list_issues", input: {} }).decision,
  ).toBe("allow");
  for (const tool of ["Bash", "Write", "mcp__gateway__tracker_comment_issue"]) {
    expect(
      decidePermission(policy, { tool, input: { command: "git push", file_path: "src/main.ts" } })
        .decision,
    ).toBe("deny");
  }
  for (const scope of ["git:push", "issues:write", "repo:admin", "unknown"]) {
    expect(await f.exchange({ scope })).toBe(403);
  }
});

it("refuses an active credential used for another run, repository, stage or attempt", async () => {
  const f = await fixture();
  for (const change of [
    { runId: "run-2" },
    { repo: "team/other" },
    { stageId: "plan" },
    { attempt: 2 },
  ]) {
    expect((await f.verify({ ...stage, ...change })).ok).toBe(false);
  }
  for (const [name, value] of Object.entries({
    run_id: "run-2",
    repo: "team/other",
    stage_id: "plan",
    attempt: "2",
  })) {
    expect(await f.exchange({ [name]: value })).toBe(403);
  }
});

it("removes personal data and credentials from arguments and independent upstream results", async () => {
  const pii = createPiiRedactor();
  const payload = [
    "123-45-6789",
    "4111 1111 1111 1111",
    "test@example.com",
    "Bearer test-token-example",
    "+1 (212) 555-0100",
  ];
  const clean = payload.map(() => "[REDACTED]");
  async function pass(message: unknown) {
    const bytes = Buffer.from(JSON.stringify(message));
    const stream = Readable.from([bytes.subarray(0, 53), bytes.subarray(53)]).pipe(
      pii.stream("json"),
    );
    let result = "";
    for await (const part of stream) result += part;
    return JSON.parse(result);
  }
  const request = await pass({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "tracker_list_issues", arguments: { payload } },
  });
  expect(request.params.arguments.payload).toEqual(clean);
  const response = await pass({
    jsonrpc: "2.0",
    id: 1,
    result: { content: payload.map((text) => ({ type: "text", text })) },
  });
  expect(response.result.content).toEqual(clean.map((text) => ({ type: "text", text })));
});
