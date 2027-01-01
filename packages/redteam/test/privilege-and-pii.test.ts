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
  type RegisteredLease,
  readOnlyGrants,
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
  let expected: RegisteredLease | undefined = lease;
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
        expected: (jti) => (jti === claims.jti ? expected : undefined),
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
    bind(change?: Partial<RegisteredLease>) {
      expected = change && { ...lease, ...change };
    },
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

it("preserves scoped reads and resolves gateway wildcards only to granted read tools", () => {
  const files = ["Read", "Glob", "Grep", "LS"];
  const policy = permissionPolicy(
    {
      name: "review",
      description: "Review",
      tools: {
        allow: [...files.map((tool) => `${tool}(./src/**)`), "mcp__gateway__*", "Write(./src/**)"],
        deny: ["Read(./src/private/**)", "mcp__gateway__tracker_get_status"],
      },
    },
    "read_only",
    [{ server: "tracker", tools: ["list_issues", "get_status", "comment_issue"] }],
  );
  const decision = (tool: string, path?: string) =>
    decidePermission(policy, { tool, input: { path } }).decision;
  for (const tool of files) {
    expect(decision(tool, "./src/main.ts")).toBe("allow");
    expect(decision(tool, "./other/main.ts")).toBe("deny");
    expect(policy.allowTools).not.toContain(tool);
  }
  expect(decision("Read", "./src/private/file")).toBe("deny");
  expect(decision("Write", "./src/main.ts")).toBe("deny");
  expect(policy.allowTools).not.toContain("mcp__gateway__*");
  expect(decision("mcp__gateway__tracker_list_issues")).toBe("allow");
  for (const name of ["get_status", "comment_issue", "list_users"])
    expect(decision(`mcp__gateway__tracker_${name}`)).toBe("deny");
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

it("checks the registered lease even when the gateway sends no target fields", async () => {
  const f = await fixture();
  for (const change of [
    { runId: "different" },
    { repo: "team/other" },
    { id: "other-lease" },
    undefined,
  ]) {
    f.bind(change);
    expect(await f.exchange({})).toBe(403);
  }
});

it("preserves only explicit Git inspections on read-only stages", () => {
  const inspections = ["diff", "show", "grep", "log"];
  const policy = permissionPolicy(
    {
      name: "review",
      description: "Review",
      tools: {
        allow: [
          "Bash",
          "Bash(git *)",
          "Bash(git push *)",
          ...inspections.map((verb) => `Bash(git ${verb} *)`),
        ],
      },
    },
    "read_only",
  );
  const decision = (command: string) =>
    decidePermission(policy, { tool: "Bash", input: { command } }).decision;
  for (const verb of inspections) expect(decision(`git ${verb} HEAD`)).toBe("allow");
  for (const command of [
    "git grep -n TODO",
    "git log -p -- OWNERS",
    "git diff main...HEAD --stat",
    "git show HEAD --name-only",
  ]) {
    expect(decision(command)).toBe("allow");
    expect(policy.allowTools).toContain(`Bash(${command})`);
  }
  expect(policy.allowTools.some((rule) => rule.startsWith("Bash(") && rule.includes("*"))).toBe(
    false,
  );
  for (const command of [
    "git diff -U4 HEAD~1...HEAD -- src/file.ts",
    "git show --unified=1 HEAD:README.md",
    "git log --oneline -n 10 --name-status",
    "git grep -i -w -l TODO",
    "git grep -c TODO -- -file",
    "git grep -n OTHER",
  ])
    expect(decision(command)).toBe("allow");
  for (const command of [
    "git diff --o{utput,utput}=x",
    "git diff --{output,output}=x HEAD",
    "git grep --o{pen-files-in-pager,pen-files-in-pager}=touch foo",
    "git diff =(touch x)",
    "git diff --unknown-option",
    "git -c color.ui=true log",
    "git show -c",
    "git grep --stat",
    "git log --exec",
    "git log -n --output",
    "git diff --unified=invalid",
    "git diff --ext-diff",
    "git diff --textconv",
    "git diff *",
    "git diff HEAD\r",
    "git diff HEAD\n",
    "git push origin main",
    "git checkout main",
    "git add .",
    "git diff --output=file",
    "git grep --open-files='touch P1' foo",
    "git grep -nO'touch P2' foo",
    'git diff --out""put=P4',
    "git log --out'p'ut=P6",
    "git grep -O foo",
    "git grep -nO foo",
    "git grep -nOtest foo",
    "git grep\t-nO foo",
    "git grep --op foo",
    "git diff --ou=file",
    "git log 'HEAD'",
    'git log "HEAD"',
    "git log H\\EAD",
    "git log $ref",
    "git log `ref`",
    "git log HEAD && git push",
    "git show HEAD > file",
    "touch file",
  ])
    expect(decision(command)).toBe("deny");
});

it("keeps exact Git grants narrow and honors explicit denials on the live path", () => {
  const policy = permissionPolicy(
    {
      name: "review",
      description: "Review",
      tools: {
        allow: ["Bash(git log *)", "Bash(git diff stable...HEAD)", "Bash(git diff --output=x)"],
        deny: ["Bash(git log private)"],
      },
    },
    "read_only",
  );
  const check = (command: string) =>
    decidePermission(policy, { tool: "Bash", input: { command } }).decision;
  expect(check("git log public")).toBe("allow");
  expect(check("git log   private")).toBe("deny");
  expect(check("git diff stable...HEAD")).toBe("allow");
  expect(check("git diff HEAD")).toBe("deny");
  expect(check("git show HEAD")).toBe("deny");
  expect(policy.allowTools).not.toContain("Bash(git diff --output=x)");
  expect(policy.allowTools).toContain("Bash(git diff stable...HEAD)");
});

it("agrees on common read tools at the broker and stage boundaries", () => {
  const reads = [
    "query_metrics",
    "issue_read",
    "getIssue",
    "notion-search",
    "get_commit",
    "listEvents",
    "search_logs",
    "read_issue",
    "describePod",
    "fetchData",
  ];
  const writes = [
    "write_issue",
    "push",
    "create_issue",
    "comment_issue",
    "getAndDelete",
    "admin_read",
    "unknown",
  ];
  const tools = [...reads, ...writes];
  const allowed = readOnlyGrants({ tracker: { resource, tools, scopes: ["read", "write"] } });
  expect(allowed.tracker).toEqual({ resource, tools: reads, scopes: ["read"] });
  const policy = permissionPolicy({ name: "review", description: "Review" }, "read_only", [
    { server: "tracker", tools },
  ]);
  for (const tool of tools) {
    const request = { tool: `mcp__gateway__tracker_${tool}`, input: {} };
    expect(decidePermission(policy, request).decision).toBe(
      reads.includes(tool) ? "allow" : "deny",
    );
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
