/** What the menu bar and the notifications say. Plain functions, so they're tested. */
import type { InboxItem, NodeView } from "@agentrail/contracts";
import type { Mode } from "./config.ts";
import type { WatchState } from "./inbox.ts";
import type { EngineStatus } from "./supervisor.ts";

/** The menu-bar title: the count of items that need the owner, or why there's no count. */
export function menuTitle(engine: EngineStatus, count: number | undefined): string {
  if (engine.state === "running" && count !== undefined) return count > 0 ? `◆ ${count}` : "◆";
  if (engine.state === "restarting" || engine.state === "starting") return "◆ …";
  return "◆ !";
}

/** A one-line status for the menu. */
export function engineLine(engine: EngineStatus): string {
  switch (engine.state) {
    case "running":
      return `Engine running on ${engine.url?.replace(/^http:\/\//, "") ?? "?"}`;
    case "starting":
      return "Engine starting…";
    case "restarting": {
      const exit = engine.lastExit;
      const why = exit
        ? exit.signal
          ? `killed by ${exit.signal}`
          : `exit ${exit.code}`
        : "failed";
      const secs = Math.ceil((engine.retryInMs ?? 0) / 1000);
      return `Engine stopped (${why}); restarting in ${secs} s`;
    }
    case "stopping":
      return "Engine stopping…";
    default:
      return "Engine stopped";
  }
}

const KIND_TITLE: Record<string, string> = {
  approval: "Approval needed",
  stale_approval: "Changed since you approved",
  question: "Question for you",
  override_request: "Override requested",
  inconclusive: "A gate needs your decision",
  blocked: "Run blocked",
  returned: "Back to you",
};

/** The notification for a new inbox item. `runId` is what a click opens. */
export function notificationFor(item: InboxItem): {
  title: string;
  subtitle: string;
  body: string;
  runId: string;
} {
  return {
    title: KIND_TITLE[item.kind] ?? "Needs you",
    subtitle: item.title,
    body: item.why,
    runId: item.run.id,
  };
}

export interface Notice {
  title: string;
  subtitle: string;
  body: string;
  /** The web app path a click opens. */
  path: string;
}

/**
 * The one notification for the items a snapshot added: the item itself when there is one, a
 * summary that opens the inbox when there are several.
 */
export function noticeFor(added: readonly InboxItem[]): Notice | undefined {
  const [first] = added;
  if (!first) return undefined;
  if (added.length === 1) {
    const n = notificationFor(first);
    return { title: n.title, subtitle: n.subtitle, body: n.body, path: `/runs/${n.runId}` };
  }
  const titles = added.slice(0, 3).map((i) => i.title);
  const more = added.length > 3 ? ` and ${added.length - 3} more` : "";
  return {
    title: `${added.length} new items need you`,
    subtitle: "",
    body: `${titles.join(", ")}${more}`,
    path: "/",
  };
}

/** Same freshness window as the web app's replica banner. */
export function connectionLine(
  mode: Mode,
  state: WatchState,
  node?: NodeView,
  now = Date.now(),
  workspaceName?: string,
): string {
  if (state === "auth-required" || state === "forbidden") {
    const hint =
      mode === "hosted"
        ? state === "forbidden"
          ? "Check your hosted workspace membership"
          : "Use Sign in to Hosted in this menu"
        : mode === "remote"
          ? "Check your tailnet sign-in and team role"
          : "Check the owner socket and team role";
    return `${mode} · ${state === "forbidden" ? "Access refused" : "Sign-in required"} · ${hint}`;
  }
  if (state === "no-workspace") {
    return `${mode} · No workspace selected · Open Factory to create or pick a workspace`;
  }
  if (state === "retrying") return `${mode} · Connection lost, reconnecting…`;
  if (state === "copying" || node?.baseline === "copying")
    return `${mode} · Copying replica history…`;
  if (node?.role === "replica") {
    const age = now - Date.parse(node.syncedAt ?? "");
    const lag = node.lagCommits ?? 0;
    if (!Number.isFinite(age) || age > 60_000 || lag > 0)
      return `${mode} · Stale replica · ${lag} commits behind · ${Number.isFinite(age) ? `synced ${Math.max(0, Math.floor(age / 1000))} s ago` : "last sync unknown"}`;
    return `${mode} · Replica up to date`;
  }
  if (mode === "hosted" && workspaceName) return `hosted · ${workspaceName} · ${state}`;
  return `${mode} · ${state}`;
}
