/**
 * Approvals: which version a decision is about, when it can't be given, what the keys do, what is
 * sent, and what Away Mode may change.
 */
import type {
  ApprovalView,
  GateRow,
  InboxItem,
  MeResponse,
  RunDetailResponse,
} from "@agentrail/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  ApprovalHashDrawer,
  type Away,
  askActions,
  awayChanges,
  awayDraft,
  awayProblem,
  awayRequest,
  cardsFor,
  decideRequest,
  decisionBlock,
  decisionKey,
  decisionLock,
  gateText,
  isTypingIn,
  movedSince,
  type Props,
  plainWhy,
  proofOf,
  type Review,
  type Reviewed,
  reasonLength,
  rowsIn,
  sameBindings,
  withdrawBlock,
} from "../src/components/factory/ApprovalHashDrawer.tsx";
import { checkKey } from "../src/components/factory/ReviewProof.ts";
import { readEvals } from "../src/screens/factory/RunScreen.tsx";
import { HASH, HASH2, NOW } from "./helpers.ts";
import { textOf } from "./wave4-render.ts";

const base = "1".repeat(40);
const head = "2".repeat(40);
const idle = { loading: false, pending: false, error: null, stale: false };
const viewer = { kind: "user", id: "me" } as MeResponse;
const reviewed: Reviewed = {
  runId: "r_1",
  approvalId: "ap1",
  bindsTo: [{ name: "change", hash: HASH }],
  git: [{ name: "change", base, head }],
  viewed: true,
};
const approval = (over: Partial<ApprovalView> = {}): ApprovalView => ({
  approvalId: "ap1",
  stage: { id: "review", attempt: 1 },
  policy: "code_owners",
  bindsTo: [{ name: "change", hash: HASH }],
  status: "open",
  quorum: [{ group: "owners", required: 2, approvals: 0, eligible: [] }],
  excluded: [],
  decisions: [],
  viewer: { canDecide: true },
  ...over,
});
const artifact = (over: object = {}) => ({
  name: "change",
  type: "git/change",
  hash: HASH,
  stage: { id: "implement", attempt: 1 },
  createdAt: "2026-11-24T14:00:00Z",
  git: { repo: "acme/shop", ref: "x", baseSha: base, headSha: head },
  ...over,
});
const gate = (over: object = {}) => ({
  name: "unit_tests",
  kind: "command",
  enforcement: "hard_mandatory",
  state: "done",
  result: "pass",
  artifactHash: HASH,
  ...over,
});
const card = (gates: object[], over: object = {}) => ({
  runId: "r_1",
  evidenceHash: `evidence of ${gates.length}`,
  approving: [{ name: "change", type: "git/change", hash: HASH }],
  gates,
  gateSummary: { total: gates.length },
  claims: [{ text: "Done", verified: false }],
  ...over,
});
const detail = (over: object = {}): RunDetailResponse =>
  ({
    run: { id: "r_1", workItem: { id: "w", title: "Raise the limit" }, stages: [] },
    evidence: [card([gate()])],
    events: [],
    artifacts: [artifact()],
    approvals: [],
    ...over,
  }) as unknown as RunDetailResponse;
const offered = [
  { id: "open" as const, label: "Review change" },
  { id: "approve" as const, label: "Approve" },
  { id: "request_changes" as const, label: "Request changes" },
  { id: "reject" as const, label: "Reject" },
];
/** What the server sends a reviewer whose group isn't asked to approve yet */
const outOfTurn = offered.map((a) =>
  a.id === "approve" ? { ...a, disabledReason: "An earlier approval group decides first" } : a,
);
const review = (over: Partial<Review> = {}): Review => ({
  viewer,
  detail: detail(),
  approval: approval(),
  reviewed,
  friction: { viewArtifact: true, reason: false, channels: ["web"] },
  actions: offered,
  hold: null,
  now: NOW,
  ...over,
});
const item = (over: object): InboxItem =>
  ({
    id: "i1",
    kind: "approval",
    title: "Raise the limit",
    run: { id: "r_1", status: "awaiting_approval" },
    owner: { kind: "user", id: "me" },
    mine: true,
    why: "The policy asks for you",
    since: "2026-11-24T14:00:00Z",
    stages: [],
    actions: [],
    ...over,
  }) as unknown as InboxItem;
