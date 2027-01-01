import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEvalScorecard } from "@agentrail/contracts";
import { mintPreviewGrant } from "@agentrail/sandbox/preview";
import { describe, expect, it } from "vitest";
import { pollingBudgetMs, retryDelayMs } from "../src/agentrail/client.ts";
import { readLaunch, saveLaunch } from "../src/agentrail/launch-record.ts";
import {
  type AgentrailAccess,
  createAgentrailEvaluator,
  SIMULATION_KIND,
  simulationPlan,
} from "../src/index.ts";
import { decode, evidenceRecorder, gateContext } from "./harness.ts";

const workflowId = "10000000-0000-4000-8000-000000000001";
const scenarioId = "20000000-0000-4000-8000-000000000002";
const agentModelId = "30000000-0000-4000-8000-000000000003";
const id = "40000000-0000-4000-8000-000000000004";
const workspace = {
  quota: { used: 0, limit: null },
  products: [{ key: "demo", isDefault: true }],
  agentModels: [{ id: agentModelId }],
};
const job = "Create a trial";
const workflow = {
  id: workflowId,
  ready: true,
  paused: false,
  goal: { job, outcome: "Trial created" },
  productKey: "demo",
  surface: "web_app",
};
const scenario = {
  browser: true,
  id: scenarioId,
  workflowId,
  kind: "named",
  ask: job,
  paused: false,
  persona: null,
  judgeInstructions: null,
  agentModelIds: [agentModelId],
};
const launch = { executions: [{ id, scenarioId, agentModelId }], skipped: [] };
const execution = {
  id,
  scenarioId,
  workflowId,
  status: "finished",
  currentAttempt: 2,
  usage: { costUsd: "0.0123" },
};
const verdict = {
  attempt: 2,
  askType: "job",
  state: "judged",
  judgingStatus: "judged",
  recordComplete: true,
  runValidity: "valid",
  recordObservability: "complete",
  conclusion: { kind: "done_expected_route", tone: "positive" },
  sections: [],
};
const saved = { scenario_id: scenarioId };
function fixture(
  replies: unknown[],
  options: Record<string, unknown> = saved,
  launchDir?: string,
  timedOut: string[] = [],
  access?: Pick<AgentrailAccess, "preview" | "loopbackFixture">,
) {
  const { stored, evidence } = evidenceRecorder();
  const ctx = gateContext(
    { kind: SIMULATION_KIND, enforcement: "advisory", with: { target: "deployed", ...options } },
    { evidence },
  );
  const calls: {
    path: string;
    body: unknown;
    headers: Headers;
    redirect?: RequestInit["redirect"];
  }[] = [];
  const evaluator = createAgentrailEvaluator(
    {
      apiKey: "test-token-agentrail",
      pollMs: 0,
      ...access,
      ...(launchDir && { launchDir }),
      async fetch(url, init) {
        calls.push({
          path: url.href,
          body: init.body ? JSON.parse(String(init.body)) : undefined,
          headers: new Headers(init.headers),
          redirect: init.redirect,
        });
        const reply = replies.shift();
        const r = typeof reply === "function" ? await reply() : reply;
        if (r === undefined) throw new Error("Unexpected request");
        if (r instanceof Error) throw r;
        return r instanceof Response ? r : Response.json(r);
      },
    },
    "pass-1",
    timedOut.length ? new Map([[ctx.gate.name, { timedOut }]]) : undefined,
    { runId: "run-1", headSha: ctx.change.head.sha },
  );
  return { calls, stored, ctx, run: () => evaluator.evaluate(ctx) };
}
const savedSteps = [workspace, scenario, workflow, launch, execution];

