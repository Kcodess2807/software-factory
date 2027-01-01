import type { EvalScorecardView } from "@agentrail/contracts";
import {
  type CacheAwareEvaluator,
  digestOfSync,
  type GateContext,
  type GateOutcome,
} from "@agentrail/gates";
import { EVAL_SCORECARD_LABEL, HOLDOUT_REPORT_PREFIX } from "@agentrail/gates/evidence-summary";
import {
  type AgentrailAccess,
  type CustomerApi,
  customerApi,
  pollingBudgetMs,
  SimulationError,
} from "./client.ts";
import { readLaunch, saveLaunch } from "./launch-record.ts";
import { type Candidate, previewOrigin, resolvePreview } from "./preview.ts";
import { resolveSimulation } from "./resolve.ts";
import * as schema from "./schemas.ts";
import { scorecardFor, summarize } from "./verdict.ts";

export type { AgentrailAccess } from "./client.ts";
export { SIMULATION_KIND, simulationPlan } from "./schemas.ts";

type Target = Awaited<ReturnType<typeof resolveSimulation>>;
async function launch(
  api: CustomerApi,
  target: Target,
  key: string,
  plan: schema.SimulationPlan,
  preview?: Candidate,
) {
  const { scenarioId, agentModelId } = target;
  const batch = await api.request(
    "executions",
    schema.launch,
    {
      scenarioIds: [scenarioId],
      agentModelIds: [agentModelId],
      ...(plan.baseline_ref && { baselineRef: plan.baseline_ref }),
      ...(plan.holdout && { holdout: true }),
      ...(preview && {
        target: "candidate",
        previewUrl: preview.url,
        headSha: preview.headSha,
        previewHeaders: { Authorization: `Bearer ${preview.token}` },
      }),
    },
    key,
  );
  const row = batch.executions[0];
  if (
    batch.skipped.length ||
    batch.executions.length !== 1 ||
    !row ||
    row.scenarioId !== scenarioId ||
    row.agentModelId !== agentModelId
  )
    throw new SimulationError("Agentrail did not launch the selected scenario and model.");
  return row.id;
}

type Run = schema.LaunchRecord & {
  pendingId?: string;
  attempt?: number | null;
  costUsd?: number;
  billed?: number;
};
async function observe(
  api: CustomerApi,
  run: Run,
  id: string,
  plan: schema.SimulationPlan,
  preview?: Candidate,
): Promise<{ outcome: GateOutcome; card?: EvalScorecardView }> {
  const { target } = run;
  for (;;) {
    const row = await api.request(`executions/${id}`, schema.execution);
    if (
      row.id !== id ||
      row.scenarioId !== target.scenarioId ||
      row.workflowId !== target.workflowId
    )
      throw new SimulationError(
        "Agentrail execution did not match the requested workflow and scenario.",
      );
    const cost = Number(row.usage.costUsd);
    if (row.usage.costUsd && Number.isFinite(cost) && cost >= 0) run.costUsd = cost;
    run.attempt = row.currentAttempt;
    if (row.status === "waiting" || row.status === "running") {
      await api.wait();
      continue;
    }
    const attempt = row.currentAttempt;
    if (row.status !== "finished" || !attempt) {
      const outcome: GateOutcome =
        row.status === "couldnt_start" || row.status === "failed"
          ? { result: "error", summary: "The simulation could not run to completion." }
          : { result: "inconclusive", summary: "The simulation ended without a finished attempt." };
      return { outcome };
    }
    // A server that ignored the candidate override must never satisfy a mandatory gate.
    if (
      preview &&
      (row.target !== "candidate" ||
        row.headSha !== preview.headSha ||
        previewOrigin(row.previewUrl)?.origin !== preview.url)
    )
      throw new SimulationError("Agentrail did not confirm the candidate preview and Git head.");
    for (;;) {
      const v: schema.Verdict = await api.request(
        `executions/${id}/result?attempt=${attempt}`,
        schema.verdict,
      );
      if (v.attempt !== attempt)
        throw new SimulationError("Agentrail returned a verdict for another attempt.");
      if (
        (v.state === "judging" || v.state === "not_judged") &&
        (v.judgingStatus === null || v.judgingStatus === "queued" || v.judgingStatus === "judging")
      ) {
        await api.wait();
        continue;
      }
      preview?.check();
      let outcome = summarize(v, plan.allow_alternate_route === true);
      if (plan.holdout) outcome = { result: outcome.result, summary: outcome.summary };
      if (outcome.result !== "pass" && outcome.result !== "fail") return { outcome };
      const card = scorecardFor(v.scorecard, plan, preview?.headSha, executionUrl(id, attempt));
      if (card && plan.min_score !== undefined && card.score < plan.min_score)
        outcome = {
          result: "fail",
          summary: "The evaluation score is below the required minimum.",
        };
      return { outcome, ...(card && { card }) };
    }
  }
}

