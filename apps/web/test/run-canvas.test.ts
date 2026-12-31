/**
 * The run canvas: the camera, what is drawn from recorded facts, who a message reaches, and what
 * it shows and locks for a state. No DOM: markup and pure functions only.
 */
import type { ApprovalView, RunDetailResponse } from "@agentrail/contracts";
import * as fc from "fast-check";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  type ActorLane,
  addressee,
  branchRows,
  cameraKey,
  crewNodes,
  fitCamera,
  frames,
  isLocked,
  mentionAt,
  moments,
  type Props,
  RunCanvas,
  replacedBinding,
  reveal,
  streamItems,
  type Transfer,
  transferLabel,
  zoomAt,
} from "../src/components/factory/RunCanvas.tsx";
import { createDemoBackend } from "../src/data/demo/backend.ts";
import { demoRuns, OWNER } from "../src/data/demo/scenarios.ts";
import { FANOUT_RUN, SPAWN_RUN, wave4Runs } from "../src/data/demo/wave4.ts";
import { HASH, HASH2, NOW } from "./helpers.ts";

const log = { next: 1 };
const backend = createDemoBackend({
  now: () => NOW,
  log,
  runs: [...demoRuns(NOW, log), ...wave4Runs(NOW, log)],
});
const detailOf = (id: string) => backend.detail(id, OWNER) as RunDetailResponse;
const planned = detailOf("r_a02");
const lane = (id: string, over: Partial<ActorLane> = {}): ActorLane => ({
  id,
  label: id,
  runId: "r_a02",
  stage: { id, attempt: 1 },
  leaseId: `lease-${id}`,
  targetable: true,
  ...over,
});
const lanes = [lane("planner"), lane("reviewer")];
const transfer = (classification?: "normal" | "restricted"): Transfer => ({
  from: "planner",
  to: "reviewer",
  at: new Date(NOW).toISOString(),
  input: classification
    ? ({ name: "refund-plan", hash: HASH, classification } as Transfer["input"])
    : null,
});
const idle = { loading: false, pending: false, error: null, stale: false };
const props = (over: Partial<Props> = {}): Props => ({
  state: idle,
  detail: planned,
  lanes,
  transfers: [transfer("normal"), transfer("restricted")],
  messages: [],
  connection: "live",
  onReview: () => {},
  onAct: async () => ({ ok: true }),
  onOpenFile: () => {},
  onReload: () => {},
  ...over,
});
const html = (over: Partial<Props> = {}) =>
  renderToStaticMarkup(createElement(RunCanvas, props(over)));

