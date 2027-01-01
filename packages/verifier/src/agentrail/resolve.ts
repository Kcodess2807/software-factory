import { type CustomerApi, SimulationError } from "./client.ts";
import * as schema from "./schemas.ts";

async function readyWorkflow(api: CustomerApi, id: string) {
  for (;;) {
    const row = await api.request(`workflows/${id}`, schema.workflow);
    if (row.id !== id || row.paused)
      throw new SimulationError(
        "Agentrail workflow is paused or does not match the requested workflow.",
      );
    if (row.ready) return row;
    await api.wait();
  }
}

async function linkedScenario(
  api: CustomerApi,
  plan: schema.SimulationPlan,
  product: string | undefined,
) {
  if ("scenario_id" in plan) {
    const row = await api.request(`scenarios/${plan.scenario_id}`, schema.scenario);
    if (row.id !== plan.scenario_id || !row.workflowId || row.paused)
      throw new SimulationError("Select an active Agentrail scenario linked to a workflow.");
    await readyWorkflow(api, row.workflowId);
    // Keep the stored prompt, rubric and persona inside this lookup.
    return { id: row.id, workflowId: row.workflowId, agentModelIds: row.agentModelIds };
  }
  let workflowId: string;
  if ("workflow_id" in plan) {
    workflowId = plan.workflow_id;
    await readyWorkflow(api, workflowId);
  } else {
    const productKey = plan.product_key ?? product;
    if (!productKey)
      throw new SimulationError("Set up a product in Agentrail Brand Vault or choose product_key.");
    // Agentrail resolves an existing job on this product and surface, or creates it.
    const added = await api.request("workflows", schema.added, {
      job: plan.job.trim(),
      productKey,
      surfaces: [plan.surface],
      ...(plan.outcome && { outcome: plan.outcome.trim() }),
    });
    const row = added.items.find(
      ({ workflow: w }) => w.productKey === productKey && w.surface === plan.surface,
    )?.workflow;
    if (!row || row.paused)
      throw new SimulationError(
        "Agentrail did not return an active workflow for this product and surface.",
      );
    const current = row.ready ? row : await readyWorkflow(api, row.id);
    if (plan.outcome && current.goal?.outcome !== plan.outcome.trim())
      throw new SimulationError(
        "The existing Agentrail workflow has a different expected outcome. Review it before running.",
      );
    workflowId = current.id;
  }
  const ask = ("job" in plan ? (plan.ask ?? plan.job) : plan.ask).trim();
  const judgeInstructions = plan.judge_instructions?.trim() ?? null;
  const matches = (row: schema.Scenario) =>
    row.workflowId === workflowId &&
    row.kind === "named" &&
    row.browser &&
    row.ask === ask &&
    row.judgeInstructions === judgeInstructions &&
    row.persona === null;
  const query = new URLSearchParams({ workflowId, limit: "100" });
  let paused = false;
  for (;;) {
    const page = await api.request(`scenarios?${query}`, schema.scenarios);
    for (const row of page.items) {
      if (!matches(row)) continue;
      if (!row.paused) return row;
      paused = true;
    }
    if (!page.nextCursor) break;
    query.set("cursor", page.nextCursor);
  }
  if (paused) throw new SimulationError("The matching Agentrail scenario is paused.");
  const row = await api.request("scenarios", schema.scenario, {
    workflowId,
    kind: "named",
    ask,
    judgeInstructions,
  });
  if (!matches(row) || row.paused)
    throw new SimulationError("Agentrail returned a different scenario.");
  return row;
}

export async function resolveSimulation(api: CustomerApi, plan: schema.SimulationPlan) {
  const workspace = await api.request("workspace", schema.workspace);
  if (workspace.quota.limit !== null && workspace.quota.used >= workspace.quota.limit)
    throw new SimulationError("The Agentrail workspace has exhausted its execution allowance.");
  const offered = workspace.agentModels.map((m) => m.id);
  if (!offered.length || (plan.agent_model_id && !offered.includes(plan.agent_model_id)))
    throw new SimulationError("The selected Agentrail model is unavailable.");
  const scenario = await linkedScenario(
    api,
    plan,
    workspace.products.find((p) => p.isDefault)?.key,
  );
  let model = plan.agent_model_id ?? scenario.agentModelIds.find((id) => offered.includes(id));
  if (!model && scenario.agentModelIds.length === 0) {
    if (offered.length === 1) model = offered[0];
    else {
      const catalog = await api.request("models", schema.models);
      model = catalog.harnesses
        .flatMap((h) => h.models)
        .find((m) => m.isDefault && offered.includes(m.id))?.id;
    }
  }
  if (!model || !scenario.workflowId)
    throw new SimulationError("Choose an available Agentrail model with agent_model_id.");
  return { scenarioId: scenario.id, workflowId: scenario.workflowId, agentModelId: model };
}
