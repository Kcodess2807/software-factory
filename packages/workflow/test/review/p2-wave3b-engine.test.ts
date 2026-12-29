/**
 * The engine's side of the Wave 3b-0 contracts and the exports P2-F45 hands the lead:
 *
 * - `MissingConnection.scope` → `blocked.connectionScope`: whose grant a `needs_connection` run
 *   needs, the first missing connection's (the team's when it names none), in the run's events
 *   and in the run's row;
 * - `effectiveStage` / `passRunner` (P2-R3a M5): the stage a gate pass runs as, a branch's own
 *   with its nested runner, and the merge's as the fanout's own;
 * - `globsMayOverlap` (P2-R3a H7) never says two globs are disjoint when the gates' own matcher
 *   finds a path both match (a property test).
 */
import type { FactoryEvent } from "@agentrail/contracts";
import { parseGlob } from "@agentrail/gates";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type ConnectionPreflight,
  effectiveStage,
  type FactoryDocument,
  globsMayOverlap,
  type MissingConnection,
  passRunner,
} from "../../src/index.ts";
import { compileWith, setup } from "../fixture.ts";

const ofType = <T extends FactoryEvent["type"]>(events: FactoryEvent[], type: T) =>
  events.filter((e): e is Extract<FactoryEvent, { type: T }> => e.type === type);

const TRACKER = "https://tracker.example/mcp";

const profile: FactoryDocument = {
  file: ".factory/profiles/tracker.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "TaskProfile",
    metadata: { name: "tracker" },
    spec: {
      match: "true",
      mcp: [{ server: "tracker", tools: ["list_issues"] }],
      context: { budget_tokens: 4000 },
    },
  },
};

/** A broker whose check says the tracker is missing, with `scope` as given. */
function missing(scope?: "own" | "team"): ConnectionPreflight {
  return {
    async check(input) {
      const m: MissingConnection = {
        resource: TRACKER,
        subject: scope === "own" ? "user:requester" : input.actor,
        ...(scope === undefined ? {} : { scope }),
        reason: "needs_connection",
      };
      return { ok: true, value: [m] };
    },
  };
}

describe("blocked.connectionScope", () => {
  for (const [said, expected] of [
    ["own", "own"],
    ["team", "team"],
    [undefined, "team"],
  ] as const) {
    it(`records ${expected} for a missing connection whose scope is ${said ?? "absent"}`, async () => {
      const t = await setup({
        docs: [profile],
        engine: {
          preflight: {
            check: missing(said),
            server: (name) => (name === "tracker" ? { resource: TRACKER } : undefined),
            actor: "bot:acme",
          },
        },
      });
      const runId = await t.submit();
      await t.drain();
      const block = ofType(await t.events(runId), "run.status_changed").find(
        (e) => e.payload.to === "blocked",
      )?.payload;
      expect(block).toMatchObject({
        reason: "needs_connection",
        blocked: { connection: "tracker", connectionScope: expected },
      });
      expect((await t.view(runId)).current).toMatchObject({
        kind: "blocked",
        reason: "needs_connection",
        connection: "tracker",
        connectionScope: expected,
      });
      expect((await t.checkLog()).matches).toBe(true);
    });
  }
});