describe("the camera", () => {
  const view = { w: 1128, h: 806 };
  const crew = { x: 0, y: 0, w: 952, h: 580 };

  it("fits a frame beside the stream with 12px to spare", () => {
    const c = fitCamera(crew, view, 344);
    expect(c.k).toBeCloseTo(760 / 952);
    expect(c.x).toBeCloseTo(12);
    expect(c.x + crew.w * c.k).toBeLessThanOrEqual(view.w - 344 - 12 + 0.01);
  });

  it("centers the active item when the frame can't fit", () => {
    const wide = { x: 0, y: 0, w: 9000, h: 500 };
    const active = { x: 4400, y: 100, w: 200, h: 130 };
    const c = fitCamera(wide, view, 0, active);
    expect(c.k).toBe(0.3);
    expect(c.x + 4500 * c.k).toBeCloseTo(view.w / 2);
  });

  it("zooms around the point it is given and stays between 30% and 180%", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1128 }),
        fc.integer({ min: 0, max: 806 }),
        fc.double({ min: 0.05, max: 20, noNaN: true }),
        (x, y, factor) => {
          const from = { x: -40, y: 25, k: 0.8 };
          const to = zoomAt(from, x, y, factor);
          expect(to.k).toBeGreaterThanOrEqual(0.3);
          expect(to.k).toBeLessThanOrEqual(1.8);
          expect((x - to.x) / to.k).toBeCloseTo((x - from.x) / from.k, 5);
          expect((y - to.y) / to.k).toBeCloseTo((y - from.y) / from.k, 5);
        },
      ),
    );
  });

  it("pans 60px by arrow, zooms by key and leaves the browser's zoom alone", () => {
    const c = { x: 0, y: 0, k: 1 };
    expect(cameraKey({ key: "ArrowRight" }, c, view)).toEqual({ x: -60, y: 0, k: 1 });
    expect(cameraKey({ key: "ArrowUp" }, c, view)).toEqual({ x: 0, y: 60, k: 1 });
    expect(cameraKey({ key: "=" }, c, view)).toMatchObject({ k: 1.25 });
    expect(cameraKey({ key: "-" }, c, view)).toMatchObject({ k: 0.8 });
    expect(cameraKey({ key: "0" }, c, view)).toBe("fit");
    expect(cameraKey({ key: "+", metaKey: true }, c, view)).toBeUndefined();
    expect(cameraKey({ key: "-", ctrlKey: true }, c, view)).toBeUndefined();
    expect(cameraKey({ key: "x" }, c, view)).toBeUndefined();
  });

  it("moves only as far as it takes to show a focused node", () => {
    const c = { x: 0, y: 0, k: 1 };
    const node = { x: 100, y: 100, w: 204, h: 130 };
    expect(reveal(c, node, view, 344)).toBe(c);
    expect(reveal(c, { ...node, x: 700 }, view, 344).x).toBe(784 - 12 - 904);
    expect(reveal({ ...c, y: -300 }, node, view, 344).y).toBe(-88);
  });
});

describe("the frames", () => {
  it("start at the documented sizes and push each other down as they grow", () => {
    const small = frames({ nodes: 4, tracks: 0, lanes: 2, moments: 2 });
    expect(small).toEqual({
      crew: { x: 0, y: 0, w: 952, h: 580 },
      branches: { x: 0, y: 690, w: 1060, h: 400 },
      handoffs: { x: 0, y: 1200, w: 1260, h: 500 },
    });
    const large = frames({ nodes: 40, tracks: 30, lanes: 12, moments: 30 });
    expect(large.crew.h).toBeGreaterThan(580);
    expect(large.branches.y).toBe(large.crew.h + 110);
    expect(large.handoffs.y).toBe(large.branches.y + large.branches.h + 110);
    expect(large.handoffs.w).toBeGreaterThan(1260);
  });
});

describe("the crew", () => {
  const nodes = crewNodes(planned);

  it("draws one node per recorded attempt and one per stage still to come", () => {
    expect(nodes.filter((n) => n.stageId === "plan").map((n) => n.stage?.attempt)).toEqual([1, 2]);
    expect(nodes.filter((n) => n.stage === null).length).toBeGreaterThan(0);
    expect(new Set(nodes.map((n) => n.id)).size).toBe(nodes.length);
  });

  it("links a retry to the attempt before it, and the next stage to the last attempt", () => {
    const [first, second] = nodes.filter((n) => n.stageId === "plan");
    expect(second?.after).toEqual([{ id: first?.id, retry: true }]);
    expect(nodes.find((n) => n.stageId === "plan_review")?.after).toEqual([
      { id: second?.id, retry: false },
    ]);
  });

  it("lays nodes out without overlap, in the same place every time", () => {
    const spots = nodes.map((n) => `${n.x},${n.y}`);
    expect(new Set(spots).size).toBe(nodes.length);
    expect(crewNodes(planned).map((n) => `${n.x},${n.y}`)).toEqual(spots);
    expect(nodes[1]?.x).toBe((nodes[0]?.x ?? 0) + 204 + 24);
  });
});

