import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  API_ROUTES,
  API_VERSION,
  type BenchmarkDetailResponse,
  type BenchmarkListResponse,
  type BenchmarkReportView,
  type ConfigApplyResponse,
  type ConfigFileResponse,
  type ConfigTestFilterResponse,
  type ConfigTreeResponse,
  type ConfigValidateResponse,
} from "@agentrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createApp, LOCAL_OWNER, memorySource } from "../src/index.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-studio-test-"));
  temps.push(dir);
  const f = join(dir, ".factory");
  mkdirSync(join(f, "routers"), { recursive: true });
  mkdirSync(join(f, "agents"), { recursive: true });
  mkdirSync(join(f, "benchmarks"), { recursive: true });

  writeFileSync(
    join(f, "factory.yaml"),
    `apiVersion: ${API_VERSION}
kind: Factory
metadata:
  name: acme
spec:
  pools:
    local:
      providers:
        - type: docker
          isolation: container
  routing:
    - default: local
  intake:
    sources:
      - id: bug_issues
        type: github.issue
        workflow: dev.issue-to-pr
        filter:
          labels: [bug]
`,
  );

  writeFileSync(
    join(f, "routers", "coding-tier.yaml"),
    `apiVersion: ${API_VERSION}
kind: ModelRouter
metadata:
  name: coding-tier
  description: Escalate high-risk and retried work
spec:
  strategy: rules
  default:
    model: anthropic/claude-sonnet-4-5
    harness: claude-code
  rules:
    - id: high_risk
      when: "risk.tier == 'high' || stage.retry_count > 0"
      target:
        model: anthropic/claude-opus-4-5
        harness: claude-code
`,
  );

  writeFileSync(
    join(f, "agents", "implement.md"),
    `---
name: implement
description: Implement changes
router: coding-tier
---
Write clean code and run tests.
`,
  );

  writeFileSync(
    join(f, "benchmarks", "core-pareto.yaml"),
    `apiVersion: ${API_VERSION}
kind: BenchmarkSuite
metadata:
  name: core-pareto
  description: Compare static models against tiered routing
spec:
  workflow: dev.issue-to-pr
  repetitions: 2
  variants:
    - id: mini
      label: Mini
      model: openai/gpt-4.1-mini
    - id: tiered
      label: Tiered Router
      baseline: true
      router: coding-tier
    - id: opus
      label: Opus
      model: anthropic/claude-opus-4-5
  cases:
    - id: fix-auth
      title: Fix token expiry handling
      split: test
      expected_gates:
        unit_tests: pass
`,
  );
  return dir;
}

const ORIGIN = "http://127.0.0.1:43110";
const headers = {
  host: "127.0.0.1:43110",
  origin: ORIGIN,
  "content-type": "application/json",
};

