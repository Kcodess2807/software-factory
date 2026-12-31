import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  createWindowManager,
  type DisplayInfo,
  fitBounds,
  MAIN_WINDOW_ID,
  parseLayout,
  safeRoute,
  type WindowLayout,
  type WindowTab,
} from "../src/window-manager.ts";

const LAPTOP: DisplayInfo = {
  id: 1,
  primary: true,
  workArea: { x: 0, y: 25, width: 1512, height: 900 },
};
const EXTERNAL: DisplayInfo = { id: 2, workArea: { x: 1512, y: 0, width: 2560, height: 1440 } };

const tab = (id: string, kind: WindowTab["kind"] = "session"): WindowTab => ({
  id,
  kind,
  title: id,
  route: `/workspace?session=${id}`,
});

function setup(saved?: unknown, displays: DisplayInfo[] = [LAPTOP, EXTERNAL]) {
  const events: string[] = [];
  let layout: WindowLayout | undefined;
  let n = 0;
  const manager = createWindowManager({
    host: {
      open: (w) => events.push(`open ${w.id}`),
      update: (w) => events.push(`update ${w.id}`),
      focus: (id) => events.push(`focus ${id}`),
      close: (id) => events.push(`close ${id}`),
    },
    displays: () => displays,
    save: (next) => {
      layout = JSON.parse(JSON.stringify(next)) as WindowLayout;
    },
    saved,
    newId: () => `w${++n}`,
  });
  manager.start();
  events.length = 0;
  return { manager, events, saved: () => layout as WindowLayout, displays };
}

describe("opening windows", () => {
  it("starts with one primary window and opens more beside it", () => {
    const { manager, events } = setup();
    expect(manager.list().map((w) => w.id)).toEqual([MAIN_WINDOW_ID]);
    const opened = manager.open({ kind: "workspace", route: "/workspace" });
    expect(opened.ok && opened.window.id).toBe("w1");
    expect(events).toEqual(["open w1"]);
    expect(manager.focusedId).toBe("w1");
  });

  it("focuses the window that already shows a tab instead of showing it twice", () => {
    const { manager, events } = setup();
    manager.open({ kind: "session", route: "/workspace?session=a", tabs: [tab("a")] });
    events.length = 0;
    const again = manager.open({
      kind: "session",
      route: "/workspace?session=a",
      tabs: [tab("a")],
    });
    expect(again.ok && again.window.id).toBe("w1");
    expect(events).toEqual(["update w1", "focus w1"]);
  });

  it("reopens the primary window after it was closed", () => {
    const { manager, events } = setup();
    manager.closed(MAIN_WINDOW_ID);
    expect(manager.list()).toEqual([]);
    expect(manager.openMain("/runs/r_a1").route).toBe("/runs/r_a1");
    expect(events).toEqual(["open main"]);
  });

  it("reopens without resetting the page, including after close, but still follows explicit routes", () => {
    const { manager } = setup();
    const route = "/runs/r_a1?tab=gates#results";
    manager.navigated(MAIN_WINDOW_ID, route);
    expect(manager.openMain().route).toBe(route);
    manager.closed(MAIN_WINDOW_ID);
    expect(manager.openMain().route).toBe(route);
    expect(manager.openMain("/").route).toBe("/");
  });

  it("refuses a route that leaves the app", () => {
    const { manager } = setup();
    expect(manager.open({ kind: "preview", route: "https://evil.example/" }).ok).toBe(false);
    expect(manager.openMain("//evil.example").route).toBe("/");
  });

  it("restores a closed primary window's safe route after quitting", () => {
    const first = setup();
    first.manager.navigated(MAIN_WINDOW_ID, "/runs?view=table");
    first.manager.closed(MAIN_WINDOW_ID);
    expect(setup(first.saved()).manager.get(MAIN_WINDOW_ID)?.route).toBe("/runs?view=table");
    expect(
      setup({ ...first.saved(), lastMainRoute: "//evil.example" }).manager.get(MAIN_WINDOW_ID)
        ?.route,
    ).toBe("/");
  });
});