const row = item({
  actions: offered,
  approval: {
    approvalId: "ap1",
    quorum: { required: 2, received: 0 },
    friction: { viewArtifact: true, reason: false, channels: ["web"] },
  },
});
const props = (over: Partial<Props> = {}): Props => ({
  variant: "embedded",
  tab: "approvals",
  state: idle,
  viewer,
  rows: [row],
  selectedId: "i1",
  detail: detail(),
  approval: approval(),
  reviewed,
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
});
const html = (over: Partial<Props> = {}) =>
  renderToStaticMarkup(createElement(ApprovalHashDrawer, props(over)));
const text = (over: Partial<Props> = {}) => textOf(html(over));
/** The keys a review offers right now */
const keys = (markup: string) =>
  [...markup.matchAll(/aria-keyshortcuts="([^"]+)"/g)].map((m) => m[1]);

describe("whether it is still what was read", () => {
  it("matches real hashes only, never two equal strings that aren't one", () => {
    for (const hash of ["", "sha256:short", HASH.toUpperCase(), HASH.slice(7), `${HASH}0`]) {
      const same = [{ name: "change", hash }];
      expect(sameBindings(same, same)).toBe(false);
      const bad = review({
        reviewed: { ...reviewed, bindsTo: same },
        approval: approval({ bindsTo: same }),
        detail: detail({ artifacts: [artifact({ hash })] }),
      });
      expect(decisionBlock(bad, "approve")).not.toBeNull();
    }
  });

  it("compares every name with its full hash, once each", () => {
    const a = { name: "change", hash: HASH };
    const b = { name: "plan", hash: HASH2 };
    expect(sameBindings([a, b], [b, a])).toBe(true);
    expect(sameBindings([a], [a, b])).toBe(false);
    expect(sameBindings([a, a], [a, a])).toBe(false);
    expect(sameBindings([a], [{ ...a, hash: `${HASH.slice(0, -1)}b` }])).toBe(false);
    expect(sameBindings([], [])).toBe(false);
  });

  it("sees a newer version, another request and a moved branch", () => {
    expect(movedSince(reviewed, approval(), detail())).toBeNull();
    const replaced = detail({ artifacts: [artifact({ supersededBy: HASH2 })] });
    expect(movedSince(reviewed, approval(), replaced)?.changes).toEqual([
      { name: "change", was: HASH, now: HASH2 },
    ]);
    // The approval was opened again for the next version
    const next = approval({ bindsTo: [{ name: "change", hash: HASH2 }] });
    expect(movedSince(reviewed, next, detail())?.changes[0]?.now).toBe(HASH2);
    expect(movedSince(reviewed, approval({ status: "invalidated" }), detail())).not.toBeNull();
    const later = detail({ artifacts: [artifact(), artifact({ hash: HASH2 })] });
    expect(movedSince(reviewed, approval(), later)).not.toBeNull();
    for (const git of [
      { repo: "acme/shop", ref: "x", baseSha: "9".repeat(40), headSha: head },
      { repo: "acme/shop", ref: "x", baseSha: base, headSha: "9".repeat(40) },
    ])
      expect(
        movedSince(reviewed, approval(), detail({ artifacts: [artifact({ git })] })),
      ).not.toBeNull();
    // What the head was isn't known, so nobody can say that it is the same
    expect(movedSince({ ...reviewed, git: [] }, approval(), detail())).not.toBeNull();
  });

  it("doesn't take an artifact nobody reports for a current one", () => {
    expect(movedSince(reviewed, approval(), detail({ artifacts: [] }))).not.toBeNull();
  });
});

