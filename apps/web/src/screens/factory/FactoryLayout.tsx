/**
 * The one frame of the app: the factory shell around the routed page, fed with what the server
 * reports. It uses the app's router, theme and session, and adds none of its own.
 */
import type {
  HealthResponse,
  MeResponse,
  WorkItemCreated,
  WorktreeResourceView,
} from "@agentrail/contracts";
import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { DESTINATION_PATHS } from "../../components/factory/FactoryShell.tsx";
import {
  type Choice,
  type Draft,
  FactoryShell,
  type Launch,
  type Scope,
  type Surface,
} from "../../components/factory/index.tsx";
import { keyOf, useKept } from "../../components/factory/ThreadWorkspace.tsx";
import { ReplicaBannerView } from "../../components/team/ReplicaBanner.tsx";
import { Badge } from "../../components/ui/badge.tsx";
import { Toaster } from "../../components/ui/toaster.tsx";
import type { Capabilities } from "../../data/client.ts";
import {
  useConnection,
  useFactory,
  useMe,
  useNode,
  useNow,
  usePeople,
  useViewer,
} from "../../data/react.tsx";
import { canStartHostedWork } from "../../hosted/client.ts";
import { readRepos, useHosted } from "../../hosted/context.tsx";
import { maySeeNodes, replicaBanner, type Viewer } from "../../model/access.ts";
import { DesktopAccount } from "../../shell/DesktopAccount.tsx";
import { usePrefs } from "../../theme/prefs.tsx";
import { desktopBridge } from "../../workspace/desktop.ts";
import { type FactoryData, FactoryDataContext, useLoaded, viewState, watchAll } from "./data.tsx";
import { type Reads, readsOf, sendAction } from "./reads.ts";
import {
  type FactoryFile,
  isSlug,
  readFactoryFile,
  reposOf,
  runOfPath,
  scopesOf,
  surfaceOf,
} from "./scopes.ts";

// Only a hosted workspace has these
const OnboardingBanner = lazy(() =>
  import("../../hosted/OnboardingBanner.tsx").then((m) => ({ default: m.OnboardingBanner })),
);
const WorkspaceSwitcher = lazy(() =>
  import("../../hosted/WorkspaceSwitcher.tsx").then((m) => ({ default: m.WorkspaceSwitcher })),
);

const NO_FILE: FactoryFile = { name: null, repos: [], mode: null };

/** The signed-in person as the API names them, from what the client keeps of that answer. */
export const meOf = (me: { id: string; name: string }, viewer: Viewer): MeResponse => ({
  kind: "user",
  id: me.id,
  displayName: me.name,
  ...(viewer.mode === "team"
    ? { mode: "team", roles: [...viewer.roles], can: [...(viewer.can ?? [])] }
    : {}),
  ...(viewer.via ? { via: viewer.via } : {}),
  ...(viewer.identity ? { identity: viewer.identity } : {}),
});

/** The provider id of the only choice there is: whatever the repository's workflow names. */
const WORKFLOW = "workflow";

/**
 * How a task can run. The server starts the workflow, and the workflow names the agent and the
 * model, so that is the one choice, in the one mode the configured pool has.
 */
export function choicesOf(
  repos: readonly string[],
  mode: Choice["mode"],
  unavailable: string | null,
): Choice[] {
  return repos.map((repo) => ({
    repo,
    mode,
    providerId: WORKFLOW,
    label: "The agent and model its workflow names",
    unavailable,
  }));
}

/**
 * Starts a task exactly as shown, or refuses. The API has no field for a worktree or for another
 * way of running, and leaving either out would start something else than what was asked for.
 */
export async function createTask(
  client: Pick<FactoryData["client"], "createWorkItem">,
  { item, scope, choice }: Launch,
  offered: readonly Choice[],
) {
  const refuse = (error: string) => ({
    ok: false as const,
    code: "not_applicable" as const,
    error,
  });
  if (scope.worktree)
    return refuse("This factory gives each task a worktree of its own. Choose “Not tied to one”.");
  if (
    !offered.some(
      (c) =>
        c.repo === choice.repo &&
        c.mode === choice.mode &&
        c.providerId === choice.providerId &&
        c.unavailable === null,
    )
  )
    return refuse("This way of running isn't offered any more. Choose again.");
  const { repo, ...rest } = item;
  const r = await client.createWorkItem(repo && isSlug(repo) ? { ...rest, repo } : rest);
  return r.ok
    ? ({ ok: true, ...r.value } satisfies WorkItemCreated)
    : { ok: false as const, error: r.error };
}