describe("Config Studio & Benchmark Pareto HTTP routes", () => {
  it("lists, reads, validates, tests filters/routers, and applies atomically or as PR", async () => {
    const dir = makeWorkspace();
    let proposedBranch = "";
    const server = createApp({
      source: memorySource(),
      version: "0.2.0",
      me: LOCAL_OWNER,
      port: () => 43110,
      configStudio: {
        factoryDir: dir,
        proposePr: ({ branch, title }) => {
          proposedBranch = branch;
          return {
            branch,
            title,
            number: 99,
            url: "https://github.com/acme/app/pull/99",
            status: "opened",
          };
        },
      },
      benchmarks: {
        factoryDir: dir,
        execute: () => ({ gateResults: { unit_tests: "pass" }, costUsd: 1, latencyMs: 10 }),
      },
    });

    // 1. Tree & File read
    const treeRes = await server.fetch(
      new Request(`${ORIGIN}${API_ROUTES.configTree}`, { headers }),
    );
    expect(treeRes.status).toBe(200);
    const tree = (await treeRes.json()) as ConfigTreeResponse;
    expect(tree.writable).toBe(true);
    expect(tree.entries.map((e) => e.path)).toEqual([
      "agents/implement.md",
      "benchmarks/core-pareto.yaml",
      "factory.yaml",
      "routers/coding-tier.yaml",
    ]);

    const fileRes = await server.fetch(
      new Request(`${ORIGIN}${API_ROUTES.configFile}?path=routers/coding-tier.yaml`, { headers }),
    );
    expect(fileRes.status).toBe(200);
    const file = (await fileRes.json()) as ConfigFileResponse;
    expect(file.kind).toBe("ModelRouter");

    // Reject path traversal
    const badPath = await server.fetch(
      new Request(`${ORIGIN}${API_ROUTES.configFile}?path=../package.json`, { headers }),
    );
    expect(badPath.status).toBe(400);

    // 2. Test Filter & Router Simulator (zero silent drops)
    const testRes = await server.fetch(
      new Request(`${ORIGIN}${API_ROUTES.configTestFilter}`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          source: "github.issue",
          payload: { title: "Urgent auth issue", labels: ["bug"] },
          workItem: { riskTier: "high", labels: ["bug"] },
          stage: { id: "implement", attempt: 1, retryCount: 0 },
        }),
      }),
    );
    expect(testRes.status).toBe(200);
    const sim = (await testRes.json()) as ConfigTestFilterResponse;
    expect(sim.matches).toHaveLength(1);
    expect(sim.matches[0]?.matched).toBe(true);
    expect(sim.routers[0]?.decision?.resolvedModel).toBe("anthropic/claude-opus-4-5");

    // 3. Validate invalid router fails with diagnostics
    const invalidRes = await server.fetch(
      new Request(`${ORIGIN}${API_ROUTES.configValidate}`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          files: [
            {
              path: "routers/bad.yaml",
              content:
                "apiVersion: factory/v1beta1\nkind: ModelRouter\nmetadata:\n  name: bad\nspec:\n  strategy: rules\n  default:\n    model: openai/*\n",
            },
          ],
        }),
      }),
    );
    expect(invalidRes.status).toBe(200);
    const invalid = (await invalidRes.json()) as ConfigValidateResponse;
    expect(invalid.ok).toBe(false);
    expect(invalid.diagnostics.length).toBeGreaterThan(0);

    // 4. Propose as PR mode
    const newRouterYaml = `apiVersion: ${API_VERSION}
kind: ModelRouter
metadata:
  name: fast-triage
spec:
  strategy: rules
  default:
    model: openai/gpt-4.1-mini
  rules:
    - id: security_opus
      when: "'security' in work.labels"
      target:
        model: anthropic/claude-opus-4-5
`;
    const prRes = await server.fetch(
      new Request(`${ORIGIN}${API_ROUTES.configApply}`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "pr",
          branch: "factory/add-fast-triage",
          prTitle: "Add fast-triage router",
          files: [{ path: "routers/fast-triage.yaml", content: newRouterYaml }],
        }),
      }),
    );
    expect(prRes.status).toBe(200);
    const prBody = (await prRes.json()) as ConfigApplyResponse;
    expect(prBody.mode).toBe("pr");
    expect(prBody.pr?.number).toBe(99);
    expect(proposedBranch).toBe("factory/add-fast-triage");

    // 5. Atomic apply writes cleanly to .factory/
    const atomicRes = await server.fetch(
      new Request(`${ORIGIN}${API_ROUTES.configApply}`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          mode: "atomic",
          files: [{ path: "routers/fast-triage.yaml", content: newRouterYaml }],
        }),
      }),
    );
    expect(atomicRes.status).toBe(200);
    const atomic = (await atomicRes.json()) as ConfigApplyResponse;
    expect(atomic.changed).toBe(true);
    expect(readFileSync(join(dir, ".factory", "routers", "fast-triage.yaml"), "utf8")).toContain(
      "fast-triage",
    );

    // 6. Benchmarks: list, run, add case, and read Pareto report
    const listRes = await server.fetch(
      new Request(`${ORIGIN}${API_ROUTES.benchmarks}`, { headers }),
    );
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as BenchmarkListResponse;
    expect(list.suites.map((s) => s.name)).toEqual(["core-pareto"]);

    const addCaseRes = await server.fetch(
      new Request(`${ORIGIN}/api/v0/benchmarks/core-pareto/cases`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          title: "Fix webhook retry dedupe",
          sourceRunId: "r_555",
          expectedGates: { unit_tests: "pass" },
        }),
      }),
    );
    expect(addCaseRes.status).toBe(201);
    const detailAfterAdd = (await addCaseRes.json()) as BenchmarkDetailResponse;
    expect(detailAfterAdd.cases).toHaveLength(2);

    const runRes = await server.fetch(
      new Request(`${ORIGIN}/api/v0/benchmarks/core-pareto/run`, {
        method: "POST",
        headers,
      }),
    );
    expect(runRes.status).toBe(200);
    const report = (await runRes.json()) as BenchmarkReportView;
    expect(report.totalCases).toBe(2);
    expect(report.frontiers.costVsQuality.length).toBeGreaterThan(0);
    expect(report.recommendations.bestQuality).not.toBeNull();
  });

  it("returns 404 (not 405) when optional studio/benchmark/resource routes are omitted, and 200 when mounted empty", async () => {
    const bare = createApp({
      source: memorySource([]),
      version: "0.2.0",
      me: LOCAL_OWNER,
      port: () => 7347,
    });
    const headers = { host: "127.0.0.1:7347", origin: ORIGIN };
    for (const route of [
      API_ROUTES.benchmarks,
      API_ROUTES.configTree,
      API_ROUTES.resources,
      API_ROUTES.quickCommands,
    ]) {
      const res = await bare.fetch(new Request(`${ORIGIN}${route}`, { headers }));
      expect(res.status).toBe(404);
    }

    const empty = createApp({
      source: memorySource([]),
      version: "0.2.0",
      me: LOCAL_OWNER,
      port: () => 7347,
      configStudio: { writable: false },
      benchmarks: {},
      resources: {},
    });
    const benchRes = await empty.fetch(
      new Request(`${ORIGIN}${API_ROUTES.benchmarks}`, { headers }),
    );
    expect(benchRes.status).toBe(200);
    expect((await benchRes.json()) as BenchmarkListResponse).toEqual({ suites: [] });

    const treeRes = await empty.fetch(
      new Request(`${ORIGIN}${API_ROUTES.configTree}`, { headers }),
    );
    expect(treeRes.status).toBe(200);
    expect((await treeRes.json()) as ConfigTreeResponse).toMatchObject({
      writable: false,
      entries: [],
    });

    const resourcesRes = await empty.fetch(
      new Request(`${ORIGIN}${API_ROUTES.resources}`, { headers }),
    );
    expect(resourcesRes.status).toBe(200);
    const qcRes = await empty.fetch(
      new Request(`${ORIGIN}${API_ROUTES.quickCommands}`, { headers }),
    );
    expect(qcRes.status).toBe(200);
  });
});