describe("what a decision needs", () => {
  const all = ["approve", "request_changes", "reject"] as const;
  const open = (r: Review) => all.filter((d) => decisionBlock(r, d) === null);

  it("offers all three on a current version that was read and proven", () => {
    expect(open(review())).toEqual([...all]);
  });

  it("offers none when the version, the person, the channel or the time is wrong", () => {
    const cases: Partial<Review>[] = [
      { hold: "Out of date" },
      { reviewed: { ...reviewed, approvalId: "ap0" } },
      { reviewed: { ...reviewed, runId: "r_2" } },
      { approval: approval({ bindsTo: [{ name: "change", hash: HASH2 }] }) },
      { approval: approval({ status: "satisfied" }) },
      { approval: approval({ expiresAt: new Date(NOW).toISOString() }) },
      { approval: approval({ viewer: { canDecide: false, refusal: "separation_of_duties" } }) },
      { approval: approval({ viewer: { canDecide: false } }) },
      { approval: approval({ rules: { channels: ["github_review"] } }) },
      { friction: { viewArtifact: false, reason: false, channels: ["slack"] } },
      { viewer: { ...viewer, can: ["read"] } as MeResponse },
    ];
    for (const over of cases) expect([over, open(review(over))]).toEqual([over, []]);
  });

  it("stops only the approval when a check failed or the version wasn't opened", () => {
    const rest = ["request_changes", "reject"];
    for (const over of [
      { detail: detail({ evidence: [card([gate({ result: "fail" })])] }) },
      { detail: detail({ evidence: [card([gate({ artifactHash: HASH2 })])] }) },
      { detail: detail({ evidence: [] }) },
      { reviewed: { ...reviewed, viewed: false } },
      // How much reading the policy asks for isn't known here
      { reviewed: { ...reviewed, viewed: false }, friction: null },
    ])
      expect(open(review(over))).toEqual(rest);
  });

  it("offers only what the policy offers", () => {
    const some = approval({ rules: { decisions: ["approve"] } });
    expect(open(review({ approval: some }))).toEqual(["approve"]);
  });

  it("lets a reviewer out of turn give feedback, and nothing else", () => {
    const later = review({ actions: outOfTurn });
    expect(open(later)).toEqual(["request_changes", "reject"]);
    expect(decisionBlock(later, "approve")).toBe("An earlier approval group decides first.");
    const rows = [item({ ...row, actions: outOfTurn })];
    const shown = html({ rows });
    expect(keys(shown)).toEqual(["R", "X"]);
    expect(textOf(shown)).toContain("An earlier approval group decides first.");
  });

  it("offers nothing the server left out, and no approval it said nothing about", () => {
    const some = offered.filter((a) => a.id !== "reject");
    expect(open(review({ actions: some }))).toEqual(["approve", "request_changes"]);
    expect(open(review({ actions: null }))).toEqual(["request_changes", "reject"]);
    // The same approval in another run's row isn't its row
    const other = item({ ...row, run: { id: "r_2", status: "awaiting_approval" } });
    expect(keys(html({ rows: [other], selectedId: null }))).toEqual(["R", "X"]);
  });

  it("offers nothing while another request is still open", () => {
    const shown = html({ state: { ...idle, pending: true } });
    expect(keys(shown)).toEqual([]);
    expect(textOf(shown)).toContain("Waiting for the last request to finish.");
    for (const label of ["Approve", "Request changes", "Reject"]) {
      const at = shown.lastIndexOf(`>${label}<`);
      expect(shown.slice(shown.lastIndexOf("<button", at), at)).toContain("disabled");
    }
  });

  describe("with several artifacts", () => {
    const both = [
      { name: "change", hash: HASH },
      { name: "plan", hash: HASH2 },
    ];
    const plan = artifact({ name: "plan", type: "text/spec", hash: HASH2, git: undefined });
    /** The server's own words for every card but the run's main one */
    const outdated = {
      state: "not_ready",
      headline: "Not ready: a newer artifact version is available",
    };
    const planCard = (gates: object[], over: object = {}) =>
      card(gates, {
        evidenceHash: "evidence of the plan",
        approving: [{ name: "plan", type: "text/spec", hash: HASH2 }],
        readiness: outdated,
        ...over,
      });
    const ready = { state: "ready", headline: "Ready for review" };
    const changeCard = (gates: object[]) => card(gates, { readiness: ready });
    const of = (evidence: object[], artifacts: object[] = [plan, artifact()]) =>
      detail({
        run: { ...detail().run, artifact: { name: "change", type: "git/change", hash: HASH } },
        artifacts,
        evidence,
      });
    const planGate = (over: object = {}) =>
      gate({ name: "spec_lint", artifactHash: HASH2, ...over });

    it("reads one card for each and approves a change with its plan", () => {
      for (const evidence of [
        [changeCard([gate()]), planCard([planGate()])],
        [planCard([planGate()]), changeCard([gate()])],
        // Nothing was checked on the plan, which is fine for something that is read
        [changeCard([gate()])],
      ])
        expect(proofOf(of(evidence), both)).toMatchObject({
          ok: true,
          blockers: [],
          recorded: true,
        });
      const two = review({
        detail: of([changeCard([gate()]), planCard([planGate()])]),
        approval: approval({ bindsTo: both }),
        reviewed: { ...reviewed, bindsTo: both },
      });
      expect(decisionBlock(two, "approve")).toBeNull();
    });

    it("stops at a required check that failed on any of them", () => {
      const failed = planCard([planGate({ result: "fail" })]);
      expect(proofOf(of([changeCard([gate()]), failed]), both)).toMatchObject({
        ok: false,
        blockers: ["plan: spec_lint: Failed."],
      });
      expect(proofOf(of([changeCard([gate({ result: "error" })]), planCard([])]), both).ok).toBe(
        false,
      );
    });

    it("stops at a failure on one of two artifacts that are only read", () => {
      const triage = artifact({ name: "change", type: "factory/triage", git: undefined });
      const failed = planCard([planGate({ result: "fail" })]);
      expect(proofOf(of([failed], [plan, triage]), both).ok).toBe(false);
      expect(proofOf(of([], [plan, triage]), both).ok).toBe(true);
    });

    it("stops when the change among them was never checked", () => {
      expect(proofOf(of([planCard([planGate()])]), both).blockers).toEqual([
        "change: There is no evidence for this version.",
      ]);
      // Checks that are still missing count too, and so does what the server says of the main one
      const short = planCard([planGate()], { gateSummary: { total: 2 } });
      expect(proofOf(of([changeCard([gate()]), short]), both).ok).toBe(false);
      const late = card([gate()], { readiness: outdated });
      expect(proofOf(of([late, planCard([planGate()])]), both).ok).toBe(false);
    });

    it("shows the checks of each", () => {
      const shown = text({
        detail: of([changeCard([gate()]), planCard([planGate()])]),
        approval: approval({ bindsTo: both }),
        reviewed: { ...reviewed, bindsTo: both },
      });
      expect(shown).toContain("unit_tests");
      expect(shown).toContain("spec_lint");
    });
  });

  it("doesn't count another run's checks of the same hash", () => {
    const foreign = detail({ evidence: [card([gate()], { runId: "r_2" })] });
    expect(proofOf(foreign, reviewed.bindsTo).ok).toBe(false);
    expect(open(review({ detail: foreign }))).toEqual(["request_changes", "reject"]);
  });

  it("doesn't count the checks of another artifact with the same bytes", () => {
    const other = [{ name: "config", hash: HASH }];
    const both = [...reviewed.bindsTo, ...other];
    expect(proofOf(detail(), reviewed.bindsTo).ok).toBe(true);
    expect(proofOf(detail(), other)).toMatchObject({
      ok: false,
      recorded: false,
      blockers: ["The evidence for these bytes is for “change”."],
    });
    // One artifact's checks don't cover the other one beside it
    expect(proofOf(detail(), both).ok).toBe(false);
    const own = card([gate({ name: "config_lint" })], {
      approving: [{ name: "config", type: "text/plain", hash: HASH }],
    });
    const each = detail({ evidence: [card([gate()]), own] });
    expect(proofOf(each, both).ok).toBe(true);
    expect([...cardsFor(each, other).keys()]).toEqual([own]);
  });

  it("never shows what a holdout's check found", () => {
    const secret = "SENTINEL: invite Zed twice";
    const evaluation = gate({
      name: "invite",
      kind: "builtin.agentrail_simulation",
      enforcement: "advisory",
      summary: secret,
      findings: [{ severity: "low", message: secret, findingId: "f1" }],
    });
    const show = (row: object, scorecard: { holdout: boolean } | null) => {
      const shown = detail({ evidence: [card([row])] });
      const parts = {
        facts: [],
        changed: null,
        evals: new Map([[checkKey(row as never), { scorecard, scenarioId: null, error: null }]]),
        findings: (_: unknown, g: { findings?: { message: string }[] }) =>
          g.findings?.map((f) => f.message).join(),
      };
      return html({ detail: shown, approval: approval(), reviewed, parts } as never);
    };
    // Said to be a holdout, and not said to be anything
    for (const scorecard of [{ holdout: true }, null]) {
      const markup = show(evaluation, scorecard);
      expect(markup).toContain("invite");
      expect(markup).not.toContain("SENTINEL");
      expect(textOf(markup)).toContain("1 finding, not shown");
    }
    expect(show(evaluation, { holdout: false })).toContain("SENTINEL");
    expect(show({ ...evaluation, kind: "command" }, null)).toContain("SENTINEL");
  });

  it("never lets one artifact's scorecard speak for another's check of the same name", async () => {
    const report = { kind: "report" as const, label: "Agentrail evaluation scorecard" };
    const invite = (text: string, artifactHash: string, scorecard: string, over: object = {}) =>
      gate({
        name: "invite",
        kind: "builtin.agentrail_simulation",
        enforcement: "advisory",
        artifactHash,
        summary: `${text} summary`,
        findings: [{ severity: "low", message: `${text} finding`, findingId: text }],
        evidence: [{ ...report, hash: scorecard }],
        ...over,
      }) as unknown as GateRow;
    const score = (holdout: boolean) =>
      JSON.stringify({
        target: "candidate",
        provider: "agentrail_cloud",
        holdout,
        score: 90,
        unit: "/100",
        baseline: null,
        baselineRef: null,
        comparable: false,
        delta: null,
        behaviors: [],
      });
    const [openCard, heldCard] = [`sha256:${"1".repeat(64)}`, `sha256:${"2".repeat(64)}`];
    const client = {
      getBlob: async (hash: string) => ({
        ok: true,
        value: { hash, text: score(hash === heldCard) },
      }),
    } as unknown as Parameters<typeof readEvals>[0];
    const b = { name: "config", hash: HASH2 };
    const open = { text: "OPEN", hash: openCard };
    // The second one withholds its text: as a holdout, or by not saying what it is
    for (const held of [
      { text: "SENTINEL", hash: heldCard },
      { text: "SENTINEL", hash: heldCard, over: { evidence: [] } },
    ])
      for (const order of [
        [open, held],
        [held, open],
      ] as { text: string; hash: string; over?: object }[][]) {
        const rows = order.map((o, i) => invite(o.text, [HASH, HASH2][i], o.hash, o.over));
        const evidence = rows.map((r, i) =>
          card([r], {
            evidenceHash: `evidence ${i}`,
            approving: [
              { name: ["change", "config"][i], type: "git/change", hash: r.artifactHash },
            ],
          }),
        );
        for (const list of [evidence, [...evidence].reverse()]) {
          const both = [...reviewed.bindsTo, b];
          const shown = detail({
            evidence: list,
            artifacts: [artifact(), artifact({ name: "config", hash: HASH2, git: undefined })],
          });
          const evals = await readEvals(client, rows);
          const markup = html({
            detail: shown,
            approval: approval({ bindsTo: both }),
            reviewed: { ...reviewed, bindsTo: both },
            parts: {
              facts: [],
              changed: null,
              evals,
              findings: (_: unknown, g: { findings?: { message: string }[] }) =>
                g.findings?.map((f) => f.message).join(),
            },
          } as never);
          expect(markup).toContain("OPEN summary");
          expect(markup).toContain("OPEN finding");
          expect(markup).not.toContain("SENTINEL");
        }
      }
  });

  it("keeps a check's words off a row until the run says what it is", () => {
    const summary = "SENTINEL: Zed wasn't invited";
    const asked = item({
      kind: "inconclusive",
      why: `invite could not decide: ${summary}`,
      gate: { name: "invite", summary, artifactHash: HASH, enforcement: "soft_mandatory" },
    });
    expect(plainWhy(asked)).toBe("invite could not decide");
    expect(plainWhy(item({ why: "The change needs review." }))).toBe("The change needs review.");
    const told = (over: object) =>
      gateText(asked, detail({ evidence: [card([gate({ name: "invite", ...over })])] }));
    expect(told({})).toBe(summary);
    expect(told({ kind: "builtin.agentrail_simulation" })).toBeNull();
    expect(gateText(asked, null)).toBeNull();
  });

  it("asks for no checks of a plan, but still for those that ran", () => {
    const plan = [{ name: "plan", hash: HASH }];
    const spec = artifact({ name: "plan", type: "text/spec", git: undefined });
    expect(proofOf(detail({ artifacts: [spec], evidence: [] }), plan)).toMatchObject({
      ok: true,
      recorded: false,
    });
    const failed = detail({ artifacts: [spec], evidence: [card([gate({ result: "fail" })])] });
    expect(proofOf(failed, plan).ok).toBe(false);
    // An artifact of an unknown type counts as a change
    expect(proofOf(detail({ artifacts: [], evidence: [] }), plan).ok).toBe(false);
    expect(proofOf(detail(), []).ok).toBe(false);
  });

  it("lets a requester take the request back without letting them decide", () => {
    const mine = approval({
      viewer: { canDecide: false, refusal: "separation_of_duties", canWithdraw: true },
    });
    expect(withdrawBlock(review({ approval: mine }))).toBeNull();
    expect(decisionLock(review({ approval: mine }))).toContain("Separation of duties");
    expect(withdrawBlock(review())).not.toBeNull();
    expect(withdrawBlock(review({ approval: mine, hold: "Out of date" }))).toBe("Out of date");
  });

  it("asks for a reason where one is needed", () => {
    expect(reasonLength("approve", review())).toBe(0);
    expect(reasonLength("request_changes", review())).toBe(1);
    expect(reasonLength("reject", review())).toBe(10);
    const strict = review({ approval: approval({ rules: { reason: true } }) });
    expect(reasonLength("approve", strict)).toBe(10);
  });
});