describe("tearing off and docking tabs", () => {
  it("moves a tab into its own window under the pointer, on that display", () => {
    const { manager, events } = setup();
    manager.setTabs(MAIN_WINDOW_ID, [tab("a"), tab("b")], "b");
    const torn = manager.tearOffTab(MAIN_WINDOW_ID, "b", { x: 2600, y: 300 });
    expect(torn.ok).toBe(true);
    if (!torn.ok) return;
    expect(torn.window).toMatchObject({
      id: "w1",
      kind: "session",
      route: "/workspace?session=b",
      displayId: EXTERNAL.id,
      activeTabId: "b",
    });
    expect(torn.window.bounds).toMatchObject({ x: 2480, y: 286 });
    expect(manager.get(MAIN_WINDOW_ID)).toMatchObject({ tabs: [tab("a")], activeTabId: "a" });
    expect(events).toEqual(["update main", "open w1"]);
  });

  it("keeps a window dropped at the edge wholly on the display", () => {
    const { manager } = setup();
    manager.setTabs(MAIN_WINDOW_ID, [tab("a"), tab("b")]);
    const torn = manager.tearOffTab(MAIN_WINDOW_ID, "a", { x: 5, y: 920 });
    const { x, y, height } = (torn.ok && torn.window.bounds) || { x: -1, y: -1, height: 0 };
    expect(x).toBe(0);
    expect(y + height).toBeLessThanOrEqual(925);
  });

  it("only moves a popped-out window when its one tab is dragged", () => {
    const { manager, events } = setup();
    manager.setTabs(MAIN_WINDOW_ID, [tab("a")]);
    manager.tearOffTab(MAIN_WINDOW_ID, "a", { x: 400, y: 300 });
    events.length = 0;
    const moved = manager.tearOffTab("w1", "a", { x: 2000, y: 200 });
    expect(moved.ok && moved.window.displayId).toBe(EXTERNAL.id);
    expect(manager.list()).toHaveLength(2);
    expect(events).toEqual(["update w1", "focus w1"]);
  });

  it("docks a tab back and closes the window it leaves empty", () => {
    const { manager, events } = setup();
    manager.setTabs(MAIN_WINDOW_ID, [tab("a"), tab("b")]);
    manager.tearOffTab(MAIN_WINDOW_ID, "b", { x: 400, y: 300 });
    events.length = 0;
    const docked = manager.dockTab("w1", "b", MAIN_WINDOW_ID, 0);
    expect(docked.ok && docked.window.tabs.map((t) => t.id)).toEqual(["b", "a"]);
    expect(manager.list().map((w) => w.id)).toEqual([MAIN_WINDOW_ID]);
    expect(events).toEqual(["close w1", "update main", "focus main"]);
  });

  it("says why it can't move a tab", () => {
    const { manager } = setup();
    manager.setTabs(MAIN_WINDOW_ID, [tab("a")]);
    expect(manager.tearOffTab(MAIN_WINDOW_ID, "x", { x: 0, y: 0 })).toEqual({
      ok: false,
      error: "no such tab",
    });
    expect(manager.tearOffTab(MAIN_WINDOW_ID, "a", { x: Number.NaN, y: 0 }).ok).toBe(false);
    expect(manager.dockTab(MAIN_WINDOW_ID, "a", "w9").ok).toBe(false);
    expect(manager.dockTab(MAIN_WINDOW_ID, "a", MAIN_WINDOW_ID).ok).toBe(false);
  });

  it("never loses or duplicates a tab, whatever is dragged where", () => {
    const ids = ["a", "b", "c", "d"];
    const step = fc.record({
      dock: fc.boolean(),
      tab: fc.constantFrom(...ids),
      target: fc.nat(6),
      x: fc.integer({ min: -500, max: 5000 }),
      y: fc.integer({ min: -500, max: 2000 }),
    });
    fc.assert(
      fc.property(fc.array(step, { maxLength: 30 }), (steps) => {
        const { manager, displays } = setup();
        manager.setTabs(
          MAIN_WINDOW_ID,
          ids.map((id) => tab(id)),
        );
        for (const s of steps) {
          const windows = manager.list();
          const source = windows.find((w) => w.tabs.some((t) => t.id === s.tab));
          const target = windows[s.target % windows.length];
          if (!source || !target) throw new Error("a tab was lost");
          if (s.dock) manager.dockTab(source.id, s.tab, target.id);
          else manager.tearOffTab(source.id, s.tab, { x: s.x, y: s.y });
        }
        const shown = manager.list();
        expect(shown.flatMap((w) => w.tabs.map((t) => t.id)).sort()).toEqual(ids);
        for (const w of shown) {
          if (w.kind !== "main") expect(w.tabs.length).toBeGreaterThan(0);
          const areas = displays.map((d) => d.workArea);
          expect(
            areas.some((a) => JSON.stringify(fitBounds(w.bounds, a)) === JSON.stringify(w.bounds)),
          ).toBe(true);
        }
      }),
      { numRuns: 60 },
    );
  });
});

