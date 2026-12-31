/** Threads: the runs of the repository in scope, and the ones nobody recorded a repository for. */
import type { RunSummary } from "@agentrail/contracts";
import { Link, Navigate } from "@tanstack/react-router";
import { useState } from "react";
import { placeRuns } from "../../components/factory/FactoryShell.tsx";
import { ThreadWorkspace } from "../../components/factory/index.tsx";
import { Status } from "../../components/factory/ThreadWorkspace.tsx";
import { Button } from "../../components/ui/button.tsx";
import { TextField } from "../../components/ui/text-field.tsx";
import { useNow } from "../../data/react.tsx";
import { relative } from "../../lib/format.ts";
import { isFinal, RUN_STATE_LABEL, semanticOfRun } from "../../model/states.ts";
import { desktopBridge } from "../../workspace/desktop.ts";
import { useFactoryData } from "./data.tsx";
import { byRecent } from "./run.ts";

/**
 * `/` is Threads. The desktop app still opens `/` for its inbox links, its menu bar and a finished
 * notification, so there it keeps leading to what needs you.
 */
export const StartScreen = () =>
  desktopBridge() ? <Navigate to="/inbox" replace /> : <ThreadsScreen />;

const PAGE = 40;

export function ThreadsScreen() {
  const { runs, scope, state, me, onAct, newTask, reload } = useFactoryData();
  const [find, setFind] = useState("");
  const [shown, setShown] = useState(PAGE);
  const now = useNow(30_000);
  const place = placeRuns([{ ...scope, runId: null }]);
  const words = find.toLowerCase().split(/\s+/).filter(Boolean);
  const mine = byRecent(runs).filter(
    (r) =>
      (r.artifact?.git?.repo ?? place(r) ?? scope.repo) === scope.repo &&
      words.every((w) => `${r.workItem.title} ${r.id}`.toLowerCase().includes(w)),
  );
  const open = mine.filter((r) => !isFinal(r.status));
  const done = mine.filter((r) => isFinal(r.status));
  if (runs.length === 0)
    return (
      <ThreadWorkspace
        state={state}
        scope={{ ...scope, runId: null }}
        detail={null}
        messages={[]}
        choices={[]}
        choice={null}
        sources={[]}
        plan={null}
        steps={[]}
        context={null}
        onChoice={() => {}}
        onReview={() => {}}
        onNewTask={() => newTask({})}
        canGuide={false}
        canAnswer={false}
        onAct={onAct}
        onReload={reload}
      />
    );
  return (
    <div className="sf-fv" aria-busy={state.loading}>
      <div className="sf-fl__find">
        <h2>Threads</h2>
        <TextField
          aria-label="Search threads"
          placeholder="Search threads"
          size="sm"
          value={find}
          onChange={(e) => setFind(e.target.value)}
        />
      </div>
      <ThreadList title="Open" runs={open} me={me.id} now={now} />
      <ThreadList title="Finished" runs={done.slice(0, shown)} me={me.id} now={now} />
      {done.length > shown && (
        <Button size="sm" variant="secondary" onClick={() => setShown((n) => n + PAGE)}>
          Show more
        </Button>
      )}
      {mine.length === 0 && (
        <p className="sf-muted" role="status">
          No thread matches.
        </p>
      )}
    </div>
  );
}

function ThreadList({
  title,
  runs,
  me,
  now,
}: {
  title: string;
  runs: readonly RunSummary[];
  me: string;
  now: number;
}) {
  if (runs.length === 0) return null;
  return (
    <section aria-label={title} className="sf-fv__stack">
      <h3>{title}</h3>
      <ul className="sf-fl__threads">
        {runs.map((r) => (
          <li key={r.id}>
            <Link to="/runs/$runId" params={{ runId: r.id }}>
              <strong>{r.workItem.title}</strong>
              <span className="sf-muted">
                {r.requester?.id === me
                  ? "You"
                  : (r.requester?.displayName ?? r.requester?.id ?? "Unknown")}{" "}
                · {r.workflow.name} · {relative(Date.parse(r.updatedAt), now)}
              </span>
            </Link>
            <Status tone={semanticOfRun(r.status)}>{RUN_STATE_LABEL[r.status]}</Status>
          </li>
        ))}
      </ul>
    </section>
  );
}