describe("the keys", () => {
  it("are A, R and X, with nothing held", () => {
    expect(decisionKey({ key: "a" }, false)).toBe("approve");
    expect(decisionKey({ key: "R" }, false)).toBe("request_changes");
    expect(decisionKey({ key: "x" }, false)).toBe("reject");
    expect(decisionKey({ key: "Enter" }, false)).toBeUndefined();
  });

  it("do nothing while typing, composing, repeating or with a modifier", () => {
    expect(decisionKey({ key: "a" }, true)).toBeUndefined();
    for (const held of ["ctrlKey", "metaKey", "altKey", "shiftKey", "repeat", "isComposing"])
      expect(decisionKey({ key: "a", [held]: true }, false)).toBeUndefined();
  });

  it("know every place where a letter is text", () => {
    const inside = (tag: string) => ({
      closest: (selector: string) => (selector.split(", ").includes(tag) ? ({} as Element) : null),
    });
    for (const tag of ["input", "textarea", "select", ".xterm", '[role="combobox"]'])
      expect(isTypingIn(inside(tag) as unknown as Element)).toBe(true);
    expect(isTypingIn(inside("button") as unknown as Element)).toBe(false);
    expect(isTypingIn(null)).toBe(false);
  });

  it("are offered only for decisions that can be given", () => {
    expect(keys(html())).toEqual(["A", "R", "X"]);
    expect(keys(html({ reviewed: { ...reviewed, viewed: false } }))).toEqual(["R", "X"]);
    const reader = approval({ viewer: { canDecide: false } });
    expect(keys(html({ approval: reader }))).toEqual([]);
    for (const over of [
      { state: { ...idle, stale: true } },
      { state: { ...idle, loading: true } },
      { detail: detail({ artifacts: [artifact({ supersededBy: HASH2 })] }) },
    ])
      expect(keys(html(over))).toEqual([]);
  });
});

