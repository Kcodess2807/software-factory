import { describe, expect, it } from "vitest";
import { documentKind, loadSchemas, validate, validateRef } from "../src/index.ts";

const gate = {
  apiVersion: "factory/v1beta1",
  kind: "Gate",
  metadata: { name: "tests" },
  spec: { kind: "command", run: "make test", enforcement: "hard_mandatory" },
};

describe("validate", () => {
  it("returns the document, typed, when it is valid", () => {
    const result = validate("Gate", gate);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.spec.kind).toBe("command");
      expect(result.value).toBe(gate);
    }
  });

  it("returns errors as values, with a JSON Pointer and the failing keyword", () => {
    const result = validate("Gate", {
      ...gate,
      spec: { kind: "command", enforcement: "blocking" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.map((error) => [error.pointer, error.keyword]).sort()).toEqual([
        ["/spec", "required"],
        ["/spec/enforcement", "enum"],
      ]);
      const missing = result.errors.find((error) => error.keyword === "required");
      expect(missing?.params).toEqual({ missingProperty: "run" });
      expect(missing?.message).toContain("run");
      expect(missing?.schemaPath).toContain("required");
    }
  });

  it("requires the effect's key on a run blocked as outcome_unknown", () => {
    const ref = "events.schema.json#/$defs/RunStatusChangedPayload";
    const blocked = {
      runId: "r_1",
      from: "applying",
      to: "blocked",
      reason: "outcome_unknown",
      waiting: { owner: { kind: "user", id: "alice" }, deadline: "2026-12-01T00:00:00Z" },
    };
    expect(validateRef(ref, { ...blocked, blocked: {} }).ok).toBe(false);
    const ok = validateRef(ref, { ...blocked, blocked: { effect: "r_1:open_pr:1" } });
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
  });

  it("reports only the branch that matched, not every branch of a union", () => {
    const result = validate("Stage", { id: "review", kind: "approval", polcy: "one" });
    expect(result.ok ? [] : result.errors.map((error) => [error.pointer, error.keyword])).toEqual([
      ["", "required"],
      ["", "unevaluatedProperties"],
    ]);
  });

  it("does not evaluate CEL: expressions and templates are only marked", () => {
    const stage = { id: "plan", kind: "agent", outputs: ["spec"], when: "this is ((( not CEL" };
    expect(validate("Stage", stage).ok).toBe(true);
    expect(validate("Stage", { ...stage, when: "" }).ok).toBe(false);
    expect(validate("Stage", { ...stage, when: 3 }).ok).toBe(false);
  });

  it("never mutates or fills defaults into the document", () => {
    const doc = structuredClone(gate);
    validate("Gate", doc);
    expect(doc).toEqual(gate);
  });

  it("accepts additive integrations.jira and refuses unknown or missing fields", () => {
    const factory = {
      apiVersion: "factory/v1beta1",
      kind: "Factory",
      metadata: { name: "acme" },
      spec: {
        pools: { local: { providers: [{ type: "docker", isolation: "container" }] } },
        routing: [{ default: "local" }],
        integrations: {
          jira: {
            source: "jira_issues",
            origin: "https://acme.atlassian.net",
            site_id: "acme",
            project_id: "10001",
          },
        },
      },
    };
    expect(validate("Factory", factory).ok).toBe(true);
    expect(
      validate("Factory", {
        ...factory,
        spec: {
          ...factory.spec,
          integrations: { jira: { ...factory.spec.integrations.jira, extra: true } },
        },
      }).ok,
    ).toBe(false);
    expect(
      validate("Factory", {
        ...factory,
        spec: {
          ...factory.spec,
          integrations: {
            jira: { source: "jira_issues", origin: "https://acme.atlassian.net", site_id: "acme" },
          },
        },
      }).ok,
    ).toBe(false);
  });
});

