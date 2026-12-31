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
  checksFor,
  comesAfter,
  crewNodes,
  fitCamera,
  frames,
  type Message,
  mentionAt,
  mentionsIn,
  moments,
  type Props,
  RunCanvas,
  retired,
  reveal,
  streamItems,
  type Transfer,
  transferLabel,
  unreadAfter,
  zoomAt,
} from "../src/components/factory/RunCanvas.tsx";
import {
  conversation,
  isLocked,
  replacedBinding,
  sessionFolder,
} from "../src/components/factory/ThreadWorkspace.tsx";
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
    expect(second?.after).toEqual([{ id: first?.id, how: "retry" }]);
    expect(nodes.find((n) => n.stageId === "plan_review")?.after).toEqual([
      { id: second?.id, how: "order" },
    ]);
    const byId = new Map(nodes.map((n) => [n.id, n]));
    expect(second && comesAfter(second, byId)).toBe("retries plan");
    expect(html()).toContain("follows plan, attempt 2");
    expect(html()).toContain("Arrows show the workflow");
  });

  it("tells another iteration from a retry", () => {
    const start = (iteration: number) => ({
      type: "stage.started",
      occurredAt: new Date(NOW).toISOString(),
      payload: { kind: "agent", stage: { id: "loop.try", iteration, attempt: 1 } },
    });
    const looped = crewNodes({
      run: { id: "r", stages: [{ id: "loop", kind: "loop", state: "running" }] },
      events: [start(1), start(2)],
    } as unknown as RunDetailResponse);
    expect(looped[1]?.after).toEqual([{ id: looped[0]?.id, how: "iteration" }]);
  });

  it("stays quick with hundreds of attempts", () => {
    const stages = Array.from({ length: 400 }, (_, i) => ({
      id: `s${i}`,
      kind: "agent",
      state: "done",
    }));
    const events = stages.map((s) => ({
      type: "stage.started",
      occurredAt: new Date(NOW).toISOString(),
      payload: { kind: "agent", stage: { id: s.id, attempt: 1 } },
    }));
    const drawn = crewNodes({ run: { id: "r", stages }, events } as unknown as RunDetailResponse);
    expect(drawn).toHaveLength(400);
    expect(drawn.every((n) => n.after.length <= 1)).toBe(true);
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
    const artifacts = [
      { name: "spec", hash: HASH, supersededBy: HASH2 },
    ] as RunDetailResponse["artifacts"];
    expect(replacedBinding(approval, { artifacts })).toBe(HASH2);
    expect(isLocked(approval, { artifacts }, false)).toBe(true);
    expect(isLocked(approval, { artifacts: [] }, false)).toBe(false);
    expect(isLocked(approval, { artifacts: [] }, true)).toBe(true);
    expect(isLocked({ ...approval, status: "invalidated" }, { artifacts: [] }, false)).toBe(true);
  });

  it("shows checks only for exactly the version under review", () => {
    const summary = (passed: number) => ({ total: 9, passed }) as never;
    const approval = { bindsTo: [{ name: "spec", hash: HASH }] } as unknown as ApprovalView;
    const detail = (over: object) =>
      ({ run: { gates: summary(9) }, evidence: [], ...over }) as unknown as RunDetailResponse;
    expect(checksFor(approval, detail({}))).toBeUndefined();
    const newer = { gates: summary(9), artifact: { name: "spec", hash: HASH2 } };
    expect(checksFor(approval, detail({ run: newer }))).toBeUndefined();
    const same = { gates: summary(9), artifact: { name: "spec", hash: HASH } };
    expect(checksFor(approval, detail({ run: same }))?.passed).toBe(9);
    const card = { approving: [{ name: "spec", hash: HASH }], gateSummary: summary(3) };
    expect(checksFor(approval, detail({ run: newer, evidence: [card] }))?.passed).toBe(3);
  });

  it("locks every diamond when the view is out of date", () => {
    const count = (out: string) => (out.match(/data-locked="true"/g) ?? []).length;
    expect(count(html({ state: { ...idle, stale: true } }))).toBe(planned.approvals?.length);
    expect(count(html())).toBeLessThan(planned.approvals?.length ?? 0);
  });
});