describe("what is sent", () => {
  const line = { path: "a.ts", side: "new" as const, line: 1, body: "Rename" };

  it("names the approval and the hashes that were read, and nothing about other versions", () => {
    expect(
      decideRequest(
        reviewed,
        "request_changes",
        "  Please rename ",
        [{ text: "Too long", line: 3 }, { text: " " }],
        [{ ...line, artifactHash: HASH }, { ...line, artifactHash: HASH2 }, line],
      ),
    ).toEqual({
      kind: "decide",
      approvalId: "ap1",
      decision: "request_changes",
      bindsTo: [{ name: "change", hash: HASH }],
      comment: "Please rename",
      comments: [{ text: "Too long", line: 3 }],
      diffComments: [{ ...line, artifactHash: HASH }],
    });
    expect(decideRequest(reviewed, "approve", "", [], [])).toEqual({
      kind: "decide",
      approvalId: "ap1",
      decision: "approve",
      bindsTo: [{ name: "change", hash: HASH }],
    });
  });

  it("sends nothing rather than comments the server refuses", () => {
    const many = Array.from({ length: 101 }, () => ({ ...line, artifactHash: HASH }));
    expect(decideRequest(reviewed, "reject", "Too many", [], many)).toBeNull();
  });
});

describe("what a row can do", () => {
  const lint = { name: "lint", summary: "", artifactHash: HASH, result: "fail" };
  const waive = [{ id: "waive", label: "Waive" }];

  it("waives a soft check on its own version, never a hard one", () => {
    const soft = item({
      kind: "override_request",
      gate: { ...lint, enforcement: "soft_mandatory" },
      actions: waive,
    });
    const [action] = askActions(soft);
    expect(action?.needs).toBe(10);
    expect(action?.request("Known problem")).toEqual({
      kind: "waive_gate",
      gate: "lint",
      artifactHash: HASH,
      reason: "Known problem",
    });
    const hard = { ...lint, enforcement: "hard_mandatory" };
    expect(askActions(item({ kind: "override_request", gate: hard, actions: waive }))).toEqual([]);
  });

  it("offers nothing the server disabled, and no retry that needs more than a retry", () => {
    const retry = { id: "retry", label: "Retry" };
    const blocked = (reason: string, action: object = retry) =>
      askActions(item({ kind: "blocked", blocked: { reason }, actions: [action] })).map(
        (a) => a.id,
      );
    expect(blocked("gate_error")).toEqual(["retry"]);
    expect(blocked("gate_error", { ...retry, disabledReason: "Not yours" })).toEqual([]);
    expect(blocked("outcome_unknown")).toEqual([]);
    expect(blocked("budget_exceeded")).toEqual([]);
  });

  it("sorts the rows into their tabs", () => {
    const ask = item({ id: "i2", kind: "question", question: { questionId: "q", text: "?" } });
    expect(rowsIn("approvals", [row, ask]).map((r) => r.id)).toEqual(["i1"]);
    expect(rowsIn("blocked", [row, ask]).map((r) => r.id)).toEqual(["i2"]);
    expect(rowsIn("permissions", [row, ask])).toEqual([]);
  });
});