async function report(
  ctx: GateContext,
  run: Run,
  outcome: GateOutcome,
  plan: schema.SimulationPlan,
  card?: EvalScorecardView,
): Promise<GateOutcome> {
  const { attempt, costUsd } = run;
  const id = run.id ?? run.pendingId;
  // Gate engine sums the two automatic attempts. Keep total spend in the metrics
  // and only bill any increment since the first observation.
  const delta = costUsd === undefined ? undefined : Math.max(0, costUsd - (run.billed ?? 0));
  const result: GateOutcome = {
    ...outcome,
    metrics: {
      ...(attempt && { attempt }),
      ...(costUsd !== undefined && { cost_usd: costUsd }),
      ...(card && { score: card.score }),
      ...(card && card.baseline !== null && { baseline: card.baseline }),
      ...(card && card.delta !== null && { delta: card.delta }),
      launch_unconfirmed: run.id ? 0 : 1,
    },
    ...(delta !== undefined && { costUsd: delta }),
  };
  if (costUsd !== undefined) run.billed = Math.max(run.billed ?? 0, costUsd);
  if (ctx.signal.aborted) return result;
  const url = id && !plan.holdout ? executionUrl(id, attempt ?? null) : undefined;
  const detail = [
    id && `Execution ${id}`,
    attempt && `Attempt ${attempt}`,
    costUsd !== undefined && `Cost $${costUsd}`,
  ]
    .filter(Boolean)
    .join("\n");
  if (detail && !plan.holdout) result.detail = detail;
  try {
    const evidence = await ctx.evidence.put({
      kind: "report",
      mediaType: "application/json",
      label: url ?? (id && plan.holdout ? HOLDOUT_REPORT_PREFIX + id : "Agentrail launch"),
      content: JSON.stringify({
        target: plan.target,
        holdout: plan.holdout === true,
        artifactHash: ctx.change.artifactHash,
        passId: run.passId,
        launchKey: run.target.previewLaunchKey ?? run.key,
        scenarioId: run.target.scenarioId,
        workflowId: run.target.workflowId,
        agentModelId: run.target.agentModelId,
        executionId: id,
        attempt,
        ...outcome,
        costUsd,
      }),
    });
    result.evidence = [{ ...evidence, ...(url && { url, label: url }) }];
    if (card)
      result.evidence.push(
        await ctx.evidence.put({
          kind: "report",
          mediaType: "application/json",
          label: EVAL_SCORECARD_LABEL,
          content: JSON.stringify(card),
        }),
      );
    return result;
  } catch {
    return {
      ...result,
      ...(card && { result: "error" as const }),
      summary: `${result.summary} Factory could not store the Agentrail report.`,
    };
  }
}

export type AgentrailRecovery = {
  origin?: string;
  executionId?: string;
  /** A hard timeout can hide a launch, or happen before one was even prepared. */
  timedOut: string[];
};

function launchKey(ctx: GateContext, passId: string) {
  return digestOfSync({
    passId,
    artifact: ctx.change.artifactHash,
    gate: ctx.gate.name,
    definition: ctx.gate.definitionDigest,
  }).replace(/^sha256:/, "");
}

