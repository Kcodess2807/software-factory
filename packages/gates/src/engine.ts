/**
 * The gate engine: one pass of gates over one artifact version (§5.5).
 *
 * It orders the gates by tier, runs each tier in parallel, stops after the first tier in which
 * a mandatory gate did not pass, applies enforcement, reuses cached results, and emits the
 * gate.* events. It knows nothing about Docker, GitHub or models: those live in the evaluators
 * and the VerifierProvider it is handed.
 */
import type {
  EvidenceRef,
  GatePassCompletedPayload,
  GatePassStartedPayload,
  GateResultRecordedPayload,
} from "@agentrail/contracts";
import {
  type CachedGateResult,
  cacheInputsOf,
  cachePolicyOf,
  changeInputsDigest,
  environmentDigestOf,
  type GateCacheKey,
} from "./cache.ts";
import type {
  GateContext,
  GateEvaluator,
  GateOutcome,
  GateTier,
  ResolvedGate,
  VerifierPass,
  VerifierWorkspace,
} from "./contract.ts";
import { formatDuration, MAX_TIMER_MS } from "./duration.ts";
import {
  autoApprovalOf,
  decideOutcome,
  effectOf,
  gateSummaryOf,
  rowOf,
  timedOutFailure,
} from "./enforce.ts";
import { fallbackFingerprint, passFingerprint } from "./fingerprint.ts";
import { toSha256Ref } from "./hash.ts";
import { DEFAULT_LIMITS, engineError, normalizeOutcome } from "./normalize.ts";
import { errorMessage } from "./text.ts";
import type {
  GateEventDraft,
  GateNotRun,
  GatePassDeps,
  GatePassError,
  GatePassInput,
  GatePassResult,
  GatePassSummary,
  GateRunDone,
  GateRunResult,
  GateWaiver,
  InconclusiveResolution,
} from "./types.ts";

/** Cheapest first (§5.5 "Order inside one pass"). */
export const GATE_TIERS: readonly GateTier[] = ["static", "execution", "external", "judge"];

const GIT_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const ENFORCEMENTS: ReadonlySet<string> = new Set([
  "shadow",
  "advisory",
  "soft_mandatory",
  "hard_mandatory",
]);
const DEFAULT_VERIFIER_START_TIMEOUT_MS = 10 * 60_000;

const ABORTED = Symbol("aborted");
type Aborted = typeof ABORTED;

type PlannedGate = {
  gate: ResolvedGate;
  index: number;
  evaluator: GateEvaluator | undefined;
  tier: GateTier;
  definitionDigest: string;
};

type Attempt = {
  outcome: GateOutcome;
  /** Only an `error` that might not happen again is run a second time. */
  retryable: boolean;
  timedOut: boolean;
  durationMs: number;
};

type WorkspaceReady<W> = { ok: true; workspace: W } | { ok: false; message: string };

type WorkspaceSlot<W extends VerifierWorkspace = VerifierWorkspace> = {
  /** 1 for the first start, 2 for the one retry. */
  generation: 1 | 2;
  ready: Promise<WorkspaceReady<W>>;
  workspace?: W;
  failed: boolean;
  /** The provider has not answered yet. */
  pending: boolean;
  /** The pass ended (or gave up waiting) before the sandbox arrived. Dispose it on arrival. */
  abandoned: boolean;
  disposed: boolean;
  /** Stops the start timer. */
  stopWaiting: () => void;
};

function defaultSetTimer(callback: () => void, ms: number): () => void {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
}

function byKind(evaluators: readonly GateEvaluator[]): Map<string, GateEvaluator> {
  const registry = new Map<string, GateEvaluator>();
  for (const evaluator of evaluators) {
    for (const kind of evaluator.kinds) {
      if (registry.has(kind)) {
        throw new TypeError(`two evaluators are registered for gate kind ${JSON.stringify(kind)}`);
      }
      registry.set(kind, evaluator);
    }
  }
  return registry;
}

