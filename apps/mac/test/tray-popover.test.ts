import type { DaemonPtySessionView, InboxItem } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import type { DaemonStatus } from "../src/daemon-supervisor.ts";
import type { EngineStatus } from "../src/supervisor.ts";
import {
  daemonHealth,
  hostChoices,
  popoverBounds,
  popoverModel,
  quickLaunchRequest,
} from "../src/tray-popover.ts";

const engine: EngineStatus = { state: "running", url: "http://127.0.0.1:7347", restarts: 0 };
const daemon: DaemonStatus = { state: "running", attached: false, restarts: 0, activeSessions: 2 };

const session = (
  id: string,
  status: DaemonPtySessionView["status"],
  more: Partial<DaemonPtySessionView> = {},
): DaemonPtySessionView => ({
  id,
  title: `Session ${id}`,
  repoRoot: "/Users/dev/shop",
  worktreePath: `/Users/dev/shop-${id}`,
  branch: `agent/${id}`,
  mode: "local_byos",
  status,
  unreadCount: 0,
  cols: 80,
  rows: 24,
  createdAt: "2026-12-16T10:00:00.000Z",
  lastActivityAt: "2026-12-16T10:00:00.000Z",
  queuedPrompts: 0,
  ...more,
});

const item = (id: string, kind = "approval") =>
  ({
    id: `i_${id}`,
    kind,
    title: `Fix ${id}`,
    why: "Gates passed",
    mine: true,
    run: { id },
  }) as unknown as InboxItem;

const model = (over: Partial<Parameters<typeof popoverModel>[0]> = {}) =>
  popoverModel({
    engine,
    watch: "live",
    daemon,
    count: 1,
    mine: [item("r_a1")],
    sessions: [],
    hosts: [],
    keepSessions: true,
    ...over,
  });

describe("popoverModel", () => {
  it("combines what needs you with the running terminals", () => {
    const m = model({
      sessions: [
        session("s_idle", "idle"),
        session("s_done", "exited"),
        session("s_run", "running", { mode: "sandbox", trustTier: "governed" }),
        session("s_ask", "waiting_input", { unreadCount: 3, queuedPrompts: 1 }),
      ],
    });
    expect(m.title).toBe("◆ 1");
    expect(m.needsYou).toEqual({
      count: 1,
      more: 0,
      items: [
        {
          id: "i_r_a1",
          kind: "Approval needed",
          title: "Fix r_a1",
          detail: "Gates passed",
          route: "/runs/r_a1",
        },
      ],
    });
    // The ones waiting for the person first; ended ones not at all.
    expect(m.sessions.items.map((s) => s.id)).toEqual(["s_ask", "s_run", "s_idle"]);
    expect(m.sessions.active).toBe(3);
    expect(m.sessions.items[0]).toMatchObject({
      detail: "shop · agent/s_ask",
      modeLabel: "Direct Local",
      status: "Waiting for you",
      tone: "attention",
      unread: 3,
      queued: 1,
      route: "/workspace?session=s_ask",
    });
    expect(m.sessions.items[1]?.modeLabel).toBe("Governed Sandbox");
    expect(m.keepsRunning).toBe("3 sessions keep running after you quit");
  });

  it("shows the most recent of many and counts the rest", () => {
    const m = model({
      count: 9,
      mine: Array.from({ length: 9 }, (_, i) => item(`r_x${i}`)),
      sessions: Array.from({ length: 8 }, (_, i) =>
        session(`s_${i}`, "running", { lastActivityAt: `2026-12-16T10:0${i}:00.000Z` }),
      ),
    });
    expect(m.needsYou.items).toHaveLength(6);
    expect(m.needsYou.more).toBe(3);
    expect(m.sessions.items[0]?.id).toBe("s_7");
    expect(m.sessions.more).toBe(2);
  });

  it("doesn't claim that nothing is waiting while it isn't connected", () => {
    const m = model({ count: undefined, mine: [], watch: "auth-required" });
    expect("count" in m.needsYou).toBe(false);
    expect(m.quickLaunch.enabled).toBe(false);
    expect(m.health.engine).toEqual({ tone: "attention", text: "Sign-in needed" });
  });

  it("maps run pages for a hosted workspace", () => {
    const m = model({ windowPath: (p) => `/web/workspaces/ws_1${p}` });
    expect(m.needsYou.items[0]?.route).toBe("/web/workspaces/ws_1/runs/r_a1");
  });

  it("only promises that sessions survive when they do", () => {
    const sessions = [session("s_a", "running")];
    expect(model({ sessions, keepSessions: false }).keepsRunning).toBeUndefined();
    expect(model({ sessions: [], keepSessions: true }).keepsRunning).toBeUndefined();
  });
});

