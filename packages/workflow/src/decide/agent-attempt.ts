import type { AgentStage, Stage, StageInstance } from "@agentrail/contracts";
import type { CompiledWorkflow } from "../compile.ts";
import type { MissingConnection } from "../contract.ts";
import { branchAgent } from "../fanout.ts";
import { allowedModels, harnessRefusal, modelRefusal, restrictsModels } from "../floors.ts";
import {
  CHECKING_CONNECTIONS,
  type ConnectionNeed,
  connectionName,
  missingOf,
  needsOf,
  PREFLIGHT_MAX_RETRY_MS,
  PREFLIGHT_RECHECK_MS,
  PREFLIGHT_RETRY_MS,
  preflightTimerId,
} from "../preflight.ts";
import { type RunView, TERMINAL } from "../state.ts";
import { resolveAgent } from "./agent-profile.ts";
import { budgetOf, runLimits } from "./budget.ts";
import type { DomainDeps, RunCommand } from "./commands.ts";
import { type DecisionContext, emit, sameStage, stageDef } from "./context.ts";
import { beginBranches } from "./fanout-state.ts";
import { block, setTimer, status } from "./status.ts";

export function maxGateRetries(m: DecisionContext, stage: Stage | undefined): number {
  const own = stage && "limits" in stage ? stage.limits?.max_gate_retries : undefined;
  return own ?? runLimits(m).max_gate_retries ?? 2;
}

/**
 * Why the pinned team policy doesn't let an agent stage run as resolved (ADR-0019 §4): its
 * harness or model isn't allowed, or its profile can't be chosen. Undefined: it may start.
 */
export function stageDenied(m: DecisionContext, stage: AgentStage): string | undefined {
  const r = resolveAgent(m.s, m.config, m.deps, stage);
  if (r.routerError !== undefined) return r.routerError;
  if (r.profileError !== undefined) return r.profileError;
  const allow = m.config.policy?.allow;
  if (allow === undefined) return undefined;
  const label = `team policy v${m.config.teamPolicy?.version ?? 0}`;
  const harness = harnessRefusal(allow, r.harness, label);
  if (harness !== undefined) return `Stage ${stage.id}'s ${harness}.`;
  if (r.model !== undefined) {
    const model = modelRefusal(allow, r.model, label);
    return model === undefined ? undefined : `Stage ${stage.id}'s ${model}.`;
  }
  // No layer names a model: the stage runs its harness's default, as compile pinned it
  // (`RunConfig.harnessModels`), which the policy must allow too (P2-R1 H4).
  if (!restrictsModels(allow)) return undefined;
  const fallback = m.config.harnessModels?.[r.harness];
  if (fallback === undefined)
    return `Stage ${stage.id} names no model, and the default model of harness ${r.harness} isn't in its pinned config, so ${label}'s allowed models (${allowedModels(allow)}) can't be checked.`;
  const model = modelRefusal(allow, fallback, label);
  return model === undefined
    ? undefined
    : `Stage ${stage.id} names no model, so it runs harness ${r.harness}'s default: ${model}.`;
}

/**
 * The sandbox provider an attempt whose profile names MCP servers runs in (P2-R3d M6): MCP is
 * reached only through the Docker egress gateway, so the attempt's pool must offer it, and so must
 * the worker that runs it.
 */
export const MCP_PROVIDER = "docker";

/** Whether a pool can run an attempt with MCP: it offers the Docker provider (`MCP_PROVIDER`). */
export const poolRunsMcp = (pool: { providers: readonly { type: string }[] } | undefined) =>
  pool?.providers.some((p) => p.type === MCP_PROVIDER) === true;

/**
 * Why an agent stage's attempt can't run where it is routed (P2-R3d M6), or undefined: its profile
 * names MCP servers, and its pool offers no Docker provider, so no worker anywhere can run it
 * with MCP. The run blocks at once, naming the pool, rather than waiting for a worker that never
 * comes or failing on one that takes it.
 */
export function mcpOutOfPlace(
  m: DecisionContext,
  stage: AgentStage,
): { pool: string; detail: string } | undefined {
  const r = resolveAgent(m.s, m.config, m.deps, stage);
  const profile = r.profile === undefined ? undefined : m.config.profiles[r.profile];
  if ((profile?.mcp?.length ?? 0) === 0) return undefined;
  const pool = m.config.pools[r.pool];
  if (pool === undefined || poolRunsMcp(pool)) return undefined;
  const offers = pool.providers.map((p) => p.type).join(", ");
  return {
    pool: r.pool,
    detail:
      `${stage.id}'s task profile ${r.profile} names MCP servers, which run only in a Docker sandbox behind the egress gateway, and the pool ${r.pool} offers none (${offers}). Add a ${MCP_PROVIDER} provider to ${r.pool}, or route the stage to a pool that has one, then start the run again.`.slice(
        0,
        500,
      ),
  };
}

