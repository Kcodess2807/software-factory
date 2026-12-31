/** Setup, prompts and usage: the configuration studio over this factory's own API. */
import type { ConfigSaveMode } from "@agentrail/contracts";
import { useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useMemo, useState } from "react";
import { evidenceFor } from "../../components/factory/GatesAndCommitPanel.tsx";
import {
  type Check,
  type Generate,
  type Generated,
  type StudioTab,
  YamlConfigStudio,
} from "../../components/factory/index.tsx";
import { Loading, Skeleton } from "../../components/ui/skeleton.tsx";
import type { ConfigStudioClient } from "../../data/client.ts";
import { useConnection, useFactory, useNode, useViewer, useWorkflows } from "../../data/react.tsx";
import { useHosted } from "../../hosted/context.tsx";
import { isReplica, may } from "../../model/access.ts";
import { useFactoryData, useLoaded } from "./data.tsx";
import { PRESETS, presetFiles, promptsOf, templateFile } from "./presets.ts";
import { changeOf, missingScannerIn } from "./run.ts";

const HostedSetup = lazy(() => import("../../hosted/WorkspaceSetupScreen.tsx"));

const ALL_MODES: readonly ConfigSaveMode[] = ["atomic", "pr"];
const NONE: readonly ConfigSaveMode[] = [];
export const INSTALL_GITLEAKS = "bash scripts/ci/install-gitleaks.sh";

type Scan = { at: "unknown" | "missing" | "ready"; run: string | null };
/** What the last secret scan of a run says about its scanner. Nothing else measures it. */
function useScan(runId: string | undefined) {
  const { reads } = useFactoryData();
  return useLoaded(`scan:${runId ?? ""}`, async (): Promise<Scan> => {
    const detail = runId ? await reads.run(runId) : null;
    const change = detail && changeOf(detail);
    const card =
      change && evidenceFor(detail.evidence, change.revision.runId, change.revision.hash);
    const scan = card?.gates.find((g) => g.kind === "builtin.secret_scan");
    if (!card || !scan || scan.state !== "done") return { at: "unknown", run: null };
    if (missingScannerIn(card.gates)) return { at: "missing", run: runId ?? null };
    // Another failure says nothing about whether the scanner is there
    return scan.result === "pass" || scan.result === "fail"
      ? { at: "ready", run: runId ?? null }
      : { at: "unknown", run: null };
  });
}

async function savedFiles(studio: ConfigStudioClient, wanted: (path: string) => boolean) {
  const tree = await studio.tree();
  if (!tree.ok) throw new Error(tree.error);
  return Promise.all(
    tree.value.entries
      .filter((e) => wanted(e.path))
      .map(async ({ path }) => {
        const file = await studio.readFile(path);
        if (!file.ok) throw new Error(file.error);
        return { path, content: file.value.content };
      }),
  );
}

