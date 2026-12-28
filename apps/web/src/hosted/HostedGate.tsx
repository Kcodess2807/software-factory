import { RouterProvider } from "@tanstack/react-router";
import { lazy, Suspense, useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { Loading } from "@/components/ui/skeleton";
import { type Connected, connectHostedWorkspace, type HttpClient } from "@/data/http-client";
import { FactoryProvider, NodeProvider } from "@/data/react";
import type { SelectEnv } from "@/data/select";
import { router } from "../router.tsx";
import { desktopBridge } from "../workspace/desktop.ts";
import AcceptInviteScreen, { isInvitePath } from "./AcceptInviteScreen.tsx";
import {
  createHostedClient,
  type HostedSessionResponse,
  missingSetupSteps,
  type WorkspaceSummary,
} from "./client.ts";
import { HostedContext, type ResourceCount, useHostedAction } from "./context.tsx";
import { parseWebRunHandoff, resolveWebRunHandoff } from "./handoff.ts";
import { landingVisible } from "./landing.ts";
import RunnerApproveScreen, { isRunnerApprovalPath } from "./RunnerApproveScreen.tsx";
import "./hosted.css";

const HostedAuthScreen = lazy(() => import("./HostedAuthScreen.tsx"));
const CreateWorkspaceScreen = lazy(() => import("./CreateWorkspaceScreen.tsx"));
const HostedLanding = lazy(() => import("./HostedLanding.tsx"));

type FactoryEnv = Pick<SelectEnv, "fetch" | "EventSource">;

// A new document discards run data, pending queries and SSE connections from the old workspace.
const openApp = (path: string) => window.location.replace(path);

export function HostedGate({ initial, env }: { initial: HostedSessionResponse; env: FactoryEnv }) {
  const [client] = useState(() => createHostedClient(env.fetch));
  const [workspace, setWorkspace] = useState(initial.activeWorkspace);
  const [creating, setCreating] = useState(false);
  // The landing's own sign-in action opens the auth screen in place instead of navigating.
  const [showSignIn, setShowSignIn] = useState(
    () => !landingVisible(window.location.pathname, window.location.search),
  );
  const [handoff] = useState(() => parseWebRunHandoff(window.location.pathname));
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const updateCount = useCallback((kind: ResourceCount, count: number) => {
    setWorkspace((current) =>
      current && current[kind] !== count ? { ...current, [kind]: count } : current,
    );
  }, []);
  const openWorkspace = (selected: WorkspaceSummary) =>
    openApp(missingSetupSteps(selected).length === 0 ? "/" : "/setup");
  const selectWorkspace = async (id: string) =>
    openWorkspace((await client.selectWorkspace(id)).workspace);
  const signOut = async () => {
    await client.logout();
    const desktop = desktopBridge();
    if (desktop) {
      await desktop.hosted.signOut();
      return;
    }
    openApp("/");
  };

  useEffect(() => {
    if (!handoff || !initial.user) return;
    const target = resolveWebRunHandoff(handoff, initial.workspaces, workspace?.id);
    if (target.status === "workspace_unavailable") {
      setHandoffError("You do not have access to this workspace or it is unavailable.");
      return;
    }
    let active = true;
    void (async () => {
      try {
        if (target.workspaceToSelect) await client.selectWorkspace(target.workspaceToSelect);
        if (active) openApp(target.path);
      } catch {
        if (active) {
          setHandoffError("Could not switch to the requested workspace. Please try again.");
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [client, handoff, initial.user, initial.workspaces, workspace?.id]);

  if (!initial.user) {
    // The approval route always needs a session first, even when the landing heuristic changes.
    if (showSignIn || isRunnerApprovalPath(window.location.pathname)) {
      return (
        <Suspense fallback={<HostedLoading />}>
          <HostedAuthScreen
            client={client}
            providers={initial.ssoProviders.filter(
              ({ startUrl }) => typeof startUrl === "string" && startUrl.length > 0,
            )}
            onSignedIn={() => {
              // Keep the current URL across sign-in, including an invitation's fragment.
              window.location.reload();
            }}
          />
        </Suspense>
      );
    }
    return (
      <Suspense fallback={<HostedLoading />}>
        <HostedLanding onSignIn={() => setShowSignIn(true)} />
      </Suspense>
    );
  }
  if (isInvitePath(window.location.pathname)) {
    return (
      <AcceptInviteScreen
        client={client}
        email={initial.user.email}
        token={window.location.hash.slice(1)}
        onAccepted={openWorkspace}
        onSwitchAccount={async () => {
          await client.logout();
          // Reload in place: the invitation link must survive the sign-in.
          window.location.reload();
        }}
      />
    );
  }
  if (isRunnerApprovalPath(window.location.pathname)) {
    return (
      <RunnerApproveScreen
        client={client}
        workspaces={initial.workspaces}
        activeWorkspaceId={workspace?.id}
      />
    );
  }
  if (handoffError) {
    return (
      <div className="sf-page" style={{ padding: 24 }}>
        <h2>Workspace unavailable</h2>
        <p>{handoffError}</p>
        <Button onClick={() => openApp("/")}>Return to Inbox</Button>
      </div>
    );
  }
  if (handoff) return <HostedLoading />;
  if (!workspace || creating) {
    return (
      <Suspense fallback={<HostedLoading />}>
        <CreateWorkspaceScreen
          client={client}
          user={initial.user}
          workspaces={initial.workspaces}
          onCreate={() => openApp("/setup")}
          onSelect={selectWorkspace}
          onSignOut={signOut}
          onCancel={workspace ? () => setCreating(false) : undefined}
        />
      </Suspense>
    );
  }

  return (
    <HostedContext.Provider
      value={{
        client,
        workspace,
        workspaces: initial.workspaces,
        user: initial.user,
        executorMode: initial.executorMode,
        updateCount,
        createWorkspace: () => setCreating(true),
        selectWorkspace,
        signOut,
      }}
    >
      <HostedFactory workspaceId={workspace.id} env={env} onSignOut={signOut} />
    </HostedContext.Provider>
  );
}

function HostedLoading() {
  return <Loading className="sf-page" label="Connecting to your workspace" />;
}

function HostedFactory({
  workspaceId,
  env,
  onSignOut,
}: {
  workspaceId: string;
  env: FactoryEnv;
  onSignOut: () => Promise<void>;
}) {
  const [connection, setConnection] = useState<Connected>();
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry reconnects to the workspace with the same browser settings.
  useEffect(() => {
    let current = true;
    let connected: Connected | undefined;
    const { fetch, EventSource } = env;
    if (!EventSource) return;
    void connectHostedWorkspace(workspaceId, { fetch, EventSource }).then((result) => {
      connected = result;
      if (current) setConnection(result);
      else if (result.ok) result.client.close();
    });
    return () => {
      current = false;
      if (connected?.ok) connected.client.close();
    };
  }, [workspaceId, env, attempt]);

  if (env.EventSource && !connection) return <HostedLoading />;
  if (!connection?.ok) {
    return (
      <ConnectionProblem
        message={connection?.error ?? "This browser does not support event streams."}
        onSignOut={onSignOut}
        onRetry={
          env.EventSource
            ? () => {
                setConnection(undefined);
                setAttempt((n) => n + 1);
              }
            : undefined
        }
      />
    );
  }
  return (
    <ConnectedWorkspace
      client={connection.client}
      version={connection.health.version}
      onSignOut={onSignOut}
    />
  );
}

function ConnectedWorkspace({
  client,
  version,
  onSignOut,
}: {
  client: HttpClient;
  version: string;
  onSignOut: () => Promise<void>;
}) {
  const refusal = useSyncExternalStore(client.subscribeRefusal, client.refusal, client.refusal);
  if (refusal) {
    return (
      <ConnectionProblem
        message="Reload the page to reconnect to your workspace."
        onRetry={() => window.location.reload()}
        onSignOut={onSignOut}
      />
    );
  }
  return (
    <FactoryProvider client={client} serverVersion={version}>
      <NodeProvider>
        <RouterProvider router={router} />
      </NodeProvider>
    </FactoryProvider>
  );
}

function ConnectionProblem({
  message,
  onRetry,
  onSignOut,
}: {
  message: string;
  onRetry?: () => void;
  onSignOut: () => Promise<void>;
}) {
  const action = useHostedAction();
  return (
    <main className="sf-page sf-hosted-entry">
      <h1>Couldn't open your workspace</h1>
      <p className="sf-muted">{message}</p>
      <div className="sf-hosted-actions">
        {onRetry && (
          <Button disabled={action.busy} onClick={onRetry}>
            Try again
          </Button>
        )}
        <Button
          variant="secondary"
          disabled={action.busy}
          onClick={() => void action.run(onSignOut)}
        >
          Sign out
        </Button>
      </div>
      {action.error && <p role="alert">{action.error}</p>}
    </main>
  );
}