type Places = { file: FactoryFile; hosted: string[]; worktrees: WorktreeResourceView[] };

/** What rarely changes: the configuration, the hosted repositories and the worktrees on disk. */
function usePlaces(): Places {
  const { client } = useFactory();
  const hosted = useHosted();
  const hostedClient = hosted?.client;
  const workspaceId = hosted?.workspace.id;
  const loaded = useLoaded(`places:${workspaceId ?? ""}`, async (): Promise<Places> => {
    const [file, repos, resources] = await Promise.all([
      client.configStudio?.readFile("factory.yaml"),
      hostedClient && workspaceId ? readRepos(hostedClient, workspaceId).catch(() => []) : [],
      client.resources?.get(),
    ]);
    return {
      file: file?.ok ? readFactoryFile(file.value.content) : NO_FILE,
      hosted: repos.map((r) => r.fullName),
      worktrees: resources?.ok ? resources.value.worktrees : [],
    };
  });
  return loaded.data ?? { file: NO_FILE, hosted: [], worktrees: [] };
}

export function FactoryLayout() {
  const { client, serverVersion } = useFactory();
  const { theme, setTheme } = usePrefs();
  const navigate = useNavigate();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const person = useMe();
  const viewer = useViewer();
  const node = useNode();
  const hosted = useHosted();
  const connection = useConnection();
  const workspaceId = hosted?.workspace.id;
  const reads: Reads = useMemo(
    () => readsOf(client, (input, init) => window.fetch(input, init), workspaceId),
    [client, workspaceId],
  );
  const { reload: reloadLists, ...lists } = useLoaded(
    `lists:${person.id}`,
    async () => {
      const [runs, inbox] = await Promise.all([reads.runs(), reads.inbox()]);
      return { runs, inbox };
    },
    (changed) => watchAll(client, changed),
  );
  const runs = useMemo(() => lists.data?.runs ?? [], [lists.data]);
  const inbox = useMemo(() => lists.data?.inbox ?? [], [lists.data]);
  const places = usePlaces();
  const me = useMemo(() => meOf(person, viewer), [person, viewer]);

  const repos = useMemo(() => {
    const known = reposOf(runs, [...places.hosted, ...places.file.repos]);
    // A checkout without a forge still is a repository. It goes by its factory's name.
    return known.length > 0 || !places.file.name ? known : [places.file.name];
  }, [runs, places]);
  const scopes = useMemo(
    () => scopesOf(repos, places.worktrees, runs),
    [repos, places.worktrees, runs],
  );
  const [picked, pick] = useState<{ repo: string; worktree: string | null } | null>(null);
  const runId = runOfPath(path);
  const scope = useMemo<Scope>(() => {
    const at =
      scopes.find(
        (s) => s.repo === picked?.repo && (s.worktree?.path ?? null) === picked.worktree,
      ) ??
      scopes.find((s) => s.repo === picked?.repo) ??
      scopes[0];
    // A link to a run leads to its repository, whatever was open before
    const repo = runs.find((r) => r.id === runId)?.artifact?.git?.repo ?? at?.repo ?? "";
    return { repo, worktree: at?.repo === repo ? at.worktree : null, runId };
  }, [scopes, picked, runs, runId]);

  const mode: Choice["mode"] =
    hosted && (hosted.executorMode === "e2b" || hosted.executorMode === "vercel")
      ? "cloud-microvm"
      : (places.file.mode ?? "local-isolated");
  const barred =
    hosted && !canStartHostedWork(hosted.workspace.role)
      ? "Your role in this workspace doesn't start tasks."
      : null;
  const choices = useMemo(() => choicesOf(repos, mode, barred), [repos, mode, barred]);

  const health: HealthResponse | null =
    connection === "offline"
      ? null
      : {
          ok: true,
          version: serverVersion ?? "demo data",
          mode: "local",
          capabilities: client.capabilities.agents ? ["verify", "agents"] : ["verify"],
          ...(node ? { node } : {}),
        };

  const goTo = useCallback(
    (surface: Surface, to: Scope) => {
      pick({ repo: to.repo, worktree: to.worktree?.path ?? null });
      if (to.runId && surface === "threads")
        void navigate({ to: "/runs/$runId", params: { runId: to.runId } });
      else if (to.runId && surface === "needs")
        void navigate({ to: "/inbox", search: { run: to.runId } });
      else void navigate({ to: DESTINATION_PATHS[surface] });
    },
    [navigate],
  );
  const state = viewState(lists);
  const shared = useMemo(
    () => ({
      client,
      reads,
      me,
      scope,
      runs,
      inbox,
      state: viewState({ loading: lists.loading, error: lists.error }),
      reload: reloadLists,
      onAct: async (id: string, request: Parameters<FactoryData["onAct"]>[1]) =>
        sendAction(client, id, request),
    }),
    [client, reads, me, scope, runs, inbox, lists.loading, lists.error, reloadLists],
  );
  const surface = surfaceOf(path, runs.length > 0);

  return (
    <div className="sf-app sf-fl">
      {hosted && (
        <Suspense>
          <OnboardingBanner />
        </Suspense>
      )}
      <SessionBar />
      <FactoryShell
        state={state}
        health={health}
        viewer={me}
        scope={scope}
        scopes={scopes}
        choices={choices}
        current={surface}
        runs={runs}
        inbox={inbox}
        theme={theme}
        onTheme={setTheme}
        onNavigate={goTo}
        onReload={reloadLists}
        {...(client.resolveSources
          ? {
              onResolveSources: async (repo: string, urls: string[]) => {
                const r = await client.resolveSources?.({ repo, urls });
                if (!r?.ok) throw new Error(r?.error);
                return r.value.sources;
              },
            }
          : {})}
        {...(client.capabilities.workItems
          ? { onCreate: (launch: Launch) => createTask(client, launch, choices) }
          : {})}
      >
        <Page shared={shared} surface={surface} />
      </FactoryShell>
      <Toaster position="bottom-right" />
    </div>
  );
}