describe("daemonHealth", () => {
  it("has a line for each state", () => {
    expect(daemonHealth(daemon)).toEqual({
      tone: "ok",
      text: "Workspace daemon: 2 active sessions",
    });
    expect(daemonHealth({ ...daemon, state: "unresponsive" }).tone).toBe("error");
    expect(daemonHealth({ ...daemon, state: "restarting", retryInMs: 1500 }).text).toContain("2 s");
    expect(daemonHealth({ ...daemon, state: "unavailable" }).tone).toBe("off");
  });
});

describe("hostChoices", () => {
  const hosted = {
    origin: "https://app.agentrail.co",
    workspaceId: "ws_2",
    workspaces: [
      { id: "ws_1", name: "Acme", slug: "acme", role: "viewer" },
      { id: "ws_2", name: "Beta", slug: "beta", role: "admin" },
    ],
  } as Parameters<typeof hostChoices>[0]["hosted"];

  it("lists local, hosted and SSH hosts and marks the one in use", () => {
    const hosts = hostChoices({
      mode: "hosted",
      hosted,
      ssh: [{ alias: "build-box", status: "online" }],
    });
    expect(hosts.map((h) => [h.id, h.group, h.active])).toEqual([
      ["local", "Local", false],
      ["hosted:ws_1", "Hosted", false],
      ["hosted:ws_2", "Hosted", true],
      ["ssh:build-box", "Remote SSH", false],
    ]);
  });

  it("offers Sign in to Hosted when not signed in, and tracks hosted status in popoverModel", () => {
    const hosts = hostChoices({ mode: "solo" });
    expect(hosts.map((h) => [h.id, h.group, h.label, h.active])).toEqual([
      ["local", "Local", "Local Solo", true],
      ["connect:hosted", "Hosted", "Sign in to Hosted…", false],
    ]);
    expect(model({ hosted: null }).hosted).toEqual({ signedIn: false });
    expect(
      model({
        hosted: {
          user: {
            id: "u_1",
            email: "dev@example.com",
            name: "Dev",
            createdAt: "2026-12-16T00:00:00Z",
          },
        },
      }).hosted,
    ).toEqual({ signedIn: true, email: "dev@example.com" });
  });

  it("names the team role of this Mac", () => {
    const [, team] = hostChoices({ mode: "replica", origin: "http://127.0.0.1:7348" });
    expect(team).toMatchObject({
      group: "Team",
      label: "Team Replica",
      detail: "Read-only copy · 127.0.0.1:7348",
      active: true,
    });
  });
});

describe("quickLaunchRequest", () => {
  it("takes the title from the first line", () => {
    expect(quickLaunchRequest("  Fix the login  \nIt fails on Safari.\n")).toEqual({
      title: "Fix the login",
      body: "It fails on Safari.",
    });
    expect(quickLaunchRequest("One line")).toEqual({ title: "One line" });
  });

  it("keeps the whole text when the first line is too long for a title", () => {
    const text = "x".repeat(300);
    const request = quickLaunchRequest(text);
    expect(request?.title).toHaveLength(120);
    expect(request?.body).toBe(text);
  });

  it("refuses empty text and anything that isn't text", () => {
    for (const bad of ["", " \n ", "x".repeat(20_000), 4, null])
      expect(quickLaunchRequest(bad)).toBeUndefined();
  });
});

describe("popoverBounds", () => {
  const area = { x: 0, y: 25, width: 1512, height: 900 };
  it("centers under the item and stays on the display", () => {
    const size = { width: 380, height: 560 };
    expect(popoverBounds({ x: 700, y: 0, width: 40, height: 24 }, area, size)).toEqual({
      x: 530,
      y: 31,
      ...size,
    });
    expect(popoverBounds({ x: 1480, y: 0, width: 30, height: 24 }, area, size).x).toBe(1124);
    expect(
      popoverBounds({ x: 700, y: 0, width: 40, height: 24 }, { ...area, height: 400 }, size).height,
    ).toBe(386);
  });
});

it("distinguishes OS-isolated subscriptions from governed sessions using daemon trust", () => {
  const m = model({
    sessions: [
      session("a", "running", { mode: "sandbox", trustTier: "local_isolated_subscription" }),
      session("b", "running", { mode: "sandbox" }),
    ],
  });
  expect(m.sessions.items.map((s) => s.modeLabel)).toEqual([
    "Local Subscription (OS Sandbox)",
    "Sandbox",
  ]);
});
