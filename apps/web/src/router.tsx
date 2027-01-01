import {
  createRootRoute,
  createRoute,
  createRouter,
  Navigate,
  type RouteComponent,
} from "@tanstack/react-router";
import { lazy } from "react";
import {
  type ApprovalHashDrawerProps,
  type StudioTab,
  WORKSPACE_TABS,
  type WorkspaceTab,
} from "./components/factory/index.tsx";
import { Loading, Skeleton } from "./components/ui/skeleton.tsx";
import { FactoryLayout } from "./screens/factory/FactoryLayout.tsx";
import { StartScreen, ThreadsScreen } from "./screens/factory/ThreadsScreen.tsx";
import { gated } from "./screens/Gated.tsx";
import type { OrgAuditProps } from "./screens/OrgAuditScreen.tsx";
import { RUN_TABS, type RunTab } from "./screens/run/tabs.ts";
import { parseSearch } from "./workspace/model.ts";

// Keep the frame and the first page eager, and load other screens only when their route renders.
const FleetScreen = lazy(() =>
  import("./screens/factory/FleetScreen.tsx").then((m) => ({ default: m.FleetScreen })),
);
const GuardrailsScreen = lazy(() =>
  import("./screens/factory/GuardrailsScreen.tsx").then((m) => ({ default: m.GuardrailsScreen })),
);
const NeedsScreen = lazy(() =>
  import("./screens/factory/NeedsScreen.tsx").then((m) => ({ default: m.NeedsScreen })),
);
const PullsScreen = lazy(() =>
  import("./screens/factory/PullsScreen.tsx").then((m) => ({ default: m.PullsScreen })),
);
const RunScreen = lazy(() =>
  import("./screens/factory/RunScreen.tsx").then((m) => ({ default: m.RunScreen })),
);
const SchedulesScreen = lazy(() =>
  import("./screens/factory/FleetScreen.tsx").then((m) => ({ default: m.SchedulesScreen })),
);
const SettingsScreen = lazy(() =>
  import("./screens/factory/SettingsScreen.tsx").then((m) => ({ default: m.SettingsScreen })),
);
const SetupScreen = lazy(() =>
  import("./screens/factory/SetupScreen.tsx").then((m) => ({ default: m.SetupScreen })),
);
const BenchmarksScreen = lazy(() =>
  import("./screens/BenchmarksScreen.tsx").then((m) => ({ default: m.BenchmarksScreen })),
);
const BudgetsScreen = lazy(() =>
  import("./screens/BudgetsScreen.tsx").then((m) => ({ default: m.BudgetsScreen })),
);
const ConfigStudioScreen = lazy(() =>
  import("./screens/ConfigStudioScreen.tsx").then((m) => ({ default: m.ConfigStudioScreen })),
);
const ConnectionsRoute = lazy(() =>
  import("./screens/ConnectionsScreen.tsx").then((m) => ({ default: m.ConnectionsRoute })),
);
const ContextRecordScreen = lazy(() =>
  import("./screens/ContextRecordScreen.tsx").then((m) => ({ default: m.ContextRecordScreen })),
);
const ContextScreen = lazy(() =>
  import("./screens/ContextScreen.tsx").then((m) => ({ default: m.ContextScreen })),
);
const FindingsReportScreen = lazy(() =>
  import("./screens/FindingsReportScreen.tsx").then((m) => ({ default: m.FindingsReportScreen })),
);
const InsightsScreen = lazy(() =>
  import("./screens/InsightsScreen.tsx").then((m) => ({ default: m.InsightsScreen })),
);
const NewWorkItemScreen = lazy(() =>
  import("./screens/NewWorkItemScreen.tsx").then((m) => ({ default: m.NewWorkItemScreen })),
);
const NodesScreen = lazy(() =>
  import("./screens/NodesScreen.tsx").then((m) => ({ default: m.NodesScreen })),
);
const NotificationsScreen = lazy(() =>
  import("./screens/NotificationsScreen.tsx").then((m) => ({ default: m.NotificationsScreen })),
);
const OrgAuditScreen = lazy(() =>
  import("./screens/OrgAuditScreen.tsx").then((m) => ({ default: m.OrgAuditScreen })),
);
const PlanReviewScreen = lazy(() =>
  import("./screens/PlanReviewScreen.tsx").then((m) => ({ default: m.PlanReviewScreen })),
);
const ReviewQueueScreen = lazy(() =>
  import("./screens/ReviewQueueScreen.tsx").then((m) => ({ default: m.ReviewQueueScreen })),
);
const RunnersScreen = lazy(() =>
  import("./screens/SettingsScreens.tsx").then((m) => ({ default: m.RunnersScreen })),
);
const RunsScreen = lazy(() =>
  import("./screens/RunsScreen.tsx").then((m) => ({ default: m.RunsScreen })),
);
const TeamPolicyScreen = lazy(() =>
  import("./screens/TeamPolicyScreen.tsx").then((m) => ({ default: m.TeamPolicyScreen })),
);
const TeamScreen = lazy(() =>
  import("./screens/TeamScreen.tsx").then((m) => ({ default: m.TeamScreen })),
);
const WorkItemsScreen = lazy(() =>
  import("./screens/WorkItemsScreen.tsx").then((m) => ({ default: m.WorkItemsScreen })),
);
const WorkspaceScreen = lazy(() =>
  import("./workspace/WorkspaceScreen.tsx").then((m) => ({ default: m.WorkspaceScreen })),
);
const WorkflowsScreen = lazy(() =>
  import("./screens/WorkflowsScreen.tsx").then((m) => ({ default: m.WorkflowsScreen })),
);

