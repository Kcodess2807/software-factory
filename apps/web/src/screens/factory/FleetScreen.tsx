/** Fleet: the agents at work and what they started, and the schedules that start runs. */
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { Status } from "../../components/factory/ThreadWorkspace.tsx";
import { EmptyState } from "../../components/ui/empty-state.tsx";
import { Loading, Skeleton } from "../../components/ui/skeleton.tsx";
import { toast } from "../../components/ui/toaster.tsx";
import { useFactory, useWorkflows } from "../../data/react.tsx";
import {
  CoordinatorDagView,
  type FleetDispatchPlan,
  FleetLauncherModal,
} from "../../fleet/index.ts";
import { isFinal } from "../../model/states.ts";
import { type DesktopState, desktopBridge } from "../../workspace/desktop.ts";
import { demoHost, type WorkspaceHost } from "../../workspace/host.ts";
import { useWorkspace } from "../../workspace/use-workspace.ts";
import { launchFleet } from "../../workspace/WorkspaceScreen.tsx";
import { useFactoryData } from "./data.tsx";

const DAY_MS = 86_400_000;

/** This computer's sessions, where the page may see them. */
function useHost(): WorkspaceHost | undefined {
  const { client } = useFactory();
  const desktop = desktopBridge();
  const [state, setState] = useState<DesktopState>();
  useEffect(() => {
    if (!desktop) return;
    void desktop.state().then(setState, () => {});
    return desktop.onState(setState);
  }, [desktop]);
  return useMemo(() => {
    if (client.source === "fixtures") return demoHost();
    if (!desktop || !state || state.mode === "remote" || state.mode === "hosted") return undefined;
    return { kind: "desktop", daemon: desktop.daemon, repos: desktop.repos };
  }, [client.source, desktop, state]);
}

export function FleetScreen() {
  const host = useHost();
  // The first look at the sessions has to wait until it is known where they are
  return <Fleet key={host?.kind ?? "none"} host={host} />;
}

function Fleet({ host }: { host: WorkspaceHost | undefined }) {
  const { client, runs, scope, state } = useFactoryData();
  const navigate = useNavigate();
  const local = useWorkspace(host);
  const [launching, setLaunching] = useState(false);
  const recent = useMemo(
    () => runs.filter((r) => !isFinal(r.status) || Date.parse(r.updatedAt) > Date.now() - DAY_MS),
    [runs],
  );
  const canLaunch = client.capabilities.workItems || local.repos.length > 0;
  const launch = async (plan: FleetDispatchPlan) => {
    const { started, problems, note } = await launchFleet({
      client,
      plan,
      ...(host ? { host } : {}),
    });
    const some = `${started.length} of ${plan.variants.length} agents started`;
    if (problems.length > 0) toast.error(some, { description: problems.join(" ") });
    else toast.success(some, { description: note });
    local.reloadSessions();
  };
  if (state.loading && runs.length === 0)
    return (
      <Loading label="Loading the fleet">
        <Skeleton height={240} />
      </Loading>
    );
  return (
    <>
      <CoordinatorDagView
        runs={recent}
        sessions={local.sessions ?? []}
        onSelectNode={(node) => {
          const session = node.attachedSessions[0];
          if (node.runId) void navigate({ to: "/runs/$runId", params: { runId: node.runId } });
          else if (session) void navigate({ to: "/workspace", search: { session: session.id } });
        }}
        onCompareNodes={(left, right) => {
          if (left.runId && right.runId)
            void navigate({
              to: "/workspace",
              search: { left: left.runId, right: right.runId },
            });
          else toast.error("Only two runs can be compared, not a terminal session");
        }}
        {...(canLaunch ? { onOpenLauncher: () => setLaunching(true) } : {})}
      />
      {launching && (
        <FleetLauncherModal
          open
          onOpenChange={setLaunching}
          defaultRepo={scope.repo || (local.repos[0]?.root ?? "")}
          allowDirectLocal={local.repos.some((r) => r.directLocal)}
          onLaunch={launch}
        />
      )}
    </>
  );
}

const CRON = "schedule.cron";

/** The schedules in the running configuration. When each fired last is on the runs it started. */
export function SchedulesScreen() {
  const { client, runs } = useFactoryData();
  const flows = useWorkflows();
  const rows = (flows.data ?? []).flatMap((w) =>
    w.intake.filter((i) => i.source === CRON).map((i) => ({ workflow: w, filter: i.filter })),
  );
  return (
    <div className="sf-fv">
      <h2>Schedules</h2>
      {!client.capabilities.workflows ? (
        <EmptyState
          title="Schedules aren't reported here"
          text="This factory doesn't serve its workflows. Its schedules are in .factory/factory.yaml."
        />
      ) : flows.error && !flows.data ? (
        <EmptyState title="Couldn't load the schedules" text={flows.error} />
      ) : flows.loading ? (
        <Skeleton height={120} />
      ) : rows.length === 0 ? (
        <EmptyState
          title="Nothing runs on a schedule"
          text={`Add an intake source of the type ${CRON} to a workflow. Times are in UTC.`}
          action={
            <Link to="/config" className="sf-linkbutton">
              Open the configuration
            </Link>
          }
        />
      ) : (
        <ul className="sf-fl__threads">
          {rows.map(({ workflow, filter }) => {
            const last = runs
              .filter((r) => r.workflow.name === workflow.name && r.workItem.sourceType === CRON)
              .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
            return (
              <li key={`${workflow.name}|${filter ?? ""}`}>
                <span>
                  <strong>{workflow.name}</strong>
                  <code>{filter ?? "No time given"}</code>
                </span>
                {last ? (
                  <Link to="/runs/$runId" params={{ runId: last.id }}>
                    Last run
                  </Link>
                ) : (
                  <Status tone="neutral">No run yet</Status>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
