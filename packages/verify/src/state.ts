/**
 * What a verify-only run's own events say about it: whether it exists, its status, its artifact
 * versions and which one it tracks now, every gate pass with its results, whether each finished
 * pass has been settled, and the waivers and decisions that people recorded. Read before each
 * verification, so the next events continue the lifecycle and owed work is found (VER-01).
 */
import type {
  Enforcement,
  FactoryEvent,
  GatePassStartedPayload,
  GateResultRecordedPayload,
  RunStatus,
  StageInstance,
} from "@agentrail/contracts";
import {
  type GatePassOutcome,
  type GateWaiver,
  type InconclusiveResolution,
  isMandatory,
  timedOutFailure,
} from "@agentrail/gates";

export const FINAL: ReadonlySet<RunStatus> = new Set([
  "succeeded",
  "no_op",
  "rejected",
  "failed",
  "expired",
  "canceled",
  "rolled_back",
]);

/** One gate pass as the log recorded it. */
export type LoggedPass = {
  passId: string;
  stage: StageInstance;
  artifactHash: string;
  baseSha?: string;
  /** Gate names in the workflow's order. */
  gates: string[];
  plan: NonNullable<GatePassStartedPayload["plan"]>;
  startedAt: string;
  /** Each gate's recorded result, by gate name. */
  results: Map<string, GateResultRecordedPayload>;
  completed?: { outcome: GatePassOutcome; stoppedAt?: string; at: string };
  /** `stage.completed` was recorded for the pass's stage attempt. */
  stageCompleted: boolean;
  /** A status change after the pass put the run on this pass's result. */
  settled: boolean;
  /** What the pass was keyed on (`passKeyOf`), or undefined for an id without a key. */
  key: string | undefined;
};

export type RunState = {
  created: boolean;
  /** Undefined until run.created. */
  status: RunStatus | undefined;
  /** Artifact hashes in the order they were first recorded. */
  artifacts: string[];
  /** The artifact the run tracks now: the last one recorded, including a return to an old one. */
  current: string | undefined;
  /** How many `artifact.recorded` events the run has: one per change of head (or base). */
  heads: number;
  /** The last completed pass's outcome per artifact hash. */
  verified: Map<string, GatePassOutcome>;
  passes: number;
  stageStarts: number;
  /** Every pass, in log order. */
  history: LoggedPass[];
  /** The pass whose result the current status shows, if the last status change named one. */
  statusPass: string | undefined;
  waivers: GateWaiver[];
  resolutions: InconclusiveResolution[];
};

const sameStage = (a: StageInstance | undefined, b: StageInstance) =>
  a !== undefined && a.id === b.id && a.attempt === b.attempt;

/**
 * A pass id: `<runId>.p<attempt>.<key>-<nonce>`. The key (32 hex, 128 bits) names what the pass ran on,
 * the workflow plan and the change's mutable inputs (GATE-01), so a later verification can tell
 * whether the pass still answers for the change. The nonce keeps two processes that verify the
 * same PR at once from sharing a pass id (VER-07).
 */
export function passIdFor(runId: string, attempt: number, key: string, nonce: string): string {
  return `${runId}.p${attempt}.${key}-${nonce}`;
}

/** Hex digits of the pass key. Ids written before 128-bit keys carry 12 (48 bits). */
export const PASS_KEY_HEX = 32;

const PASS_ID = /^r_[A-Za-z0-9]+\.p[0-9]+\.([a-f0-9]{32}|[a-f0-9]{12})-[a-z0-9]+$/;

/**
 * The key a pass id carries, or undefined (ids from before keys, `<runId>.p<n>`). A 12-hex key
 * from before 128-bit keys is returned as written, so it never equals a current key and a pass
 * it names is verified again instead of reused.
 */
export function passKeyOf(passId: string): string | undefined {
  return PASS_ID.exec(passId)?.[1];
}

