/**
 * New work item (§8): describe the work, see the cost estimate with its range and basis, then
 * start the run. A retried submission may recover a run the server already started.
 */
import type { QuickCommandView } from "@agentrail/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { WorkItemForm } from "../components/agent/WorkItemForm.tsx";
import { SetupChecklist } from "../components/SetupChecklist.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { EmptyState } from "../components/ui/empty-state.tsx";
import { toast } from "../components/ui/toaster.tsx";
import { useFactory, useNode, useViewer, useWorkflows } from "../data/react.tsx";
import {
  canStartHostedWork,
  type HostedSessionResponse,
  type ModelKeyView,
  missingSetupSteps,
} from "../hosted/client.ts";
import {
  modelProviders,
  readModelKeys,
  readRepos,
  useHosted,
  useHostedWorkspace,
  useWorkspaceQuery,
} from "../hosted/context.tsx";
import { isReplica, mayCreateWork, replicaText, roleNeeded } from "../model/access.ts";
import { computeSetupProgress } from "../model/setup.ts";
import {
  applyQuickCommand,
  canSubmit,
  EMPTY_DRAFT,
  type EstimateState,
  requestKey,
  requestOf,
  type WorkItemDraft,
} from "../model/work-item.ts";

/**
 * Team mode: starting work needs the requester role, and a read replica starts nothing; both are
 * told why instead of a form the server would refuse. Solo: the form, as before.
 */
export function NewWorkItemScreen({
  initialQuickCommandId,
}: {
  initialQuickCommandId?: string;
} = {}) {
  const viewer = useViewer();
  const node = useNode();
  const hosted = useHosted();
  const hostedReadOnly = hosted !== null && !canStartHostedWork(hosted.workspace.role);
  if (hostedReadOnly || !mayCreateWork(viewer, node))
    return (
      <div className="sf-page sf-page--narrow">
        <EmptyState
          title="You can't start work here"
          text={
            hostedReadOnly
              ? "Workspace owners, admins and maintainers can start work."
              : isReplica(node)
                ? replicaText(node)
                : roleNeeded("work_items.create")
          }
          action={<Link to="/work-items">Back to the work items</Link>}
          tall
        />
      </div>
    );
  return hosted ? (
    <HostedWorkItemForm initialQuickCommandId={initialQuickCommandId} />
  ) : (
    <NewWorkItemForm initialQuickCommandId={initialQuickCommandId} />
  );
}

function HostedWorkItemForm({ initialQuickCommandId }: { initialQuickCommandId?: string }) {
  const { client, workspace, executorMode } = useHostedWorkspace();
  const navigate = useNavigate();
  const keys = useWorkspaceQuery(client, workspace.id, readModelKeys);
  const repos = useWorkspaceQuery(client, workspace.id, readRepos);
  const onlineRunnerCount = workspace.onlineRunnerCount ?? 0;
  const counts = {
    modelKeyCount: keys.data?.length ?? workspace.modelKeyCount,
    repoCount: repos.data?.length ?? workspace.repoCount,
    onlineRunnerCount,
  };
  const missing = missingSetupSteps(counts);
  if (missing.length > 0) {
    return (
      <div className="sf-page sf-page--narrow">
        <h1>New work item</h1>
        <SetupChecklist
          progress={computeSetupProgress(counts)}
          title="Finish workspace setup"
          onSelectSection={(section) =>
            void navigate({ to: "/setup", hash: section === "runner" ? "local-runner" : undefined })
          }
        />
      </div>
    );
  }
  const error = keys.error || repos.error;
  if (!keys.data || !repos.data) {
    return (
      <div className="sf-page sf-page--narrow">
        <h1>New work item</h1>
        {error ? (
          <div className="sf-hosted-actions">
            <p role="alert">{error}</p>
            <Button
              variant="secondary"
              onClick={() => {
                if (keys.error) keys.retry();
                if (repos.error) repos.retry();
              }}
            >
              Retry
            </Button>
          </div>
        ) : (
          <p role="status" className="sf-muted">
            Loading workspace credentials and repositories…
          </p>
        )}
      </div>
    );
  }
  const repositories = [...new Set(repos.data.map((repo) => repo.fullName))];
  return (
    <NewWorkItemForm
      repositories={repositories}
      modelKey={keys.data[0]}
      execution={onlineRunnerCount > 0 ? "local_runner" : executorMode}
      initialQuickCommandId={initialQuickCommandId}
    />
  );
}

type ExecutionMode = HostedSessionResponse["executorMode"] | "local_runner";
const executionLabels: Record<ExecutionMode, string> = {
  local_runner: "Local runner (online)",
  simulated: "Simulated preview",
  e2b: "E2B sandbox",
  vercel: "Vercel sandbox",
  byo_worker: "BYO worker",
};

