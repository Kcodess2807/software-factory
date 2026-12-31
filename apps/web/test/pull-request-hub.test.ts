/**
 * The pull request hub: what counts as passed, who may move in the queue, whose results a change
 * throws away, and that nothing is asked for on commits that are no longer current.
 */
import type { GateSummary } from "@agentrail/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  affectedBy,
  type Collision,
  checksText,
  dependentsOf,
  enqueueBlock,
  evaluationText,
  filterPulls,
  intentBlock,
  isCurrent,
  linesIn,
  moveUpBlock,
  type Props,
  type Pull,
  type PullKey,
  PullRequestHub,
  pullId,
  type Queue,
  type QueueEntry,
  removeBlock,
} from "../src/components/factory/PullRequestHub.tsx";
import { HASH } from "./helpers.ts";
import { textOf } from "./wave4-render.ts";

const idle = { loading: false, pending: false, error: null, stale: false };
const sha = (n: number) => String(n % 10).repeat(40);
const key = (number: number, over: Partial<PullKey> = {}): PullKey => ({
  repo: "acme/shop",
  number,
  base: "a".repeat(40),
  head: sha(number),
  ...over,
});
const checks = (over: Partial<GateSummary> = {}): GateSummary => ({
  total: 3,
  passed: 3,
  failed: 0,
  advisory: 0,
  inconclusive: 0,
  error: 0,
  waived: 0,
  pending: 0,
  ...over,
});
const pull = (number: number, over: Partial<Pull> = {}): Pull => ({
  ...key(number),
  link: { number, url: `https://example.com/pull/${number}` },
  title: `Change ${number}`,
  author: "bo",
  branch: `change-${number}`,
  runId: `r_${number}`,
  hash: HASH,
  status: "open",
  parent: null,
  checks: checks(),
  quorum: { required: 1, received: 1 },
  size: { files: 1, added: 2, removed: 3 },
  evaluation: null,
  approvalId: "ap1",
  steward: null,
  ...over,
});
const entry = (number: number, over: Partial<QueueEntry> = {}): QueueEntry => ({
  pull: key(number),
  testedOn: null,
  phase: "waiting",
  reason: null,
  ...over,
});
const queue = (...entries: QueueEntry[]): Queue => ({ revision: "q1", paused: false, entries });
const collision = (over: Partial<Collision> = {}): Collision => ({
  id: "c1",
  path: "src/refund.ts",
  pulls: [key(1), key(2)],
  kind: "conflict",
  edits: [{ head: sha(1), lines: 4, excerpt: "limit = 100" }],
  options: [{ id: "both", label: "Keep both", consequences: "Two merge commits" }],
  ...over,
});
const props = (over: Partial<Props> = {}): Props => ({
  state: idle,
  tab: "list",
  pulls: [pull(1), pull(2, { parent: 1 })],
  queue: null,
  collisions: null,
  onTab: () => {},
  onThread: () => {},
  onReview: () => {},
  onQueue: () => {},
  onResolve: () => {},
  onReload: () => {},
  ...over,
});
const html = (over: Partial<Props> = {}) =>
  renderToStaticMarkup(createElement(PullRequestHub, props(over)));