/** Inside the shell, where the drafts it keeps can be reached. */
function Page({ shared, surface }: { shared: Omit<FactoryData, "newTask">; surface: Surface }) {
  const [, write] = useKept<Draft | null>(keyOf("task"), null);
  const [asked, ask] = useState(0);
  const { repo, worktree } = shared.scope;
  const newTask = useCallback(
    (draft: Partial<Draft>) => {
      write(() => ({
        text: "",
        repo,
        worktree: worktree?.path ?? null,
        mode: "local-isolated",
        providerId: null,
        dropped: [],
        ...draft,
      }));
      ask((n) => n + 1);
    },
    [write, repo, worktree],
  );
  // The shell owns the form and opens it on its own key, once it has taken in the draft
  useEffect(() => {
    if (asked > 0) window.dispatchEvent(new KeyboardEvent("keydown", { key: "n" }));
  }, [asked]);
  const data = useMemo(() => ({ ...shared, newTask }), [shared, newTask]);
  return (
    <FactoryDataContext.Provider value={data}>
      <Sections surface={surface} />
      <Outlet />
    </FactoryDataContext.Provider>
  );
}

/* ------------------------------------------------------------------ pages of a destination */

type Section = {
  to:
    | "/threads"
    | "/runs"
    | "/workspace"
    | "/inbox"
    | "/notifications"
    | "/fleet"
    | "/schedules"
    | "/work-items"
    | "/runners"
    | "/nodes"
    | "/guardrails"
    | "/benchmarks"
    | "/insights"
    | "/policy"
    | "/budgets"
    | "/workflows"
    | "/review"
    | "/setup"
    | "/config"
    | "/settings"
    | "/connections"
    | "/team"
    | "/context";
  /** A page that is the same route as another one */
  view?: "routers";
  label: string;
  of: Surface;
  /** Shown only where it has something to show */
  needs?: keyof Pick<Capabilities, "catalog" | "ledger" | "workItems" | "workflows" | "agents">;
  team?: "member" | "nodes";
  desktop?: true;
};
const SECTIONS: readonly Section[] = [
  { of: "threads", to: "/threads", label: "Threads" },
  { of: "threads", to: "/workspace", label: "Workspace", needs: "agents", desktop: true },
  { of: "needs", to: "/inbox", label: "Decisions" },
  { of: "needs", to: "/notifications", label: "Notifications", team: "member" },
  { of: "fleet", to: "/fleet", label: "Agents" },
  { of: "fleet", to: "/runs", label: "Runs" },
  { of: "fleet", to: "/schedules", label: "Schedules" },
  { of: "fleet", to: "/workspace", label: "Workspace", needs: "agents", desktop: true },
  { of: "fleet", to: "/work-items", label: "Work items", needs: "workItems" },
  { of: "fleet", to: "/runners", label: "Runners", needs: "catalog" },
  { of: "fleet", to: "/nodes", label: "Nodes", team: "nodes" },
  { of: "guardrails", to: "/guardrails", label: "Guardrails" },
  { of: "guardrails", to: "/workflows", label: "Workflows", needs: "workflows" },
  { of: "guardrails", to: "/benchmarks", label: "Benchmarks", needs: "ledger" },
  { of: "guardrails", to: "/insights", label: "Insights", needs: "ledger" },
  { of: "guardrails", to: "/review", label: "Audits", needs: "catalog" },
  { of: "guardrails", to: "/budgets", label: "Budgets" },
  { of: "guardrails", to: "/policy", label: "Team policy", team: "member" },
  { of: "setup", to: "/setup", label: "Setup" },
  { of: "setup", to: "/config", view: "routers", label: "Model routers", needs: "ledger" },
  { of: "setup", to: "/connections", label: "Connections" },
  { of: "setup", to: "/settings", label: "Settings" },
  { of: "setup", to: "/team", label: "Team", team: "member" },
  { of: "setup", to: "/context", label: "Context", team: "member" },
];

