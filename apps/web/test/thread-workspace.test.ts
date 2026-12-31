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
  acceptedPlan,
  attemptStates,
  beginPlan,
  blockedAt,
  type ContextMeter,
  carries,
  changeSteps,
  clashes,
  composerKey,
  contextView,
  conversation,
  createKeep,
  type Handoff,
  holdReason,
  isDirtyPlan,
  isEditable,
  isLocked,
  keyOf,
  lateNames,
  liveAttempts,
  moveStep,
  nextHandoff,
  optionKey,
  type PlanDraft,
  type Props,
  planBars,
  reconcile,
  type Step,
  sessionFolder,
  sourceRef,
  sourcesIn,
  spent,
  stillOffered,
  ThreadWorkspace,
  tabTarget,
  targetKey,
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
  scope: {
    repo: "acme/web",
    worktree: null,
    runId: over.detail === undefined ? SESSION_RUN : (over.detail?.run.id ?? null),
  },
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

  const RUN = ["r"];
  const texts = (all: readonly SessionEvent[]) =>
    sessionFolder()(all, RUN).lines.map((l) => l.text);

  it("drops a repeat but keeps the same number from another lease or attempt", () => {
    const all = [
      event({}),
      event({}),
      event({ leaseId: "l2" }),
      event({ stage: { id: "implement", attempt: 2 } }),
    ];
    const session = sessionFolder()(all, RUN);
    expect(session.lines).toHaveLength(3);
    // Every view that counts events reads the same ones
    expect(session.events).toHaveLength(3);
  });

  it("reads only the runs it was asked for", () => {
    const other = event({ runId: "r_other", event: { type: "file.changed", path: "src/a.ts" } });
    const session = sessionFolder()([other, event({ seq: 2 })], RUN);
    expect(session.events.map((e) => e.runId)).toEqual(["r"]);
    expect(session.paths.size).toBe(0);
    expect(html({ messages: [other] })).not.toContain("src/a.ts");
  });

  it("gives the same lines whether events arrive together or one by one", () => {
    const step = sessionFolder();
    const run = [SESSION_RUN];
    for (let n = 1; n <= messages.length; n++) step(messages.slice(0, n), run);
    expect(step(messages, run).lines).toEqual(sessionFolder()(messages, run).lines);
    expect(step([], run).lines).toEqual([]);
  });

  it("never changes what it returned before", () => {
    const fold = sessionFolder();
    const tool = event({ event: { type: "tool.started", callId: "c", name: "Bash" } });
    const before = fold([tool], RUN);
    const copy = structuredClone(before.lines);
    const after = fold([tool, event({ seq: 2, event: { type: "turn.completed" } })], RUN);
    expect(before.lines).toEqual(copy);
    expect(after.lines.some((l) => l.status === "cancelled")).toBe(true);
  });

  it("starts over when history is corrected in the middle", () => {
    const say = (seq: number, text: string) =>
      event({ seq, event: { type: "message.completed", messageId: `m${seq}`, text } });
    const [a, b, c] = [say(1, "one"), say(2, "two"), say(3, "three")];
    const fold = sessionFolder();
    fold([a, b, c], RUN);
    expect(fold([a, say(2, "TWO"), c], RUN).lines.map((l) => l.text)).toEqual([
      "one",
      "TWO",
      "three",
    ]);
    expect(texts([a, b, c])).toEqual(["one", "two", "three"]);
  });

  it("knows when a message is still arriving, and a replay doesn't reopen it", () => {
    const delta = event({ event: { type: "message.delta", messageId: "m1", text: "He" } });
    const streaming = (all: SessionEvent[]) => sessionFolder()(all, RUN).streaming;
    expect(streaming([delta])).toBe(true);
    expect(streaming([delta, event({ seq: 2 })])).toBe(false);
    expect(streaming([delta, event({ seq: 2 }), delta])).toBe(false);
  });

  it("puts people and agents in one time order and invents no speaker", () => {
    const entries = conversation(live, sessionFolder()(messages, [SESSION_RUN]).lines);
    expect(entries[0]).toMatchObject({ from: "person", who: "Marco Rossi" });
    const times = entries.map((e) => e.at);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(conversation(null, [])).toEqual([]);
  });

  const lease = (type: string, payload: object) =>
    ({ type, occurredAt: new Date(NOW).toISOString(), payload }) as never;
  const after = (...events: never[]) =>
    liveAttempts({ ...live, events: [...live.events, ...events] });
  const held = liveAttempts(live)[0]?.leaseId;

  it("guides only an attempt that is running", () => {
    expect(liveAttempts(live).map((a) => a.stage.id)).toEqual(["implement"]);
    expect(liveAttempts(detailOf("r_a08"))).toEqual([]);
  });

  it("stops at a lease that ended in any way, until a new one is granted", () => {
    expect(held).toBeTruthy();
    const released = lease("lease.released", { leaseId: held, reason: "handed_over" });
    expect(after(released)).toEqual([]);
    expect(after(lease("lease.expired", { leaseId: held }))).toEqual([]);
    expect(after(lease("lease.conflict_detected", { leaseIds: [held] }))).toEqual([]);
    const granted = lease("lease.granted", {
      leaseId: "lease_new",
      stage: { id: "implement", attempt: 1 },
    });
    expect(after(released, granted).map((a) => a.leaseId)).toEqual(["lease_new"]);
  });

  it("counts an attempt only under a lease, and not while a person has taken it over", () => {
    const start = { stage: { id: "later", attempt: 1 }, kind: "agent" };
    const all = after(lease("stage.started", start));
    expect(all.map((a) => a.stage.id)).toEqual(["implement"]);
    const granted = lease("lease.granted", { leaseId: "l_later", stage: start.stage });
    expect(after(lease("stage.started", start), granted)).toHaveLength(2);
    const control = { leaseId: held, controlId: "c", state: "held" };
    const taken = { ...live, sandbox: { leaseId: held, commandControl: true, control } } as never;
    expect(liveAttempts(taken)).toEqual([]);
  });

  it("tells a draft's recipient apart by attempt and by lease", () => {
    const [now] = liveAttempts(live);
    if (!now) throw new Error("no attempt");
    const keys = [
      targetKey([]),
      targetKey([now]),
      targetKey([{ ...now, leaseId: "lease_new" }]),
      targetKey([{ ...now, stage: { ...now.stage, attempt: 2 } }]),
      targetKey([now, { ...now, stage: { ...now.stage, branch: "b2" } }]),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("never lets a retry speak for the attempt before it", () => {
    const at = (type: string, attempt: number, more: object = {}) =>
      lease(type, { kind: "agent", stage: { id: "implement", attempt }, ...more });
    const states = attemptStates({
      ...live,
      events: [
        at("stage.started", 1),
        at("stage.completed", 1, { outcome: "failed" }),
        at("stage.started", 2),
        at("stage.completed", 2, { outcome: "succeeded" }),
      ],
    });
    expect([...states.values()]).toEqual(["failed", "done"]);
  });
});

describe("what may be sent, and when", () => {
  const open = { stale: false, reason: null };

  it("holds everything back when the shell or the view can't be trusted", () => {
    expect(holdReason(open, idle)).toBeNull();
    expect(holdReason({ stale: true, reason: null }, idle)).toContain("out of date");
    expect(holdReason({ stale: false, reason: "Read only" }, idle)).toBe("Read only");
    expect(holdReason(open, { ...idle, loading: true })).toContain("Refreshing");
    expect(holdReason(open, { ...idle, error: "offline" })).toContain("refresh failed");
    // The error is the answer to the last try, so another try is what it asks for
    expect(holdReason(open, { ...idle, error: "refused" }, true)).toBeNull();
    expect(html({ state: { ...idle, error: "offline" } })).toContain("The last refresh failed");
  });

  it("follows a request that was handed over until the owner has answered it", () => {
    const quiet = { loading: false, pending: false, error: null };
    const busy = { ...quiet, pending: true };
    const bad = { ...quiet, error: "no" };
    const at = (phase: Handoff["phase"], error: string | null = null): Handoff => ({
      phase,
      draft: "t",
      error,
    });
    const phase = (from: Handoff, state: typeof bad | typeof quiet) =>
      nextHandoff(from, state).phase;
    expect(phase(at("idle"), busy)).toBe("idle");
    expect(phase(at("sent"), quiet)).toBe("sent");
    expect(phase(at("sent"), busy)).toBe("pending");
    expect(phase(at("pending"), quiet)).toBe("accepted");
    expect(nextHandoff(at("pending"), bad)).toEqual(at("refused", "no"));
    expect(phase(at("sent"), bad)).toBe("refused");
    // Nothing that happens later makes an unwatched request a confirmed one
    for (const state of [quiet, busy, bad]) expect(phase(at("unsure"), state)).toBe("unsure");
  });

  it("retires exactly the words that were sent, not the same words written again", () => {
    const sent = { text: "go" };
    expect(spent(sent, sent)).toEqual({ text: "" });
    const again = { text: "go" };
    expect(spent(again, sent)).toBe(again);
  });

  it("ends a refusal with the next thing the owner says", () => {
    const refused: Handoff = { phase: "refused", draft: "t", error: "no" };
    const said = { loading: false, pending: false, error: "no" as string | null };
    expect(nextHandoff(refused, said)).toBe(refused);
    for (const next of [{ error: "offline" }, { error: null }, { loading: true }])
      expect(nextHandoff(refused, { ...said, ...next }).phase).toBe("idle");
  });

  it("gives every kind of draft keys that no id can reach", () => {
    expect(keyOf("answer", "run", "act")).not.toBe(keyOf("act", "run"));
    expect(keyOf("a", "b|c")).not.toBe(keyOf("a", "b", "c"));
  });

  it("keeps drafts by key, tells who listens, and forgets what went back to nothing", () => {
    const keep = createKeep();
    let told = 0;
    const stop = keep.subscribe(() => {
      told += 1;
    });
    keep.write("a", "", () => "draft");
    keep.write("a", "", (now) => now);
    expect([keep.read("a", ""), keep.read("b", ""), told]).toEqual(["draft", "", 1]);
    keep.write("a", "", () => "");
    stop();
    keep.write("a", "", () => "again");
    expect(told).toBe(2);
  });

  it("shows no thread at all while no run is in scope", () => {
    const out = html({ scope: { repo: "acme/web", worktree: null, runId: null } });
    expect(out).toContain("No thread is open");
    expect(out).not.toContain("dark theme");
  });

  it("offers nothing for another run than the one in scope", () => {
    const out = html({ scope: { repo: "acme/web", worktree: null, runId: "r_a08" } });
    expect(out).toContain("Loading the thread");
    expect(out).not.toContain("Goes to");
  });

  it("names every branch a message reaches", () => {
    const start = live.events.find((e) => e.type === "stage.started" && e.payload.kind === "agent");
    if (start?.type !== "stage.started") throw new Error("no start");
    const more = {
      ...start,
      id: "e_more",
      payload: { ...start.payload, leaseId: "l9", stage: { ...start.payload.stage, id: "other" } },
    };
    const out = html({ detail: { ...live, events: [...live.events, more] } as never });
    expect(out).toMatch(/Goes to all \d running attempts: .*other · attempt 1/);
  });

  it("offers guidance for a failed check only, not for every kind of block", () => {
    const demo = detailOf("r_a14");
    // As the coordinator records it: a block names the stage it stands at
    const blocked = {
      ...demo,
      events: demo.events.map((e) =>
        e.type === "run.status_changed" && e.payload.to === "blocked"
          ? { ...e, payload: { ...e.payload, stage: { id: "implement", attempt: 3 } } }
          : e,
      ),
    } as RunDetailResponse;
    const budget = {
      ...blocked,
      run: { ...blocked.run, blocked: { reason: "budget_exceeded" } },
    } as RunDetailResponse;
    expect(html({ detail: budget })).toContain("can&#x27;t unblock this");
    expect(html({ detail: blocked })).not.toContain("can&#x27;t unblock this");
    expect(html({ detail: blocked })).toContain("Guide and resume");
    // A check that failed after the merge has no agent to guide
    const stage = { id: "verify_live", attempt: 1 };
    const stopped = {
      type: "run.status_changed",
      id: "e_stop",
      occurredAt: new Date(NOW).toISOString(),
      actor: { kind: "system" },
      payload: { from: "verifying_live", to: "blocked", reason: "gate_failed", stage },
    };
    const late = { ...blocked, events: [...blocked.events, stopped] } as never;
    expect(blockedAt(late)).toEqual({ stage, kind: "verify_live" });
    expect(html({ detail: late })).toContain("can&#x27;t unblock this");
    // The coordinator refuses guidance when the run doesn't say where it stopped
    const untold = { ...stopped, payload: { ...stopped.payload, stage: undefined } };
    const nowhere = { ...blocked, events: [...blocked.events, untold] } as never;
    expect(html({ detail: nowhere })).toContain("can&#x27;t unblock this");
  });

  it("passes on a choice only while it is offered for the mode on screen", () => {
    const all = [choice, { ...choice, mode: "direct-local" } as const];
    expect(stillOffered(all, choice, "acme/web", "local-isolated")).toEqual(choice);
    expect(stillOffered(all, choice, "acme/web", "direct-local")).toBeNull();
    expect(stillOffered(all, choice, "acme/billing", "local-isolated")).toBeNull();
    const gone = [{ ...choice, unavailable: "Signed out" }];
    expect(stillOffered(gone, choice, "acme/web", "local-isolated")).toBeNull();
  });

  it("locks a review here as everywhere once its artifact was replaced", () => {
    const waiting = detailOf("r_a02");
    const bound = waiting.approvals?.at(-1);
    const artifacts = bound?.bindsTo.map((b) => ({ ...b, supersededBy: HASH2 })) as never;
    const replaced = { ...waiting, artifacts };
    expect(isLocked(bound as never, replaced, false)).toBe(true);
    expect(button(html({ detail: replaced }), "Review<")).toContain("disabled");
    // The same bytes under another name are another artifact
    const renamed = bound?.bindsTo.map((b) => ({ ...b, name: "x", supersededBy: HASH2 })) as never;
    expect(isLocked(bound as never, { artifacts: renamed }, false)).toBe(false);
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

  it("notices when a step that has started no longer stands where the run has it", () => {
    const [a, b, c] = [step("a"), step("b"), step("c")];
    const lockedA = started("a");
    expect(clashes([b, a, c], [a, b, c])).toBe(false);
    expect(clashes([b, lockedA, c], [lockedA, b, c])).toBe(true);
    expect(clashes([lockedA, c, b], [lockedA, b, c])).toBe(false);
    expect(clashes([b, c], [lockedA, b, c])).toBe(true);
    expect(clashes([lockedA, c], [lockedA, b, c])).toBe(false);
    expect(clashes([step("new"), lockedA], [lockedA])).toBe(true);
    expect(clashes([lockedA, step("new")], [lockedA])).toBe(false);
  });

  it("ties a comment or a half-typed name to its version like any other edit", () => {
    const fresh = beginPlan(HASH as never, steps);
    expect(isDirtyPlan(fresh)).toBe(false);
    expect(isDirtyPlan(null)).toBe(false);
    expect(isDirtyPlan({ ...fresh, comments: [{ text: "why" }] })).toBe(true);
    expect(isDirtyPlan({ ...fresh, renames: new Map([["2", ""]]) })).toBe(true);
    expect(isDirtyPlan({ ...fresh, remarks: new Map([["2", ""]]) })).toBe(true);
    expect(isDirtyPlan({ ...fresh, steps: [...steps] })).toBe(true);
    expect(isDirtyPlan({ ...fresh, adding: "T" })).toBe(true);
  });

  it("reports a new name that came too late, until the person lets it go", () => {
    const from = [step("1", { label: "Deploy" }), step("2")];
    const renamed = [step("1", { label: "Deploy only to staging" }), step("2")];
    const live = [started("1"), step("2")].map((s) =>
      s.id === "1" ? { ...s, label: "Deploy" } : s,
    );
    expect(lateNames({ seen: from, steps: renamed }, from)).toEqual([]);
    expect(lateNames({ seen: from, steps: renamed }, live).map((s) => s.label)).toEqual([
      "Deploy only to staging",
    ]);
    expect(lateNames({ seen: from, steps: from }, live)).toEqual([]);
    expect(lateNames({ seen: from, steps: live }, live)).toEqual([]);
    // The run took the same name, so nothing was lost
    const same = live.map((s) => ({ ...s, label: renamed[Number(s.id) - 1]?.label ?? s.label }));
    expect(lateNames({ seen: from, steps: renamed }, same)).toEqual([]);
  });

  it("keeps reporting a late name through every other edit", () => {
    const from = [step("1", { label: "Deploy" }), step("2"), step("3")];
    const renamed = [step("1", { label: "Deploy staging" }), step("2"), step("3")];
    const live = [{ ...started("1"), label: "Deploy" }, step("2"), step("3")];
    const edits: ((all: readonly Step[]) => readonly Step[])[] = [
      (all) => [...all, step("new-1")],
      (all) => moveStep(all, "3", 1),
      (all) => all.filter((s) => s.id !== "2"),
      (all) => all.map((s) => (s.id === "2" ? { ...s, label: "Other" } : s)),
    ];
    let draft: Pick<PlanDraft, "seen" | "steps"> = { seen: from, steps: renamed };
    for (const edit of edits) {
      draft = changeSteps(draft, live, edit);
      expect(lateNames(draft, live).map((s) => s.label)).toEqual(["Deploy staging"]);
    }
    expect(draft.steps.map((s) => s.id)).toEqual(["1", "3", "new-1"]);
    // The run still decides what can move: nothing passes the step that started
    const first = { seen: from, steps: renamed };
    expect(changeSteps(first, live, (all) => moveStep(all, "2", 0)).steps).toEqual(renamed);
  });

  it("has nothing left to send twice once a plan was accepted", () => {
    const comment = { text: "Why this order?", quote: "Step 2" };
    const only = { ...beginPlan(HASH as never, steps), comments: [comment] };
    expect(acceptedPlan(only)).toBeNull();
    const moved = { ...only, steps: moveStep(steps, "3", 1) };
    const left = acceptedPlan(moved);
    expect(left).toMatchObject({ hash: HASH, comments: [], saved: true });
    expect(left?.steps).toBe(moved.steps);
    expect(isDirtyPlan(left)).toBe(true);
  });

  it("takes in a retry that appears during the edit without blaming the person", () => {
    const from = [started("1"), step("2"), step("3")];
    const retry = { ...started("retry"), label: "Step 1, again" };
    const live = [started("1"), retry, step("2"), step("3")];
    const moved = moveStep(from, "3", 1);
    const shown = reconcile(moved, live, from);
    expect(shown.map((s) => s.id)).toEqual(["1", "retry", "3", "2"]);
    expect(clashes(shown, live)).toBe(false);
    const next = changeSteps({ seen: from, steps: moved }, live, (all) => [...all, step("new-1")]);
    expect(next.steps.map((s) => s.id)).toEqual(["1", "retry", "3", "2", "new-1"]);
    expect(lateNames(next, live)).toEqual([]);
    // A step the person did remove stays removed
    const removed = from.filter((s) => s.id !== "2");
    expect(reconcile(removed, live, from).map((s) => s.id)).toEqual(["1", "retry", "3"]);
    expect(reconcile([], [retry], []).map((s) => s.id)).toEqual(["retry"]);
  });

  it("remembers a step the run added while the person was editing", () => {
    const [a, b] = [step("a"), step("b")];
    const live = [a, step("c", { label: "Check" }), b];
    const begun = { seen: [a, b], steps: moveStep([a, b], "b", 0) };
    // Taken out, it stays out
    const out = changeSteps(begun, live, (all) => all.filter((s) => s.id !== "c"));
    expect(reconcile(out.steps, live, out.seen).map((s) => s.id)).toEqual(["b", "a"]);
    const again = changeSteps(out, live, (all) => [...all, step("new-1")]);
    expect(again.steps.map((s) => s.id)).toEqual(["b", "a", "new-1"]);
    // Renamed, it is reported when it starts too early
    const renamed = changeSteps(begun, live, (all) =>
      all.map((s) => (s.id === "c" ? { ...s, label: "Check twice" } : s)),
    );
    const running = [a, { ...started("c"), label: "Check" }, b];
    expect(lateNames(renamed, live)).toEqual([]);
    expect(lateNames(renamed, running).map((s) => s.label)).toEqual(["Check twice"]);
  });

  it("takes a version for the one that was sent only if it carries every name", () => {
    const sent = [started("1"), step("2", { label: "Revised" }), step("3")];
    expect(carries(sent, sent)).toBe(true);
    // The step started under its old name: the new one never got there
    const kept = [started("1"), { ...started("2"), label: "Step 2" }, step("3")];
    expect(carries(kept, sent)).toBe(false);
    // It started under the new name, and the run added a retry of its own
    const ran = [started("1"), started("retry"), { ...started("2"), label: "Revised" }, step("3")];
    expect(carries(ran, sent)).toBe(true);
    expect(carries([...sent, step("4")], sent)).toBe(false);
    expect(carries(sent.slice(0, 2), sent)).toBe(false);
    // New ids for the exact same plan still match; extra locked rows with new ids fail safe
    expect(
      carries(
        sent.map((s) => ({ ...s, id: `n${s.id}` })),
        sent,
      ),
    ).toBe(true);
    expect(
      carries(
        [
          { ...started("n1"), label: "Build" },
          { ...started("n2"), label: "Build" },
          { ...started("n3"), label: "Test" },
          { ...step("n4"), label: "Ship" },
        ],
        [
          { ...started("1"), label: "Build" },
          { ...step("2"), label: "Build" },
          { ...step("3"), label: "Ship" },
        ],
        [
          { ...started("1"), label: "Build" },
          { ...step("2"), label: "Test" },
          { ...step("3"), label: "Ship" },
        ],
      ),
    ).toBe(false);
    // Removing the second duplicate step still lands when the kept step gets a brand-new retry
    const dupSeen = [
      { ...started("b1"), label: "Build" },
      { ...step("b2"), label: "Build" },
      { ...step("s"), label: "Ship" },
    ];
    const dupSent = [
      { ...started("b1"), label: "Build" },
      { ...step("s"), label: "Ship" },
    ];
    expect(
      carries(
        [
          { ...started("b1"), label: "Build" },
          { ...started("b1-retry"), label: "Build" },
          { ...step("s"), label: "Ship" },
        ],
        dupSent,
        dupSeen,
      ),
    ).toBe(true);
    // Removing b1 from [Build(b1), Build(b2), Ship] must not land if b1 survived instead of b2
    const removeFirstSent = [
      { ...step("b2"), label: "Build" },
      { ...step("s"), label: "Ship" },
    ];
    expect(
      carries(
        [
          { ...started("b1"), label: "Build" },
          { ...step("s"), label: "Ship" },
        ],
        removeFirstSent,
        dupSeen,
      ),
    ).toBe(false);
    // Removing B and receiving a replacement where B started/locked must not silently land
    const seen = [step("a"), step("b"), step("c")];
    const withoutB = [step("a"), step("c")];
    expect(carries([step("a"), started("b"), step("c")], withoutB, seen)).toBe(false);
    expect(
      carries(
        [
          { ...step("na"), label: "Step a" },
          { ...started("nb"), label: "Step b" },
          { ...step("nc"), label: "Step c" },
        ],
        withoutB,
        seen,
      ),
    ).toBe(false);
  });

  it("loses nothing in silence, whatever the person and the run do in whatever order", () => {
    type Does =
      | { by: "person"; does: "rename" | "remove" | "add"; at: number }
      | { by: "person"; does: "move"; at: number; to: number }
      | { by: "run"; does: "start" | "insert" | "retry"; at: number };
    const at = fc.nat(9);
    const person = fc.oneof(
      fc.record({
        by: fc.constant("person" as const),
        does: fc.constantFrom("rename" as const, "remove" as const, "add" as const),
        at,
      }),
      fc.record({
        by: fc.constant("person" as const),
        does: fc.constant("move" as const),
        at,
        to: at,
      }),
    );
    const run = fc.record({
      by: fc.constant("run" as const),
      does: fc.constantFrom("start" as const, "insert" as const, "retry" as const),
      at,
    });
    fc.assert(
      fc.property(fc.array(fc.oneof(person, run), { maxLength: 14 }), (acts: Does[]) => {
        let live: Step[] = ["a", "b", "c", "d"].map((id) => step(id));
        let d: Pick<PlanDraft, "seen" | "steps"> = beginPlan(HASH as never, live);
        const names = new Map<string, string>();
        const removed = new Set<string>();
        acts.forEach((act, n) => {
          if (act.by === "run") {
            const i = act.at % live.length;
            const s = live[i] as Step;
            if (act.does === "start") {
              // The run works in order, so everything before a started step has started as well
              live = live.map((l, k) => (k <= i ? { ...l, ...started(l.id), label: l.label } : l));
            } else if (act.does === "insert") live.splice(i + 1, 0, step(`run-${n}`));
            else if (!isEditable(s)) live.splice(i + 1, 0, started(`again-${n}`));
            return;
          }
          const shown = reconcile(d.steps, live, d.seen);
          const s = shown[act.at % Math.max(shown.length, 1)];
          if (act.does === "add") {
            names.set(`mine-${n}`, `Mine ${n}`);
            const mine = step(`mine-${n}`, { label: `Mine ${n}` });
            d = changeSteps(d, live, (all) => [...all, mine]);
          } else if (s && isEditable(s)) {
            if (act.does === "rename") {
              names.set(s.id, `Named ${n}`);
              d = changeSteps(d, live, (all) =>
                all.map((x) => (x.id === s.id ? { ...x, label: `Named ${n}` } : x)),
              );
            } else if (act.does === "remove") {
              removed.add(s.id);
              names.delete(s.id);
              d = changeSteps(d, live, (all) => all.filter((x) => x.id !== s.id));
            } else if (act.does === "move")
              d = changeSteps(d, live, (all) => moveStep(all, s.id, act.to));
          }
        });
        const shown = reconcile(d.steps, live, d.seen);
        const ids = shown.map((s) => s.id);
        expect(new Set(ids).size).toBe(ids.length);
        for (const id of removed) expect(ids).not.toContain(id);
        const late = new Set(lateNames(d, live).map((s) => s.id));
        for (const [id, name] of names) {
          const s = shown.find((x) => x.id === id);
          expect(s).toBeDefined();
          // Either the plan would go out with the person's name, or they are told that it can't
          if (s?.label !== name) expect(late).toContain(id);
        }
        if (clashes(shown, live)) return;
        // What the run has started goes out as it is, all of it and in the run's order
        const fixed = live.filter((l) => !isEditable(l));
        expect(shown.filter((x) => !isEditable(x))).toEqual(fixed);
        for (const l of live) if (!removed.has(l.id)) expect(ids).toContain(l.id);
      }),
      { numRuns: 2000 },
    );
  });

  it("draws a step whatever its id is called", () => {
    const names = ["constructor", "__proto__", "toString"];
    const out = html({ steps: names.map((id) => step(id)) });
    for (const id of names) expect(out).toContain(`Comment on Step ${id}`);
    expect(out).not.toContain("A comment asks for a change");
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

  it("shows no meter of an attempt that isn't the current one", () => {
    const old = meter({ stage: { id: "triage", attempt: 1 } });
    expect(html({ context: old })).not.toContain('role="meter"');
    // Nothing runs any more, so the last attempt's meter stays, as what it is
    const done = detailOf("r_a08");
    const last = done.events.findLast(
      (e) => e.type === "stage.started" && e.payload.kind === "agent",
    );
    if (last?.type !== "stage.started") throw new Error("no agent attempt");
    const out = html({ detail: done, context: meter({ stage: last.payload.stage }) });
    expect(out).toContain('role="meter"');
    expect(out).toContain("· ended");
    // Under a person's control an attempt goes on. Only guidance has to wait.
    const lease = liveAttempts(live)[0]?.leaseId;
    const control = { leaseId: lease, controlId: "c", state: "held" };
    const taken = { ...live, sandbox: { leaseId: lease, commandControl: true, control } } as never;
    const controlled = html({ detail: taken, context: meter() });
    expect(controlled).toContain('role="meter"');
    expect(controlled).not.toContain("· ended");
    // Beside a running branch, a finished attempt has no meter, though it started last
    const more = (type: string, payload: object) => ({
      type,
      id: `${type}x`,
      occurredAt: new Date(NOW).toISOString(),
      actor: { kind: "system" },
      payload: { stage: { id: "late", attempt: 1 }, ...payload },
    });
    const beside = {
      ...live,
      events: [
        ...live.events,
        more("stage.started", { kind: "agent", leaseId: "lx" }),
        more("stage.completed", { outcome: "succeeded" }),
      ],
    } as never;
    const late = meter({ stage: { id: "late", attempt: 1 } });
    expect(html({ detail: beside, context: late })).not.toContain('role="meter"');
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