export function runStateOf(events: readonly FactoryEvent[]): RunState {
  const state: RunState = {
    created: false,
    status: undefined,
    artifacts: [],
    current: undefined,
    heads: 0,
    verified: new Map(),
    passes: 0,
    stageStarts: 0,
    history: [],
    statusPass: undefined,
    waivers: [],
    resolutions: [],
  };
  const byId = new Map<string, LoggedPass>();
  const forStage = (stage: StageInstance | undefined) =>
    stage === undefined ? undefined : state.history.findLast((p) => sameStage(stage, p.stage));
  for (const e of events) {
    switch (e.type) {
      case "run.created":
        state.created = true;
        state.status ??= "queued";
        break;
      case "run.status_changed": {
        state.status = e.payload.to;
        const pass = e.payload.to === "verifying" ? undefined : forStage(e.payload.stage);
        if (pass?.completed) {
          pass.settled = true;
          state.statusPass = pass.passId;
        } else state.statusPass = undefined;
        break;
      }
      case "artifact.recorded":
        if (e.typeVersion !== 1) break;
        if (!state.artifacts.includes(e.payload.manifest.hash))
          state.artifacts.push(e.payload.manifest.hash);
        state.current = e.payload.manifest.hash;
        state.heads++;
        break;
      case "stage.started":
        state.stageStarts++;
        break;
      case "stage.completed": {
        const pass = forStage(e.payload.stage);
        if (pass) pass.stageCompleted = true;
        break;
      }
      case "gate.pass_started": {
        state.passes++;
        const p = e.payload;
        const pass: LoggedPass = {
          passId: p.passId,
          stage: p.stage,
          artifactHash: p.artifactHash,
          ...(p.baseSha === undefined ? {} : { baseSha: p.baseSha }),
          gates: [...p.gates],
          plan: p.plan ?? [],
          startedAt: e.occurredAt,
          results: new Map(),
          stageCompleted: false,
          settled: false,
          key: passKeyOf(p.passId),
        };
        byId.set(p.passId, pass);
        state.history.push(pass);
        break;
      }
      case "gate.result_recorded": {
        const pass = byId.get(e.payload.passId);
        if (
          pass &&
          !pass.completed &&
          pass.artifactHash === e.payload.artifactHash &&
          sameStage(e.payload.stage, pass.stage) &&
          pass.baseSha === e.payload.baseSha
        )
          pass.results.set(e.payload.gate, e.payload);
        break;
      }
      case "gate.pass_completed": {
        state.verified.set(e.payload.artifactHash, e.payload.outcome);
        const pass = byId.get(e.payload.passId);
        if (
          pass &&
          pass.artifactHash === e.payload.artifactHash &&
          sameStage(e.payload.stage, pass.stage)
        )
          pass.completed = {
            outcome: e.payload.outcome,
            ...(e.payload.stoppedAt === undefined ? {} : { stoppedAt: e.payload.stoppedAt }),
            at: e.occurredAt,
          };
        break;
      }
      case "gate.waived":
        state.waivers.push({
          gate: e.payload.gate,
          artifactHash: e.payload.artifactHash,
          by: { kind: "user", id: e.actor.kind === "user" ? e.actor.id : "unknown" },
          reason: e.payload.reason,
          at: e.occurredAt,
        });
        break;
      case "gate.inconclusive_resolved":
        state.resolutions.push({
          gate: e.payload.gate,
          artifactHash: e.payload.artifactHash,
          resolution: e.payload.resolution,
          reason: e.payload.reason,
        });
        break;
      default:
        break;
    }
  }
  return state;
}

/** The latest completed pass over `artifactHash` with `key`, if any. */
export function reusablePass(
  state: RunState,
  artifactHash: string,
  key: string,
): LoggedPass | undefined {
  return state.history.findLast(
    (p) => p.completed !== undefined && p.artifactHash === artifactHash && p.key === key,
  );
}

/**
 * Whether one gate of a pass cleared, from that pass's own recorded result (`gate.result_recorded`
 * under its `passId`, never another pass's row on the same artifact). A waiver clears only a
 * `soft_mandatory` gate, as the gate engine applies waivers (packages/gates/src/engine.ts).
 */
function resultCleared(
  gate: string,
  result: GateResultRecordedPayload | undefined,
  enforcement: Enforcement,
  waived: ReadonlySet<string>,
  resolved: ReadonlyMap<string, InconclusiveResolution["resolution"]>,
) {
  if (!isMandatory(enforcement)) return true;
  if (
    !result ||
    result.enforcement !== enforcement ||
    result.result === "error" ||
    timedOutFailure(result.result, result.summary)
  )
    return false;
  if (result.result === "pass") return true;
  if (result.result === "inconclusive" && resolved.get(gate) === "pass") return true;
  return enforcement === "soft_mandatory" && waived.has(gate);
}

/**
 * Re-derives pass clearance from the pass's own recorded results, waivers and inconclusive
 * resolutions when it reports `satisfied`. Judges only the pass's recorded plan (falling back to
 * `pass.gates` on pre-plan logs) and fails closed to `error` on any failed or missing mandatory
 * gate. `rows` (artifact-wide, for the card) are never read here: a passing row from an earlier
 * pass on the same artifact must not clear a gate this pass did not record.
 */
export function effectiveOutcome(
  recorded: GatePassOutcome,
  pass: Pick<LoggedPass, "plan" | "gates" | "artifactHash" | "results">,
  waivers: readonly GateWaiver[] = [],
  resolutions: readonly InconclusiveResolution[] = [],
): { outcome: GatePassOutcome; mismatchGate?: string } {
  if (recorded !== "satisfied") return { outcome: recorded };
  const waived = new Set(
    waivers
      .filter((w) => w.artifactHash === pass.artifactHash && w.reason.trim() !== "")
      .map((w) => w.gate),
  );
  const resolved = new Map<string, InconclusiveResolution["resolution"]>();
  for (const r of resolutions) {
    if (r.artifactHash === pass.artifactHash) resolved.set(r.gate, r.resolution);
  }
  const plan = new Map(pass.plan.map((entry) => [entry.gate, entry]));
  if (!pass.gates.length) return { outcome: "error", mismatchGate: "verify" };
  for (const gate of new Set([...pass.gates, ...plan.keys(), ...pass.results.keys()])) {
    const entry = plan.get(gate);
    const result = pass.results.get(gate);
    const enforcement = entry?.enforcement ?? result?.enforcement ?? "hard_mandatory";
    if (
      (pass.plan.length && !entry) ||
      (entry &&
        result &&
        (entry.kind !== result.kind || entry.enforcement !== result.enforcement)) ||
      !resultCleared(gate, result, enforcement, waived, resolved)
    )
      return { outcome: "error", mismatchGate: gate };
  }
  return { outcome: recorded };
}