describe("versioned studio edits", () => {
  function studio(dir: string, extra: import("../src/index.ts").ConfigStudioOptions = {}) {
    const app = createApp({
      source: memorySource(),
      version: "test",
      me: LOCAL_OWNER,
      port: () => 43110,
      configStudio: { factoryDir: dir, ...extra },
    });
    return (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
      app.fetch(
        new Request(ORIGIN + path, {
          headers,
          method,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
  }

  it("one of two concurrent edits wins, including with a malformed worktree file", async () => {
    const dir = makeWorkspace();
    const root = join(dir, ".factory");
    writeFileSync(join(root, "worktree.yaml"), "bad: [");
    const request = studio(dir);
    const tree = (await (await request(API_ROUTES.configTree)).json()) as {
      revision: { saved: string };
    };
    const expectedDigest = tree.revision.saved;
    const original = readFileSync(join(root, "factory.yaml"), "utf8");
    const files = [{ path: "factory.yaml", content: original + "\n# first\n" }];
    const writes = await Promise.all(
      [files, [{ path: "factory.yaml", content: original + "\n# second\n" }]].map((files) =>
        request(API_ROUTES.configApply, { files, expectedDigest }),
      ),
    );
    expect(writes.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(
      (await request(API_ROUTES.configApply, { files, expectedDigest, mode: "pr" })).status,
    ).toBe(409);
    expect((await request(API_ROUTES.configApply, { files, expectedDigest: "bad" })).status).toBe(
      400,
    );
    expect(readFileSync(join(root, "worktree.yaml"), "utf8")).toBe("bad: [");
    expect((await request(API_ROUTES.worktreeConfig)).status).toBe(422);
  });

  it("preserves hooks and cache settings and only updates envCopy on the saved revision", async () => {
    const dir = makeWorkspace();
    const request = studio(dir);
    const file = join(dir, ".factory", "worktree.yaml");
    const put = (data: unknown) => request(API_ROUTES.worktreeConfig, data, "PUT");
    const tree = async () =>
      (await (await request(API_ROUTES.configTree)).json()) as {
        revision: { saved: string; inSync: boolean };
      };
    const original = await tree();
    expect((await put({ envCopy: [".env"], expectedDigest: null })).status).toBe(200);
    expect((await put({ envCopy: [], expectedDigest: null })).status).toBe(409);
    writeFileSync(
      file,
      "postCreate: ['echo hi']\npreRemove: [cleanup]\nsharedCaches:\n  - path: deps\n    strategy: cow\n",
    );
    const view = (await (await request(API_ROUTES.worktreeConfig)).json()) as { digest: string };
    const update = { envCopy: [".env.local"], expectedDigest: view.digest };
    for (const bad of [
      { ...update, postCreate: ["no"] },
      { ...update, envCopy: ["../unsafe"] },
      { ...update, envCopy: [".git/hooks/pre-commit"] },
      { envCopy: [] },
    ])
      expect((await put(bad)).status).toBe(400);
    expect((await put(update)).status).toBe(200);
    expect((await put(update)).status).toBe(409);
    expect((await tree()).revision).toEqual(original.revision);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      postCreate: ["echo hi"],
      preRemove: ["cleanup"],
      sharedCaches: [{ path: "deps", strategy: "cow" }],
      envCopy: [".env.local"],
    });
    expect(await (await request(API_ROUTES.configValidate, { files: [] })).json()).toMatchObject({
      ok: true,
    });
    expect(
      (
        await request(API_ROUTES.configApply, {
          files: [{ path: "worktree.yaml", content: "postCreate: [no]" }],
        })
      ).status,
    ).toBe(422);
    expect(
      (await studio(dir, { writable: false })(API_ROUTES.worktreeConfig, update, "PUT")).status,
    ).toBe(403);
  });

  it("generates previews without writing, propagates host errors safely and refuses unsupported proposals", async () => {
    const dir = makeWorkspace();
    const init = "/api/v0/config/init";
    const imp = "/api/v0/config/import-symphony";
    const path = "factory.yaml";
    const original = readFileSync(join(dir, ".factory", path), "utf8");
    const request = studio(dir, {
      generate: (input, actor) => {
        if (actor.id !== LOCAL_OWNER.id) throw Error("invalid actor");
        if (input.kind === "import-symphony" && input.workflowMarkdown === "bad")
          throw Error("test-token-private");
        return {
          files: [{ path, content: input.kind === "init" ? "starter" : input.workflowMarkdown }],
          warnings: [],
        };
      },
    });
    expect(await (await request(init, {})).json()).toMatchObject({
      files: [{ path, content: "starter" }],
    });
    expect(await (await request(imp, { workflowMarkdown: "workflow" })).json()).toMatchObject({
      files: [{ path, content: "workflow" }],
    });
    expect((await request(imp, { path: "../other" })).status).toBe(400);
    const bad = await request(imp, { workflowMarkdown: "bad" });
    expect(bad.status).toBe(422);
    expect(await bad.text()).not.toContain("test-token");
    expect((await studio(dir)(init, {})).status).toBe(501);
    expect(
      (await request(API_ROUTES.configApply, { mode: "pr", files: [{ path, content: original }] }))
        .status,
    ).toBe(501);
    expect(readFileSync(join(dir, ".factory", path), "utf8")).toBe(original);
  });
});

it("proposes protected_paths edits without changing local policy", async () => {
  const root = makeWorkspace();
  mkdirSync(join(root, ".factory", "policy"));
  const path = "policy/protected-paths.txt";
  const file = join(root, ".factory", path);
  writeFileSync(file, ".factory/**\n");
  const files = [{ path, content: ".factory/**\n.github/**\n" }];
  let proposed: unknown;
  const app = createApp({
    source: memorySource(),
    version: "test",
    me: LOCAL_OWNER,
    port: () => 43110,
    configStudio: {
      factoryDir: root,
      proposePr: (input) => {
        proposed = input;
        return { status: "prepared", branch: input.branch, title: input.title };
      },
    },
  });
  const send = (mode: string) =>
    app.fetch(
      new Request(ORIGIN + API_ROUTES.configApply, {
        method: "POST",
        headers,
        body: JSON.stringify({ files, mode }),
      }),
    );
  expect((await send("atomic")).status).toBe(403);
  expect((await send("pr")).status).toBe(200);
  expect(proposed).toMatchObject({
    files,
    actor: LOCAL_OWNER,
    changes: [{ action: "update", path }],
  });
  expect(readFileSync(file, "utf8")).toBe(".factory/**\n");
});
