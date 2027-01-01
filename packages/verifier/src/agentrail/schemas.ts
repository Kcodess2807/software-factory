import Ajv from "ajv";

export const SIMULATION_KIND = "builtin.agentrail_simulation";
const ajv = new Ajv({ ownProperties: true });
const string = { type: "string" };
const bool = { type: "boolean" };
const nullable = (schema: object) => ({ anyOf: [schema, { type: "null" }] });
const array = (items: object) => ({ type: "array", items });
const id = {
  type: "string",
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
};
const text = (maxLength: number) => ({ type: "string", pattern: "\\S", maxLength });
const object = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
});

// One approved job and one model per gate. Only the coordinator chooses the API origin.
export type SimulationPlan = {
  target: "deployed" | "candidate";
  holdout?: boolean;
  preview_port?: number;
  baseline_ref?: string;
  min_score?: number;
  agent_model_id?: string;
  allow_alternate_route?: boolean;
} & (
  | { scenario_id: string }
  | { workflow_id: string; ask: string; judge_instructions?: string }
  | {
      job: string;
      surface: string;
      outcome?: string;
      product_key?: string;
      ask?: string;
      judge_instructions?: string;
    }
);

const common = {
  target: { enum: ["candidate", "deployed"] },
  agent_model_id: id,
  allow_alternate_route: bool,
  holdout: { const: false },
  preview_port: { type: "integer", minimum: 1024, maximum: 65535 },
  baseline_ref: { type: "string", pattern: "\\S" },
  min_score: { type: "number", minimum: 0, maximum: 100 },
};
const prompt = { ask: text(4000), judge_instructions: text(4000) };
const mode = (properties: object, ...required: string[]) => ({
  type: "object",
  properties: { ...common, ...properties },
  additionalProperties: false,
  required: ["target", ...required],
});
const checkPlan = ajv.compile<SimulationPlan>({
  oneOf: [
    mode({ scenario_id: id, holdout: bool }, "scenario_id"),
    mode({ workflow_id: id, ...prompt }, "workflow_id", "ask"),
    mode(
      {
        job: text(500),
        outcome: text(1000),
        product_key: text(500),
        ...prompt,
        surface: {
          enum: [
            "website",
            "docs",
            "api",
            "api_via_sdk",
            "sdk",
            "cli",
            "mcp_server",
            "web_app",
            "sign_up",
            "platform_app",
            "agent_skill",
            "extension",
            "other",
          ],
        },
      },
      "job",
      "surface",
    ),
  ],
});
export function simulationPlan(input: unknown, enforcement: unknown = "advisory") {
  if (!checkPlan(input))
    return {
      ok: false as const,
      field: "with",
      error:
        "Agentrail needs target: deployed or candidate and either scenario_id, workflow_id with ask, or job with surface. Holdouts require scenario_id alone. Check UUIDs, field names and lengths.",
    };
  if (enforcement !== "advisory" && enforcement !== "shadow") {
    if (input.target === "deployed")
      return {
        ok: false as const,
        field: "enforcement",
        error:
          "A deployed Agentrail simulation requires advisory or shadow enforcement. Use a candidate check for mandatory verification.",
      };
    if (enforcement !== "soft_mandatory" && enforcement !== "hard_mandatory")
      return { ok: false as const, field: "enforcement", error: "Invalid Agentrail enforcement." };
  }
  return { ok: true as const, plan: input };
}

