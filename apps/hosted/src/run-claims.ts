import type { EventStore, StoreTransaction } from "@agentrail/store";
import { id } from "./model.ts";

/** No agent started on the run: this server gave up its wait, or has to wait `until` another one's
 * claim ends or a sandbox is free. */
export class Unstarted extends Error {
  until: number | undefined;
  constructor(until?: number, options?: ErrorOptions) {
    super("no agent started", options);
    this.until = until;
  }
}

/** Marks in the store which server has an agent at work on a run. Servers overlap during a deploy,
 * and the work runs outside any transaction, so the store's lock does not keep them apart. A claim
 * is renewed until the result is recorded. If its server dies or loses the store, another can take
 * the run when the claim ends, and only the server that has it then records a result. */
export function runClaims(store: EventStore, ms = 120_000) {
  const server = id();
  const renewals = new Map<string, ReturnType<typeof setInterval>>();
  const key = (runId: string) => `preparing/${runId}`;
  type Claim = { by: string; until: number; attempt: number };
  const read = async (tx: StoreTransaction, runId: string) =>
    JSON.parse((await tx.get("checkpoint", key(runId))) || "null") as Claim | null;
  const write = (tx: StoreTransaction, runId: string, attempt: number) =>
    tx.put(
      "checkpoint",
      key(runId),
      JSON.stringify({ by: server, until: Date.now() + ms, attempt }),
    );
  return {
    /** Returns the number of claims on this revision, with this one. The earlier ones ended without
     * a result, and may have left work behind. */
    async take(tx: StoreTransaction, runId: string) {
      const attempt = ((await read(tx, runId))?.attempt ?? 0) + 1;
      await write(tx, runId, attempt);
      return attempt;
    },
    /** When another server's claim ends, if one has the run. */
    async elsewhere(tx: StoreTransaction, runId: string) {
      const claim = await read(tx, runId);
      return claim && claim.by !== server && claim.until > Date.now() ? claim.until : undefined;
    },
    /** When the claim that replaced this server's ends or ended, if one did. This server's result no
     * longer counts then: the other may still be at work, even after its claim. */
    async lost(tx: StoreTransaction, runId: string) {
      const claim = await read(tx, runId);
      if (!claim || claim.by === server) return;
      // A server that stopped before it took the run has only a live claim to respect.
      if (claim.until > Date.now() || renewals.has(runId)) return claim.until;
    },
    clear: (tx: StoreTransaction, runId: string) => tx.put("checkpoint", key(runId), ""),
    /** Keeps the claim until `stop`. Calls `lost` if another server took it, with when that ends. */
    renew(runId: string, lost: (until: number) => void) {
      clearInterval(renewals.get(runId));
      const renewal = async () => {
        const until = await store.transaction(async (tx) => {
          const claim = await read(tx, runId);
          if (claim?.by !== server) return claim?.until ?? Date.now();
          await write(tx, runId, claim.attempt);
        });
        if (until) lost(until);
      };
      // A failed renewal is covered by the next: a claim outlasts two of them. If more fail, the
      // work goes on, because its result still counts unless another server takes the run.
      renewals.set(
        runId,
        setInterval(() => void renewal().catch(() => {}), ms / 3),
      );
    },
    stop(runId: string) {
      clearInterval(renewals.get(runId));
      renewals.delete(runId);
    },
  };
}