describe("Away Mode", () => {
  const policy: Away = {
    version: "7",
    repo: "acme/shop",
    enabled: false,
    until: null,
    rules: [
      { label: "Production", effect: "hold", recipient: null, locked: true },
      { label: "Low risk", effect: "notify", recipient: "ana", locked: false },
    ],
    summary: [{ label: "Held", count: 1, runIds: ["r_9"] }],
    notifyChannels: ["web"],
    allowAutoProceedTiers: [],
    holdProtectedPaths: true,
  };
  const draft = awayDraft(policy);

  it("saves on the version that was read and no other", () => {
    expect(awayRequest(policy, { ...draft, enabled: true })).toEqual({ ...policy, enabled: true });
    expect(awayRequest({ ...policy, version: "8" }, draft)).toBeNull();
  });

  it("never changes a locked rule, whatever the draft says", () => {
    const rules = policy.rules.map((r) => ({
      ...r,
      effect: "delegate" as const,
      recipient: "bo",
      locked: false,
    }));
    const next = awayRequest(policy, { ...draft, rules });
    expect(next?.rules[0]).toEqual(policy.rules[0]);
    expect(next?.rules[1]).toMatchObject({ effect: "delegate", recipient: "bo", locked: false });
  });

  it("says what would change and what is still wrong", () => {
    const next = { ...policy, enabled: true, holdProtectedPaths: false };
    expect(awayChanges(policy, policy)).toEqual([]);
    expect(awayChanges(policy, next)).toEqual([
      "Away Mode: on",
      "Hold changes to protected paths: no",
    ]);
    expect(awayProblem({ ...next, until: new Date(NOW).toISOString() }, NOW)).not.toBeNull();
    expect(awayProblem({ ...next, until: new Date(NOW + 1000).toISOString() }, NOW)).toBeNull();
    const nobody = [
      { label: "Low risk", effect: "delegate" as const, recipient: null, locked: false },
    ];
    expect(awayProblem({ ...next, rules: nobody }, NOW)).toContain("Low risk");
  });

  it("isn't on once its end has passed", () => {
    const inbox = (away: Away) => text({ variant: "inbox", away });
    expect(inbox({ ...policy, enabled: true, until: "2001-01-01T00:00:00Z" })).toContain("ended");
    expect(inbox({ ...policy, enabled: true })).toContain("until you turn it off");
    expect(text({ variant: "inbox" })).toContain("Away Mode isn't available here");
  });
});

