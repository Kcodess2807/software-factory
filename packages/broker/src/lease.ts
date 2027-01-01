import type { StageAccessMode } from "@agentrail/contracts";

/** The coordinator's resolved authority, independent of any grant the agent requests. */
export interface StageBinding {
  readonly runId: string;
  readonly stageId: string;
  readonly attempt: number;
  readonly repo: string;
  readonly stageAccess: StageAccessMode;
}

/** ADR-0018. Times are epoch seconds, durations are seconds. */
export interface BrokerLease extends Partial<StageBinding> {
  /** Opaque fence supplied by the coordinator, including its generation. */
  readonly id: string;
  /** Current lease deadline. Renewal may advance it up to the hard cap. */
  readonly expiresAt: number;
  readonly startedAt: number;
  readonly timeLimitSeconds?: number;
}

export function validLeaseId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0;
}

export function leaseScope(runId: string, id: string): string {
  return JSON.stringify([runId, id]);
}

export function leaseCap(lease: BrokerLease): number {
  const duration = lease.timeLimitSeconds;
  if (
    !Number.isSafeInteger(lease.startedAt) ||
    !Number.isSafeInteger(lease.expiresAt) ||
    lease.expiresAt <= lease.startedAt ||
    (duration !== undefined && (!Number.isSafeInteger(duration) || duration <= 0))
  )
    throw new TypeError("invalid lease timing");
  const cap = lease.startedAt + (duration === undefined ? 6 * 3600 : duration + 600);
  if (!Number.isSafeInteger(cap)) throw new TypeError("invalid lease cap");
  return cap;
}