describe("branches", () => {
  const fan = detailOf(FANOUT_RUN);

  it("has a row for every branch with its score, gates and result", () => {
    const rows = branchRows(fan);
    const branches = fan.run.fanout?.branches ?? [];
    expect(branches.length).toBeGreaterThan(0);
    for (const b of branches)
      expect(rows.find((r) => r.branch === b.branch && r.result)?.state).toBe(b.state);
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
  });

  it("keeps an earlier attempt when a branch is retried", () => {
    const start = (attempt: number) => ({
      type: "stage.started",
      occurredAt: new Date(NOW + attempt).toISOString(),
      payload: { kind: "agent", stage: { id: "search.try", iteration: 1, branch: "b1", attempt } },
    });
    const rows = branchRows({
      run: {
        id: "r",
        fanout: {
          stageId: "search",
          branches: [{ branch: "b1", iteration: 1, state: "kept", gates: { passed: 1, total: 1 } }],
        },
      },
      events: [
        start(1),
        {
          type: "stage.completed",
          occurredAt: new Date(NOW + 1).toISOString(),
          payload: {
            stage: { id: "search.try", iteration: 1, branch: "b1", attempt: 1 },
            outcome: "failed",
          },
        },
        start(2),
      ],
    } as unknown as RunDetailResponse);
    expect(rows.map((r) => [r.attempt, r.state, r.result !== undefined])).toEqual([
      [1, "failed", false],
      [2, "kept", true],
    ]);
  });

  it("shows spawned child runs with what they wait for", () => {
    const out = html({ detail: detailOf(SPAWN_RUN) });
    expect(out).toContain("Child run");
    expect(out).toMatch(/· after /);
  });
});

describe("handoffs and decisions", () => {
  it("never names restricted material", () => {
    expect(transferLabel(transfer("normal"))).toBe("refund-plan");
    expect(transferLabel(transfer("restricted"))).toBe("Restricted material");
    expect(transferLabel(transfer())).toBe("No recorded artifact");
    expect(html({ transfers: [transfer("restricted")] })).not.toContain("refund-plan");
  });

  it("orders approvals and handoffs by time, with an unrecorded time last", () => {
    const all = moments(planned, [transfer("normal")]);
    const times = all.map((m) => m.at ?? Number.POSITIVE_INFINITY);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    const approval = { approvalId: "ghost" } as ApprovalView;
    expect(moments({ approvals: [approval], events: [] }, [transfer()]).at(-1)?.at).toBeUndefined();
  });

  it("locks a decision once its artifact has a newer version", () => {
    const approval = {
      status: "open",
      bindsTo: [{ name: "spec", hash: HASH }],
    } as unknown as ApprovalView;
    const artifacts = [{ hash: HASH, supersededBy: HASH2 }] as RunDetailResponse["artifacts"];
    expect(replacedBinding(approval, { artifacts })).toBe(HASH2);
    expect(isLocked(approval, { artifacts }, false)).toBe(true);
    expect(isLocked(approval, { artifacts: [] }, false)).toBe(false);
    expect(isLocked(approval, { artifacts: [] }, true)).toBe(true);
    expect(isLocked({ ...approval, status: "invalidated" }, { artifacts: [] }, false)).toBe(true);
  });

  it("locks every diamond when the view is out of date", () => {
    const count = (out: string) => (out.match(/data-locked="true"/g) ?? []).length;
    expect(count(html({ state: { ...idle, stale: true } }))).toBe(planned.approvals?.length);
    expect(count(html())).toBeLessThan(planned.approvals?.length ?? 0);
  });
});

