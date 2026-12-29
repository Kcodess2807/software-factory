export const retention = { ageMs: 7 * 86400000, count: 1000, bytes: 50 * 1024 * 1024 };
export const pageSize = 16;
export type Payload = { receivedAt: number; headers: Record<string, string>; body: Uint8Array };
export type Delivery = Payload & { seq: number };
/** Inclusive relay sequence numbers for one endpoint. They do not describe provider order. */
export type MissingRange = { from: number; through: number };
export type Page = {
  head: number;
  deliveries: Delivery[];
  dropped: number;
  missing: MissingRange[];
};
type CursorState = { seq: number; acked: number; dropped: number };

/** Sequence allocation, retention deletion, and the ack cursor are transactional. Between
 * acked and seq, every absent row therefore identifies an eviction, even across a restart.
 * Below acked, every row was deleted by an ack, so a cursor behind it gets that range too.
 * Stop at the page boundary so unreturned rows are never reported as missing. */
export function deliveryPage<T extends { seq: number }>(
  state: CursorState,
  after: number,
  deliveries: T[],
): Omit<Page, "deliveries"> & { deliveries: T[] } {
  let cursor = after;
  const missing: MissingRange[] = [];
  if (state.acked > cursor) {
    missing.push({ from: cursor + 1, through: state.acked });
    cursor = state.acked;
  }
  for (const { seq } of deliveries) {
    if (seq > cursor + 1) missing.push({ from: cursor + 1, through: seq - 1 });
    cursor = seq;
  }
  if (deliveries.length < pageSize && state.seq > cursor)
    missing.push({ from: cursor + 1, through: state.seq });
  return { deliveries, head: state.seq, dropped: state.dropped, missing };
}
export interface RelayStore {
  register(id: string, key: string): void;
  key(id: string): string | undefined;
  append(id: string, payload: Payload): void;
  pull(id: string, after: number, now: number): Page;
  ack(id: string, through: number): void;
  claimNonce(id: string, nonce: string, expires: number, now: number): boolean;
  sweep(now: number): void;
}
export function payloadSize(p: Payload) {
  return p.body.byteLength + Buffer.byteLength(JSON.stringify(p.headers));
}

type Queue = CursorState & { key: string; bytes: number; rows: Delivery[] };
export function memoryRelayStore(): RelayStore {
  const queues = new Map<string, Queue>();
  const nonces = new Map<string, number>();
  function queue(id: string) {
    const q = queues.get(id);
    if (!q) throw Error("Unknown relay endpoint");
    return q;
  }
  function remove(q: Queue, row: Delivery) {
    q.bytes -= payloadSize(row);
  }
  function prune(q: Queue, now: number) {
    q.rows = q.rows.filter((row) => {
      if (row.receivedAt > now - retention.ageMs) return true;
      remove(q, row);
      q.dropped++;
      return false;
    });
    while (q.rows.length > retention.count || q.bytes > retention.bytes) {
      const oldest = q.rows.shift();
      if (!oldest) break;
      remove(q, oldest);
      q.dropped++;
    }
  }
  return {
    register(id, key) {
      if (queues.has(id)) throw Error("Duplicate relay endpoint");
      queues.set(id, { key, seq: 0, acked: 0, dropped: 0, bytes: 0, rows: [] });
    },
    key: (id) => queues.get(id)?.key,
    append(id, payload) {
      const q = queue(id);
      q.rows.push({ ...structuredClone(payload), seq: ++q.seq });
      q.bytes += payloadSize(payload);
      prune(q, payload.receivedAt);
    },
    pull(id, after, now) {
      const q = queue(id);
      prune(q, now);
      return deliveryPage(
        q,
        after,
        structuredClone(q.rows.filter((row) => row.seq > after).slice(0, pageSize)),
      );
    },
    ack(id, through) {
      const q = queue(id);
      q.acked = Math.max(q.acked, Math.min(through, q.seq));
      q.rows = q.rows.filter((row) => {
        if (row.seq > through) return true;
        remove(q, row);
        return false;
      });
    },
    claimNonce(id, nonce, expires, now) {
      const key = `${id}/${nonce}`;
      if ((nonces.get(key) ?? -1) >= now) return false;
      nonces.set(key, expires);
      return true;
    },
    sweep(now) {
      for (const q of queues.values()) prune(q, now);
      for (const [key, expires] of nonces) if (expires < now) nonces.delete(key);
    },
  };
}