function NewWorkItemForm({
  repositories,
  modelKey,
  execution,
  initialQuickCommandId,
}: {
  repositories?: readonly string[];
  modelKey?: ModelKeyView;
  execution?: ExecutionMode;
  initialQuickCommandId?: string;
}) {
  const { client } = useFactory();
  const navigate = useNavigate();
  const flows = useWorkflows();
  const [draft, setDraft] = useState<WorkItemDraft>(() => ({
    ...EMPTY_DRAFT,
    repo: repositories?.[0] ?? "",
  }));
  const [estimate, setEstimate] = useState<EstimateState>({ status: "none" });
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [quickCommands, setQuickCommands] = useState<QuickCommandView[]>([]);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!client.listQuickCommands) return;
    void client.listQuickCommands().then((res) => {
      if (cancelled || !res.ok) return;
      setQuickCommands(res.value.commands);
      if (initialQuickCommandId) {
        const match = res.value.commands.find((c) => c.id === initialQuickCommandId);
        if (match) {
          setActivePresetId(match.id);
          setDraft((prev) => applyQuickCommand(prev, match));
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [client, initialQuickCommandId]);

  const ask = async () => {
    setTried(true);
    const forKey = requestKey(draft);
    setEstimate({ status: "loading", forKey });
    const r = await client.estimate(requestOf(draft));
    // Keep the answer only if it is still the latest question
    setEstimate((now) =>
      now.status === "loading" && now.forKey === forKey
        ? r.ok
          ? { status: "ready", forKey, estimate: r.value }
          : { status: "failed", forKey, error: r.error }
        : now,
    );
  };

  const start = async () => {
    if (!canSubmit(draft, estimate).enabled) return;
    setBusy(true);
    const r = await client.createWorkItem(requestOf(draft));
    setBusy(false);
    if (!r.ok) return toast.error("Not started", { description: r.error });
    if (r.value.duplicate) toast.info("Opening the existing run for this request");
    else toast.success("Run started", { description: "Triage comes first." });
    navigate({ to: "/runs/$runId", params: { runId: r.value.runId } });
  };

  // Only workflows a person can start from here: the ones that take web requests
  const names = (flows.data ?? [])
    .filter((w) => w.intake.some((i) => i.source.startsWith("web")))
    .map((w) => w.name);

  return (
    <div className="sf-page sf-page--narrow">
      <nav className="sf-crumbs" aria-label="Breadcrumb">
        <Link to="/work-items">Work items</Link> <span aria-hidden="true">/</span> New
      </nav>
      <header className="sf-page__head">
        <h1>New work item</h1>
      </header>
      <p className="sf-muted">
        An agent triages the work, plans it when needed, and implements the change. Verification
        gates check the result before you approve it for merging.
      </p>
      {(execution || modelKey) && (
        <section className="sf-form__estimate" aria-label="Run configuration">
          <div className="sf-hosted-actions">
            {execution && (
              <Badge tone={execution === "local_runner" ? "success" : "info"}>
                {executionLabels[execution]}
              </Badge>
            )}
            {modelKey && (
              <Badge tone="info">
                BYO · {modelKey.label || modelProviders[modelKey.provider]} · {modelKey.maskedKey}
              </Badge>
            )}
          </div>
          {execution === "local_runner" && (
            <p className="sf-muted">Uses a signed-in Claude / Codex CLI or a workspace key.</p>
          )}
        </section>
      )}
      {quickCommands.length > 0 && (
        <section className="sf-stack" aria-label="Quick commands" data-quick-commands>
          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between" }}>
            <strong>Quick commands</strong>
            <span className="sf-muted" style={{ fontSize: "0.8rem" }}>
              Declared in <code>.factory/factory.yaml</code>
            </span>
          </div>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
              gap: "0.5rem",
            }}
          >
            {quickCommands.map((cmd) => {
              const selected = activePresetId === cmd.id;
              return (
                <button
                  key={cmd.id}
                  type="button"
                  data-quick-command={cmd.id}
                  onClick={() => {
                    setActivePresetId(cmd.id);
                    setDraft((prev) => applyQuickCommand(prev, cmd, names));
                    toast.info(`Loaded preset: ${cmd.label}`);
                  }}
                  style={{
                    textAlign: "left",
                    padding: "0.65rem 0.75rem",
                    borderRadius: "var(--sf-radius)",
                    border: selected ? "1px solid var(--sf-primary)" : "1px solid var(--sf-border)",
                    background: "var(--sf-surface)",
                    color: "var(--sf-ink)",
                    cursor: "pointer",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "0.5rem",
                    }}
                  >
                    <strong style={{ fontSize: "0.875rem" }}>{cmd.label}</strong>
                    {cmd.riskTier && (
                      <Badge
                        tone={
                          cmd.riskTier === "high"
                            ? "danger"
                            : cmd.riskTier === "medium"
                              ? "warning"
                              : "success"
                        }
                      >
                        {cmd.riskTier}
                      </Badge>
                    )}
                  </div>
                  {cmd.description && (
                    <p
                      className="sf-muted"
                      style={{ margin: "0.25rem 0 0", fontSize: "0.8rem", lineHeight: 1.35 }}
                    >
                      {cmd.description}
                    </p>
                  )}
                </button>
              );
            })}
          </div>
        </section>
      )}
      <WorkItemForm
        draft={draft}
        onChange={setDraft}
        estimate={estimate}
        workflows={names}
        repositories={repositories}
        showErrors={tried}
        busy={busy}
        onEstimate={ask}
        onSubmit={start}
      />
    </div>
  );
}