export function SetupScreen({
  tab,
  tool,
  from,
}: {
  tab: StudioTab;
  tool?: string | undefined;
  /** The run whose check needs the tool */
  from?: string | undefined;
}) {
  const { client, me, scope, runs, newTask } = useFactoryData();
  const { serverVersion } = useFactory();
  const hosted = useHosted();
  const navigate = useNavigate();
  const viewer = useViewer();
  const node = useNode();
  const connection = useConnection();
  const studio = client.configStudio ?? null;
  const workflows = useWorkflows();
  // Without a link from a check, the newest run that was checked is the best witness
  const witness =
    from ?? runs.find((r) => r.gates.total > 0 && r.artifact && r.gates.pending === 0)?.id;
  const scan = useScan(witness);
  const hooks = useLoaded("worktree-config", async () => {
    if (!studio?.getWorktreeConfig) return null;
    const r = await studio.getWorktreeConfig();
    if (r.ok) return { digest: r.value.digest, value: r.value.config };
    if (r.status === 404 || r.status === 501) return null;
    throw new Error(r.error);
  });
  const prompts = useLoaded("prompts", async () => {
    const r = await client.listQuickCommands?.();
    return r?.ok ? promptsOf(r.value.commands) : [];
  });
  const usage = useLoaded(tab === "usage" ? "usage" : "usage:idle", async () => {
    if (tab !== "usage") return null;
    const [ledger, budgets, connections] = await Promise.all([
      client.capabilities.ledger ? client.listLedger().catch(() => null) : null,
      client.listBudgets(),
      client.listConnections(),
    ]);
    return {
      ledger,
      budgets: budgets.ok ? budgets.value : null,
      connections: connections.ok ? connections.value : null,
    };
  });
  const [saving, setSaving] = useState<{ pending: boolean; error: string | null }>({
    pending: false,
    error: null,
  });
  const mayWrite =
    !isReplica(node) && (may(viewer, "team_policy.manage") || may(viewer, "nodes.manage"));

  const checks = useMemo((): Check[] => {
    const scanned = scan.data ?? { at: "unknown", run: null };
    return [
      {
        id: "server",
        label: "Factory server",
        state:
          client.source === "fixtures"
            ? "unknown"
            : connection === "live"
              ? "ready"
              : connection === "offline"
                ? "missing"
                : "checking",
        detail:
          client.source === "fixtures"
            ? "This is demo data. No server is connected."
            : connection === "offline"
              ? "The factory doesn't answer. Start it on the machine it runs on."
              : `Connected${serverVersion ? `, version ${serverVersion}` : ""}. It ${
                  client.capabilities.agents
                    ? "runs agents and checks"
                    : "only checks pull requests"
                }.`,
        remedy: connection === "offline" ? "factory up" : null,
      },
      {
        id: "gitleaks",
        label: "Secret scanner (gitleaks)",
        state: scan.loading ? "checking" : scanned.at,
        detail:
          scanned.at === "missing"
            ? "The secret scan couldn't run because gitleaks isn't there. Install the pinned version on the machine where the checks run, then run the check again."
            : scanned.at === "ready"
              ? `The last secret scan ran, on ${scanned.run}.`
              : "No finished secret scan says whether it is there. The script installs the pinned version and checks its hash.",
        remedy: INSTALL_GITLEAKS,
      },
      {
        id: "config",
        label: "Configuration",
        state: workflows.loading
          ? "checking"
          : (workflows.data?.length ?? 0) > 0
            ? "ready"
            : client.capabilities.workflows
              ? "missing"
              : "unknown",
        detail:
          (workflows.data?.length ?? 0) > 0
            ? `${workflows.data?.map((w) => w.name).join(", ")} can run.`
            : client.capabilities.workflows
              ? "No workflow is loaded. Generate a starter under YAML Config."
              : "This factory doesn't say which workflows it loaded.",
        remedy: client.capabilities.workflows ? "factory validate" : null,
      },
      {
        id: "doctor",
        label: "This machine",
        state: "unknown",
        detail:
          "Docker, Git, agent CLIs and their logins are checked by a command on the machine itself. Its result isn't sent here.",
        remedy: "factory doctor",
      },
    ];
  }, [client, connection, serverVersion, scan.data, scan.loading, workflows]);

  const generate = async (request: Generate): Promise<Generated> => {
    if (!studio) throw new Error("This factory serves no configuration.");
    if (request.kind === "init" || request.kind === "import-symphony") {
      const r =
        request.kind === "init"
          ? await studio.init?.()
          : await studio.importSymphony?.(request.workflowMarkdown);
      if (!r) throw new Error("this client can't ask for it. Use `factory init --dry-run`.");
      if (!r.ok) throw new Error(r.error);
      return {
        files: r.value.files,
        diagnostics: r.value.warnings.map((message, i) => ({
          severity: "warning",
          path: request.kind === "init" ? ".factory/" : "WORKFLOW.md",
          pointer: "",
          code: `warning-${i + 1}`,
          message,
        })),
      };
    }
    const made =
      request.kind === "preset"
        ? presetFiles(
            request.level,
            await savedFiles(studio, (p) => p === "factory.yaml" || p.startsWith("workflows/")),
            workflows.data ?? [],
          )
        : templateFile(request.prompt, (await savedFiles(studio, (p) => p === "factory.yaml"))[0]);
    if (!made.ok) throw new Error(made.error);
    return { files: made.files, diagnostics: [] };
  };

  const reload = () => {
    setSaving({ pending: false, error: null });
    scan.reload();
    hooks.reload();
    prompts.reload();
    workflows.reload();
    if (tab === "usage") usage.reload();
  };
  const { putWorktreeConfig } = studio ?? {};
  return (
    <>
      {hosted && tab === "environment" && (
        <Suspense
          fallback={
            <Loading label="Loading the workspace setup">
              <Skeleton height={200} />
            </Loading>
          }
        >
          <HostedSetup />
        </Suspense>
      )}
      <YamlConfigStudio
        key={me.id}
        state={{
          loading: hooks.loading || (tab === "usage" && usage.loading),
          pending: saving.pending,
          error: saving.error ?? (tab === "environment" ? hooks.error : null),
          stale: false,
        }}
        repo={scope.repo}
        tab={tab}
        client={studio}
        checks={checks}
        selectedTool={tool ?? null}
        modes={mayWrite ? ALL_MODES : NONE}
        hooks={hooks.data ?? null}
        presets={PRESETS}
        workflows={workflows.data ?? []}
        prompts={prompts.data ?? []}
        connections={usage.data?.connections ?? null}
        ledger={usage.data?.ledger ?? null}
        budgets={usage.data?.budgets ?? null}
        onTab={(next) =>
          void navigate({ to: "/setup", search: next === "environment" ? {} : { tab: next } })
        }
        {...(studio && mayWrite ? { onGenerate: generate } : {})}
        {...(putWorktreeConfig && mayWrite
          ? {
              onEnvCopy: (expectedDigest, envCopy) => {
                setSaving({ pending: true, error: null });
                putWorktreeConfig({ envCopy, expectedDigest }).then(
                  (r) => {
                    // Saved or changed underneath, what is shown has to be the file as it is now
                    if (r.ok || r.status === 409) hooks.reload();
                    setSaving({ pending: false, error: r.ok ? null : r.error });
                  },
                  () =>
                    setSaving({
                      pending: false,
                      error: "The connection dropped, so the list may have been saved. Reload.",
                    }),
                );
              },
            }
          : {})}
        onUsePrompt={({ title, body, repo }) =>
          newTask({
            text: body ? `${title}\n\n${body}` : title,
            ...(repo ? { repo } : {}),
          })
        }
        {...(from
          ? {
              onReturnToGate: () =>
                void navigate({
                  to: "/runs/$runId",
                  params: { runId: from },
                  search: { view: "gates" },
                }),
            }
          : {})}
        onReload={reload}
      />
    </>
  );
}
