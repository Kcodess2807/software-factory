/**
 * What the menu bar popover shows (ADR-0030, section 2): what needs the person, the terminals
 * `factoryd` runs, the hosts to switch between, a box to start a task, and whether the two
 * background processes are healthy. Plain functions over the app's state, so they're tested.
 */
import type {
  DaemonPtySessionView,
  DaemonSessionMode,
  DaemonTrustTier,
  InboxItem,
  WorkItemCreateRequest,
} from "@agentrail/contracts";
import type { Mode } from "./config.ts";
import type { DaemonStatus } from "./daemon-supervisor.ts";
import type { HostedSession } from "./hosted.ts";
import type { WatchState } from "./inbox.ts";
import { engineLine, menuTitle, notificationFor } from "./present.ts";
import type { EngineStatus } from "./supervisor.ts";
import type { WindowBounds } from "./window-manager.ts";

export type Tone = "ok" | "busy" | "attention" | "error" | "off";

export type PopoverHost = {
  id: string;
  group: "Local" | "Team" | "Hosted" | "Remote SSH";
  label: string;
  detail?: string;
  active: boolean;
};

export type PopoverSession = {
  id: string;
  title: string;
  detail: string;
  mode: DaemonSessionMode;
  modeLabel: string;
  status: string;
  tone: Tone;
  unread: number;
  queued: number;
  route: string;
};

export type PopoverModel = {
  title: string;
  needsYou: {
    /** Absent while the app isn't connected: that is not the same as nothing waiting. */
    count?: number;
    items: { id: string; kind: string; title: string; detail: string; route: string }[];
    more: number;
  };
  sessions: { active: number; items: PopoverSession[]; more: number };
  hosts: PopoverHost[];
  hosted?: { signedIn: boolean; email?: string };
  quickLaunch: { enabled: boolean; hint: string };
  health: { engine: { tone: Tone; text: string }; daemon: { tone: Tone; text: string } };
  /** Set when quitting leaves sessions running, with what the quit button then means. */
  keepsRunning?: string;
};

const MAX_ITEMS = 6;

/** ADR-0030, section 3: the two modes are always named in full. */
export const MODE_LABEL: Record<DaemonSessionMode, string> = {
  sandbox: "Sandbox",
  local_byos: "Direct Local",
  ssh: "Remote SSH",
};

const TRUST_LABEL: Record<DaemonTrustTier, string> = {
  governed: "Governed Sandbox",
  local_isolated_subscription: "Local Subscription (OS Sandbox)",
  direct_local: "Direct Local",
  cloud_microvm: "Cloud microVM",
};

const STATUS: Record<DaemonPtySessionView["status"], { label: string; tone: Tone; rank: number }> =
  {
    waiting_input: { label: "Waiting for you", tone: "attention", rank: 0 },
    running: { label: "Running", tone: "busy", rank: 1 },
    starting: { label: "Starting", tone: "busy", rank: 2 },
    idle: { label: "Idle", tone: "ok", rank: 3 },
    exited: { label: "Ended", tone: "off", rank: 4 },
  };

const lastPart = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

export const sessionRoute = (id: string) => `/workspace?session=${encodeURIComponent(id)}`;

export function popoverSession(session: DaemonPtySessionView): PopoverSession {
  const status = STATUS[session.status];
  return {
    id: session.id,
    title: session.title,
    detail: [lastPart(session.repoRoot), session.branch].filter(Boolean).join(" · "),
    mode: session.mode,
    modeLabel: session.trustTier ? TRUST_LABEL[session.trustTier] : MODE_LABEL[session.mode],
    status: status.label,
    tone: status.tone,
    unread: session.unreadCount,
    queued: session.queuedPrompts,
    route: sessionRoute(session.id),
  };
}

function engineHealth(engine: EngineStatus, watch: WatchState): { tone: Tone; text: string } {
  const text = engineLine(engine);
  if (engine.state === "running") {
    if (watch === "live") return { tone: "ok", text };
    if (watch === "auth-required" || watch === "forbidden")
      return { tone: "attention", text: "Sign-in needed" };
    return { tone: "busy", text: "Connecting to the factory…" };
  }
  return { tone: engine.state === "stopped" ? "off" : "busy", text };
}

export function daemonHealth(daemon: DaemonStatus): { tone: Tone; text: string } {
  switch (daemon.state) {
    case "running": {
      const n = daemon.activeSessions ?? 0;
      return {
        tone: "ok",
        text: `Workspace daemon: ${n} active ${n === 1 ? "session" : "sessions"}`,
      };
    }
    case "unresponsive":
      return {
        tone: "error",
        text: "Workspace daemon is not answering. Sessions were left alone.",
      };
    case "restarting":
      return {
        tone: "error",
        text: `Workspace daemon stopped; restarting in ${Math.ceil((daemon.retryInMs ?? 0) / 1000)} s`,
      };
    case "unavailable":
      return { tone: "off", text: "This factory version has no workspace daemon" };
    case "starting":
      return { tone: "busy", text: "Workspace daemon starting…" };
    case "stopping":
      return { tone: "busy", text: "Workspace daemon stopping…" };
    default:
      return { tone: "off", text: "Workspace daemon is off" };
  }
}