/** Instantiate once per Factory pass. An engine retry resumes the same paid execution. */
export function createAgentrailEvaluator(
  access: AgentrailAccess,
  passId: string,
  resume?: ReadonlyMap<string, AgentrailRecovery>,
  binding?: { runId: string; headSha: string },
): CacheAwareEvaluator {
  const runs = new Map<string, Run>();
  return {
    kinds: [schema.SIMULATION_KIND],
    tier: "external",
    cache: "never",
    async evaluate(ctx) {
      const spec = ctx.gate.spec;
      const parsed = schema.simulationPlan(
        "with" in spec ? spec.with : undefined,
        spec.enforcement,
      );
      if (!parsed.ok) return { result: "error", summary: parsed.error };
      if (!access.apiKey?.trim())
        return {
          result: "error",
          summary: "Set AGENTRAIL_API_KEY on the Factory coordinator to run simulations.",
        };
      const recovery = resume?.get(ctx.gate.name);
      const launchPass = recovery?.origin ?? passId;
      const key = launchKey(ctx, launchPass);
      const deadline = AbortSignal.timeout(pollingBudgetMs(ctx.gate.timeoutMs));
      const signal = AbortSignal.any([ctx.signal, deadline]);
      const plan = parsed.plan;
      let card: EvalScorecardView | undefined;
      let run = runs.get(key);
      let outcome: GateOutcome;
      try {
        // Verify-only pass IDs encode the run (verify/state.ts passIdFor). Workflow
        // stages supply it directly. The head always comes from the engine's Change.
        const runId = binding?.runId ?? /^(r_[a-f0-9]{32})\.p\d+\./.exec(passId)?.[1];
        const headSha = ctx.change.head.sha;
        if (plan.target === "candidate" && binding && binding.headSha !== headSha)
          throw new SimulationError("Candidate Git head changed before evaluation.");
        const preview =
          plan.target === "candidate"
            ? await resolvePreview(access, runId, headSha, plan.preview_port, signal)
            : undefined;
        const previewDigest =
          preview &&
          digestOfSync({
            runId,
            headSha,
            port: preview.port,
            url: preview.url,
            // Recovery may only replay the original request, including its grant.
            token: preview.token,
          });
        const api = customerApi(access, signal, preview?.check);
        if (preview && run && !run.id && !run.pendingId && access.launchDir) {
          // A peer may have rotated or confirmed the launch since our last attempt.
          run = (await readLaunch(access.launchDir, run.key)) ?? run;
        }
        if (!run && access.launchDir) {
          run = await readLaunch(access.launchDir, key);
          for (const prior of recovery?.timedOut ?? []) {
            if (run) break;
            run = await readLaunch(access.launchDir, launchKey(ctx, prior));
          }
        }
        if (recovery?.executionId && !run?.id) {
          if (!run)
            throw new SimulationError(
              "Cannot resume the linked execution without its saved Agentrail request.",
            );
          run.pendingId = recovery.executionId;
        }
        if (!run) {
          const target = {
            ...(await resolveSimulation(api, plan)),
            ...(previewDigest && { previewDigest }),
          };
          const intent = { key, passId: launchPass, target, id: null };
          run = access.launchDir ? await saveLaunch(access.launchDir, intent) : intent;
        }
        if (run.target.previewDigest !== previewDigest) {
          // An ID in memory or in the pass log also confirms a paid execution,
          // even if persisting the ID failed. Never move that execution to another head.
          if (run.pendingId) run.id ??= run.pendingId;
          if (!previewDigest || run.id)
            throw new SimulationError("Saved Agentrail launch belongs to a different preview.");
          const previewLaunchKey = digestOfSync({
            previous: run.target.previewLaunchKey ?? run.key,
            previewDigest,
          }).replace(/^sha256:/, "");
          const replacement: schema.LaunchRecord = {
            key: run.key,
            passId: run.passId,
            target: { ...run.target, previewDigest, previewLaunchKey },
            id: null,
          };
          // A failed write must not report the retired grant as an unconfirmed launch.
          const previous = run.target;
          run = undefined;
          run = access.launchDir
            ? await saveLaunch(access.launchDir, replacement, previous, signal)
            : replacement;
        }
        runs.set(key, run);
        if (!run.id) {
          // Retry a failed ID write from memory without issuing another paid request.
          run.pendingId ??= await launch(
            api,
            run.target,
            run.target.previewLaunchKey ?? run.key,
            plan,
            preview,
          );
          if (access.launchDir) {
            const { key, passId, target, pendingId } = run;
            await saveLaunch(
              access.launchDir,
              { key, passId, target, id: pendingId },
              target,
              ctx.signal,
            );
          }
          run.id = run.pendingId;
          delete run.pendingId;
        }
        const verdict = await observe(api, run, run.id, plan, preview);
        card = verdict.card;
        const label = preview ? "candidate" : "deployed product";
        outcome = {
          ...verdict.outcome,
          summary: `Agentrail · ${label} · ${verdict.outcome.summary}`,
        };
      } catch (error) {
        const summary = deadline.aborted
          ? "Agentrail did not finish before the gate deadline."
          : error instanceof SimulationError
            ? error.message
            : "Unable to retrieve the Agentrail simulation. Check connectivity.";
        outcome = { result: deadline.aborted ? "inconclusive" : "error", summary };
      }
      return run ? report(ctx, run, outcome, plan, card) : outcome;
    },
  };
}

function executionUrl(id: string, attempt: number | null) {
  return `https://app.agentrail.co/executions/${id}${attempt ? `?attempt=${attempt}` : ""}`;
}