export function startAgent(
  m: DecisionContext,
  stage: AgentStage,
  attempt: number,
): "started" | "blocked" {
  const instance = { id: stage.id, attempt, ...(m.s.loop && { iteration: m.s.loop.iteration }) };
  const spent = budgetOf(m);
  if (spent.exceeded) {
    block(
      m,
      "budget_exceeded",
      `The run reached its ${spent.exceeded} budget before ${stage.id} could start.`,
      { stage: instance },
    );
    return "blocked";
  }
  const denied = stageDenied(m, stage);
  if (denied !== undefined) {
    block(m, "policy_denied", denied.slice(0, 500), { stage: instance });
    return "blocked";
  }
  const misplaced = mcpOutOfPlace(m, stage);
  if (misplaced) {
    block(m, "policy_denied", misplaced.detail, {
      stage: instance,
      blocked: { pool: misplaced.pool },
    });
    return "blocked";
  }
  // Phase 2: an attempt that needs connections is offered only once its check finds them all.
  if (connectionNeeds(m.s, m.config, m.deps, stage).length > 0) {
    requestCheck(m, stage, instance);
    return "started";
  }
  offerAttempt(m, instance);
  return "started";
}

/** The attempt is ready for a worker to claim. */
function offerAttempt(
  m: DecisionContext,
  instance: StageInstance,
  detail = "Waiting for a free agent slot.",
) {
  status(m, "queued", { reason: "waiting_for_agent_slot", detail, stage: instance });
}

/**
 * The connections an agent stage's attempt needs: its profile's MCP grants, each resolved through
 * the preflight's server table. Empty without a preflight, and for a profile that grants none.
 */
export function connectionNeeds(
  view: RunView,
  config: CompiledWorkflow,
  deps: DomainDeps,
  stage: AgentStage,
): ConnectionNeed[] {
  if (!deps.preflight) return [];
  const { profile } = resolveAgent(view, config, deps, stage);
  return needsOf(profile === undefined ? undefined : config.profiles[profile]?.mcp, deps.preflight);
}

/** Asks for the attempt's next connection check, `inMs` from now, replacing one still pending. */
function scheduleCheck(m: DecisionContext, instance: StageInstance, inMs: number) {
  const before = m.s.preflight;
  const same = before !== undefined && sameStage(before.stage, instance);
  if (before && m.s.timers[before.timer]?.open)
    emit(m, "timer.canceled", { timerId: before.timer, reason: "superseded" });
  const n = (same ? before.checks : 0) + 1;
  setTimer(m, preflightTimerId(m.s.runId, instance, n), "wait", m.now + inMs, { stage: instance });
}

export function requestCheck(m: DecisionContext, stage: AgentStage, instance: StageInstance) {
  status(m, "queued", {
    reason: CHECKING_CONNECTIONS,
    detail: `Checking the connections ${stage.id} needs.`,
    stage: instance,
  });
  scheduleCheck(m, instance, 0);
}

/**
 * The run's place in its connection check, when it is in one: checking, or blocked on it. A block
 * names its server (`blockedOn`), and whose grant it needs (`scope`: the team's when a block from
 * before Wave 3b names none).
 */
function preflightAt(
  m: DecisionContext,
): { stage: StageInstance; blockedOn?: string; scope?: "own" | "team" } | undefined {
  const cur = m.s.current;
  const p = m.s.preflight;
  if (!p || TERMINAL.has(m.s.status)) return undefined;
  if (cur.kind === "preflight" && sameStage(cur.stage, p.stage)) return { stage: p.stage };
  if (
    cur.kind === "blocked" &&
    cur.reason === "needs_connection" &&
    cur.stage !== undefined &&
    sameStage(cur.stage, p.stage)
  )
    return {
      stage: p.stage,
      blockedOn: cur.connection ?? "",
      scope: cur.connectionScope ?? "team",
    };
  return undefined;
}

/** One sentence for the person who can fix it: what is missing, and that the run goes on after. */
function missingDetail(stageId: string, name: string, first: MissingConnection, more: number) {
  const whose = first.subject === "" ? "" : ` for ${first.subject}`;
  const rest = more === 0 ? "" : ` (and ${more} more ${more === 1 ? "connection" : "connections"})`;
  const what =
    first.reason === "unknown_resource"
      ? `${stageId} needs the MCP server ${name}, which the broker doesn't have configured${rest}. The run continues once it is configured and connected.`
      : first.reason === "insufficient_scope"
        ? `${stageId} needs ${name} connected${whose} with ${(first.missingScopes ?? []).join(", ") || "more scopes"}${rest}. Reconnect it with ${(first.missingScopes?.length ?? 0) === 1 ? "that scope" : "those scopes"}, and the run continues.`
        : `${stageId} needs a connection to ${name}${whose}${rest}. Connect it, and the run continues.`;
  return what.slice(0, 500);
}

