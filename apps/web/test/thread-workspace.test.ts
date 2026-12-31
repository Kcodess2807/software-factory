/**
 * The thread workspace: what it shows and refuses for a state, what each key sends, and the rules
 * for links, plan edits, timings and the context meter. No DOM: markup and pure functions only.
 */
import type { RunDetailResponse, SessionEvent } from "@agentrail/contracts";
import * as fc from "fast-check";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  type ContextMeter,
  composerKey,
  contextView,
  conversation,
  isEditable,
  isStreaming,
  liveAttempts,
  moveStep,
  optionKey,
  type Props,
  planBars,
  reconcile,
  type Step,
  sessionFolder,
  sourceRef,
  sourcesIn,
  ThreadWorkspace,
  tabTarget,
  WORKSPACE_TABS,
  WorkspaceTabs,
  withSources,
} from "../src/components/factory/ThreadWorkspace.tsx";
import { createDemoBackend } from "../src/data/demo/backend.ts";
import { demoRuns, OWNER } from "../src/data/demo/scenarios.ts";
import { SESSION_LEASE, SESSION_RUN, wave4Runs } from "../src/data/demo/wave4.ts";
import { DEMO_SESSION_SCRIPT, sessionEvents } from "../src/data/demo/wave4-team.ts";
import { HASH, HASH2, NOW } from "./helpers.ts";

const log = { next: 1 };
const backend = createDemoBackend({
  now: () => NOW,
  log,
  runs: [...demoRuns(NOW, log), ...wave4Runs(NOW, log)],
});
const detailOf = (id: string) => backend.detail(id, OWNER) as RunDetailResponse;
const live = detailOf(SESSION_RUN);
const asking = detailOf("r_a15");
const messages = sessionEvents(
  SESSION_RUN,
  SESSION_LEASE,
  { id: "implement", attempt: 1 },
  DEMO_SESSION_SCRIPT,
  1,
  NOW,
);
const step = (id: string, over: Partial<Step> = {}): Step => ({
  id,
  label: `Step ${id}`,
  stage: null,
  locked: null,
  plannedMs: null,
  intervals: [],
  ...over,
});
const started = (id: string) =>
  step(id, { stage: { id: "implement", attempt: 1 }, locked: "Running" });
const plan = {
  name: "plan",
  type: "text/spec",
  hash: HASH,
  stage: { id: "plan", attempt: 1 },
  createdAt: "",
} as Props["plan"];
const choice = {
  repo: "acme/web",
  mode: "local-isolated",
  providerId: "codex",
  label: "Codex",
  unavailable: null,
} as const;
const idle = { loading: false, pending: false, error: null, stale: false };
const props = (over: Partial<Props> = {}): Props => ({
  state: idle,
  scope: { repo: "acme/web", worktree: null, runId: SESSION_RUN },
  detail: live,
  messages,
  choices: [choice, { ...choice, mode: "direct-local" }],
  choice,
  sources: [],
  plan,
  steps: [started("1"), step("2"), step("3")],
  context: null,
  onChoice: () => {},
  onSavePlan: () => {},
  onReview: () => {},
  onNewTask: () => {},
  canGuide: true,
  canAnswer: true,
  onAct: async () => ({ ok: true }),
  onReload: () => {},
  ...over,
});
const html = (over: Partial<Props> = {}) =>
  renderToStaticMarkup(createElement(ThreadWorkspace, props(over)));
/** The opening tag of the first button with this name */
const button = (out: string, name: string): string => {
  const at = Math.max(out.indexOf(`aria-label="${name}`), out.indexOf(`>${name}`));
  if (at < 0) throw new Error(`no button "${name}"`);
  const from = out.lastIndexOf("<button", at + 1);
  return out.slice(from, out.indexOf(">", from) + 1);
};