describe("messages", () => {
  const say = (
    text: string,
    picked: ActorLane | null,
    over: Partial<ActorLane> = {},
    running = 1,
  ) => addressee(text, picked, [lane("planner", over), lane("reviewer")], running, true);

  it("finds the mention at the caret, not an address or a package", () => {
    expect(mentionAt("ask @rev", 8)).toBe("rev");
    expect(mentionAt("@", 1)).toBe("");
    expect(mentionAt("me@example.com", 14)).toBeUndefined();
    expect(mentionAt("@rev more", 9)).toBeUndefined();
  });

  it("reaches the chosen agent only while it holds the same lease", () => {
    const picked = lane("planner");
    expect(say("@planner go", picked)).toEqual({ to: lane("planner") });
    expect(say("@planner go", picked, { leaseId: "lease-new" })).toHaveProperty("why");
    expect(say("@planner go", picked, { targetable: false })).toHaveProperty("why");
    expect(addressee("@planner go", picked, [], 1, true)).toHaveProperty("why");
  });

  it("never sends an unresolved mention to everyone", () => {
    expect(say("@planner go", null)).toHaveProperty("why");
    expect(say("@nobody go", null)).toHaveProperty("why");
    expect(addressee("@planner go", null, lanes, 1, false)).toHaveProperty("why");
  });

  it("guides the current attempt only when there is exactly one", () => {
    expect(say("go", null)).toEqual({ to: "current" });
    expect(say("go", null, {}, 0)).toHaveProperty("why");
    expect(say("go", null, {}, 2)).toHaveProperty("why");
    expect(say(" ", null)).toHaveProperty("why");
    expect(say("x".repeat(4001), null)).toHaveProperty("why");
  });

  it("offers a diff only for a path inside the repository", () => {
    const items = (path: string) =>
      streamItems(
        [
          {
            key: "r|implement|||1|l:file:1",
            at: 1,
            from: "agent",
            who: "i",
            text: "x",
            kind: "file",
          },
        ],
        [],
        [],
        [
          {
            runId: "r",
            stage: { id: "implement", attempt: 1 },
            leaseId: "l",
            seq: 1,
            at: "",
            event: { type: "file.changed", path },
          },
        ],
      );
    expect(items("src/a.ts")[0]?.path).toBe("src/a.ts");
    expect(items("../../etc/passwd")[0]?.path).toBeUndefined();
  });
});

describe("the state matrix", () => {
  it("is a named region with keys, a labelled frame group and a list of its own", () => {
    const out = html();
    expect(out).toMatch(/<section[^>]*aria-label="Run canvas"[^>]*tabindex="0"/i);
    expect(out).toMatch(/role="group" aria-label="Frame"/);
    expect(out.match(/aria-pressed="true"/g)?.length).toBeGreaterThanOrEqual(1);
    expect(out).toContain(">List<");
    expect(out).toContain('aria-label="Stream"');
  });

  it("says what the run is doing when there is nothing to draw", () => {
    const empty = { ...planned, events: [], run: { ...planned.run, stages: [] } };
    expect(html({ detail: empty })).toContain("No stages yet.");
    expect(html({ detail: empty, state: { ...idle, loading: true } })).toContain("Loading the run");
    const { workItem: _, ...quiet } = { ...empty, approvals: [] };
    expect(html({ detail: quiet, transfers: [] })).toContain("No messages yet");
  });

  it("keeps the last graph when the stream drops, and offers to reconnect", () => {
    const out = html({ connection: "offline" });
    for (const text of [
      "Disconnected",
      "Reconnect",
      "Not connected, so nothing can be sent",
      "triage",
    ])
      expect(out).toContain(text);
  });

  it("does not take a dropped stream for a finished one", () => {
    expect(html({ connection: "ended" })).toContain("Session ended");
    expect(html({ connection: "ended" })).not.toContain(">Reconnect<");
  });

  it("offers mentions only where they can be delivered", () => {
    expect(html()).not.toContain('role="combobox"');
    expect(html({ onMention: () => {} })).toContain('role="combobox"');
  });

  it("marks only a reported isolation as a boundary", () => {
    expect(html()).toContain('data-isolation="confirmed"');
    const direct = {
      ...planned,
      events: planned.events.map((e) =>
        e.type === "stage.started" ? { ...e, payload: { ...e.payload, isolation: "direct" } } : e,
      ),
    } as RunDetailResponse;
    expect(html({ detail: direct })).toContain("Direct: not isolated");
    expect(html({ detail: direct })).not.toContain('data-isolation="confirmed"');
  });
});
