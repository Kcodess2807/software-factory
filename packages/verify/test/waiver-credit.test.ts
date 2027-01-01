/**
 * P2-F83 (P2-R1c finding 2), through the real gate runner: a team policy requires a soft-mandatory
 * diff limit. The limit fails on every pass; a person waives it. The first pass stopped at the
 * limit, before the later mandatory tier ran, so a new pass runs it. That pass honours the waiver
 * (the verifier's `effectOf`), records the limit's raw failure, and is satisfied. A waived failure
 * on the same change checked it, so the pull request opens.
 */
import type { FactoryEvent, GateSpec, TeamPolicySpec } from "@agentrail/contracts";
import type { ChangeReader, GateEvaluator, VerifierProvider } from "@agentrail/gates";
import { compileFactory, type FactoryDocument, memoryBlobStore } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import {
  factoryYaml,
  type Harness,
  loadAgent,
  owner,
  runnerYaml,
  setup,
} from "../../workflow/test/fixture.ts";
import { policyView } from "../../workflow/test/policy-fixture.ts";
import { type ChangeSource, createGatePassRunner } from "../src/index.ts";

const GATES: Record<string, GateSpec> = {
  diff_limits: {
    kind: "builtin.diff_limits",
    max_files: 40,
    max_lines: 1500,
    enforcement: "soft_mandatory",
  },
  tests: { kind: "command", run: "bun test", enforcement: "hard_mandatory" },
} as Record<string, GateSpec>;

const tiered: FactoryDocument = {
  file: ".factory/workflows/acme.tiered.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.tiered", version: 1 },
    spec: {
      artifacts: { change: { type: "git/change" } },
      stages: [
        {
          id: "implement",
          kind: "agent",
          permissions: "workspace_write",
          outputs: ["change"],
          gates: ["diff_limits", "tests"],
        },
        { id: "open_pr", kind: "effect", effector: "github.open_pull_request", input: "change" },
      ],
      gates: GATES,
    },
  },
};

const LIMIT_REQUIRED: TeamPolicySpec = {
  floors: {
    gates: [{ kind: "builtin.diff_limits", enforcement: "soft_mandatory", required: true }],
  },
};

/** A change source over no repository: the fixture evaluators read nothing from it. */
const changes: ChangeSource = {
  read: async ({ git, hash }) => ({
    ok: true,
    value: {
      change: {
        artifactHash: hash,
        repo: { slug: "acme/app", url: "fixture" },
        base: { ref: "main", sha: git.baseSha },
        head: { ref: "factory/head", sha: git.headSha },
        files: [],
        labels: [],
        author: { login: "factory[bot]", kind: "agent" },
      } as never,
      reader: {} as ChangeReader,
    },
  }),
  stats: async () => undefined,
};

/** A verifier that never runs anything: the execution-tier evaluator is a fixture. */
const provider: VerifierProvider = async () => ({
  exec: async () => ({ code: 0, reason: "exit", stdout: "", stderr: "", durationMs: 1 }) as never,
  readFile: async () => null,
  dispose: async () => undefined,
});

function evaluators(limit: "fail" | "error"): GateEvaluator[] {
  return [
    {
      kinds: ["builtin.diff_limits"],
      tier: "static",
      evaluate: async () => ({ result: limit, summary: "over the limit" }),
    },
    {
      kinds: ["command"],
      tier: "execution",
      evaluate: async () => ({ result: "pass", summary: "ok" }),
    },
  ];
}

async function waivedRun(limit: "fail" | "error") {
  const compiled = await compileFactory([factoryYaml(), runnerYaml, tiered], {
    loadAgent,
    teamPolicy: policyView(LIMIT_REQUIRED),
  });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.error, null, 2));
  const blobs = memoryBlobStore();
  const harness: { t?: Harness } = {};
  const gates = createGatePassRunner({
    blobs,
    changes,
    plan: async () => ({ ok: true, value: { gates: GATES, runners: {} } }),
    runEvents: async (runId) => (await harness.t?.events(runId)) as readonly FactoryEvent[],
    record: async (runId, facts) => {
      const t = harness.t as Harness;
      return t.engine.recordGateEvents(runId, facts) as never;
    },
    evaluators: evaluators(limit),
    verifier: { provider },
  });
  const t = await setup({
    factory: compiled.value,
    blobs,
    specsFrom: "acme.tiered",
    scheduler: { gates },
  });
  harness.t = t;
  const runId = await t.submit({ workflow: "acme.tiered" });
  await t.drain();
  const v = await t.view(runId);
  expect(v.current).toMatchObject({ kind: "blocked", gate: "diff_limits" });
  expect(Object.values(v.passes).at(-1)?.results.tests).toBeUndefined();
  const waived = await t.act(
    runId,
    {
      kind: "waive_gate",
      gate: "diff_limits",
      artifactHash: v.artifacts.change?.hash as string,
      reason: "Reviewed the generated files by hand.",
    },
    owner,
  );
  expect(waived.ok).toBe(true);
  await t.drain();
  return { t, runId };
}

describe("a waiver keeps its credit through the real gate runner (P2-R1c 2)", () => {
  it("opens the pull request after a waived, persistently failing required limit", async () => {
    const { t, runId } = await waivedRun("fail");
    const v = await t.view(runId);
    const last = Object.values(v.passes).at(-1);
    expect(last?.outcome).toBe("satisfied");
    expect(last?.results.diff_limits?.result).toBe("fail");
    expect(last?.results.tests?.result).toBe("pass");
    expect(t.effectors.calls.filter((c) => c.stage.id === "open_pr")).toHaveLength(1);
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("blocks the pass itself when a waived required limit errored", async () => {
    const { t, runId } = await waivedRun("error");
    const v = await t.view(runId);
    expect(Object.values(v.passes).at(-1)?.outcome).toBe("error");
    expect(v.current).toMatchObject({ kind: "blocked", reason: "gate_error" });
    expect(t.effectors.calls.filter((c) => c.stage.id === "open_pr")).toHaveLength(0);
  });
});