/** The connections the person can switch to. The ids come back in `switchHost`. */
export function hostChoices(input: {
  mode: Mode;
  origin?: string | undefined;
  hosted?: Pick<HostedSession, "origin" | "workspaceId" | "workspaces"> | null | undefined;
  /** From the daemon's host list. */
  ssh?: readonly { alias: string; status?: string }[];
}): PopoverHost[] {
  const { mode, origin, hosted } = input;
  const hosts: PopoverHost[] = [
    {
      id: "local",
      group: "Local",
      label: "Local Solo",
      detail: "The factory on this Mac",
      active: mode === "solo",
    },
  ];
  const team = {
    coordinator: ["Team Coordinator", "This Mac runs the team's factory"],
    replica: ["Team Replica", "Read-only copy"],
    remote: ["Team Coordinator", "Remote"],
  } as const;
  if (mode === "coordinator" || mode === "replica" || mode === "remote") {
    const [label, detail] = team[mode];
    const where = origin?.replace(/^https?:\/\//, "");
    hosts.push({
      id: "team",
      group: "Team",
      label,
      detail: where ? `${detail} · ${where}` : detail,
      active: true,
    });
  }
  if (hosted && hosted.workspaces.length > 0) {
    for (const workspace of hosted.workspaces) {
      hosts.push({
        id: `hosted:${workspace.id}`,
        group: "Hosted",
        label: workspace.name,
        detail: workspace.role,
        active: mode === "hosted" && workspace.id === hosted.workspaceId,
      });
    }
  } else if (!hosted) {
    hosts.push({
      id: "connect:hosted",
      group: "Hosted",
      label: "Sign in to Hosted…",
      detail: "Connect to a hosted factory",
      active: false,
    });
  }
  // A remote host runs terminals; the factory being shown stays the same.
  for (const host of input.ssh ?? []) {
    hosts.push({
      id: `ssh:${host.alias}`,
      group: "Remote SSH",
      label: host.alias,
      ...(host.status ? { detail: host.status } : {}),
      active: false,
    });
  }
  return hosts;
}

export function popoverModel(input: {
  engine: EngineStatus;
  watch: WatchState;
  daemon: DaemonStatus;
  count?: number | undefined;
  mine: readonly InboxItem[];
  sessions: readonly DaemonPtySessionView[];
  hosts: readonly PopoverHost[];
  hosted?: Pick<HostedSession, "user"> | null | undefined;
  keepSessions: boolean;
  /** Maps a run's path for a hosted workspace. */
  windowPath?: (path: string) => string;
}): PopoverModel {
  const { engine, watch, count, mine } = input;
  const toPath = input.windowPath ?? ((path: string) => path);
  const connected = count !== undefined;
  const live = input.sessions
    .filter((s) => s.status !== "exited")
    .sort(
      (a, b) =>
        STATUS[a.status].rank - STATUS[b.status].rank ||
        Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt) ||
        a.id.localeCompare(b.id),
    );
  return {
    title: menuTitle(engine, count),
    needsYou: {
      ...(connected ? { count } : {}),
      items: mine.slice(0, MAX_ITEMS).map((item) => {
        const n = notificationFor(item);
        return {
          id: item.id,
          kind: n.title,
          title: item.title,
          detail: n.body,
          route: toPath(`/runs/${n.runId}`),
        };
      }),
      more: Math.max(0, mine.length - MAX_ITEMS),
    },
    sessions: {
      active: live.length,
      items: live.slice(0, MAX_ITEMS).map(popoverSession),
      more: Math.max(0, live.length - MAX_ITEMS),
    },
    hosts: [...input.hosts],
    ...(input.hosted !== undefined
      ? {
          hosted: {
            signedIn: input.hosted !== null,
            ...(input.hosted?.user.email ? { email: input.hosted.user.email } : {}),
          },
        }
      : {}),
    quickLaunch: connected
      ? { enabled: true, hint: "Describe a task for an agent" }
      : { enabled: false, hint: "Connect to a factory to start a task" },
    health: { engine: engineHealth(engine, watch), daemon: daemonHealth(input.daemon) },
    ...(input.keepSessions && live.length > 0
      ? {
          keepsRunning: `${live.length} ${live.length === 1 ? "session keeps" : "sessions keep"} running after you quit`,
        }
      : {}),
  };
}

/** The work item for the text in the launch box: its first line is the title. */
export function quickLaunchRequest(input: unknown): WorkItemCreateRequest | undefined {
  if (typeof input !== "string" || input.length > 16_384) return;
  const [first = "", ...rest] = input.trim().split(/\r?\n/);
  const line = first.trim();
  if (!line) return;
  const title = line.length > 120 ? `${line.slice(0, 119).trimEnd()}…` : line;
  const body = (title === line ? rest.join("\n") : input).trim();
  return { title, ...(body ? { body } : {}) };
}

/** Centers the popover under its menu bar item, inside the display the item is on. */
export function popoverBounds(
  item: WindowBounds,
  workArea: WindowBounds,
  size: { width: number; height: number },
  gap = 6,
): WindowBounds {
  const margin = 8;
  const height = Math.min(size.height, workArea.height - gap - margin);
  const centered = item.x + item.width / 2 - size.width / 2;
  const right = workArea.x + workArea.width - size.width - margin;
  return {
    x: Math.round(Math.max(workArea.x + margin, Math.min(centered, right))),
    y: Math.round(Math.max(item.y + item.height, workArea.y) + gap),
    width: size.width,
    height,
  };
}
