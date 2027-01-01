/**
 * Needs you at three levels: what each may leave out, that it never changes the decision, and what
 * feedback and a saved rule may carry.
 */
import type { GateRow, InboxItem } from "@agentrail/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  AdaptiveNeedsView,
  type Density,
  draftRule,
  type Finding,
  FindingControls,
  isException,
  listFor,
  noteProblem,
  ruleProblem,
} from "../src/components/factory/AdaptiveNeedsView.tsx";
import type { Props as DrawerProps } from "../src/components/factory/ApprovalHashDrawer.tsx";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import { HASH, manualScheduler } from "./helpers.ts";
import { textOf } from "./wave4-render.ts";

const EVIDENCE = `sha256:${"e".repeat(64)}`;
const item = (over: object = {}): InboxItem =>
  ({
    id: "i1",
    kind: "approval",
    title: "Trim invites",
    run: { id: "r_1", status: "awaiting_approval" },
    owner: { kind: "user", id: "ana" },
    mine: false,
    why: "The policy asks for a review",
    since: "2026-11-24T14:00:00Z",
    stages: [],
    actions: [{ id: "approve", label: "Approve" }],
    approval: {
      approvalId: "ap1",
      policy: "code_owners",
      approving: [{ name: "change", type: "git/change", hash: HASH }],
      quorum: { required: 1, received: 0 },
      friction: { viewArtifact: true, reason: false, channels: ["web"] },
    },
    ...over,
  }) as unknown as InboxItem;

describe("the list of exceptions", () => {
  it("leaves out only what the server called routine and nobody here has to do", () => {
    expect(isException(item(), "routine")).toBe(false);
    expect(isException(item(), "escalation")).toBe(true);
    expect(isException(item(), undefined)).toBe(true);
  });

  it("keeps a row whose own facts speak against routine", () => {
    for (const over of [
      { mine: true },
      { riskTier: "high" },
      { deadline: { at: "2026-11-25T14:00:00Z", action: "expires" } },
      { gates: { failed: 1, error: 0, inconclusive: 0 } },
      { gates: { failed: 0, error: 0, inconclusive: 1 } },
      { kind: "stale_approval" },
      { kind: "returned" },
      { kind: "question" },
      { kind: "blocked" },
      { kind: "override_request" },
      { kind: "inconclusive" },
    ])
      expect(isException(item(over), "routine")).toBe(true);
  });

  it("hides nothing at the other levels or without the server's word", () => {
    const rows = [item(), item({ id: "i2", mine: true })];
    const said = new Map([
      ["i1", "routine"],
      ["i2", "routine"],
    ] as const);
    expect(listFor(rows, "L3", said).hidden).toBe(0);
    expect(listFor(rows, "L4", said).hidden).toBe(0);
    expect(listFor(rows, "L5", null).hidden).toBe(0);
    expect(listFor(rows, "L5", said)).toEqual({ listed: new Set(["i2"]), hidden: 1 });
  });
});

describe("the view", () => {
  const html = (density: Density, over: Partial<DrawerProps> = {}, said = true) =>
    renderToStaticMarkup(
      createElement(AdaptiveNeedsView, {
        density,
        dispositions: said ? new Map([["i1", "routine"]]) : null,
        onDensity: () => {},
        drawer: {
          variant: "inbox",
          tab: "approvals",
          state: { loading: false, pending: false, error: null, stale: false },
          viewer: { kind: "user", id: "me" },
          rows: [item()],
          selectedId: null,
          detail: null,
          approval: null,
          reviewed: null,
          comments: [],
          diffComments: [],
          grants: null,
          away: null,
          onSelect: () => {},
          onTab: () => {},
          onOpenRun: () => {},
          onViewArtifact: () => {},
          onAct: async () => ({ ok: true }),
          onReload: () => {},
          onClose: () => {},
          ...over,
        },
      } as never),
    );

  it("offers three levels as one choice and keeps the counts", () => {
    const markup = html("L4");
    expect(markup.match(/type="radio"/g)).toHaveLength(3);
    expect(textOf(markup)).toContain("Trim invites");
  });

  it("says how many it left out and how to see them", () => {
    const text = textOf(html("L5"));
    expect(text).toContain("No exceptions · 1 routine item hidden");
    expect(text).toContain("Show all");
    expect(text).not.toContain("Trim invites");
    expect(textOf(html("L5", {}, false))).toContain("Showing all pending work");
  });

  it("still opens a linked item that the list leaves out", () => {
    const text = textOf(html("L5", { selectedId: "i1" }));
    expect(text).toContain("Outside this filter");
    expect(text).not.toContain("no longer waiting");
  });
});