describe("the state matrix", () => {
  it("offers a task when nothing is open and waits quietly while loading", () => {
    expect(html({ detail: null })).toContain("No thread is open");
    const loading = html({ detail: null, state: { ...idle, loading: true } });
    expect(loading).toContain('aria-busy="true"');
    expect(loading).not.toContain("No thread is open");
    const failed = html({ detail: null, state: { ...idle, error: "No answer" } });
    expect(failed).toMatch(/role="alert".*No answer.*Retry/s);
  });

  it("shows the conversation, the attempt's facts and who a message goes to", () => {
    const out = html();
    expect(out).toContain('role="log"');
    expect(out).toContain("Goes to implement · attempt 1");
    expect(out).toContain("anthropic/claude-sonnet-5-5");
    expect(button(out, "Interrupt implement · attempt 1")).toContain(
      'aria-keyshortcuts="Meta+Enter Control+Enter"',
    );
  });

  it("keeps the messages while refreshing and holds back sends", () => {
    const out = html({ state: { ...idle, loading: true } });
    expect(out).toContain("Refreshing");
    expect(out).toContain("hard-code light colours");
    expect(out).toContain("Sending is back in a moment");
  });

  it("freezes plan edits, answers and reviews when the version is out of date", () => {
    const out = html({ state: { ...idle, stale: true }, detail: asking });
    expect(out).toContain('data-stale="true"');
    expect(out).not.toContain("Reorder Step 2");
    expect(out).toContain("Your edits are kept.");
    expect(button(out, "Submit answer")).toContain("disabled");
    for (const [tag] of out.matchAll(/<input[^>]*type="radio"[^>]*-answer[^>]*>/g))
      expect(tag).toContain("disabled");
    const waiting = detailOf("r_a02");
    expect(button(html({ detail: waiting }), "Review<")).not.toContain("disabled");
    expect(button(html({ detail: waiting, state: { ...idle, stale: true } }), "Review<")).toContain(
      "disabled",
    );
  });

  it("offers chat, link editing and plan editing only with a real handler", () => {
    const { onSavePlan: _, ...without } = props();
    const out = renderToStaticMarkup(createElement(ThreadWorkspace, without));
    expect(out).toContain("can&#x27;t be saved from here yet");
    expect(out).not.toContain("Reorder");
    expect(out).not.toContain(">Chat<");
    expect(html({ onAsk: () => {} })).toContain("Chat");
    const source = {
      service: "GitHub",
      url: "https://github.com/acme/web/issues/7",
      title: "Refunds",
      status: "denied",
    } as const;
    expect(html({ sources: [source] })).not.toContain("Remove acme/web#7");
    const editable = html({ sources: [source], onSources: () => {} });
    for (const text of ["Remove acme/web#7", "Retry", "Connect GitHub", "No access"])
      expect(editable).toContain(text);
  });

  it("says why nothing can be sent: no rights, or no attempt to guide", () => {
    expect(html({ canGuide: false })).toContain("requester or a maintainer");
    expect(html({ detail: detailOf("r_a08") })).toContain("No agent attempt is running");
  });

  it("asks for guidance on a blocked run with a button of its own", () => {
    const out = html({ detail: detailOf("r_a14") });
    expect(out).toContain("Guide and resume");
    expect(out).not.toContain("Send after this turn");
  });

  it("never edits a plan that was replaced", () => {
    const out = html({ plan: { ...plan, supersededBy: HASH2 } as Props["plan"] });
    expect(out).toContain("This plan was replaced");
    expect(out).not.toContain("Reorder");
  });
});