describe("Agentrail simulation gate", () => {
  it("creates a workflow and scenario, waits for readiness and judging, and records just the selected attempt", async () => {
    const f = fixture(
      [
        workspace,
        { items: [{ workflow: { ...workflow, ready: false }, created: true }] },
        workflow,
        { items: [], nextCursor: null },
        scenario,
        launch,
        { ...execution, status: "running" },
        execution,
        { ...verdict, state: "not_judged", judgingStatus: "queued" },
        verdict,
      ],
      { job, surface: "web_app" },
    );
    const result = await f.run();
    expect(result).toMatchObject({ result: "pass", costUsd: 0.0123, metrics: { attempt: 2 } });
    expect(result.evidence?.[0]?.url).toBe(`https://app.agentrail.co/executions/${id}?attempt=2`);
    expect(f.calls.map((c) => c.path)).toEqual(
      [
        "workspace",
        "workflows",
        `workflows/${workflowId}`,
        `scenarios?workflowId=${workflowId}&limit=100`,
        "scenarios",
        "executions",
        `executions/${id}`,
        `executions/${id}`,
        `executions/${id}/result?attempt=2`,
        `executions/${id}/result?attempt=2`,
      ].map((path) => `https://api.agentrail.co/v1/${path}`),
    );
    expect(
      f.calls.every(
        (c) =>
          c.redirect === "error" &&
          c.headers.get("authorization") === "Bearer test-token-agentrail",
      ),
    ).toBe(true);
    expect(f.calls[1]?.body).toEqual({ job, productKey: "demo", surfaces: ["web_app"] });
    expect(f.calls[4]?.body).toEqual({
      kind: "named",
      workflowId,
      ask: job,
      judgeInstructions: null,
    });
    expect(f.calls[5]?.body).toEqual({ scenarioIds: [scenarioId], agentModelIds: [agentModelId] });
    expect(JSON.parse(decode(f.stored[0]?.content ?? ""))).toMatchObject({
      workflowId,
      scenarioId,
      executionId: id,
      agentModelId,
      attempt: 2,
      result: "pass",
    });
    expect(JSON.stringify(f.stored)).not.toContain("test-token");
  });
  it("reuses an exact matching scenario across pages without overwriting a different rubric", async () => {
    const f = fixture(
      [
        workspace,
        workflow,
        { items: [{ ...scenario, judgeInstructions: "other" }], nextCursor: "a+b" },
        { items: [scenario], nextCursor: null },
        launch,
        execution,
        verdict,
      ],
      { workflow_id: workflowId, ask: job },
    );
    expect((await f.run()).result).toBe("pass");
    expect(f.calls[3]?.path).toContain("&cursor=a%2Bb");
    expect(f.calls.filter((c) => c.body)).toHaveLength(1);
  });
  it("resumes after a network error without relaunching, and redacts external evidence", async () => {
    const f = fixture([
      ...savedSteps,
      new Error("test-token-private"),
      execution,
      {
        ...verdict,
        conclusion: { kind: "not_reached", tone: "negative", label: "test-token-private" },
        sections: [
          {
            kind: "product_error",
            state: "judged",
            items: [{ faultClass: "product_bug", value: "HTTP 502 test-token-private" }],
          },
        ],
      },
    ]);
    const error = await f.run();
    expect(error).toMatchObject({
      result: "error",
      costUsd: 0.0123,
      metrics: { cost_usd: 0.0123 },
    });
    const final = await f.run();
    expect(final).toMatchObject({ result: "fail", costUsd: 0, metrics: { cost_usd: 0.0123 } });
    expect(final.findings?.[0]?.message).toContain("HTTP 502");
    expect(JSON.stringify([error, final, f.stored])).not.toContain("test-token-private");
    expect(f.calls.filter((c) => c.body)).toHaveLength(1);
  });
  for (const [name, change] of Object.entries({
    partial: { judgingStatus: "partial" },
    invalid: { runValidity: "excluded_infra" },
    missing: { recordComplete: null },
    observability: { recordObservability: "partial_network" },
    comparison: { askType: "comparison" },
    skipped: { state: "not_judged", judgingStatus: "skipped" },
    assisted: { conclusion: { kind: "done_needed_person", tone: "positive" } },
    alternate: { conclusion: { kind: "done_other_route", tone: "positive" } },
    unknown: { conclusion: { kind: "future", tone: "positive" } },
    expired: {
      conclusion: { kind: "not_reached", tone: "negative" },
      sections: [
        {
          kind: "first_error",
          state: "judged",
          items: [{ faultClass: "stale_credential", value: "expired" }],
        },
      ],
    },
  }))
    it(`does not infer a pass or a product failure for ${name}`, async () => {
      expect((await fixture([...savedSteps, { ...verdict, ...change }]).run()).result).toBe(
        "inconclusive",
      );
    });
  it("selects a single default model for an unassigned scenario", async () => {
    const f = fixture([
      { ...workspace, agentModels: [{ id: workflowId }, { id: agentModelId }] },
      { ...scenario, agentModelIds: [] },
      workflow,
      {
        harnesses: [
          {
            models: [
              { id: workflowId, isDefault: false },
              { id: agentModelId, isDefault: true },
            ],
          },
        ],
      },
      launch,
      execution,
      verdict,
    ]);
    expect((await f.run()).result).toBe("pass");
    expect(f.calls[3]?.path).toBe("https://api.agentrail.co/v1/models");
    expect(f.calls[4]?.body).toMatchObject({ agentModelIds: [agentModelId] });
  });
  it("checks quota before creating a workflow", async () => {
    const f = fixture([{ ...workspace, quota: { used: 2, limit: 2 } }], {
      job,
      surface: "web_app",
    });
    expect((await f.run()).summary).toContain("allowance");
    expect(f.calls).toHaveLength(1);
  });
  it("allows an alternate route only by explicit policy", async () => {
    expect(
      (
        await fixture(
          [
            ...savedSteps,
            { ...verdict, conclusion: { kind: "done_other_route", tone: "positive" } },
          ],
          { ...saved, allow_alternate_route: true },
        ).run()
      ).result,
    ).toBe("pass");
  });
  for (const [name, replies] of Object.entries({
    auth: [new Response("test-token-private", { status: 401 })],
    invalid: [{}],
    paused: [workspace, { ...scenario, paused: true }],
    skipped: [workspace, scenario, workflow, { ...launch, skipped: [{}] }],
    attempt: [...savedSteps, { ...verdict, attempt: 1 }],
  }))
    it(`rejects ${name} responses`, async () => {
      const r = await fixture([...replies]).run();
      expect(r.result).toBe("error");
      expect(JSON.stringify(r)).not.toContain("test-token-private");
    });
  it("rejects a mismatched scenario before reading any verdict", async () => {
    const f = fixture([
      workspace,
      scenario,
      workflow,
      launch,
      { ...execution, scenarioId: id },
      verdict,
    ]);
    expect(await f.run()).toMatchObject({
      result: "error",
      summary: "Agentrail execution did not match the requested workflow and scenario.",
    });
    expect(f.calls.some((c) => c.path.includes("/result"))).toBe(false);
  });
  it("rejects mandatory deployed checks before contacting Agentrail", async () => {
    for (const enforcement of ["hard_mandatory", "soft_mandatory"] as const) {
      const f = fixture([...savedSteps, verdict]);
      f.ctx.gate.spec.enforcement = enforcement;
      expect((await f.run()).summary).toContain("advisory or shadow");
      expect(f.calls).toHaveLength(0);
    }
  });
  it("starts a fresh launch if the timed-out pass never saved an intent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf90-rail-"));
    try {
      const f = fixture([...savedSteps, verdict], saved, dir, ["before-launch"]);
      expect((await f.run()).result).toBe("pass");
      expect(JSON.parse(decode(f.stored[0]?.content ?? "")).passId).toBe("pass-1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("keeps the first saved model when another evaluator resolves the same key concurrently", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf90-rail-"));
    try {
      const otherModel = "50000000-0000-4000-8000-000000000005";
      const first = fixture(
        [workspace, scenario, workflow, new Error("lost response")],
        saved,
        dir,
      );
      const late = fixture(
        [
          { ...workspace, agentModels: [{ id: otherModel }] },
          { ...scenario, agentModelIds: [otherModel] },
          async () => {
            // Both readers missed the file. The first writer launches before this one saves.
            await first.run();
            return workflow;
          },
          launch,
          execution,
          verdict,
        ],
        saved,
        dir,
      );
      const result = await late.run();
      expect(first.calls[3]?.body).toEqual({
        scenarioIds: [scenarioId],
        agentModelIds: [agentModelId],
      });
      expect(late.calls[3]?.body).toEqual(first.calls[3]?.body);
      expect(late.calls[3]?.headers.get("Idempotency-Key")).toBe(
        first.calls[3]?.headers.get("Idempotency-Key"),
      );
      expect(result.result).toBe("pass");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("retries saving the execution ID without another POST when report storage also fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "sf90-rail-"));
    const dir = join(root, "launches");
    const backup = join(root, "saved");
    try {
      const f = fixture(
        [
          workspace,
          scenario,
          workflow,
          async () => {
            await rename(dir, backup);
            await writeFile(dir, "unavailable");
            return launch;
          },
          execution,
          verdict,
        ],
        saved,
        dir,
      );
      f.ctx.evidence = {
        async put() {
          throw new Error("storage unavailable");
        },
      };
      const failed = await f.run();
      expect(failed.summary).toContain("Cannot save");
      expect(failed.metrics?.launch_unconfirmed).toBe(1);
      await rm(dir);
      await rename(backup, dir);
      expect((await f.run()).metrics?.launch_unconfirmed).toBe(0);
      expect(f.calls.filter((c) => c.path.endsWith("/executions"))).toHaveLength(1);
      const resumed = fixture([execution, verdict], saved, dir);
      expect((await resumed.run()).result).toBe("pass");
      expect(resumed.calls[0]?.path).toBe(`https://api.agentrail.co/v1/executions/${id}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("resumes an acknowledged execution after restarting with a state directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf90-rail-"));
    try {
      const first = fixture([...savedSteps, new Error("offline")], saved, dir);
      expect((await first.run()).result).toBe("error");
      const resumed = fixture([execution, verdict], saved, dir);
      expect((await resumed.run()).result).toBe("pass");
      expect(resumed.calls.map((c) => c.path)).toEqual([
        `https://api.agentrail.co/v1/executions/${id}`,
        `https://api.agentrail.co/v1/executions/${id}/result?attempt=2`,
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("retains known spend once even when both verdict reads and report writes fail", async () => {
    const f = fixture([...savedSteps, new Error("offline"), execution, new Error("offline")]);
    f.ctx.evidence = {
      async put() {
        throw new Error("test-token-private");
      },
    };
    const first = await f.run();
    const last = await f.run();
    expect(first.costUsd).toBe(0.0123);
    expect(last.costUsd).toBe(0);
    for (const r of [first, last]) {
      expect(r.result).toBe("error");
      expect(r.metrics?.cost_usd).toBe(0.0123);
      expect(r.evidence).toBeUndefined();
      expect(r.summary).toContain("could not store");
      expect(JSON.stringify(r)).not.toContain("test-token-private");
    }
  });
  it("keeps an inconclusive result if the deadline expires and evidence storage fails", async () => {
    const f = fixture([
      ...savedSteps,
      new Response(null, { status: 429, headers: { "Retry-After": "30" } }),
    ]);
    f.ctx.gate.timeoutMs = 200;
    f.ctx.evidence = {
      async put() {
        throw new Error("private detail");
      },
    };
    const result = await f.run();
    expect(result).toMatchObject({ result: "inconclusive", costUsd: 0.0123 });
    expect(result.summary).toContain("deadline");
    expect(result.summary).toContain("could not store");
    expect(result.evidence).toBeUndefined();
  });
  it("uses the engine timer ceiling before reserving time for reporting", () => {
    expect(pollingBudgetMs(30 * 86400000)).toBe(2147483647 - 1000);
    expect(pollingBudgetMs(30000)).toBe(29000);
    expect(pollingBudgetMs(1000)).toBe(900);
  });
  it("honors Retry-After delay seconds, HTTP dates and timer bounds", async () => {
    const now = Date.UTC(2026, 0, 1);
    expect(retryDelayMs("0")).toBe(0);
    expect(retryDelayMs("60")).toBe(60000);
    expect(retryDelayMs(new Date(now + 60000).toUTCString(), now)).toBe(60000);
    expect(retryDelayMs(new Date(now - 60000).toUTCString(), now)).toBe(0);
    expect(retryDelayMs("9999999999")).toBe(2147483647);
    for (const value of [null, "", "-1", "bad"]) expect(retryDelayMs(value)).toBe(5000);
    const f = fixture([
      new Response(null, { status: 429, headers: { "Retry-After": "0" } }),
      ...savedSteps,
      verdict,
    ]);
    expect((await f.run()).result).toBe("pass");
  });
  it("never sends an unconfigured or cancelled request", async () => {
    const f = fixture([]);
    expect(
      (await createAgentrailEvaluator({ apiKey: undefined }, "pass").evaluate(f.ctx)).summary,
    ).toContain("AGENTRAIL_API_KEY");
    f.ctx.signal = AbortSignal.abort();
    expect((await f.run()).result).toBe("error");
    expect(f.calls).toHaveLength(0);
    for (const bad of [
      { job },
      { ...saved, job, surface: "web_app" },
      { ...saved, url: "https://invalid.example" },
      { scenario_id: "garbage" },
    ])
      expect(simulationPlan({ target: "deployed", ...bad }).ok).toBe(false);
  });
});

const candidate = { target: "candidate", preview_port: 3000, ...saved };
const binding = { runId: "run-1", headSha: "c".repeat(40), port: 3000 };
const secret = "test-token-preview";
const previewUrl = "http://127.0.0.1:3210";
const credentials = () => ({
  ...binding,
  url: previewUrl,
  token: mintPreviewGrant({ ...binding, secret, ttlMs: 30_000 }),
});
const candidateExecution = {
  ...execution,
  target: "candidate",
  previewUrl,
  headSha: binding.headSha,
};
const scorecard = {
  score: 87,
  unit: "/100",
  baseline: 82,
  baselineRef: "main",
  comparable: true,
  delta: 5,
  behaviors: [{ id: "signup", label: "Signup", status: "pass" }],
};
const candidatePlan = { ...candidate, baseline_ref: "main" };

describe("candidate preview", () => {
  it("keeps target, enforcement and holdout policy closed", () => {
    for (const enforcement of ["hard_mandatory", "soft_mandatory", "shadow", "advisory"]) {
      expect(simulationPlan({ ...candidate, holdout: true }, enforcement).ok).toBe(true);
      expect(simulationPlan({ ...candidate, target: "deployed" }, enforcement).ok).toBe(
        enforcement === "advisory" || enforcement === "shadow",
      );
    }
    expect(simulationPlan(candidate, "other").ok).toBe(false);
    for (const fields of [
      { ask: job },
      { judge_instructions: "private" },
      { workflow_id: workflowId },
      { job, surface: "api" },
    ])
      expect(simulationPlan({ ...candidate, holdout: true, ...fields }).ok).toBe(false);
    for (const fields of [
      { workflow_id: workflowId, ask: job },
      { job, surface: "api" },
    ])
      expect(simulationPlan({ target: "candidate", holdout: true, ...fields }).ok).toBe(false);
    for (const fields of [
      { min_score: 101 },
      { preview_port: 1 },
      { baseline_ref: " " },
      { previewUrl },
    ])
      expect(simulationPlan({ ...candidate, ...fields }).ok).toBe(false);
  });

  it("rejects absent, forged, expired and cross-run coordinates before any API request", async () => {
    const grant = credentials();
    const expired = mintPreviewGrant({ ...binding, secret, ttlMs: 1 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    for (const row of [
      undefined,
      { ...grant, url: "" },
      { ...grant, runId: "other" },
      { ...grant, headSha: "d".repeat(40) },
      { ...grant, port: 3001 },
      { ...grant, token: `${grant.token}x` },
      { ...grant, token: expired },
    ]) {
      const f = fixture([], candidate, undefined, [], {
        loopbackFixture: true,
        preview: { secret, resolve: async () => row },
      });
      expect((await f.run()).result).toBe("error");
      expect(f.calls).toHaveLength(0);
    }
    const absent = fixture([], candidate);
    expect((await absent.run()).result).toBe("error");
    expect(absent.calls).toHaveLength(0);
  });

  it("normalizes explicit default HTTPS ports for launch and execution matching", async () => {
    const origin = "https://8.8.8.8";
    for (const url of [origin, `${origin}:443`, `${origin}:443/`]) {
      const f = fixture(
        [
          workspace,
          scenario,
          workflow,
          launch,
          { ...candidateExecution, previewUrl: url },
          { ...verdict, scorecard },
        ],
        candidatePlan,
        undefined,
        [],
        { preview: { secret, resolve: async () => ({ ...credentials(), url }) } },
      );
      expect((await f.run()).result, url).toBe("pass");
      expect(f.calls[3]?.body).toMatchObject({ previewUrl: origin });
    }
  });

  it("blocks non-public origins even with a fetch override", async () => {
    for (const url of [
      previewUrl,
      "https://[::1]",
      "https://localhost.",
      "https://x.localhost",
      "https://127.1",
      "https://2130706433",
      "https://169.254.169.254",
      "https://10.0.0.1",
      "https://10.0.0.1:443",
      "https://8.8.8.8:443/path",
      "https://8.8.8.8:443/path/..",
      "https://8.8.8.8:443?",
      "https://8.8.8.8:443#",
      "https://@8.8.8.8:443",
      "https://user:pass@8.8.8.8:443",
      "https://172.31.255.255",
      "https://192.168.0.1",
      "https://100.100.100.200",
      "https://[fd00::1]",
      "https://[fe80::1]",
      "https://[::ffff:7f00:1]",
      "https://metadata.google.internal",
      "https://example.com/?token=secret",
      "https://user@example.com",
      "http://example.com",
    ]) {
      const f = fixture([], candidate, undefined, [], {
        preview: { secret, resolve: async () => ({ ...credentials(), url }) },
      });
      expect((await f.run()).result).toBe("error");
      expect(f.calls, url).toHaveLength(0);
    }
  });

  it("launches only the bound candidate and applies the minimum to actual scores", async () => {
    for (const min_score of [87, 88]) {
      const grant = credentials();
      const f = fixture(
        [workspace, scenario, workflow, launch, candidateExecution, { ...verdict, scorecard }],
        { ...candidatePlan, min_score },
        undefined,
        [],
        { loopbackFixture: true, preview: { secret, resolve: async () => grant } },
      );
      f.ctx.gate.spec.enforcement = "hard_mandatory";
      const result = await f.run();
      expect(result.result).toBe(min_score === 87 ? "pass" : "fail");
      expect(result.metrics).toMatchObject({ score: 87, baseline: 82, delta: 5 });
      expect(f.calls[3]?.body).toMatchObject({
        target: "candidate",
        headSha: binding.headSha,
        previewUrl,
        baselineRef: "main",
        previewHeaders: { Authorization: `Bearer ${grant.token}` },
      });
      expect(f.calls[3]?.headers.get("Authorization")).toBe("Bearer test-token-agentrail");
      const card = parseEvalScorecard(JSON.parse(decode(f.stored[1]?.content ?? "")));
      expect(card).toMatchObject({
        ...scorecard,
        headSha: binding.headSha,
        target: "candidate",
        traceUrl: `https://app.agentrail.co/executions/${id}?attempt=2`,
      });
      expect(JSON.stringify([f.stored, result])).not.toContain(grant.token);
    }
  });

  it("fails closed on missing candidate acknowledgement, stale head, invalid score or delta", async () => {
    const opts = {
      loopbackFixture: true as const,
      preview: { secret, resolve: async () => credentials() },
    };
    for (const row of [
      execution,
      { ...candidateExecution, headSha: "a".repeat(40) },
      { ...candidateExecution, previewUrl: "https://example.com" },
    ]) {
      const f = fixture(
        [workspace, scenario, workflow, launch, row],
        candidatePlan,
        undefined,
        [],
        opts,
      );
      expect((await f.run()).result).toBe("error");
      expect(f.calls).toHaveLength(5);
    }
    for (const invalid of [
      undefined,
      { ...scorecard, score: 101 },
      { ...scorecard, delta: 6 },
      { ...scorecard, baselineRef: "other" },
    ]) {
      const f = fixture(
        [
          workspace,
          scenario,
          workflow,
          launch,
          candidateExecution,
          { ...verdict, scorecard: invalid },
        ],
        candidatePlan,
        undefined,
        [],
        opts,
      );
      expect((await f.run()).result).toBe("error");
    }
  });
});

it("never resumes a paid launch using a substituted preview or a replacement grant", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-candidate-launch-"));
  const grant = credentials();
  const options = (row: typeof grant) => ({
    loopbackFixture: true as const,
    preview: { secret, resolve: async () => row },
  });
  try {
    const first = fixture(
      [workspace, scenario, workflow, launch, new Error("offline")],
      candidatePlan,
      dir,
      [],
      options(grant),
    );
    expect((await first.run()).result).toBe("error");
    for (const changed of [
      { ...grant, url: "http://127.0.0.1:3211" },
      { ...grant, token: mintPreviewGrant({ ...binding, secret, ttlMs: 60_000 }) },
    ]) {
      const next = fixture([], candidatePlan, dir, [], options(changed));
      expect((await next.run()).summary).toContain("different preview");
      expect(next.calls).toHaveLength(0);
    }
    const resumed = fixture(
      [candidateExecution, { ...verdict, scorecard }],
      candidatePlan,
      dir,
      [],
      options(grant),
    );
    expect((await resumed.run()).result).toBe("pass");
    expect(resumed.calls.every((call) => !call.body)).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("does not accept a pass when its scorecard blob cannot be stored", async () => {
  const f = fixture(
    [workspace, scenario, workflow, launch, candidateExecution, { ...verdict, scorecard }],
    candidatePlan,
    undefined,
    [],
    { loopbackFixture: true, preview: { secret, resolve: async () => credentials() } },
  );
  const evidence = f.ctx.evidence;
  f.ctx.evidence = {
    async put(input) {
      if (f.stored.length) throw new Error("test-token-blob");
      return evidence.put(input);
    },
  };
  const result = await f.run();
  expect(result.result).toBe("error");
  expect(result.evidence).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain("test-token-blob");
});

it("records deployed scores and hides private traces for holdouts", async () => {
  const f = fixture([...savedSteps, { ...verdict, scorecard }], {
    ...saved,
    holdout: true,
    baseline_ref: "main",
  });
  const result = await f.run();
  expect(result.result).toBe("pass");
  expect(result.detail).toBeUndefined();
  expect(result.evidence?.some((row) => row.url)).toBe(false);
  const card = parseEvalScorecard(JSON.parse(decode(f.stored[1]?.content ?? "")));
  expect(card).toMatchObject({
    holdout: true,
    target: "deployed",
    score: 87,
    delta: 5,
    behaviors: [{ id: "behavior-1", label: null, status: "pass" }],
  });
  expect(JSON.stringify(f.stored)).not.toContain("Signup");
});

it("drops an unrequested service baseline without discarding the verdict", async () => {
  const f = fixture([...savedSteps, { ...verdict, scorecard }], { ...saved, holdout: true });
  const result = await f.run();
  expect(result.result).toBe("pass");
  expect(result.metrics?.score).toBe(87);
  expect(result.metrics?.baseline).toBeUndefined();
  expect(result.metrics?.delta).toBeUndefined();
  const card = parseEvalScorecard(JSON.parse(decode(f.stored[1]?.content ?? "")));
  expect(card).toMatchObject({
    baseline: null,
    baselineRef: null,
    comparable: false,
    delta: null,
    score: 87,
  });
});

it("preserves a newer launch when a delayed grant rotation resumes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-candidate-stale-"));
  try {
    const intent = await saveLaunch(dir, {
      key: "a".repeat(64),
      passId: "pass-1",
      target: { scenarioId, workflowId, agentModelId, previewDigest: "first" },
      id: null,
    });
    const rotate = (digest: string) => ({
      ...intent,
      target: { ...intent.target, previewDigest: digest, previewLaunchKey: digest.repeat(64) },
    });
    const controller = new AbortController();
    const cancelled = saveLaunch(dir, rotate("b"), intent.target, controller.signal);
    controller.abort();
    await expect(cancelled).rejects.toThrow();
    expect(await readLaunch(dir, intent.key)).toEqual(intent);

    const delayed = () => saveLaunch(dir, rotate("b"), intent.target);
    const newer = await saveLaunch(dir, rotate("c"), intent.target);
    await expect(delayed()).rejects.toThrow("launch changed");
    expect(await readLaunch(dir, intent.key)).toEqual(newer);
    const confirmed = await saveLaunch(dir, { ...newer, id });
    await expect(delayed()).rejects.toThrow("launch changed");
    await expect(saveLaunch(dir, rotate("d"), newer.target)).rejects.toThrow("launch changed");
    expect(await readLaunch(dir, intent.key)).toEqual(confirmed);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("replays the replacement key after a second lost acknowledgement and refuses to switch after confirmation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-candidate-rotation-"));
  const original = credentials();
  const replacement = {
    ...original,
    token: mintPreviewGrant({ ...binding, secret, ttlMs: 60_000 }),
  };
  const attempt = (replies: unknown[], grant: typeof original) =>
    fixture(replies, candidatePlan, dir, [], {
      loopbackFixture: true,
      preview: { secret, resolve: async () => grant },
    });
  try {
    const first = attempt([workspace, scenario, workflow, new Error("offline")], original);
    expect((await first.run()).metrics?.launch_unconfirmed).toBe(1);
    const second = attempt([new Error("lost again")], replacement);
    expect((await second.run()).metrics?.launch_unconfirmed).toBe(1);
    const key = second.calls[0]?.headers.get("Idempotency-Key");
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(key).not.toBe(first.calls[3]?.headers.get("Idempotency-Key"));
    expect(second.calls[0]?.body).toMatchObject({
      previewHeaders: { Authorization: `Bearer ${replacement.token}` },
    });
    const third = attempt([launch, candidateExecution, { ...verdict, scorecard }], replacement);
    expect((await third.run()).result).toBe("pass");
    expect(third.calls[0]?.headers.get("Idempotency-Key")).toBe(key);
    expect(JSON.parse(decode(third.stored[0]?.content ?? "")).launchKey).toBe(key);
    const switched = attempt([], original);
    expect((await switched.run()).summary).toContain("different preview");
    expect(switched.calls).toHaveLength(0);
    // The first evaluator still has the original unconfirmed intent in memory.
    // Even it must respect the ID the replacement evaluator has now saved.
    expect((await first.run()).summary).toContain("different preview");
    expect(first.calls).toHaveLength(4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
