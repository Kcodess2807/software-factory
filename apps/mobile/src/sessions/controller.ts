/**
 * One live list of hosted factory runs and the terminals on paired desktops.
 *
 * Pure TypeScript: no React Native imports.
 */
import {
  type DaemonPtySessionView,
  type DaemonSessionMode,
  type DaemonTrustTier,
  isDaemonTrustTier,
  type RunSummary,
} from "@agentrail/contracts";
import type { SemanticStatusKey } from "@agentrail/design-tokens";
import type { PairedHostMessage, PairedRunnerView } from "@agentrail/relay/e2e-pairing";
import type { FactoryClient } from "@agentrail/sdk";
import { isTerminalRunStatus } from "../model/navigation.ts";
import type { HostSelection, PairingController } from "../pairing/controller.ts";

/** What the sessions layer needs of pairing. `PairingController` is one. */
export type DesktopBackend = Pick<
  PairingController,
  "getSnapshot" | "subscribe" | "onMessage" | "send"
>;

export type LiveSessionStatus = "active" | "needs_input" | "idle" | "ended";
export type LiveSessionMode =
  | "sandbox"
  | "local_isolated_subscription"
  | "direct_local"
  | "ssh"
  | "unknown";
export type SessionSegment = "active" | "needs_input" | "idle" | "all";

export type LiveSession = {
  /** Unique across hosts, and safe in a route. */
  key: string;
  source: "hosted" | "desktop";
  /** The run's id, or the terminal session's. */
  id: string;
  hostId?: string;
  hostName: string;
  title: string;
  detail?: string;
  harness?: string;
  branch?: string;
  workflow?: string;
  mode: LiveSessionMode;
  trustTier?: DaemonTrustTier;
  status: LiveSessionStatus;
  statusLabel: string;
  statusKey: SemanticStatusKey;
  unread: boolean;
  updatedAt: string;
  queuedPrompts: number;
  connected: boolean;
  /** Hosted runs only: whether an agent attempt is working now. */
  running: boolean;
};

export const MODE_LABELS: Record<LiveSessionMode, string> = {
  sandbox: "Sandbox",
  local_isolated_subscription: "Isolated subscription",
  unknown: "Unknown mode",
  direct_local: "Direct Local",
  ssh: "SSH",
};

type Status = Pick<LiveSession, "status" | "statusLabel" | "statusKey">;

const status = (
  value: LiveSessionStatus,
  statusLabel: string,
  statusKey: SemanticStatusKey,
): Status => ({ status: value, statusLabel, statusKey });

function runStatus(run: RunSummary): Status {
  switch (run.status) {
    case "running":
      return status("active", "Running", "running");
    case "verifying":
      return status("active", "Verifying", "running");
    case "awaiting_approval":
      return status("needs_input", "Needs approval", "waiting");
    case "awaiting_input":
      return status("needs_input", "Needs input", "waiting");
    case "blocked":
      return status("needs_input", "Blocked", "blocked");
    default:
      return status(
        isTerminalRunStatus(run.status) ? "ended" : "idle",
        run.status.replaceAll("_", " "),
        "neutral",
      );
  }
}

export function fromRunSummary(run: RunSummary, unread = false): LiveSession {
  const current = runStatus(run);
  return {
    key: `hosted~${run.id}`,
    source: "hosted",
    id: run.id,
    hostName: "Hosted",
    title: run.workItem.title,
    ...(run.detail ? { detail: run.detail } : {}),
    workflow: run.currentStage ? `${run.workflow.name} · ${run.currentStage}` : run.workflow.name,
    mode: "sandbox",
    ...current,
    unread,
    updatedAt: run.updatedAt,
    queuedPrompts: 0,
    connected: true,
    running: current.status === "active",
  };
}

const desktopModes: Record<DaemonSessionMode, LiveSessionMode> = {
  local_byos: "direct_local",
  sandbox: "sandbox",
  ssh: "ssh",
};