const text = (over: Partial<Props> = {}) => textOf(html(over));
const off = (markup: string, label: string) => {
  const tag = markup.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`))?.[0];
  expect(tag).toBeDefined();
  return / disabled=/.test(tag ?? "");
};

describe("what the checks prove", () => {
  it("is green only for a complete set without a failure", () => {
    expect(checksText(checks())).toMatchObject({ tone: "pass", ok: true });
    expect(checksText(checks({ passed: 2, waived: 1 })).ok).toBe(true);
    expect(checksText(checks({ passed: 2, advisory: 1 }))).toMatchObject({
      tone: "waiting",
      ok: true,
    });
    for (const c of [
      null,
      checks({ total: 0, passed: 0 }),
      checks({ passed: 2, failed: 1 }),
      checks({ passed: 2, error: 1 }),
      checks({ passed: 2, pending: 1 }),
      checks({ passed: 2, inconclusive: 1 }),
      checks({ passed: 2 }),
    ]) {
      const read = checksText(c);
      expect(read.ok).toBe(false);
      expect(read.tone).not.toBe("pass");
    }
  });

  it("shows a score against its baseline, and no number where there is none", () => {
    expect(evaluationText({ score: 0.91, baseline: 0.88, unit: "" })).toBe("0.91 (+0.03)");
    expect(evaluationText({ score: 80, baseline: 82, unit: "%" })).toBe("80% (−2%)");
    expect(evaluationText(null)).toBe("Unknown");
  });
});

describe("the list", () => {
  it("shows drafts and queued ones as open, and the others only when asked", () => {
    const all = [
      pull(1, { status: "draft" }),
      pull(2, { status: "queued" }),
      pull(3, { status: "merged" }),
      pull(4, { status: "closed" }),
    ];
    expect(filterPulls(all, "open").map((p) => p.number)).toEqual([1, 2]);
    expect(filterPulls(all, "merged").map((p) => p.number)).toEqual([3]);
    expect(filterPulls(all, "all")).toHaveLength(4);
  });

  it("keeps the same number in two repositories apart", () => {
    const twin = pull(1, { repo: "acme/web" });
    expect(pullId(twin)).not.toBe(pullId(pull(1)));
    expect(dependentsOf([pull(1), twin, pull(2, { parent: 1 })], "acme/web#1")).toEqual([]);
  });

  it("finds everything that builds on a change, also when the parents go in a circle", () => {
    const chain = [pull(1), pull(2, { parent: 1 }), pull(3, { parent: 2 })];
    expect(dependentsOf(chain, "acme/shop#1").map((p) => p.number)).toEqual([2, 3]);
    const circle = [pull(1, { parent: 2 }), pull(2, { parent: 1 })];
    expect(dependentsOf(circle, "acme/shop#1").map((p) => p.number)).toEqual([2]);
  });

  it("names a parent that isn't in the list", () => {
    const pulls = [pull(1, { status: "merged" }), pull(2, { parent: 1 })];
    expect(text({ pulls })).toContain("Builds on #1 (not in this list)");
    expect(text()).toContain("Builds on #1");
    expect(text()).not.toContain("not in this list");
  });

  it("says unknown instead of zero", () => {
    const shown = text({ pulls: [pull(1, { checks: null, size: null })] });
    expect(shown.match(/Unknown/g)?.length).toBe(3);
  });

  it("keeps Stop outside of the title's button", () => {
    const steward = {
      scopeId: "acme/shop#1",
      generation: "g1",
      enabled: true,
      canStop: true,
      canEnable: true,
      attempts: [],
      state: "fixing" as const,
      attempt: 1,
      maxAttempts: 3,
      lastCommitSha: null,
      lastFailureReason: null,
    };
    const shown = html({
      pulls: [pull(1, { steward })],
      state: { ...idle, stale: true },
      onSteward: async () => ({ ok: false, error: "unused" }),
    });
    expect(off(shown, "Stop CI Steward on acme/shop#1")).toBe(false);
    for (const [tag] of shown.matchAll(/<button.*?<\/button>/g))
      expect(tag.indexOf("<button", 1)).toBe(-1);
  });

  it("tells an empty list, an empty filter and a missing feed apart", () => {
    expect(text({ pulls: [] })).toContain("No pull requests");
    expect(text({ pulls: [pull(1, { status: "merged" })] })).toContain("Clear filter");
    expect(text({ tab: "queue" })).toContain("No merge queue here");
    expect(text({ tab: "queue", queue: queue() })).toContain("The queue is empty");
    expect(text({ tab: "radar" })).toContain("No conflict radar here");
    expect(text({ tab: "radar", collisions: [] })).toContain("No overlaps");
  });
});

describe("the merge queue", () => {
  const pulls = [pull(1), pull(2, { parent: 1 }), pull(3)];

  it("takes only a proven, approved change whose parent goes first", () => {
    expect(enqueueBlock(pull(3), queue(), pulls)).toBeNull();
    expect(enqueueBlock(pull(3), queue(entry(3)), pulls)).toContain("already");
    for (const over of [
      { status: "draft" as const },
      { status: "closed" as const },
      { checks: null },
      { checks: checks({ passed: 2, pending: 1 }) },
      { quorum: null },
      { quorum: { required: 2, received: 1 } },
      { parent: 1 },
    ])
      expect(enqueueBlock(pull(3, over), queue(), pulls)).not.toBeNull();
    expect(enqueueBlock(pull(3, { parent: 1 }), queue(entry(1)), pulls)).toBeNull();
    const landed = [pull(1, { status: "merged" }), pull(3)];
    expect(enqueueBlock(pull(3, { parent: 1 }), queue(), landed)).toBeNull();
  });

  it("moves nothing over its parent or over a change that is landing", () => {
    const q = queue(entry(1), entry(2), entry(3));
    expect(moveUpBlock(q, 0, pulls)).toContain("first");
    expect(moveUpBlock(q, 1, pulls)).toContain("builds on #1");
    expect(moveUpBlock(q, 2, pulls)).toBeNull();
    for (const phase of ["testing", "merging", "landed"] as const)
      expect(moveUpBlock(queue(entry(1, { phase }), entry(3)), 1, pulls)).not.toBeNull();
    expect(moveUpBlock(q, 2, [])).not.toBeNull();
    expect(removeBlock(entry(1, { phase: "merging" }))).not.toBeNull();
    expect(removeBlock(entry(1))).toBeNull();
  });

  it("names every entry that has to be tested again", () => {
    const q = queue(entry(1, { phase: "landed" }), entry(2), entry(3), entry(4));
    const hit = (kind: "remove" | "move-up", n: number) =>
      affectedBy(q, { kind, pull: key(n) }).map((e) => e.pull.number);
    expect(hit("remove", 2)).toEqual([3, 4]);
    expect(hit("move-up", 3)).toEqual([2, 3, 4]);
    expect(affectedBy(q, { kind: "pause" })).toEqual([]);
  });

  it("drops a request when the order or the head changed while it was confirmed", () => {
    const q = queue(entry(1), entry(3));
    const asked = { revision: "q1", intent: { kind: "move-up" as const, pull: key(3) } };
    expect(intentBlock(asked, q, pulls)).toBeNull();
    expect(intentBlock(asked, { ...q, revision: "q2" }, pulls)).not.toBeNull();
    expect(intentBlock(asked, null, pulls)).not.toBeNull();
    expect(intentBlock(asked, q, [pull(1), pull(3, { head: sha(9) })])).toContain("new head");
    // What is outdated can still be taken out
    const out = { revision: "q1", intent: { kind: "remove" as const, pull: key(3) } };
    expect(intentBlock(out, q, [pull(1), pull(3, { head: sha(9) })])).toBeNull();
  });

  it("shows an entry of an old head as out of date and keeps it where it is", () => {
    const shown = html({
      tab: "queue",
      pulls: [pull(1), pull(3, { head: sha(9) })],
      queue: queue(entry(1), entry(3, { testedOn: sha(1) })),
    });
    expect(textOf(shown)).toContain("Head changed");
    expect(off(shown, "Move #3 up")).toBe(true);
    expect(off(shown, "Remove #3")).toBe(false);
  });

  it("starts landing only while every entry is at the commit that was queued", () => {
    const q = queue(entry(1), entry(3));
    const start = { revision: "q1", intent: { kind: "start" as const } };
    const pause = { revision: "q1", intent: { kind: "pause" as const } };
    const moved = [pull(1), pull(3, { head: sha(9) })];
    expect(intentBlock(start, q, pulls)).toBeNull();
    // The queue's own revision didn't change, only the head did
    expect(intentBlock(start, q, moved)).toContain("#3 changed");
    expect(intentBlock(start, q, [pull(1)])).toContain("#3 changed");
    // Pausing is always safe, and what has landed can't hold up the rest
    expect(intentBlock(pause, q, moved)).toBeNull();
    const landed = queue(entry(3, { phase: "landed" }), entry(1));
    expect(intentBlock(start, landed, moved)).toBeNull();

    const button = (pulls: Pull[], paused: boolean) => {
      const shown = html({ tab: "queue", pulls, queue: { ...q, paused } });
      const at = shown.indexOf(paused ? ">Start landing<" : ">Pause landing<");
      expect(at).toBeGreaterThan(0);
      return shown.slice(shown.lastIndexOf("<button", at), at).includes("disabled");
    };
    expect(button(pulls, true)).toBe(false);
    expect(button(moved, true)).toBe(true);
    expect(button(moved, false)).toBe(false);
    const shown = text({ tab: "queue", pulls: moved, queue: { ...q, paused: true } });
    expect(shown).toContain("Landing can't start: #3 changed since it was queued.");
  });

  it("asks for nothing on an outdated view", () => {
    const shown = html({
      tab: "queue",
      queue: queue(entry(1), entry(2)),
      state: { ...idle, stale: true },
    });
    expect(off(shown, "Remove #1")).toBe(true);
  });
});

describe("the conflict radar", () => {
  it("knows whether a comparison is about the current commits", () => {
    expect(isCurrent([pull(1)], key(1))).toBe(true);
    expect(isCurrent([pull(1, { head: sha(9) })], key(1))).toBe(false);
    expect(isCurrent([pull(1, { base: "b".repeat(40) })], key(1))).toBe(false);
    expect(isCurrent([], key(1))).toBe(false);
  });

  it("never turns a missing diff into zero lines", () => {
    expect(linesIn(collision(), key(1))).toBe(4);
    expect(linesIn(collision(), key(2))).toBeNull();
    const shown = html({ tab: "radar", collisions: [collision()] });
    expect(textOf(shown)).toContain("Unknown");
    expect(shown).toContain('scope="col"');
    expect(shown).toContain('scope="row"');
    expect(shown).toContain("<caption>");
  });
});