describe("the question", () => {
  it("shows who is asked and one labelled choice per option", () => {
    const out = html({ detail: asking });
    const options = asking.question?.options ?? [];
    expect(out).toContain("<fieldset");
    expect(out.match(/<input[^>]*-answer"/g) ?? []).toHaveLength(options.length);
    expect(button(out, "Submit answer")).toContain("disabled");
  });

  it("picks by digit only, and only an option that exists", () => {
    expect(optionKey({ key: "2" }, 3)).toBe(1);
    expect(optionKey({ key: "4" }, 3)).toBeUndefined();
    expect(optionKey({ key: "0" }, 3)).toBeUndefined();
    for (const mod of ["ctrlKey", "metaKey", "altKey", "repeat", "isComposing"])
      expect(optionKey({ key: "1", [mod]: true }, 3)).toBeUndefined();
  });
});

describe("the composer's keys", () => {
  it("queues on Enter, interrupts on Mod+Enter and leaves Shift+Enter alone", () => {
    expect(composerKey({ key: "Enter" }, "live", true)).toBe("next_turn");
    expect(composerKey({ key: "Enter", metaKey: true }, "live", true)).toBe("interrupt");
    expect(composerKey({ key: "Enter", ctrlKey: true }, "live", false)).toBe("interrupt");
    expect(composerKey({ key: "Enter", ctrlKey: true }, "live", true)).toBeUndefined();
    expect(composerKey({ key: "Enter", shiftKey: true }, "live", true)).toBeUndefined();
    expect(composerKey({ key: "Enter", isComposing: true }, "live", true)).toBeUndefined();
  });

  it("never turns a question into guidance or resumes a blocked run by key", () => {
    expect(composerKey({ key: "Enter" }, "ask", true)).toBe("ask");
    expect(composerKey({ key: "Enter", metaKey: true }, "ask", true)).toBeUndefined();
    expect(composerKey({ key: "Enter" }, "blocked", true)).toBeUndefined();
  });
});

describe("links", () => {
  it("reads the parsed host and path, and drops the rest", () => {
    expect(sourceRef("https://github.com/Acme/Web/pull/12/files?w=1#x")).toMatchObject({
      service: "GitHub",
      id: "github:acme/web#12",
      url: "https://github.com/Acme/Web/pull/12",
    });
    expect(sourceRef("https://linear.app/acme/issue/web-7/some-title")?.label).toBe("WEB-7");
    expect(sourceRef("https://acme.sentry.io/issues/42/?project=1")?.id).toBe("sentry:acme/42");
    expect(sourceRef("https://sentry.io/organizations/acme/issues/42/")?.id).toBe("sentry:acme/42");
  });

  it("refuses credentials, lookalike hosts, other schemes and other pages", () => {
    for (const url of [
      "https://github.com@example.com/a/b/issues/1",
      "https://user:pass@github.com/a/b/issues/1",
      "https://github.com.example.com/a/b/issues/1",
      "https://notgithub.com/a/b/issues/1",
      "https://github.com:8443/a/b/issues/1",
      "http://github.com/a/b/issues/1",
      "https://github.com/a/b",
      "https://github.com/a/b/issues/new",
      "https://sentry.io.example.com/issues/1",
      "https://linear.app/acme/project/web-7",
      "javascript:alert(1)",
      "nonsense",
    ])
      expect(sourceRef(url)).toBeUndefined();
  });

  it("keeps paste order and attaches the same issue once, however it is written", () => {
    const text =
      "See https://github.com/acme/web/issues/2, (https://github.com/acme/web/issues/1) and https://github.com/ACME/web/issues/2?x=1.";
    expect(sourcesIn(text).map((s) => s.label)).toEqual(["acme/web#2", "acme/web#1"]);
    const once = withSources([], text);
    expect(once).toHaveLength(2);
    expect(withSources(once ?? [], text)).toBeUndefined();
  });
});

describe("the session", () => {
  const event = (over: Partial<SessionEvent>): SessionEvent => ({
    runId: "r",
    stage: { id: "implement", attempt: 1 },
    leaseId: "l1",
    seq: 1,
    at: new Date(NOW).toISOString(),
    event: { type: "message.completed", messageId: "m1", text: "Hello" },
    ...over,
  });

  it("drops a repeat but keeps the same number from another lease or attempt", () => {
    const fold = sessionFolder();
    const all = [
      event({}),
      event({}),
      event({ leaseId: "l2" }),
      event({ stage: { id: "implement", attempt: 2 } }),
    ];
    expect(fold(all).lines).toHaveLength(3);
  });

  it("gives the same lines whether events arrive together or one by one", () => {
    const step = sessionFolder();
    for (let n = 1; n <= messages.length; n++) step(messages.slice(0, n));
    expect(step(messages).lines).toEqual(sessionFolder()(messages).lines);
    expect(step([]).lines).toEqual([]);
  });

  it("knows when a message is still arriving", () => {
    const delta = event({ event: { type: "message.delta", messageId: "m1", text: "He" } });
    expect(isStreaming([delta])).toBe(true);
    expect(isStreaming([delta, event({ seq: 2 })])).toBe(false);
  });

  it("puts people and agents in one time order and invents no speaker", () => {
    const entries = conversation(live, sessionFolder()(messages).lines);
    expect(entries[0]).toMatchObject({ from: "person", who: "Marco Rossi" });
    const times = entries.map((e) => e.at);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(conversation(null, [])).toEqual([]);
  });

  it("guides only an attempt that is running", () => {
    expect(liveAttempts(live).map((a) => a.stage.id)).toEqual(["implement"]);
    expect(liveAttempts(detailOf("r_a08"))).toEqual([]);
  });
});

describe("plan edits", () => {
  const steps = [started("1"), step("2"), step("3"), step("4", { locked: "Waits for a gate" })];

  it("moves a step inside its unlocked stretch and never past a locked one", () => {
    expect(moveStep(steps, "3", 1).map((s) => s.id)).toEqual(["1", "3", "2", "4"]);
    for (const [id, to] of [
      ["2", 0],
      ["3", 3],
      ["1", 1],
      ["2", 1],
      ["2", 9],
      ["gone", 1],
    ] as const)
      expect(moveStep(steps, id, to)).toBe(steps);
  });

  it("keeps every locked step in place whatever is moved", () => {
    const one = fc.boolean();
    fc.assert(
      fc.property(fc.array(one, { maxLength: 8 }), fc.nat(9), fc.nat(9), (locks, from, to) => {
        const all = locks.map((l, i) => (l ? started(`${i}`) : step(`${i}`)));
        const next = moveStep(all, `${from}`, to);
        expect(next).toHaveLength(all.length);
        all.forEach((s, i) => {
          if (!isEditable(s)) expect(next[i]).toBe(s);
        });
      }),
    );
  });

  it("shows a step that started during the edit as it now is", () => {
    const edited = [step("2", { label: "Renamed" }), step("3", { label: "Also renamed" })];
    const now = [started("2"), step("3")];
    expect(reconcile(edited, now).map((s) => s.label)).toEqual(["Step 2", "Also renamed"]);
  });
});

describe("plan and actual time", () => {
  it("splits work at the planned end and keeps waiting apart from it", () => {
    const bars = planBars(
      step("1", {
        plannedMs: [0, 10],
        intervals: [
          { start: 2, end: 14, kind: "active" },
          { start: 14, end: 20, kind: "blocked" },
          { start: 20, end: null, kind: "active" },
        ],
      }),
      25,
    );
    expect(bars).toEqual([
      { kind: "planned", from: 0, to: 10 },
      { kind: "active", from: 2, to: 10 },
      { kind: "over", from: 10, to: 14 },
      { kind: "blocked", from: 14, to: 20 },
      { kind: "over", from: 20, to: 25 },
    ]);
  });

  it("calls unplanned work active, and says unknown where nothing was recorded", () => {
    const work = step("1", { intervals: [{ start: 0, end: 5, kind: "active" }] });
    expect(planBars(work, 9)).toEqual([{ kind: "active", from: 0, to: 5 }]);
    const out = html({ steps: [{ ...started("1"), plannedMs: [0, 60_000] }] });
    expect(out).toContain("Actual time unknown");
    expect(out).toContain("<td>Unknown</td>");
  });
});

describe("the context window", () => {
  const meter = (over: Partial<ContextMeter> = {}): ContextMeter => ({
    stage: { id: "implement", attempt: 1 },
    used: 100,
    capacity: 200,
    buckets: { system: 20, files: 30 },
    ...over,
  });

  it("fills 200 cells in proportion and names what isn't classified", () => {
    const view = contextView(meter());
    expect(view?.percent).toBe(50);
    expect(view?.cells).toHaveLength(200);
    expect(view?.cells.filter((c) => c !== "free")).toHaveLength(100);
    expect(view?.rows.at(-1)).toMatchObject({ label: "Not classified", tokens: 50 });
  });

  it("hides parts that don't add up instead of scaling them", () => {
    for (const buckets of [{ system: 90, files: 30 }, { system: -1 }, { files: Number.NaN }])
      expect(contextView(meter({ buckets }))?.rows.map((r) => r.label)).toEqual(["Used"]);
  });

  it("has no meter without a meaningful capacity", () => {
    for (const capacity of [0, -5, Number.NaN, Number.POSITIVE_INFINITY])
      expect(contextView(meter({ capacity }))).toBeUndefined();
    expect(html({ context: meter({ capacity: 0 }) })).not.toContain('role="meter"');
    const out = html({ context: meter() });
    expect(out).toMatch(/role="meter"[^>]*aria-valuemax="200"[^>]*aria-valuenow="100"/);
    expect(out).toContain("100 of 200 tokens, 50%");
  });
});

describe("the run's tabs", () => {
  const tabs = (panels: object) =>
    renderToStaticMarkup(
      createElement(WorkspaceTabs, { tab: "thread", panels, onTab: () => {} } as never),
    );

  it("lists the five views in order and keeps a missing one shut", () => {
    expect(WORKSPACE_TABS.map((t) => t.label)).toEqual([
      "Thread",
      "Canvas",
      "Diff & Review",
      "Gates & Evals",
      "Commit & PR",
    ]);
    const out = tabs({ thread: "hello" });
    expect(out.match(/role="tab"/g)).toHaveLength(5);
    expect(out.match(/aria-disabled="true"/g)).toHaveLength(4);
    expect(out.match(/role="tabpanel"/g)).toHaveLength(1);
    expect(out.match(/tabindex="0"/gi)).toHaveLength(1);
  });

  it("sends a verification-only run to its evidence, when there is a view for it", () => {
    const { workItem: _, ...rest } = asking;
    const only = {
      ...rest,
      run: { ...rest.run, stages: rest.run.stages.filter((s) => s.kind !== "agent") },
    } as RunDetailResponse;
    const thread = createElement(ThreadWorkspace, props({ detail: only }));
    expect(tabs({ thread })).not.toContain("Open Gates");
    const out = tabs({ thread, gates: "evidence" });
    expect(out).toContain("This run only checks a change");
    expect(out).toContain("Open Gates");
  });

  it("moves the focus with the arrows, Home and End, and wraps", () => {
    const ids = ["a", "b", "c"] as const;
    expect(tabTarget(ids, "a", "ArrowRight")).toBe("b");
    expect(tabTarget(ids, "a", "ArrowLeft")).toBe("c");
    expect(tabTarget(ids, "b", "End")).toBe("c");
    expect(tabTarget(ids, "b", "Home")).toBe("a");
    expect(tabTarget(ids, "b", "Enter")).toBeUndefined();
  });
});