/** Checks the input and pairs each gate with its evaluator. Throws on a programming error. */
function plan(input: GatePassInput, deps: GatePassDeps) {
  const artifactHash = toSha256Ref(input.change.artifactHash);
  if (artifactHash === undefined) {
    throw new RangeError("change.artifactHash is not a sha256 (64 hex digits, or sha256:<hex>)");
  }
  if (input.gates.length === 0) {
    // An empty pass would be "satisfied" with nothing verified. The caller decides what a
    // change with no gates means.
    throw new RangeError("a gate pass needs at least one gate");
  }
  const registry = byKind(deps.evaluators);
  const names = new Set<string>();
  const gates: PlannedGate[] = input.gates.map((resolved, index) => {
    const gate = input.fresh ? { ...resolved, fresh: true as const } : resolved;
    if (names.has(gate.name)) {
      throw new RangeError(`gate ${JSON.stringify(gate.name)} is listed twice`);
    }
    names.add(gate.name);
    const definitionDigest = toSha256Ref(gate.definitionDigest);
    if (definitionDigest === undefined) {
      throw new RangeError(`gate ${JSON.stringify(gate.name)}: definitionDigest is not a sha256`);
    }
    if (!ENFORCEMENTS.has(gate.spec.enforcement)) {
      throw new RangeError(
        `gate ${JSON.stringify(gate.name)}: unknown enforcement ${JSON.stringify(gate.spec.enforcement)}`,
      );
    }
    if (!Number.isFinite(gate.timeoutMs) || gate.timeoutMs <= 0) {
      throw new RangeError(`gate ${JSON.stringify(gate.name)}: timeoutMs must be positive`);
    }
    const evaluator = registry.get(gate.spec.kind);
    // A gate with no evaluator fails closed straight away, in the cheapest tier.
    return { gate, index, evaluator, tier: evaluator?.tier ?? "static", definitionDigest };
  });
  return { artifactHash, gates };
}

/** A person's decisions that apply to this artifact, by gate name. */
function decisionsFor(
  input: GatePassInput,
  artifactHash: string,
  gates: readonly PlannedGate[],
  warnings: string[],
) {
  const enforcementOf = new Map(gates.map((g) => [g.gate.name, g.gate.spec.enforcement]));
  const waivers = new Map<string, GateWaiver>();
  for (const waiver of input.waivers ?? []) {
    if (toSha256Ref(waiver.artifactHash) !== artifactHash) continue;
    const enforcement = enforcementOf.get(waiver.gate);
    if (enforcement === undefined) continue;
    if (enforcement !== "soft_mandatory") {
      warnings.push(
        `The waiver for ${waiver.gate} was ignored: only a soft_mandatory gate can be waived, and it is ${enforcement}.`,
      );
      continue;
    }
    if (waiver.reason.trim() === "") {
      warnings.push(`The waiver for ${waiver.gate} was ignored: it has no written reason.`);
      continue;
    }
    waivers.set(waiver.gate, waiver);
  }
  const resolutions = new Map<string, InconclusiveResolution>();
  for (const resolution of input.resolutions ?? []) {
    if (toSha256Ref(resolution.artifactHash) !== artifactHash) continue;
    if (enforcementOf.has(resolution.gate)) resolutions.set(resolution.gate, resolution);
  }
  return { waivers, resolutions };
}

function evidenceRef(link: NonNullable<GateOutcome["evidence"]>[number]): EvidenceRef {
  return {
    hash: link.hash,
    kind: link.kind,
    ...(link.label !== undefined ? { label: link.label } : {}),
    ...(link.mediaType !== undefined ? { mediaType: link.mediaType } : {}),
  };
}

/**
 * Runs one pass of gates over one artifact version.
 *
 * Returns the summary, or an error value when the pass was aborted or an event could not be
 * emitted. Throws only for a programming error in the input: no gates, a gate listed twice, a
 * malformed hash, or two evaluators for one kind.
 */
