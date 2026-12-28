/** Limits on what one person, one workspace, or everyone together can ask of a hosted cell. The
 * state is in memory: a cell is one process, and a restart only refills the allowances. */

/** `burst` requests at once, refilled at `perMinute`. */
export interface Rate {
  burst: number;
  perMinute: number;
}
export interface HostedLimits {
  /** New work items, counted against all three before anything is stored. */
  workItems: { user: Rate; workspace: Rate; global: Rate };
  /** Runs a workspace may have queued or running. More are refused until some finish. */
  unfinishedRuns: number;
  /** Runs executing at once. The rest wait their turn, holding no transaction or connection. */
  executing: { workspace: number; global: number };
}
export const defaultLimits: HostedLimits = {
  workItems: {
    user: { burst: 5, perMinute: 10 },
    workspace: { burst: 10, perMinute: 30 },
    global: { burst: 50, perMinute: 300 },
  },
  unfinishedRuns: 100,
  // The hosted sandbox pool grants a tenant four leases and fails the fifth.
  executing: { workspace: 4, global: 16 },
};

/** The defaults with `overrides`. A zero or missing number would stall every run, or let every work
 * item through, so it stops the server from starting instead. */
export function hostedLimits(overrides: Partial<HostedLimits> = {}): HostedLimits {
  const limits = { ...defaultLimits, ...overrides };
  for (const [who, { burst, perMinute }] of Object.entries(limits.workItems) as [string, Rate][])
    if (!(burst >= 1 && perMinute > 0 && Number.isFinite(burst + perMinute)))
      throw Error(`Invalid work item limit per ${who}: burst must be 1 or more, perMinute above 0`);
  const { unfinishedRuns, executing } = limits;
  for (const n of [unfinishedRuns, executing.workspace, executing.global])
    if (!Number.isSafeInteger(n) || n < 1) throw Error("Run limits must be whole numbers above 0");
  return limits;
}

/** Admits a new work item, or returns the seconds to wait. A refusal costs nothing, so a client
 * that retries is not pushed further back. */
export function workItemThrottle(rates: HostedLimits["workItems"]) {
  const buckets = new Map<string, { tokens: number; at: number }>();
  let swept = 0;
  return (userId: string, workspaceId: string, now = Date.now()) => {
    const entries = [
      { key: `user/${userId}`, rate: rates.user },
      { key: `workspace/${workspaceId}`, rate: rates.workspace },
      { key: "global", rate: rates.global },
    ].map(({ key, rate }) => {
      const bucket = buckets.get(key) ?? { tokens: rate.burst, at: now };
      const refill = (Math.max(0, now - bucket.at) / 60_000) * rate.perMinute;
      return { key, rate, tokens: Math.min(rate.burst, bucket.tokens + refill) };
    });
    const wait = Math.max(
      ...entries.map(({ rate, tokens }) => ((1 - tokens) / rate.perMinute) * 60),
    );
    if (wait > 0) return Math.ceil(wait);
    // Only admitted requests add buckets, so the global rate bounds how many there are. Drop the
    // ones that have refilled: they are the same as no bucket.
    if (now - swept > 60_000) {
      swept = now;
      const full = Math.max(
        ...Object.values(rates).map((r: Rate) => (r.burst / r.perMinute) * 60_000),
      );
      for (const [key, bucket] of buckets) if (now - bucket.at >= full) buckets.delete(key);
    }
    for (const { key, tokens } of entries) buckets.set(key, { tokens: tokens - 1, at: now });
    return 0;
  };
}

/** Bounds how many runs execute at once, in total and per workspace. Turns are first come, first
 * served, except that a workspace at its own limit never holds up another. Aborting ends the wait
 * for a slot: work that finds one free still starts, and work that started goes on. */
export function executionSlots({ workspace, global }: HostedLimits["executing"]) {
  const active = new Map<string, number>();
  const waiting: { key: string; start: () => void }[] = [];
  let total = 0;
  function next() {
    while (total < global) {
      const i = waiting.findIndex(({ key }) => (active.get(key) ?? 0) < workspace);
      if (i < 0) return;
      const { key, start } = waiting.splice(i, 1)[0]!;
      total++;
      active.set(key, (active.get(key) ?? 0) + 1);
      start();
    }
  }
  return async <T>(key: string, signal: AbortSignal, work: () => Promise<T>) => {
    await new Promise<void>((resolve, reject) => {
      const entry = {
        key,
        start() {
          signal.removeEventListener("abort", abandon);
          resolve();
        },
      };
      function abandon() {
        waiting.splice(waiting.indexOf(entry), 1);
        reject(signal.reason);
      }
      signal.addEventListener("abort", abandon, { once: true });
      waiting.push(entry);
      next();
      if (signal.aborted && waiting.includes(entry)) abandon();
    });
    try {
      return await work();
    } finally {
      total--;
      const left = active.get(key)! - 1;
      if (left) active.set(key, left);
      else active.delete(key);
      next();
    }
  };
}
export type RunLimits = Pick<HostedLimits, "unfinishedRuns"> & {
  slots: ReturnType<typeof executionSlots>;
  /** How long a server's claim on a run lasts without renewal. */
  claimMs?: number;
};
