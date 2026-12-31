/** What the shell has loaded, for the pages inside it, and how a page loads something of its own. */
import type {
  InboxResponse,
  MeResponse,
  RunActionRequest,
  RunActionResponse,
  RunsResponse,
} from "@agentrail/contracts";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { Draft, Scope, ViewState } from "../../components/factory/index.tsx";
import type { FactoryClient, Unsubscribe } from "../../data/client.ts";
import type { Reads } from "./reads.ts";

export type FactoryData = {
  client: FactoryClient;
  reads: Reads;
  me: MeResponse;
  /** The repository, worktree and run the shell shows */
  scope: Scope;
  runs: RunsResponse;
  inbox: InboxResponse;
  /** How loading the runs and the inbox stands */
  state: ViewState;
  reload: () => void;
  onAct: (runId: string, request: RunActionRequest) => Promise<RunActionResponse>;
  /** Opens the shell's New task form with this in it. Nothing is sent. */
  newTask: (draft: Partial<Draft>) => void;
};
export const FactoryDataContext = createContext<FactoryData | null>(null);

export function useFactoryData(): FactoryData {
  const data = useContext(FactoryDataContext);
  if (!data) throw new Error("useFactoryData outside the factory layout");
  return data;
}

export type Loaded<T> = {
  data: T | undefined;
  /** The first load, or one a person asked for. One caused by an event doesn't hold anything up. */
  loading: boolean;
  error: string | null;
  reload: () => void;
};
export const viewState = (of: Pick<Loaded<unknown>, "loading" | "error">): ViewState => ({
  loading: of.loading,
  pending: false,
  error: of.error,
  stale: false,
});

/** Events come in bursts, and one answer covers all that came before it. */
const QUIET_MS = 400;

/**
 * Loads now, again on every event, and when asked. One load at a time: events during it cause one
 * more. An answer for an earlier `key` is dropped.
 */
export function useLoaded<T>(
  key: string,
  read: () => Promise<T>,
  subscribe?: (changed: () => void) => Unsubscribe,
): Loaded<T> {
  const [now, set] = useState<{ key: string; data?: T; loading: boolean; error: string | null }>({
    key,
    loading: true,
    error: null,
  });
  const latest = useRef(read);
  latest.current = read;
  const flight = useRef({ turn: 0, busy: false, again: false });
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const load = useCallback((asked: boolean) => {
    const f = flight.current;
    if (f.busy) {
      f.again = true;
      if (asked) set((s) => ({ ...s, loading: true }));
      return;
    }
    f.busy = true;
    const { turn } = f;
    if (asked) set((s) => ({ ...s, loading: true }));
    const end = (change: { data: T; error: null } | { error: string }) => {
      if (turn !== f.turn) return;
      f.busy = false;
      const { again } = f;
      f.again = false;
      set((s) => ({ ...s, ...change, loading: again && s.loading }));
      if (again) load(false);
    };
    latest.current().then(
      (data) => end({ data, error: null }),
      (e: unknown) => end({ error: e instanceof Error ? e.message : String(e) }),
    );
  }, []);
  useEffect(() => {
    const f = flight.current;
    f.turn += 1;
    f.busy = false;
    f.again = false;
    set({ key, loading: true, error: null });
    load(true);
    return () => {
      f.turn += 1;
    };
  }, [key, load]);
  const watch = useRef(subscribe);
  watch.current = subscribe;
  // biome-ignore lint/correctness/useExhaustiveDependencies: another key is another stream
  useEffect(() => {
    const stop = watch.current?.(() => {
      clearTimeout(timer.current);
      timer.current = setTimeout(() => load(false), QUIET_MS);
    });
    return () => {
      clearTimeout(timer.current);
      stop?.();
    };
  }, [key, load]);
  const current = now.key === key;
  return {
    data: current ? now.data : undefined,
    loading: !current || now.loading,
    error: current ? now.error : null,
    reload: useCallback(() => load(true), [load]),
  };
}

/**
 * The client's stream begins where its own last read ended. These views read past the client, so
 * it reads once itself first; without that the stream would begin at the start of the log.
 */
export function watchAll(client: FactoryClient, changed: () => void): Unsubscribe {
  void client.listInbox().catch(() => {});
  return client.subscribe(changed);
}
export function watchRun(client: FactoryClient, runId: string, changed: () => void): Unsubscribe {
  void client.getRun(runId).catch(() => {});
  return client.subscribeRun(runId, changed);
}