describe("saving and restoring the layout", () => {
  it("restores every window with its tabs, place and focus", () => {
    const first = setup();
    first.manager.setTabs(MAIN_WINDOW_ID, [tab("a"), tab("b")], "a");
    first.manager.tearOffTab(MAIN_WINDOW_ID, "b", { x: 2600, y: 300 });
    first.manager.navigated(MAIN_WINDOW_ID, "/runs");
    const second = setup(first.saved());
    expect(second.manager.layout()).toEqual(first.manager.layout());
  });

  it("brings a window back from a display that is gone", () => {
    const first = setup();
    first.manager.setTabs(MAIN_WINDOW_ID, [tab("a")]);
    first.manager.tearOffTab(MAIN_WINDOW_ID, "a", { x: 3000, y: 900 });
    const { manager } = setup(first.saved(), [LAPTOP]);
    const restored = manager.get("w1");
    expect(restored?.displayId).toBe(LAPTOP.id);
    expect(fitBounds(restored?.bounds ?? LAPTOP.workArea, LAPTOP.workArea)).toEqual(
      restored?.bounds,
    );
  });

  it("leaves out what doesn't check out and always has a primary window", () => {
    const bounds = { x: 10, y: 40, width: 800, height: 600 };
    const good = { id: "w7", kind: "diff", route: "/runs/r_a1", bounds, tabs: [] };
    const layout = parseLayout({
      v: 1,
      focusedId: "nope",
      windows: [
        good,
        good,
        { ...good, id: "w8", route: "https://evil.example" },
        { ...good, id: "w9", bounds: { ...bounds, width: -1 } },
        { ...good, id: "w10", kind: "main" },
        { ...good, id: "w11", tabs: [{ id: "a", kind: "main", title: "", route: "/" }] },
        null,
      ],
    });
    expect(layout).toEqual({ v: 1, windows: [good] });
    for (const broken of [undefined, null, 3, {}, { v: 2, windows: [good] }, { v: 1 }]) {
      expect(
        setup(broken)
          .manager.list()
          .map((w) => w.id),
      ).toEqual([MAIN_WINDOW_ID]);
    }
  });
});

describe("safeRoute", () => {
  it("accepts pages of the app only", () => {
    for (const route of ["/", "/runs/r_a1?tab=gates", "/workspace?session=s_1#top", "/apiary"])
      expect(safeRoute(route)).toBe(route);
    for (const route of [
      "",
      "runs",
      "//evil.example",
      "/\\evil.example",
      "/a/../../b",
      "/api/v0/health",
      "/login?code=x",
      "javascript:alert(1)",
      "/a b",
      "/a\nb",
      7,
    ])
      expect(safeRoute(route), String(route)).toBeUndefined();
  });
});