const OperatorScreen = lazy(() =>
  import("./phase4/OperatorScreen.tsx").then((m) => ({ default: m.OperatorScreen })),
);

type InboxTab = ApprovalHashDrawerProps["tab"];
const INBOX_TABS = ["approvals", "blocked", "permissions"] as const satisfies readonly InboxTab[];
const STUDIO_TABS = [
  "environment",
  "yaml",
  "prompts",
  "usage",
] as const satisfies readonly StudioTab[];

const rootRoute = createRootRoute({ component: FactoryLayout });

const startRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: StartScreen,
});

const isId = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(v);
const oneOf = <T extends string>(all: readonly T[], v: unknown): T | undefined =>
  all.find((x) => x === v);

/** What needs a person. `run` leads to that run's row; `item` is the row itself. */
const inboxRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/inbox",
  validateSearch: (s: Record<string, unknown>): { run?: string; item?: string; tab?: InboxTab } => {
    const tab = oneOf(INBOX_TABS, s.tab);
    return {
      ...(isId(s.run) ? { run: s.run } : {}),
      ...(typeof s.item === "string" && s.item.length <= 256 ? { item: s.item } : {}),
      ...(tab ? { tab } : {}),
    };
  },
  component: NeedsScreen,
});

const pullsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/prs",
  validateSearch: (s: Record<string, unknown>): { tab?: "queue" | "radar" } => {
    const tab = oneOf(["queue", "radar"] as const, s.tab);
    return tab ? { tab } : {};
  },
  component: PullsScreen,
});

const setupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/setup",
  validateSearch: (
    s: Record<string, unknown>,
  ): { tab?: StudioTab; tool?: string; from?: string } => {
    const tab = oneOf(STUDIO_TABS, s.tab);
    return {
      ...(tab ? { tab } : {}),
      ...(isId(s.tool) ? { tool: s.tool } : {}),
      ...(isId(s.from) ? { from: s.from } : {}),
    };
  },
  component: function Setup() {
    const { tab = "environment", tool, from } = setupRoute.useSearch();
    return <SetupScreen tab={tab} tool={tool} from={from} />;
  },
});

const runsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/runs",
  validateSearch: (s: Record<string, unknown>): { view?: "board" | "table" } =>
    s.view === "table" ? { view: "table" } : {},
  component: RunsScreen,
});

/**
 * One run. `view` is one of its five views, and `review` an approval or `artifact` a text over it. `tab` opens the
 * older detail page, which links from the desktop app, notifications and bookmarks name.
 */
const runRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/runs/$runId",
  validateSearch: (
    s: Record<string, unknown>,
  ): { tab?: RunTab; view?: WorkspaceTab; review?: string; artifact?: string } => {
    const tab = oneOf(RUN_TABS, s.tab);
    if (tab) return { tab };
    const view = oneOf(
      WORKSPACE_TABS.map((t) => t.id),
      s.view,
    );
    return {
      ...(view ? { view } : {}),
      ...(isId(s.review) ? { review: s.review } : {}),
      ...(isId(s.artifact) ? { artifact: s.artifact } : {}),
    };
  },
  component: RunScreen,
});

/** Plan review is its own screen (§8): the plan, line comments, and a decision bound to its hash. */
const planRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/runs/$runId/plan",
  // A verify-only server runs no agents: no plan to review
  component: gated(PlanReviewScreen, "agents", "Plan review"),
});

/**
 * Connections: the servers, the grants and the Connect flow (`?connect=<server>` opens it for
 * that server; `&scope=own|team`, from a blocked run, is whose grant that run needs). In team mode
 * your grants and the team's; in solo mode over the API (P2-F57) the one grant this machine's runs
 * use, connected with no choice of scope. The solo fixture demo keeps Phase 1's placeholder.
 */
const connectionsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/connections",
  validateSearch: (s: Record<string, unknown>): { connect?: string; scope?: "own" | "team" } =>
    typeof s.connect === "string" && /^[a-z][a-z0-9-]{0,62}$/.test(s.connect)
      ? {
          connect: s.connect,
          ...(s.scope === "own" || s.scope === "team" ? { scope: s.scope } : {}),
        }
      : {},
  component: function Connections() {
    const { connect, scope } = connectionsRoute.useSearch();
    return <ConnectionsRoute connect={connect} scope={scope} />;
  },
});

const page = <P extends string>(path: P, component: RouteComponent) =>
  createRoute({ getParentRoute: () => rootRoute, path, component });

const orgAuditRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/org/audit",
  loader: async ({ abortController }): Promise<OrgAuditProps> => {
    const response = await fetch("/api/v0/org", {
      signal: abortController.signal,
      cache: "no-store",
    });
    if (!response.ok || !response.headers.get("content-type")?.includes("application/json"))
      throw Error("Organization audit is unavailable");
    return response.json();
  },
  errorComponent: () => <main className="sf-page">Organization audit is unavailable.</main>,
  component: function OrgAudit() {
    return <OrgAuditScreen {...orgAuditRoute.useLoaderData()} />;
  },
});

const configRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/config",
  // The form for model routers, and taking over a benchmark's winner, stay on the older page
  validateSearch: (s: Record<string, unknown>): { promote?: string; view?: "routers" } => ({
    ...(typeof s.promote === "string" && s.promote.length > 0 && s.promote.length <= 200
      ? { promote: s.promote }
      : {}),
    ...(s.view === "routers" ? { view: "routers" } : {}),
  }),
  component: function ConfigStudio() {
    const { promote, view } = configRoute.useSearch();
    if (promote || view) return <ConfigStudioScreen {...(promote ? { promote } : {})} />;
    return <SetupScreen tab="yaml" />;
  },
});

const newWorkItemRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/work-items/new",
  validateSearch: (s: Record<string, unknown>): { quick?: string } =>
    typeof s.quick === "string" && s.quick.length > 0 && s.quick.length <= 64
      ? { quick: s.quick }
      : {},
  component: gated(
    function NewWorkItemRoute() {
      const { quick } = newWorkItemRoute.useSearch();
      return <NewWorkItemScreen {...(quick ? { initialQuickCommandId: quick } : {})} />;
    },
    "workItems",
    "New work item",
  ),
});

/** The desktop workspace: worktrees, sessions and diffs. Its links say which tab to open. */
const workspaceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/workspace",
  validateSearch: parseSearch,
  component: function WorkspaceRoute() {
    return <WorkspaceScreen search={workspaceRoute.useSearch()} />;
  },
});

const routeTree = rootRoute.addChildren([
  startRoute,
  page("/threads", ThreadsScreen),
  inboxRoute,
  pullsRoute,
  page("/pulls", () => <Navigate to="/prs" replace />),
  page("/fleet", FleetScreen),
  page("/schedules", SchedulesScreen),
  page("/guardrails", GuardrailsScreen),
  setupRoute,
  page("/settings", SettingsScreen),
  runsRoute,
  runRoute,
  planRoute,
  orgAuditRoute,
  configRoute,
  workspaceRoute,
  page("/benchmarks", BenchmarksScreen),
  page("/operator", OperatorScreen),
  page("/work-items", gated(WorkItemsScreen, "workItems", "Work items")),
  newWorkItemRoute,
  page("/workflows", gated(WorkflowsScreen, "workflows", "Workflows")),
  page("/review", gated(ReviewQueueScreen, "catalog", "Review queue")),
  page("/insights", gated(InsightsScreen, "ledger", "Insights")),
  page("/runners", gated(RunnersScreen, "catalog", "Runners")),
  connectionsRoute,
  // Phase 2, team mode (each screen says so in solo mode)
  page("/team", TeamScreen),
  page("/nodes", NodesScreen),
  page("/notifications", () => <NotificationsScreen />),
  page("/context", ContextScreen),
  page("/context/$recordId", ContextRecordScreen),
  // Phase 2 Wave 4
  page("/policy", TeamPolicyScreen),
  page("/budgets", BudgetsScreen),
  page("/findings/$reportId", FindingsReportScreen),
]);

function PageLoading() {
  return (
    <Loading className="sf-page" label="Loading page">
      <Skeleton height={28} width="40%" />
      <Skeleton height={200} />
    </Loading>
  );
}

export const router = createRouter({
  routeTree,
  defaultPreload: false,
  defaultPendingComponent: PageLoading,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

export { runRoute, runsRoute };