describe("messages", () => {
  type Live = Parameters<typeof addressee>[3];
  const RUN = "r_a02";
  const holds = (...all: ActorLane[]) =>
    all.map((l) => ({
      runId: l.runId,
      kind: "agent",
      stage: l.stage,
      leaseId: l.leaseId,
    })) as unknown as Live;
  const one = holds(lane("planner"));
  const say = (
    text: string,
    picked: ActorLane | null,
    over: Partial<ActorLane> = {},
    live: Live = one,
  ) => addressee(text, picked, [lane("planner", over), lane("reviewer")], live, RUN, true);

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
    expect(addressee("@planner go", picked, [], one, RUN, true)).toHaveProperty("why");
    // The list still offers it, but the run has recorded that the lease is gone
    expect(say("@planner go", picked, {}, [])).toHaveProperty("why");
    expect(say("@planner go", picked, {}, holds(lane("reviewer")))).toHaveProperty("why");
    // A participant of another run is the owner's to vouch for
    const child = lane("child", { runId: "r_child" });
    expect(addressee("@child go", child, [child], [], RUN, true)).toEqual({ to: child });
  });

  it("never sends an unresolved mention to everyone", () => {
    expect(say("@planner go", null)).toHaveProperty("why");
    expect(say("@nobody go", null)).toHaveProperty("why");
    expect(addressee("@planner go", null, lanes, one, RUN, false)).toHaveProperty("why");
  });

  it("takes no longer name for the chosen one, and no @ anywhere for nothing", () => {
    const ann = lane("Ann");
    const send = (text: string, picked: ActorLane | null = ann) =>
      addressee(text, picked, [ann, lane("Anna"), lane("Ann Marie")], holds(ann), RUN, true);
    expect(send("wait @Ann, please")).toEqual({ to: ann });
    expect(send("@Ann.")).toEqual({ to: ann });
    for (const text of [
      "@Anna wait",
      "@Ann-Marie wait",
      "@Ann.smith wait",
      "@Ann Marie wait",
      "@👩‍💻 wait",
      "@@Ann wait",
      "FYI:@👩‍💻 wait",
      "-@Unknown stop",
      "x@Unknown stop",
      "a/@Unknown stop",
      "`open @Unknown stop",
      "@Ann and @Anna wait",
      "please @Unknown help",
      "(@Unknown) help",
    ])
      expect(send(text)).toHaveProperty("why");
    expect(send("please @Unknown help", null)).toHaveProperty("why");
    expect(send("@👩‍💻 check", null)).toHaveProperty("why");
    expect(send("wait @ noon", null)).toEqual({ to: "current" });
    // Typing right in front of the chosen name never turns it into a message to everyone
    for (const before of ["-", ":", "/", ".", "x", "me."])
      expect(send(`${before}@Ann wait`)).not.toEqual({ to: "current" });
    // What looks like an address of a known name is not taken for a mail address
    expect(send("x@Ann.example.com wait", null)).toHaveProperty("why");
    expect(send("(me@example.com), <you@mail.example.com>.", null)).toEqual({ to: "current" });
    // Where a link ends is anyone's guess, so an @ in or behind one counts
    for (const link of ["https://example.com/@user", "https://example.com/1,@Unknown go"])
      expect(send(link, null)).toHaveProperty("why");
    // An address and a package in backticks are not mentions
    expect(send("mail me@example.com about `@types/node`", null)).toEqual({ to: "current" });
  });

  it("never turns a message for the chosen agent into one for everyone, whatever is edited", () => {
    const ann = lane("Ann");
    const send = (text: string) => addressee(text, ann, [ann], holds(ann), RUN, true);
    const edits = ["wait", "`@Ann` wait", "@ Ann wait", "Ann wait", "me@example.com wait"];
    const links = [",", ")", "—", "", "/", "#", "?q="].map(
      (c) => `https://example.com/1${c}@Ann go`,
    );
    for (const text of [...edits, ...links]) expect(send(text)).not.toEqual({ to: "current" });
    fc.assert(
      fc.property(fc.string({ maxLength: 60 }), fc.string({ maxLength: 20 }), (a, b) => {
        for (const text of [`${a}@Ann${b}`, a]) expect(send(text)).not.toEqual({ to: "current" });
      }),
    );
  });

  it("retires exactly the message that was sent, and nothing written or chosen since", () => {
    const [ann, bob] = [lane("Ann"), lane("Bob", { runId: "r_child" })];
    const sent: Message = { text: "@Ann check", picked: ann };
    expect(retired(sent, sent)).toEqual({ text: "", picked: null });
    for (const now of [
      { text: "stop the deploy", picked: bob },
      { text: "@Ann check", picked: bob },
      { text: "@Ann check", picked: ann },
      { text: "@Ann check, please", picked: ann },
    ]) {
      const kept = retired(now, sent);
      expect(kept).toBe(now);
      expect(addressee(kept.text, kept.picked, [ann, bob], holds(ann), RUN, true)).not.toEqual({
        to: "current",
      });
    }
  });

  it("reads the longest message it allows without a pause", () => {
    const worst = [
      `${"a".repeat(1500)} ${"@x ".repeat(830)}`,
      `${"a".repeat(2000)}${"@x".repeat(1000)}`,
      "@".repeat(4000),
      `x@${"a.".repeat(1990)}`,
      "`".repeat(4000),
    ];
    const start = performance.now();
    for (const text of worst) mentionsIn(text, ["x", "Ann"]);
    // It took seconds before. The bound is loose on purpose: this runs on busy machines.
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("takes any label as it is written, whatever characters it has", () => {
    for (const label of [
      "qa-bot",
      "a.b",
      "C++ (fast)",
      "50%",
      "ünï",
      "👩‍💻",
      "Ann Marie",
      "x[1]\\d",
      "ops@example.com",
      "@home",
    ]) {
      const who = lane("who", { label });
      expect(addressee(`@${label} check`, who, [who], holds(who), RUN, true)).toEqual({ to: who });
      expect(addressee(`@${label}x check`, who, [who], holds(who), RUN, true)).toHaveProperty(
        "why",
      );
    }
    expect(mentionsIn("@qa-bot, ask @qa", ["qa", "qa-bot"])).toEqual(["qa-bot", "qa"]);
    fc.assert(
      fc.property(fc.string(), fc.string({ minLength: 1 }), (text, label) => {
        expect(() => mentionsIn(`${text}@${label}`, [label])).not.toThrow();
      }),
    );
  });

  it("checks run, attempt and routing again, not only the lease", () => {
    const picked = lane("planner");
    expect(say("@planner go", picked, { runId: "r_other" })).toHaveProperty("why");
    expect(say("@planner go", picked, { stage: { id: "planner", attempt: 2 } })).toHaveProperty(
      "why",
    );
    expect(addressee("@planner go", picked, [picked], one, RUN, false)).toHaveProperty("why");
  });

  it("counts news after the last line read, also once old lines roll off", () => {
    const keys = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => ({ key: `k${from + i}` }));
    expect(unreadAfter(keys(0, 400), "k399")).toBe(0);
    expect(unreadAfter(keys(3, 403), "k399")).toBe(3);
    expect(unreadAfter(keys(500, 900), "k399")).toBe(400);
    expect(unreadAfter(keys(0, 2), undefined)).toBe(2);
  });

  it("guides the current attempt only when there is exactly one", () => {
    expect(say("go", null)).toEqual({ to: "current" });
    expect(say("go", null, {}, [])).toHaveProperty("why");
    expect(say("go", null, {}, [...one, ...one])).toHaveProperty("why");
    expect(say(" ", null)).toHaveProperty("why");
    expect(say("x".repeat(4001), null)).toHaveProperty("why");
  });

  it("offers a diff only for this run's files, inside the repository", () => {
    const file = (runId: string, path: string) => {
      const session = sessionFolder()(
        [
          {
            runId,
            stage: { id: "implement", attempt: 1 },
            leaseId: "l",
            seq: 1,
            at: "",
            event: { type: "file.changed", path },
          },
        ],
        ["r", "r_child"],
      );
      return streamItems(conversation(null, session.lines), [], [], session, "r")[0];
    };
    expect(file("r", "src/a.ts")?.path).toBe("src/a.ts");
    expect(file("r", "../../etc/passwd")?.path).toBeUndefined();
    expect(file("r_child", "src/a.ts")).toMatchObject({ kind: "file" });
    expect(file("r_child", "src/a.ts")?.path).toBeUndefined();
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