export function onPreflight(
  m: DecisionContext,
  cmd: Extract<RunCommand, { type: "preflight_result" }>,
) {
  const at = preflightAt(m);
  // Only the latest check counts: an older one answered a question nobody is asking any more.
  if (!at || m.s.preflight?.timer !== cmd.timerId) return;
  const r = cmd.result;
  if (r !== null && "skipped" in r) return;
  const def = stageDef(m, at.stage.id);
  // A fanout checks its branches' connections once, before it starts them (P2-37).
  const stage = def?.kind === "agent" ? def : def?.kind === "fanout" ? branchAgent(def) : undefined;
  if (stage === undefined) return;
  const rules = m.deps.preflight;
  // An answer that isn't a list of missing connections is no answer.
  const missing = r?.ok === true ? missingOf(r.missing) : undefined;
  if (missing === undefined) {
    // The check couldn't run. That says nothing about the connections, so the attempt doesn't
    // start and the run isn't blocked: the check is tried again. A blocked run keeps its pace.
    if (at.blockedOn !== undefined)
      return scheduleCheck(m, at.stage, rules?.recheckMs ?? PREFLIGHT_RECHECK_MS);
    const first = rules?.retryMs ?? PREFLIGHT_RETRY_MS;
    const waited = m.s.preflight?.delayMs ?? 0;
    const said = r?.ok === false ? r.error?.message : undefined;
    const error = typeof said === "string" && said !== "" ? said : "its answer couldn't be read";
    // Said once per run of failures; the retries after it are only timers.
    if (waited === 0)
      status(m, "queued", {
        reason: CHECKING_CONNECTIONS,
        detail:
          `The connection check for ${stage.id} couldn't run (${error}); it is tried again until it can.`.slice(
            0,
            500,
          ),
        stage: at.stage,
      });
    return scheduleCheck(
      m,
      at.stage,
      Math.min(Math.max(first, waited * 2), rules?.maxRetryMs ?? PREFLIGHT_MAX_RETRY_MS),
    );
  }
  const first = missing[0];
  if (first === undefined) {
    if (def?.kind === "fanout") return beginBranches(m, def, at.stage);
    return offerAttempt(
      m,
      at.stage,
      at.blockedOn === undefined
        ? "Waiting for a free agent slot."
        : `${at.blockedOn || "The connection"} is connected. Waiting for a free agent slot.`,
    );
  }
  const needs = connectionNeeds(m.s, m.config, m.deps, stage);
  const name =
    needs.find((n) => n.resource === first.resource)?.server ?? connectionName(first.resource);
  // Blocked once per missing server and grant. The block says whose grant the server needs (Wave
  // 3b): the first missing connection's scope, the team's when it names none. A recheck that finds
  // the same server under the same grant leaves the block, its owner and its deadline as they
  // are. One that finds it under the other grant (the requester's grant no longer eligible, say)
  // blocks again with that grant and the guidance for it, keeping the block's deadline, so the
  // Inbox and the run's summary never show the wrong Connect (P2-R3d M3).
  const scopeNow = first.scope ?? "team";
  if (at.blockedOn !== name || at.scope !== scopeNow) {
    const waiting = m.s.waitTimer === undefined ? undefined : m.s.timers[m.s.waitTimer];
    const kept =
      at.blockedOn === name && waiting?.open === true ? Date.parse(waiting.fireAt) : undefined;
    block(
      m,
      "needs_connection",
      missingDetail(stage.id, name, first, missing.length - 1),
      { stage: at.stage, blocked: { connection: name, connectionScope: scopeNow } },
      kept,
    );
  }
  scheduleCheck(m, at.stage, rules?.recheckMs ?? PREFLIGHT_RECHECK_MS);
}

/**
 * A connection changed: a waiting run checks again now. A check that is pending for later is
 * pulled in; one in flight may have looked before the change, so a new one replaces it (its
 * result is then the older one, and dropped). One already due sees the change by itself.
 */
export function recheckConnections(m: DecisionContext) {
  const at = preflightAt(m);
  const latest = m.s.preflight === undefined ? undefined : m.s.timers[m.s.preflight.timer];
  if (!at || !latest || (latest.open && Date.parse(latest.fireAt) <= m.now)) return;
  scheduleCheck(m, at.stage, 0);
}

export function retryAgent(
  m: DecisionContext,
  target: AgentStage,
  cause: "gate_failed" | "changes_requested" | "guidance" | "error",
  extra: {
    gate?: string;
    fingerprint?: string;
    feedback?: string;
    retriesUsed?: number;
    retriesMax?: number;
  } = {},
) {
  const attempt = (m.s.attempts[target.id] ?? 0) + 1;
  emit(m, "stage.retry_scheduled", {
    runId: m.s.runId,
    stage: { id: target.id, attempt },
    cause,
    ...(extra.gate === undefined ? {} : { gate: extra.gate }),
    ...(extra.fingerprint === undefined ? {} : { fingerprint: extra.fingerprint }),
    ...(extra.feedback === undefined ? {} : { feedback: extra.feedback }),
    retriesUsed: extra.retriesUsed ?? m.s.gateRetries[target.id]?.used ?? 0,
    retriesMax: extra.retriesMax ?? maxGateRetries(m, target),
  });
  startAgent(m, target, attempt);
}