export function fromDesktopSession(
  view: DaemonPtySessionView,
  host: { hostId: string; hostName: string; connected: boolean },
): LiveSession {
  const trustTier = isDaemonTrustTier(view.trustTier) ? view.trustTier : undefined;
  const mode = Object.hasOwn(desktopModes, view.mode) ? desktopModes[view.mode] : "unknown";
  let current: Status;
  if (view.status === "exited") {
    current =
      view.exitCode === 0 || view.exitCode === undefined
        ? status("ended", "Ended", "neutral")
        : status("ended", `Exited ${view.exitCode}`, "fail");
  } else if (!host.connected) current = status("idle", "Disconnected", "stale");
  else if (view.status === "waiting_input") {
    current = status("needs_input", "Needs input", "waiting");
  } else if (view.status === "idle") current = status("idle", "Idle", "neutral");
  else current = status("active", "Running", "running");
  return {
    key: `desktop~${host.hostId}~${view.id}`,
    source: "desktop",
    id: view.id,
    hostId: host.hostId,
    hostName: host.hostName,
    title: view.title,
    ...(view.harness ? { harness: view.harness } : {}),
    ...(view.branch ? { branch: view.branch } : {}),
    mode: mode === "sandbox" && trustTier === "local_isolated_subscription" ? trustTier : mode,
    ...(trustTier ? { trustTier } : {}),
    ...current,
    unread: view.unreadCount > 0,
    updatedAt: view.lastActivityAt,
    queuedPrompts: view.queuedPrompts,
    connected: host.connected,
    running: current.status === "active",
  };
}

const forHost = (session: LiveSession, host: HostSelection) =>
  host === "all" || (host === "hosted" ? session.source === "hosted" : session.hostId === host);

/** Sessions waiting on a person first, then the latest activity. */
export function filterSessions(
  sessions: readonly LiveSession[],
  segment: SessionSegment,
  host: HostSelection = "all",
): LiveSession[] {
  return sessions
    .filter((session) => forHost(session, host))
    .filter((session) => segment === "all" || session.status === segment)
    .sort(
      (a, b) =>
        Number(b.status === "needs_input") - Number(a.status === "needs_input") ||
        b.updatedAt.localeCompare(a.updatedAt),
    );
}

export function segmentCounts(
  sessions: readonly LiveSession[],
  host: HostSelection = "all",
): Record<SessionSegment, number> {
  const counts = { active: 0, needs_input: 0, idle: 0, all: 0 };
  for (const session of sessions) {
    if (!forHost(session, host)) continue;
    counts.all++;
    if (session.status !== "ended") counts[session.status]++;
  }
  return counts;
}

export type RunnerEntry = { hostId: string; hostName: string; runner: PairedRunnerView };

export type SessionsState = {
  sessions: LiveSession[];
  loading: boolean;
  error?: string;
  notice?: string;
  runners: RunnerEntry[];
  /** Which desktops let this phone type, run and upgrade. */
  allowRemoteInput: Record<string, boolean>;
};

type DesktopData = {
  views: Map<string, DaemonPtySessionView>;
  runners: PairedRunnerView[];
  allowRemoteInput: boolean;
};