export async function runGatePass(
  input: GatePassInput,
  deps: GatePassDeps,
): Promise<GatePassResult> {
  const { artifactHash, gates } = plan(input, deps);
  const { change } = input;
  const { clock } = deps;
  const setTimer = clock.setTimer ?? defaultSetTimer;
  const limits = { ...DEFAULT_LIMITS, ...deps.limits };
  const warnings: string[] = [];
  const decisions = decisionsFor(input, artifactHash, gates, warnings);
  const baseSha = GIT_SHA.test(change.base.sha) ? change.base.sha : undefined;
  const inputsDigest = changeInputsDigest(change);
  const startedMs = clock.now();
  const timestamp = () => new Date(clock.now()).toISOString();

  // ---- Cancellation ---------------------------------------------------------------------------
  // `pass` is aborted when the caller cancels or an event can't be emitted. Every gate's own
  // signal follows it.
  const pass = new AbortController();
  let failure: GatePassError | undefined;
  const whenAborted = new Promise<Aborted>((resolve) => {
    pass.signal.addEventListener("abort", () => resolve(ABORTED), { once: true });
  });
  const stopPass = (error: GatePassError, reason: unknown) => {
    failure ??= error;
    if (!pass.signal.aborted) pass.abort(reason);
  };
  const onCallerAbort = () => {
    const reason: unknown = deps.signal?.reason;
    stopPass(
      { kind: "aborted", message: `The gate pass was aborted: ${errorMessage(reason)}` },
      reason,
    );
  };
  if (deps.signal?.aborted) onCallerAbort();
  else deps.signal?.addEventListener("abort", onCallerAbort, { once: true });

  // ---- Events ---------------------------------------------------------------------------------
  // One at a time, in the order they were queued, so the log reads started → results → completed.
  let queue: Promise<void> = Promise.resolve();
  const emit = (event: GateEventDraft): Promise<void> => {
    queue = queue.then(async () => {
      if (failure) return;
      try {
        await deps.emit(event);
      } catch (cause) {
        stopPass(
          {
            kind: "emit_failed",
            message: `Could not emit ${event.type}: ${errorMessage(cause)}`,
            cause,
          },
          cause,
        );
      }
    });
    return queue;
  };
  const draft = <T extends GateEventDraft["type"], P>(type: T, payload: P) => ({
    type,
    typeVersion: 1 as const,
    stream: `run:${input.runId}`,
    actor: { kind: "system" as const, component: "verifier" },
    occurredAt: timestamp(),
    payload,
  });
  const common = {
    runId: input.runId,
    stage: input.stage,
    passId: input.passId,
    artifactHash,
  };

  // ---- Cache ----------------------------------------------------------------------------------
  // A cache that breaks must not break the pass: a failed read is a miss.
  const cacheGet = async (key: GateCacheKey): Promise<CachedGateResult | undefined> => {
    try {
      const hit = await deps.cache.get(key);
      // An error is never reused, even if a shared store holds one.
      return hit && hit.outcome?.result !== "error" ? hit : undefined;
    } catch (error) {
      warnings.push(`The gate cache could not be read: ${errorMessage(error)}`);
      return undefined;
    }
  };
  const cacheSet = async (key: GateCacheKey, value: CachedGateResult) => {
    try {
      await deps.cache.set(key, value);
    } catch (error) {
      warnings.push(`The gate cache could not be written: ${errorMessage(error)}`);
    }
  };

  // ---- Verifier sandbox -----------------------------------------------------------------------
  // A pass workspace is started lazily for each runner. It can supply isolated gate workspaces.
  const freshRunners = new Set(
    gates
      .filter(({ gate }) => gate.fresh)
      .map(({ gate }) => gate.spec.runner ?? input.benchLease?.runner),
  );
  const slots = new Map<string, WorkspaceSlot<VerifierPass>>();
  const everySlot: WorkspaceSlot[] = [];
  const startLimit = deps.verifierStartTimeoutMs ?? DEFAULT_VERIFIER_START_TIMEOUT_MS;

  const startWorkspace = <W extends VerifierWorkspace>(
    start: () => Promise<W>,
    generation: 1 | 2,
    budget = startLimit,
  ): WorkspaceSlot<W> => {
    let settle: (result: WorkspaceReady<W>) => void = () => undefined;
    const slot: WorkspaceSlot<W> = {
      generation,
      ready: new Promise<WorkspaceReady<W>>((resolve) => {
        settle = resolve;
      }),
      failed: false,
      pending: true,
      abandoned: false,
      disposed: false,
      stopWaiting: () => undefined,
    };
    let finished = false;
    const finish = (result: WorkspaceReady<W>) => {
      slot.stopWaiting();
      if (finished) return;
      finished = true;
      slot.failed = !result.ok;
      settle(result);
    };
    slot.stopWaiting = setTimer(
      () => {
        // Too slow. If the sandbox still arrives, it is disposed on arrival.
        if (slot.workspace === undefined) slot.abandoned = true;
        finish({ ok: false, message: `no sandbox after ${formatDuration(startLimit)}` });
      },
      Math.min(budget, MAX_TIMER_MS),
    );
    void Promise.resolve()
      .then(start)
      .then(
        (workspace) => {
          slot.pending = false;
          if (slot.abandoned) {
            // Nobody is waiting any more. A sandbox must never be left running.
            slot.disposed = true;
            void Promise.resolve()
              .then(() => workspace.dispose())
              .catch(() => undefined);
            return;
          }
          slot.workspace = workspace;
          finish({ ok: true, workspace });
        },
        (error: unknown) => {
          slot.pending = false;
          finish({ ok: false, message: errorMessage(error) });
        },
      );
    return slot;
  };

  const acquireWorkspace = async (
    provider: NonNullable<GatePassDeps["verifier"]>,
    runner: string | undefined,
    execution: 1 | 2,
  ) => {
    const key = runner ?? "";
    let slot = slots.get(key);
    // A gate on its retry may start the sandbox once more. Other retrying gates share that.
    if (!slot || (slot.failed && slot.generation < execution)) {
      slot = startWorkspace(
        () =>
          provider(change, {
            ...(runner !== undefined ? { runner } : {}),
            ...(runner === "bench" &&
              input.benchLease?.passId === input.passId && { benchLease: input.benchLease }),
            ...(freshRunners.has(runner) ? { fresh: true } : {}),
            signal: pass.signal,
          }),
        execution,
      );
      slots.set(key, slot);
      everySlot.push(slot);
    }
    return Promise.race([slot.ready, whenAborted]);
  };

  const disposeWorkspace = async (slot: WorkspaceSlot) => {
    slot.stopWaiting();
    if (slot.disposed) return;
    if (slot.workspace === undefined) {
      // Still starting, or it never started. If it arrives later it is disposed on arrival.
      slot.abandoned = true;
      return;
    }
    slot.disposed = true;
    try {
      await slot.workspace.dispose();
    } catch (error) {
      warnings.push(`The verifier sandbox could not be disposed: ${errorMessage(error)}`);
    }
  };

  const disposeWorkspaces = async () => {
    for (const slot of everySlot) await disposeWorkspace(slot);
    slots.clear();
  };

  // ---- One gate -------------------------------------------------------------------------------
  const attempt = async (planned: PlannedGate, execution: 1 | 2): Promise<Attempt | Aborted> => {
    const { gate, evaluator } = planned;
    const started = clock.now();
    const finish = (outcome: GateOutcome, flags: { retryable?: boolean; timedOut?: boolean }) => ({
      outcome,
      retryable: flags.retryable ?? false,
      timedOut: flags.timedOut ?? timedOutFailure(gate.name, gate.spec.kind, outcome),
      durationMs: Math.max(0, Math.round(clock.now() - started)),
    });
    if (!evaluator) {
      // §2.2: a missing required gate counts as a fail. Running it again can't help.
      return finish(
        engineError(`No evaluator is registered for gate kind "${gate.spec.kind}"`),
        {},
      );
    }
    const evaluate = async (workspace?: VerifierWorkspace): Promise<Attempt | Aborted> => {
      if (pass.signal.aborted) return ABORTED;
      const controller = new AbortController();
      const followPass = () => controller.abort(pass.signal.reason);
      pass.signal.addEventListener("abort", followPass, { once: true });
      let onTimeout: () => void = () => undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        onTimeout = () => resolve("timeout");
      });
      const cancelTimer = setTimer(
        () => {
          // Settle the race first, so a rejection caused by the abort can't win it.
          onTimeout();
          controller.abort(new Error(`gate timed out after ${formatDuration(gate.timeoutMs)}`));
        },
        Math.min(gate.timeoutMs, MAX_TIMER_MS),
      );
      const ctx: GateContext = {
        gate,
        ...(gate.fresh ? { fresh: true } : {}),
        change,
        reader: deps.reader,
        ...(input.artifacts && { artifacts: input.artifacts }),
        evidence: deps.evidence,
        signal: controller.signal,
        ...(workspace ? { workspace } : {}),
      };
      // An evaluator that throws is a bug in the evaluator; the result is an `error`.
      const evaluation = Promise.resolve()
        .then(() => evaluator.evaluate(ctx))
        .then(
          (raw) => normalizeOutcome(raw, limits),
          (error: unknown) => engineError(`The evaluator threw: ${errorMessage(error)}`),
        );
      try {
        const winner = await Promise.race([evaluation, timeout, whenAborted]);
        if (winner === ABORTED) return ABORTED;
        if (winner === "timeout") {
          // §2.2: a gate timeout counts as a fail. It is not retried.
          return finish(
            { result: "fail", summary: `Timed out after ${formatDuration(gate.timeoutMs)}` },
            { timedOut: true },
          );
        }
        return finish(winner, { retryable: winner.result === "error" });
      } finally {
        cancelTimer();
        pass.signal.removeEventListener("abort", followPass);
      }
    };

    if (planned.tier !== "execution") return evaluate();
    if (!deps.verifier) {
      return finish(
        engineError("This gate runs in a verifier sandbox, and no verifier is configured"),
        {},
      );
    }
    const startError = (message: string) =>
      finish(engineError(`The verifier sandbox did not start: ${message}`), { retryable: true });
    const acquired = await acquireWorkspace(
      deps.verifier,
      gate.spec.runner ?? input.benchLease?.runner,
      execution,
    );
    if (acquired === ABORTED || pass.signal.aborted) return ABORTED;
    if (!acquired.ok) return startError(acquired.message);
    const workspace = acquired.workspace;
    const forGate = workspace.forGate;
    if (!forGate) return evaluate(workspace);

    const budget = startLimit - Math.max(0, clock.now() - started);
    if (budget <= 0) return startError(`no sandbox after ${formatDuration(startLimit)}`);
    const controller = new AbortController();
    const signal = AbortSignal.any([pass.signal, controller.signal]);
    const isolated = startWorkspace(() => forGate.call(workspace, gate, signal), execution, budget);
    try {
      const ready = await Promise.race([isolated.ready, whenAborted]);
      if (ready === ABORTED) return ABORTED;
      if (!ready.ok) return startError(ready.message);
      return await evaluate(ready.workspace);
    } finally {
      controller.abort();
      await disposeWorkspace(isolated);
    }
  };

  const runGate = async (planned: PlannedGate): Promise<GateRunDone | Aborted> => {
    const { gate, evaluator } = planned;
    const policy = evaluator && !gate.fresh ? cachePolicyOf(evaluator) : "never";
    // A result from one runner image, setup or isolation says nothing about another.
    // The verifier may resolve the runner asynchronously, so an abort must not wait for it.
    const environmentDigest =
      planned.tier === "execution" && policy !== "never"
        ? await Promise.race([
            environmentDigestOf(deps.verifier, gate.spec.runner ?? input.benchLease?.runner),
            whenAborted,
          ])
        : undefined;
    if (environmentDigest === ABORTED) return ABORTED;
    const key: GateCacheKey = {
      definitionDigest: planned.definitionDigest,
      artifactHash,
      baseSha: change.base.sha,
      // A policy that read the title must run again when the title changes (GATE-01).
      ...(evaluator && cacheInputsOf(evaluator) === "change" ? { inputsDigest } : {}),
      ...(environmentDigest === undefined ? {} : { environmentDigest }),
    };

    let outcome: GateOutcome | undefined;
    let cached = false;
    let execution: 1 | 2 | undefined;
    let timedOut = false;
    let durationMs = 0;

    if (policy !== "never") {
      const hit = await cacheGet(key);
      if (pass.signal.aborted) return ABORTED;
      if (hit) {
        const reused = normalizeOutcome(hit.outcome, limits);
        // A store shared with another engine may hold results this evaluator wouldn't keep.
        if (
          reused.result === "pass" ||
          (policy === "always" &&
            reused.result !== "error" &&
            !timedOutFailure(gate.name, gate.spec.kind, reused))
        ) {
          // The money was spent when the result was first recorded.
          const { costUsd: _spent, ...rest } = reused;
          outcome = rest;
          cached = true;
        }
      }
    }
    if (!outcome) {
      let run = await attempt(planned, 1);
      if (run === ABORTED) return ABORTED;
      execution = 1;
      if (run.outcome.result === "error" && run.retryable) {
        // §5.5: an error is retried once, without using up the agent's retries.
        const first = run;
        const second = await attempt(planned, 2);
        if (second === ABORTED) return ABORTED;
        execution = 2;
        const costUsd = (first.outcome.costUsd ?? 0) + (second.outcome.costUsd ?? 0);
        run = {
          ...second,
          outcome: costUsd > 0 ? { ...second.outcome, costUsd } : second.outcome,
          durationMs: first.durationMs + second.durationMs,
        };
      }
      outcome = run.outcome;
      timedOut = run.timedOut;
      durationMs = run.durationMs;
      if (outcome.result !== "pass" && outcome.fingerprint === undefined) {
        outcome.fingerprint = await fallbackFingerprint(gate.name, outcome, timedOut);
      }
      const reusable =
        !timedOut &&
        outcome.result !== "error" &&
        (policy === "always" || (policy === "pass_only" && outcome.result === "pass"));
      if (reusable) await cacheSet(key, { outcome, durationMs, recordedAt: timestamp() });
    }

    const waiver = decisions.waivers.get(gate.name);
    const resolution =
      outcome.result === "inconclusive" ? decisions.resolutions.get(gate.name) : undefined;
    const { effectiveResult, effect } = effectOf(gate.spec.enforcement, outcome.result, {
      timedOut,
      ...(waiver ? { waiver } : {}),
      ...(resolution ? { resolution } : {}),
    });

    const payload: GateResultRecordedPayload = {
      ...common,
      gate: gate.name,
      kind: gate.spec.kind,
      enforcement: gate.spec.enforcement,
      result: outcome.result,
      ...(baseSha !== undefined ? { baseSha } : {}),
      definitionDigest: planned.definitionDigest,
      cached,
      ...(execution !== undefined ? { execution } : {}),
      durationMs,
      summary: outcome.summary,
      evidence: (outcome.evidence ?? []).map(evidenceRef),
      ...(outcome.metrics ? { metrics: outcome.metrics } : {}),
      ...(outcome.findings ? { findings: outcome.findings } : {}),
      ...(outcome.fingerprint !== undefined ? { fingerprint: outcome.fingerprint } : {}),
      ...(outcome.flaky ? { flaky: true } : {}),
      ...(outcome.judge ? { judge: outcome.judge } : {}),
    };
    await emit(draft("gate.result_recorded", payload));
    if (failure) return ABORTED;

    return {
      status: "done",
      gate: gate.name,
      kind: gate.spec.kind,
      enforcement: gate.spec.enforcement,
      tier: planned.tier,
      definitionDigest: planned.definitionDigest,
      result: outcome.result,
      effectiveResult,
      effect,
      cached,
      ...(execution !== undefined ? { execution } : {}),
      timedOut,
      durationMs,
      outcome,
      ...(effect === "waived" && waiver ? { waiver } : {}),
      ...(resolution ? { resolution } : {}),
    };
  };

  // ---- The pass -------------------------------------------------------------------------------
  const results = new Map<number, GateRunResult>();
  const considering = GATE_TIERS.map((tier) => gates.filter((g) => g.tier === tier));
  try {
    if (failure) return { ok: false, error: failure };

    const started: GatePassStartedPayload = {
      ...common,
      trigger: input.trigger,
      ...(baseSha !== undefined ? { baseSha } : {}),
      gates: gates.map((g) => g.gate.name),
      plan: considering.flat().map(({ gate, tier }) => ({
        gate: gate.name,
        kind: gate.spec.kind,
        enforcement: gate.spec.enforcement,
        tier,
      })),
    };
    await emit(draft("gate.pass_started", started));
    if (failure) return { ok: false, error: failure };

    let stoppedAt: string | undefined;
    for (const members of considering) {
      const tier = members[0]?.tier;
      if (tier === undefined) continue;

      if (stoppedAt !== undefined) {
        // §5.5: the pass stops at the first mandatory failure. Later tiers don't run.
        for (const planned of members) {
          const skipped: GateNotRun = {
            status: "not_run",
            gate: planned.gate.name,
            kind: planned.gate.spec.kind,
            enforcement: planned.gate.spec.enforcement,
            tier,
            definitionDigest: planned.definitionDigest,
            reason:
              tier === "judge"
                ? {
                    code: "judge_needs_mandatory_gates",
                    stoppedAt,
                    message: `Not run: the judge runs only once every mandatory gate has passed, and ${stoppedAt} did not.`,
                  }
                : {
                    code: "mandatory_gate_did_not_pass",
                    stoppedAt,
                    message: `Not run: the pass stopped at ${stoppedAt}.`,
                  },
          };
          results.set(planned.index, skipped);
        }
        continue;
      }

      // Gates in one tier run in parallel, and the whole tier finishes even when one of them
      // blocks: the agent then hears about every failure of that tier in one round.
      const settled = await Promise.all(members.map((planned) => runGate(planned)));
      if (failure) return { ok: false, error: failure };
      const done: GateRunDone[] = [];
      for (const [i, result] of settled.entries()) {
        if (result === ABORTED) continue;
        results.set((members[i] as PlannedGate).index, result);
        done.push(result);
      }
      // The sandbox is only for the execution tier. External checks can wait a long time.
      if (tier === "execution") await disposeWorkspaces();
      stoppedAt = decideOutcome(done).stoppedAt;
    }

    const ordered = considering.flat().flatMap((g) => results.get(g.index) ?? []);
    const { outcome, stoppedAt: decidedAt, blocking } = decideOutcome(ordered);
    const fingerprint = await passFingerprint(
      blocking.map((b) => ({ gate: b.gate, fingerprint: b.outcome.fingerprint ?? b.result })),
    );
    await disposeWorkspaces();

    const completed: GatePassCompletedPayload = {
      ...common,
      outcome,
      ...(decidedAt !== undefined ? { stoppedAt: decidedAt } : {}),
    };
    await emit(draft("gate.pass_completed", completed));
    if (failure) return { ok: false, error: failure };

    const completedMs = clock.now();
    const summary: GatePassSummary = {
      runId: input.runId,
      stage: input.stage,
      passId: input.passId,
      trigger: input.trigger,
      artifactHash,
      baseSha: change.base.sha,
      outcome,
      ...(decidedAt !== undefined ? { stoppedAt: decidedAt } : {}),
      blocking: blocking.map((b) => b.gate),
      results: ordered,
      autoApproval: autoApprovalOf(outcome, ordered),
      rows: ordered.map((result) => rowOf(result, artifactHash)),
      gateSummary: gateSummaryOf(ordered),
      ...(fingerprint !== undefined ? { fingerprint } : {}),
      costUsd: ordered.reduce(
        (sum, r) => sum + (r.status === "done" ? (r.outcome.costUsd ?? 0) : 0),
        0,
      ),
      startedAt: new Date(startedMs).toISOString(),
      completedAt: new Date(completedMs).toISOString(),
      durationMs: Math.max(0, Math.round(completedMs - startedMs)),
      warnings,
    };
    return { ok: true, summary };
  } finally {
    deps.signal?.removeEventListener("abort", onCallerAbort);
    await disposeWorkspaces();
    // A sandbox that is still starting learns from this that nobody is waiting for it.
    if (everySlot.some((slot) => slot.pending) && !pass.signal.aborted) {
      pass.abort(new Error("the gate pass ended"));
    }
  }
}