describe("effectiveStage and passRunner (R3a M5)", () => {
  const flow: FactoryDocument = {
    file: ".factory/workflows/fanout.yaml",
    data: {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name: "acme.fanout", version: 1 },
      spec: {
        artifacts: { change: { type: "git/change" } },
        defaults: { runner: "default" },
        stages: [
          {
            id: "generate",
            kind: "fanout",
            stage: {
              kind: "agent",
              agent: "implementer",
              permissions: "workspace_write",
              outputs: ["change"],
              runner: "gpu",
            },
            partitions: [
              { id: "web", paths: ["web/**"] },
              { id: "api", paths: ["api/**"] },
            ],
            gates: ["tests"],
            integrate: { gates: ["tests"] },
          },
          {
            id: "polish",
            kind: "agent",
            agent: "implementer",
            permissions: "workspace_write",
            outputs: ["change"],
          },
        ],
        gates: { tests: { kind: "command", run: "bun test", enforcement: "hard_mandatory" } },
      },
    },
  };
  const gpu: FactoryDocument = {
    file: ".factory/runners/gpu.yaml",
    data: {
      apiVersion: "factory/v1beta1",
      kind: "Runner",
      metadata: { name: "gpu" },
      spec: { environment: { image: "cuda:12" }, verify_commands: { test: "make test" } },
    },
  };

  it("gives a branch's pass the branch's runner, and the merge's pass the workflow's", async () => {
    const factory = await compileWith([gpu, flow]);
    const wf = factory.get("acme.fanout");
    if (!wf) throw new Error("no workflow");
    const branch = effectiveStage(wf, { id: "generate", attempt: 1, branch: "b2" });
    expect(branch).toMatchObject({
      id: "generate",
      kind: "agent",
      runner: "gpu",
      gates: ["tests"],
    });
    expect(passRunner(wf, { id: "generate", attempt: 1, branch: "b1" })).toBe("gpu");
    // The merge's pass: the fanout's own definition, which names no runner.
    expect(effectiveStage(wf, { id: "generate", attempt: 1 })).toMatchObject({ kind: "fanout" });
    expect(passRunner(wf, { id: "generate", attempt: 1 })).toBe("default");
    // Any other stage as it is; a branch the fanout doesn't have, or of a plain stage, is none.
    expect(effectiveStage(wf, { id: "polish", attempt: 1 })).toMatchObject({ kind: "agent" });
    expect(passRunner(wf, { id: "polish", attempt: 1 })).toBe("default");
    expect(effectiveStage(wf, { id: "generate", attempt: 1, branch: "b3" })).toBeUndefined();
    expect(effectiveStage(wf, { id: "polish", attempt: 1, branch: "b1" })).toBeUndefined();
    expect(effectiveStage(wf, { id: "missing", attempt: 1 })).toBeUndefined();
  });
});

describe("globsMayOverlap against the gates' matcher", () => {
  const segment = fc.oneof(
    fc.constantFrom(
      "a",
      "b",
      "ab",
      "*",
      "?",
      "a*",
      "*b",
      "[ab]",
      "[!a]",
      "\\[ab\\]",
      "[ab]*",
      "[*]",
      "**",
      "{a,b}",
      "x.ts",
    ),
  );
  const glob = fc.array(segment, { minLength: 1, maxLength: 4 }).map((s) => s.join("/"));
  const pathSegment = fc.constantFrom("a", "b", "ab", "ba", "x.ts", "c", "[ab]", "[!a]", "[*]");
  const path = fc.array(pathSegment, { minLength: 1, maxLength: 5 }).map((s) => s.join("/"));

  it("says two globs are disjoint only when no path matches both", () => {
    fc.assert(
      fc.property(glob, glob, fc.array(path, { minLength: 1, maxLength: 40 }), (a, b, paths) => {
        if (globsMayOverlap(a, b)) return;
        const ga = parseGlob(a);
        const gb = parseGlob(b);
        if (!ga.ok || !gb.ok) return;
        for (const p of paths)
          expect(ga.glob.matches(p) && gb.glob.matches(p), `${a} ${b} ${p}`).toBe(false);
      }),
      { numRuns: 400 },
    );
  });

  it("finds an overlap whenever a sampled path matches both", () => {
    fc.assert(
      fc.property(glob, glob, path, (a, b, p) => {
        const ga = parseGlob(a);
        const gb = parseGlob(b);
        if (!ga.ok || !gb.ok) return;
        if (ga.glob.matches(p) && gb.glob.matches(p)) expect(globsMayOverlap(a, b)).toBe(true);
      }),
      { numRuns: 1000 },
    );
  });
});