describe("feedback on a finding", () => {
  const finding = (over: Partial<Finding> = {}): Finding => ({
    findingId: "f1",
    gate: "ai_review",
    artifactHash: HASH,
    evidenceHash: EVIDENCE,
    feedback: { kind: "idle" },
    rule: { kind: "idle" },
    offer: {
      repo: "acme/web",
      targetFile: ".factory/policy/review-f1.txt",
      ruleText: "Lower-case addresses.",
      mode: "direct",
      expectedDigest: null,
    },
    feedbackDisabled: null,
    ruleDisabled: null,
    ...over,
  });
  const html = (over: Partial<Finding> = {}) =>
    renderToStaticMarkup(
      createElement(FindingControls, {
        finding: finding(over),
        onFeedback: () => {},
        onSaveRule: () => {},
      }),
    );

  it("needs a reason, and a note for Other", () => {
    expect(noteProblem(null, "")).not.toBeNull();
    expect(noteProblem("duplicate", "")).toBeNull();
    expect(noteProblem("other", "  ")).not.toBeNull();
    expect(noteProblem("other", "Wrong file")).toBeNull();
  });

  it("shows the rule word for word before it can be saved", () => {
    const text = textOf(html());
    expect(text).toContain("Lower-case addresses.");
    expect(text).toContain(".factory/policy/review-f1.txt");
    expect(text).toContain("acme/web");
  });

  it("says a proposal isn't a rule yet, and why something can't be done", () => {
    expect(textOf(html({ rule: { kind: "confirmed", outcome: "proposed" } }))).toContain(
      "not applied",
    );
    const off = html({ offer: null, ruleDisabled: "The configuration is read-only here." });
    expect(textOf(off)).toContain("read-only");
    expect(off.match(/<button[^>]* disabled=""/g)).toHaveLength(1);
  });

  it("becomes a rule in a file of its own, within the server's limits", () => {
    const rule = (over: object) => draftRule({ message: "Trim it", findingId: "f1", ...over });
    expect(rule({ path: "src/a.ts" })).toEqual({
      targetFile: ".factory/policy/review-f1.txt",
      ruleText: "In src/a.ts: Trim it",
      expectedDigest: null,
    });
    expect(rule({ message: "Two\nlines" })?.ruleText).toBe("Two lines");
    expect(rule({ findingId: "../../AGENTS" })?.targetFile).toBe(
      ".factory/policy/review-AGENTS.txt",
    );
    expect(rule({ findingId: undefined })).toBeNull();
    expect(rule({ message: "x".repeat(501) })).toBeNull();
    expect(rule({ message: "See ../secrets" })).toBeNull();
    expect(ruleProblem("a\u202eb")).toBe(true);
  });

  it("is recorded beside the approval, which stays as it was", async () => {
    const client = createFixtureClient({ scheduler: manualScheduler(), latency: 0 } as never);
    const before = await client.getRun("r_a05");
    const row = before?.evidence.find((g) => g.findings?.some((f) => f.findingId)) as
      | (GateRow & { artifactHash: string })
      | undefined;
    const found = row?.findings?.find((f) => f.findingId);
    if (!row || !found?.findingId) throw new Error("the demo has no finding");
    const sent = await client.submitFindingFeedback("r_a05", {
      findingId: found.findingId,
      artifactHash: row.artifactHash,
      value: "not_useful",
      reason: "duplicate",
      idempotencyKey: "k1",
    });
    expect(sent).toMatchObject({ ok: true, counts: { not_useful: 1 } });
    const draft = draftRule(found);
    if (!draft) throw new Error("no rule");
    expect(
      await client.saveRepoRule({ ...draft, mode: "direct", idempotencyKey: "k2" }),
    ).toMatchObject({ ok: true, mode: "direct" });
    const after = await client.getRun("r_a05");
    expect(after?.approvalViews).toEqual(before?.approvalViews);
    expect(after?.state).toBe(before?.state);
    expect(await client.diffViewed("r_a05")).toEqual([]);
  });
});