describe("what the drawer shows", () => {
  it("shows the whole hash, the commits and who may decide", () => {
    const shown = text();
    for (const part of [HASH, base, head, "owners: 0 of 2", "Unverified"])
      expect(shown).toContain(part);
  });

  it("shows both versions once a newer one exists, and one way on", () => {
    const shown = text({ detail: detail({ artifacts: [artifact({ supersededBy: HASH2 })] }) });
    expect(shown).toContain("The code changed after you opened this.");
    expect(shown).toContain(HASH2);
    expect(shown).toContain("Load the new version");
  });

  it("never shows one row's review under another row", () => {
    const other = item({
      id: "i9",
      approval: { approvalId: "ap9", quorum: { required: 1, received: 0 } },
    });
    const shown = html({ rows: [row, other], selectedId: "i9" });
    expect(keys(shown)).toEqual([]);
    expect(textOf(shown)).toContain("This review isn't loaded");
  });

  it("doesn't pick another item when the chosen one is gone", () => {
    const shown = text({ rows: [], selectedId: "i1", approval: null, reviewed: null });
    expect(shown).toContain("no longer waiting");
  });

  it("has no way to decide about several approvals", () => {
    const shown = text({ variant: "inbox", rows: [row, { ...row, id: "i2" }] });
    expect(shown).not.toMatch(/approve all|select all/i);
  });

  it("offers only the permission choices that were advertised", () => {
    const grant = {
      id: "g1",
      repo: "acme/shop",
      actor: "agent",
      operation: "network",
      reason: "Install",
      expiresAt: null,
      allowed: ["once", "deny"] as const,
      status: "pending" as const,
    };
    const shown = text({ variant: "inbox", tab: "permissions", grants: [grant] });
    expect(shown).toContain("Allow once");
    expect(shown).not.toContain("Always allow");
    expect(text({ variant: "inbox", tab: "permissions" })).toContain("aren't available here");
  });
});