export const sectionsOf = (
  surface: Surface,
  caps: Capabilities,
  viewer: Viewer,
  desktop: boolean,
): Section[] =>
  SECTIONS.filter(
    (s) =>
      s.of === surface &&
      (!s.needs || caps[s.needs] || (s.desktop === true && desktop)) &&
      (!s.team || (viewer.mode === "team" && (s.team === "member" || maySeeNodes(viewer)))),
  );

function Sections({ surface }: { surface: Surface }) {
  const { client } = useFactory();
  const viewer = useViewer();
  const path = useRouterState({ select: (s) => s.location.pathname });
  const routers = useRouterState({ select: (s) => "view" in s.location.search });
  const sections = sectionsOf(surface, client.capabilities, viewer, desktopBridge() !== undefined);
  // A run has views of its own, and a single page needs no row of links
  if (runOfPath(path) || sections.length < 2) return null;
  // The configuration has a link of its own, and is a view of Setup
  const at = path === "/config" && !routers ? "/setup" : path;
  return (
    <nav className="sf-fx-tabs sf-fl__sections" aria-label="Pages">
      {sections.map((s) => (
        <Link
          key={s.to}
          to={s.to}
          search={s.view ? { view: s.view } : {}}
          aria-current={at === s.to || at.startsWith(`${s.to}/`) ? "page" : undefined}
        >
          {s.label}
        </Link>
      ))}
    </nav>
  );
}

/* ------------------------------------------------------------------ whose session this is */

/** What isn't part of the factory itself: the demo, the workspace, the account, the node. */
function SessionBar() {
  const { client, demoReason } = useFactory();
  const hosted = useHosted();
  const desktop = desktopBridge();
  const node = useNode();
  const now = useNow(5_000);
  const banner = replicaBanner(node, now);
  const demo = client.source === "fixtures";
  if (!demo && !hosted && !desktop && !banner) return null;
  return (
    <aside className="sf-fl__session" aria-label="Session">
      {demo && (
        <Badge tone="warning" data-source="fixtures" title={demoReason}>
          Demo data
        </Badge>
      )}
      <ActingAs />
      {hosted && (
        <Suspense>
          <WorkspaceSwitcher />
        </Suspense>
      )}
      {!hosted && desktop && <DesktopAccount />}
      {banner && <ReplicaBannerView banner={banner} />}
    </aside>
  );
}

/** Demo only: be someone else, to try separation of duties and quorum. */
function ActingAs() {
  const { controls } = useFactory();
  const me = useMe();
  const people = usePeople();
  if (!controls) return null;
  return (
    <label className="sf-actas">
      <span className="sf-muted">Acting as</span>
      <select value={me.id} onChange={(e) => controls.setActingAs(e.target.value)}>
        {[...people.values()]
          .filter((p) => p.kind === "user")
          .map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
      </select>
    </label>
  );
}
