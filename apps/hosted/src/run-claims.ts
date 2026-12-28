import type { EventStore, StoreTransaction } from "@agentrail/store";
import { id } from "./model.ts";

/** No agent started on the run: this server gave up its wait, or another has the run `until`. */
export class Unstarted extends Error {
  until: number | undefined;
  constructor(until?: number, options?: ErrorOptions) {
    super("no agent started", options);
    this.until = until;
  }
}

/** Marks in the store which server has an agent at work on a run. Servers overlap during a deploy,
 * and the work runs outside any transaction, so the store's lock does not keep them apart. A claim
 * is renewed until the result is recorded. If its server dies, another can take it when it ends. */
export function runClaims(store: EventStore, ms = 120_000) {
  const server = id();
  const renewals = new Map<string, ReturnType<typeof setInterval>>();
  const key = (runId: string) => `preparing/${runId}`;
  const read = async (tx: StoreTransaction, runId: string) =>
    JSON.parse((await tx.get("checkpoint", key(runId))) || "null") as {
      by: string;
      until: number;
    } | null;
  const take = (tx: StoreTransaction, runId: string) =>
    tx.put("checkpoint", key(runId), JSON.stringify({ by: server, until: Date.now() + ms }));
  return {
    take,
    /** When another server's claim ends, if one has the run. */
    async elsewhere(tx: StoreTransaction, runId: string) {
      const claim = await read(tx, runId);
      return claim && claim.by !== server && claim.until > Date.now() ? claim.until : undefined;
    },
    clear: (tx: StoreTransaction, runId: string) => tx.put("checkpoint", key(runId), ""),
    renew(runId: string) {
      clearInterval(renewals.get(runId));
      const renewal = () =>
        store.transaction(async (tx) => {
          if ((await read(tx, runId))?.by === server) await take(tx, runId);
        });
      // A failed renewal is covered by the next: a claim outlasts two of them.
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
