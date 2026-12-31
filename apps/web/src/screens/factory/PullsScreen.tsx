/** Pull requests: what the factory opened or checked, their checks, the queue and CI Steward. */
import type { RunSummary } from "@agentrail/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { PullRequestHub } from "../../components/factory/index.tsx";
import type { FactoryClient } from "../../data/client.ts";
import { useFactoryData } from "./data.tsx";
import { collisionsOf, isWatched, type Known, pullOf, pullRuns, queueOf } from "./pulls.ts";
import type { Reads } from "./reads.ts";

const AT_ONCE = 4;
const STEWARD_MS = 30_000;

/**
 * The parts of a pull request only its run knows: files, branch, open approval and CI Steward.
 * Each run is read once, and again only after it changed, a few at a time.
 */
function useKnown(client: FactoryClient, reads: Reads, runs: readonly RunSummary[], turn: number) {
  const [known, set] = useState<ReadonlyMap<string, Known>>(new Map());
  const [loading, setLoading] = useState(true);
  const done = useRef(new Map<string, string>());
  const watched = useMemo(() => runs.filter(isWatched), [runs]);
  useEffect(() => {
    let current = true;
    const stamp = (r: RunSummary) => `${r.updatedAt}|${turn}`;
    const waiting = watched.filter((r) => done.current.get(r.id) !== stamp(r));
    const next = async (): Promise<void> => {
      const run = waiting.shift();
      if (!run || !current) return;
      const [detail, steward] = await Promise.all([
        reads.run(run.id).catch(() => null),
        client.getCiSteward?.(run.id),
      ]);
      if (!current) return;
      if (detail) done.current.set(run.id, stamp(run));
      set((was) =>
        new Map(was).set(run.id, { detail, steward: steward?.ok ? steward.value : null }),
      );
      return next();
    };
    void Promise.all(Array.from({ length: AT_ONCE }, next)).then(() => {
      if (current) setLoading(false);
    });
    return () => {
      current = false;
    };
  }, [client, reads, watched, turn]);
  // CI Steward works between the run's own events
  const active = useMemo(
    () => watched.filter((r) => known.get(r.id)?.steward?.enabled).map((r) => r.id),
    [watched, known],
  );
  const ids = active.join(" ");
  useEffect(() => {
    if (!ids || !client.getCiSteward) return;
    let current = true;
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      for (const id of ids.split(" "))
        void client.getCiSteward?.(id).then((r) => {
          if (current && r.ok)
            set((was) =>
              new Map(was).set(id, { detail: was.get(id)?.detail ?? null, steward: r.value }),
            );
        });
    }, STEWARD_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [client, ids]);
  return { known, loading };
}

export function PullsScreen() {
  const { client, reads, runs: all, inbox, state, reload } = useFactoryData();
  const navigate = useNavigate({ from: "/prs" });
  const { tab = "list" } = useSearch({ from: "/prs" });
  const [turn, setTurn] = useState(0);
  const runs = useMemo(() => pullRuns(all), [all]);
  const { known, loading } = useKnown(client, reads, runs, turn);
  const pulls = useMemo(
    () => runs.flatMap((r) => pullOf(r, known.get(r.id), inbox) ?? []),
    [runs, known, inbox],
  );
  const { actCiSteward } = client;
  return (
    <PullRequestHub
      state={{ ...state, loading: state.loading || (runs.length > 0 && loading) }}
      tab={tab}
      pulls={pulls}
      queue={queueOf(runs, pulls)}
      collisions={loading && runs.length > 0 ? null : collisionsOf(runs, pulls, known)}
      onTab={(next) => void navigate({ search: next === "list" ? {} : { tab: next } })}
      onThread={(runId) => void navigate({ to: "/runs/$runId", params: { runId } })}
      onReview={(runId, review) =>
        void navigate({ to: "/runs/$runId", params: { runId }, search: { review } })
      }
      {...(actCiSteward ? { onSteward: actCiSteward } : {})}
      onReload={() => {
        setTurn((n) => n + 1);
        reload();
      }}
    />
  );
}