describe("validateRef", () => {
  it("checks against a definition inside a schema", () => {
    expect(validateRef("gate.schema.json#/$defs/GateSpec", gate.spec).ok).toBe(true);
    expect(validateRef("gate.schema.json#/$defs/GateSpec", { kind: "command" }).ok).toBe(false);
    expect(validateRef("common.schema.json#/$defs/Duration", "7d").ok).toBe(true);
    expect(validateRef("common.schema.json#/$defs/Duration", "7 days").ok).toBe(false);
    expect(validateRef(`${loadSchemas()[0]?.id}#/$defs/Sha256`, "sha256:abc").ok).toBe(false);
  });

  it("throws for a schema that does not exist: that is a programmer error", () => {
    expect(() => validateRef("nope.schema.json", {})).toThrow(RangeError);
  });
});

describe("an overlay and its merged result", () => {
  const overlay = {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "web.issue-to-pr", version: 3 },
    extends: "dev.issue-to-pr@7",
    spec: {
      gates: { tests: { run: "pnpm test --run" }, lint: { enforcement: "advisory" } },
      stages: [{ id: "implement", gates: { add: ["visual"], remove: ["ai_review"] } }],
      approvals: { one: { timeout: { expire_after: "3d" }, exclude: { add: ["run_initiator"] } } },
    },
  };

  it("accepts partial gates, stage patches by id, and add/remove on lists", () => {
    const result = validate("WorkflowTemplate", overlay);
    expect(result.ok ? [] : result.errors).toEqual([]);
  });

  it("rejects the same partial entries in a template that extends nothing", () => {
    const { extends: _base, ...standalone } = overlay;
    const result = validate("WorkflowTemplate", standalone);
    const pointers = result.ok ? [] : result.errors.map((error) => error.pointer);
    expect(pointers).toContain("/spec/gates/tests");
    expect(pointers).toContain("/spec/stages/0");
    expect(pointers).toContain("/spec/approvals/one");
  });

  it("rejects an empty patch, a patch that changes kind-less nothing, and unknown patch fields", () => {
    const withStages = (stages: unknown[]) => ({ ...overlay, spec: { stages } });
    expect(validate("WorkflowTemplate", withStages([{ id: "implement" }])).ok).toBe(false);
    expect(validate("WorkflowTemplate", withStages([{ id: "implement", gates: {} }])).ok).toBe(
      false,
    );
    expect(
      validate("WorkflowTemplate", withStages([{ id: "implement", gate: ["visual"] }])).ok,
    ).toBe(false);
    expect(validate("WorkflowTemplate", withStages([{ gates: { add: ["visual"] } }])).ok).toBe(
      false,
    );
  });
});

describe("documentKind", () => {
  it("reads the kind of a config document", () => {
    expect(documentKind(gate)).toBe("Gate");
    expect(documentKind({ kind: "WorkflowTemplate" })).toBe("WorkflowTemplate");
    expect(documentKind({ kind: "Deployment" })).toBeUndefined();
    expect(documentKind({ kind: 7 })).toBeUndefined();
    expect(documentKind(null)).toBeUndefined();
    expect(documentKind("Gate")).toBeUndefined();
  });
});

it("validates optional whole-run token limits", () => {
  const ref = "common.schema.json#/$defs/Limits";
  for (const limit of [{}, { max_tokens: 0 }, { max_tokens: 42 }])
    expect(validateRef(ref, limit).ok).toBe(true);
  for (const value of [-1, 1.5, "1"])
    expect(validateRef(ref, { max_tokens: value }).ok).toBe(false);
});

it("allows static list patches only in approval overrides", () => {
  const patch = { approvers: { static: { add: ["user:alice"], remove: ["user:bob"] } } };
  const ref = "approval-policy.schema.json#/$defs/";
  expect(validateRef(`${ref}ApprovalPolicyPatch`, patch).ok).toBe(true);
  expect(validateRef(`${ref}Approvers`, patch.approvers).ok).toBe(false);
  expect(validateRef(`${ref}ApprovalPolicyPatch`, { approvers: { static: { add: [] } } }).ok).toBe(
    false,
  );
});

it("bounds paths on anchored review comments", () => {
  const ref = "events.schema.json#/$defs/ApprovalDecidedPayload/properties/comments/items";
  for (const [length, ok] of [
    [0, false],
    [1, true],
    [512, true],
    [513, false],
  ] as const)
    expect(validateRef(ref, { text: "Revise", path: "a".repeat(length) }).ok).toBe(ok);
});