export function createSessionsController(options: {
  client?: Pick<FactoryClient, "listRuns"> | undefined;
  desktop: DesktopBackend;
}) {
  const { client, desktop } = options;
  const listeners = new Set<() => void>();
  const desktops = new Map<string, DesktopData>();
  /** The `updatedAt` a run had when the user last opened it. */
  const seen = new Map<string, string>();
  let runs: RunSummary[] = [];
  let loading = false;
  let error: string | undefined;
  let notice: string | undefined;
  let state: SessionsState = { sessions: [], loading, runners: [], allowRemoteInput: {} };

  function publish() {
    const hosts = desktop.getSnapshot().hosts;
    const paired = new Set(hosts.map((host) => host.record.hostId));
    for (const hostId of desktops.keys()) if (!paired.has(hostId)) desktops.delete(hostId);

    const sessions = runs
      .filter((run) => !isTerminalRunStatus(run.status))
      .map((run) => {
        const last = seen.get(`hosted~${run.id}`);
        const session = fromRunSummary(run);
        session.unread =
          last === undefined ? session.status === "needs_input" : run.updatedAt > last;
        return session;
      });
    const runners: RunnerEntry[] = [];
    const allowRemoteInput: Record<string, boolean> = {};
    for (const { record, connected } of hosts) {
      const { hostId, hostName } = record;
      const data = desktops.get(hostId);
      if (!data) continue;
      for (const view of data.views.values()) {
        sessions.push(fromDesktopSession(view, { hostId, hostName, connected }));
      }
      if (!connected) continue;
      allowRemoteInput[hostId] = data.allowRemoteInput;
      for (const runner of data.runners) runners.push({ hostId, hostName, runner });
    }
    state = {
      sessions,
      loading,
      runners,
      allowRemoteInput,
      ...(error ? { error } : {}),
      ...(notice ? { notice } : {}),
    };
    for (const listener of listeners) listener();
  }

  function dataFor(hostId: string): DesktopData {
    let data = desktops.get(hostId);
    if (!data) {
      data = { views: new Map(), runners: [], allowRemoteInput: false };
      desktops.set(hostId, data);
    }
    return data;
  }

  function onMessage(hostId: string, message: PairedHostMessage) {
    const data = dataFor(hostId);
    switch (message.kind) {
      case "sessions":
        data.views = new Map(message.sessions.map((view) => [view.id, view]));
        data.runners = message.runners;
        data.allowRemoteInput = message.allowRemoteInput === true;
        break;
      case "snapshot":
        data.views.set(message.session.id, message.session);
        break;
      case "status":
      case "exit": {
        const view = data.views.get(message.sessionId);
        if (!view) return;
        data.views.set(
          message.sessionId,
          message.kind === "status"
            ? { ...view, status: message.status }
            : { ...view, status: "exited", exitCode: message.exitCode },
        );
        break;
      }
      case "permissions":
        data.allowRemoteInput = message.allowRemoteInput === true;
        break;
      case "upgrade_result":
        notice = message.ok
          ? `Upgraded ${message.runnerId}.`
          : `Couldn’t upgrade ${message.runnerId}: ${message.error ?? "unknown error"}`;
        break;
      default:
        return;
    }
    publish();
  }

  const connected = new Set<string>();
  function onDesktopChange() {
    // Ask each newly connected desktop for its sessions.
    for (const { record, connected: live } of desktop.getSnapshot().hosts) {
      if (!live) connected.delete(record.hostId);
      else if (!connected.has(record.hostId)) {
        connected.add(record.hostId);
        void desktop.send(record.hostId, { kind: "list_sessions" });
      }
    }
    publish();
  }

  const stops = [desktop.onMessage(onMessage), desktop.subscribe(onDesktopChange)];
  onDesktopChange();

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    async refresh(): Promise<void> {
      for (const { record, connected: live } of desktop.getSnapshot().hosts) {
        if (live) void desktop.send(record.hostId, { kind: "list_sessions" });
      }
      if (!client) return publish();
      loading = true;
      publish();
      const result = await client.listRuns();
      loading = false;
      if (result.ok) {
        runs = result.value;
        error = undefined;
      } else error = "Couldn’t load hosted sessions. Pull down to retry.";
      publish();
    },

    /** By key, or by the bare run or session id a deep link carries. */
    find(keyOrId: string): LiveSession | undefined {
      return (
        state.sessions.find((session) => session.key === keyOrId) ??
        state.sessions.find((session) => session.id === keyOrId)
      );
    },

    markSeen(key: string) {
      const session = state.sessions.find((candidate) => candidate.key === key);
      if (!session?.unread && seen.get(key) === session?.updatedAt) return;
      if (!session) return;
      seen.set(key, session.updatedAt);
      const view = session.hostId ? desktops.get(session.hostId)?.views.get(session.id) : undefined;
      if (view) view.unreadCount = 0;
      publish();
    },

    /** The desktop runs its own fixed upgrade command; only the runner's id is sent. */
    async upgradeRunner(hostId: string, runnerId: string): Promise<boolean> {
      if (!desktops.get(hostId)?.allowRemoteInput) {
        notice = "Allow remote input for this phone on the desktop to upgrade runners.";
        publish();
        return false;
      }
      const sent = await desktop.send(hostId, { kind: "upgrade_runner", runnerId });
      notice = sent.ok ? `Upgrading ${runnerId}…` : sent.error;
      publish();
      return sent.ok;
    },

    dispose() {
      for (const stop of stops) stop();
      listeners.clear();
    },
  };
}

export type SessionsController = ReturnType<typeof createSessionsController>;