// Validate just the fields consumed from the Customer API. Allow additive response fields.
const count = { type: "integer", minimum: 0 };
export const models = ajv.compile<{
  harnesses: { models: { id: string; isDefault: boolean }[] }[];
}>(object({ harnesses: array(object({ models: array(object({ id, isDefault: bool })) })) }));
export const workspace = ajv.compile<{
  quota: { used: number; limit: number | null };
  products: { key: string; isDefault: boolean }[];
  agentModels: { id: string }[];
}>(
  object({
    quota: object({ used: count, limit: nullable(count) }),
    products: array(object({ key: string, isDefault: bool })),
    agentModels: array(object({ id })),
  }),
);
const workflowShape = object({
  id,
  productKey: string,
  surface: nullable(string),
  ready: bool,
  paused: bool,
  goal: nullable(object({ job: string, outcome: string })),
});
type Workflow = {
  id: string;
  productKey: string;
  surface: string | null;
  ready: boolean;
  paused: boolean;
  goal: { job: string; outcome: string } | null;
};
export const workflow = ajv.compile<Workflow>(workflowShape);
export const added = ajv.compile<{ items: { workflow: Workflow; created: boolean }[] }>(
  object({ items: array(object({ workflow: workflowShape, created: bool })) }),
);
const scenarioShape = object({
  id,
  workflowId: nullable(id),
  ask: string,
  judgeInstructions: nullable(string),
  persona: nullable(string),
  paused: bool,
  kind: string,
  browser: bool,
  agentModelIds: array(id),
});
export type Scenario = {
  id: string;
  workflowId: string | null;
  ask: string;
  judgeInstructions: string | null;
  persona: string | null;
  paused: boolean;
  kind: string;
  browser: boolean;
  agentModelIds: string[];
};
export const scenario = ajv.compile<Scenario>(scenarioShape);
export const scenarios = ajv.compile<{ items: Scenario[]; nextCursor: string | null }>(
  object({ items: array(scenarioShape), nextCursor: nullable(string) }),
);
export type LaunchRecord = {
  key: string;
  passId: string;
  target: {
    workflowId: string;
    scenarioId: string;
    agentModelId: string;
    previewDigest?: string;
    /** Only a rotated grant has a POST key distinct from the pass's stable lookup key. */
    previewLaunchKey?: string;
  };
  id: string | null;
};
export const launchRecord = ajv.compile<LaunchRecord>(
  object({
    key: string,
    passId: string,
    target: {
      ...object({ workflowId: id, scenarioId: id, agentModelId: id }),
      properties: {
        workflowId: id,
        scenarioId: id,
        agentModelId: id,
        previewDigest: string,
        previewLaunchKey: { type: "string", pattern: "^[a-f0-9]{64}$" },
      },
      additionalProperties: false,
    },
    id: nullable(id),
  }),
);
export const launch = ajv.compile<{
  executions: { id: string; scenarioId: string; agentModelId: string }[];
  skipped: unknown[];
}>(
  object({
    executions: array(object({ id, scenarioId: id, agentModelId: id })),
    skipped: array({}),
  }),
);
export const execution = ajv.compile<{
  id: string;
  status: string;
  target?: unknown;
  headSha?: unknown;
  previewUrl?: unknown;
  scenarioId: string | null;
  workflowId: string | null;
  currentAttempt: number | null;
  usage: { costUsd: string | null };
}>(
  object({
    id,
    status: string,
    scenarioId: nullable(id),
    workflowId: nullable(id),
    currentAttempt: nullable({ type: "integer", minimum: 1 }),
    usage: object({ costUsd: nullable(string) }),
  }),
);
export type Verdict = {
  scorecard?: unknown;
  attempt: number | null;
  state: string;
  judgingStatus: string | null;
  runValidity: string | null;
  askType: string | null;
  recordObservability: string | null;
  recordComplete: boolean | null;
  conclusion: { kind: string; tone: string } | null;
  sections: {
    kind: string;
    state: string;
    items: { faultClass?: string | null; value: string }[];
  }[];
};
export const verdict = ajv.compile<Verdict>(
  object({
    attempt: nullable({ type: "integer", minimum: 1 }),
    state: string,
    judgingStatus: nullable(string),
    runValidity: nullable(string),
    askType: nullable(string),
    recordObservability: nullable(string),
    recordComplete: nullable(bool),
    conclusion: nullable(object({ kind: string, tone: string })),
    sections: array(
      object({
        kind: string,
        state: string,
        items: array({
          type: "object",
          properties: { faultClass: nullable(string), value: string },
          required: ["value"],
        }),
      }),
    ),
  }),
);
