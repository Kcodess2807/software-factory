/**
 * Gates and publishing: nothing is green without proof for the exact version, what locks a commit
 * and a pull request, how files are staged, and what can be asked of CI Steward.
 */
import type { EvidenceCard, GateRow, RunDetailResponse } from "@agentrail/contracts";
import * as fc from "fast-check";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  approvalLocks,
  askPublish,
  askText,
  commitLocks,
  evidenceFor,
  GatesAndCommitPanel,
  gateVerdict,
  type Props,
  publishLocks,
  readinessOf,
  type Steward,
  sameAsk,
  stagesOf,
  stewardActions,
  stewardProblem,
  stewardText,
  toggleFile,
} from "../src/components/factory/GatesAndCommitPanel.tsx";
import type { Hunk } from "../src/components/factory/PatchDiffPane.tsx";
import { HASH, HASH2 } from "./helpers.ts";
import { textOf } from "./wave4-render.ts";

const revision = { runId: "r_1", hash: HASH, baseSha: "1".repeat(40), headSha: "2".repeat(40) };
const idle = { loading: false, pending: false, error: null, stale: false };
const gate = (over: Partial<GateRow> = {}): GateRow => ({
  name: "unit_tests",
  kind: "command",
  enforcement: "hard_mandatory",
  state: "done",
  result: "pass",
  artifactHash: HASH,
  ...over,
});
const waiver = {
  by: { kind: "user" as const, id: "ana" },
  reason: "Known false positive",
  at: "2026-11-24T15:00:00Z",
};
const card = (gates: GateRow[], over: Partial<EvidenceCard> = {}): EvidenceCard =>
  ({
    runId: "r_1",
    approving: [{ name: "change", type: "git/change", hash: HASH }],
    gates,
    gateSummary: { total: gates.length },
    claims: [{ text: "All cases are covered", verified: false }],
    ...over,
  }) as unknown as EvidenceCard;
const approval = (over = {}) => ({
  approvalId: "ap1",
  stage: { id: "review", attempt: 1 },
  policy: "code_owners",
  bindsTo: [{ name: "change", hash: HASH }],
  status: "satisfied",
  quorum: [{ group: "owners", required: 2, approvals: 1, eligible: [] }],
  ...over,
});
const detail = (over: object = {}): RunDetailResponse =>
  ({
    run: { id: "r_1" },
    evidence: [card([gate()])],
    events: [],
    approvals: [approval()],
    ...over,
  }) as unknown as RunDetailResponse;
const hunk = (id: string, over: Partial<Hunk> = {}): Hunk => ({
  id,
  path: "src/refund.ts",
  previousPath: null,
  accepted: true,
  included: true,
  rows: [],
  locked: null,
  ...over,
});
const steward = (over: Partial<Steward> = {}): Steward => ({
  scopeId: "acme/shop#42",
  generation: "g1",
  enabled: true,
  canStop: true,
  canEnable: true,
  attempts: [],
  state: "watching",
  attempt: 0,
  maxAttempts: 3,
  lastCommitSha: null,
  lastFailureReason: null,
  ...over,
});
const props = (over: Partial<Props> = {}): Props => ({
  tab: "gates",
  state: idle,
  revision,
  detail: detail(),
  evidence: null,
  artifact: {
    name: "change",
    type: "git/change",
    hash: HASH,
    stage: { id: "implement", attempt: 1 },
    createdAt: "2026-11-24T15:00:00Z",
  },
  hunks: [hunk("h1")],
  status: { branch: "x", ahead: 1, behind: 0, staged: 1, unstaged: 0, untracked: 0, conflicted: 0 },
  signer: "Ana Diaz <ana@example.com>",
  committed: { sha: revision.headSha, hash: HASH },
  publishBlockers: [],
  missingScanner: null,
  steward: null,
  onSelectPatch: async () => ({ ok: false, error: "unused" }),
  onCommit: () => {},
  onPublish: () => {},
  canCommit: true,
  canRerun: true,
  onAct: async () => ({ ok: true }),
  onSetup: () => {},
  onReview: () => {},
  onReload: () => {},
  ...over,
});
const html = (over: Partial<Props> = {}) =>
  renderToStaticMarkup(createElement(GatesAndCommitPanel, props(over)));
const text = (over: Partial<Props> = {}) => textOf(html(over));
/** The opening tag of the button that says this */
const button = (markup: string, label: string): string => {
  const end = markup.indexOf(`>${label}</`);
  expect(end).toBeGreaterThan(0);
  return markup.slice(markup.lastIndexOf("<button", end), end);
};
const off = (markup: string, label: string) => / disabled=/.test(button(markup, label));
const ready = readinessOf(card([gate()]), [HASH]);

describe("what a check proves", () => {
  it("counts only a pass or a recorded waiver on this version", () => {
    expect(gateVerdict(gate(), [HASH])).toMatchObject({ state: "pass", met: true });
    expect(gateVerdict(gate({ artifactHash: HASH2 }), [HASH])).toMatchObject({
      state: "blocked",
      met: false,
    });
    const soft = gate({ enforcement: "soft_mandatory", result: "waived" });
    expect(gateVerdict({ ...soft, waiver }, [HASH])).toMatchObject({ state: "waived", met: true });
    expect(gateVerdict(soft, [HASH])).toMatchObject({ state: "fail", met: false });
    expect(gateVerdict(gate({ result: "waived", waiver }), [HASH]).met).toBe(false);
  });

  it("fails what broke, never answered or answered nonsense", () => {
    expect(gateVerdict(gate({ result: "error" }), [HASH]).state).toBe("fail");
    expect(gateVerdict(gate({ result: undefined }), [HASH]).state).toBe("fail");
    expect(gateVerdict(gate({ result: "great" as never }), [HASH]).state).toBe("fail");
    expect(gateVerdict(gate({ result: "inconclusive" }), [HASH]).state).toBe("blocked");
    // A result that is there before the check is done doesn't count yet
    for (const state of ["pending", "running"] as const)
      expect(gateVerdict(gate({ state }), [HASH])).toMatchObject({ state: "running", met: false });
  });

  it("is ready exactly when every required check is met", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            enforcement: fc.constantFrom<GateRow["enforcement"]>(
              "shadow",
              "advisory",
              "soft_mandatory",
              "hard_mandatory",
            ),
            result: fc.constantFrom<GateRow["result"]>(
              "pass",
              "fail",
              "error",
              "inconclusive",
              "waived",
              undefined,
            ),
            state: fc.constantFrom<GateRow["state"]>("pending", "running", "done"),
            artifactHash: fc.constantFrom(HASH, HASH2),
          }),
          { minLength: 1, maxLength: 5 },
        ),
        (rows) => {
          const gates = rows.map((r, i) => gate({ ...r, name: `g${i}` }));
          const required = gates.filter(
            (g) => g.enforcement === "soft_mandatory" || g.enforcement === "hard_mandatory",
          );
          const proven = required.every(
            (g) => g.state === "done" && g.result === "pass" && g.artifactHash === HASH,
          );
          expect(readinessOf(card(gates), [HASH]).ok).toBe(required.length > 0 && proven);
        },
      ),
    );
  });

  it("isn't ready without evidence, or with evidence of another version or missing results", () => {
    expect(readinessOf(null, [HASH]).ok).toBe(false);
    expect(readinessOf(card([gate()]), [HASH2]).ok).toBe(false);
    expect(readinessOf(card([]), [HASH]).ok).toBe(false);
    const short = card([gate()], { gateSummary: { total: 3 } as EvidenceCard["gateSummary"] });
    expect(readinessOf(short, [HASH]).blockers).toEqual(["2 check results missing."]);
    const server = card([gate()], { readiness: { state: "not_ready", headline: "Conflicts" } });
    expect(readinessOf(server, [HASH]).blockers).toEqual(["Conflicts."]);
  });

  it("warns about an advisory failure without blocking", () => {
    const r = readinessOf(
      card([gate(), gate({ name: "ai", enforcement: "advisory", result: "fail" })]),
      [HASH],
    );
    expect(r).toEqual({ ok: true, blockers: [], warnings: ["ai: Failed."] });
  });

  it("reads the newest evidence of a version", () => {
    const old = card([gate()], { evidenceHash: "old" });
    const now = card([gate()], { evidenceHash: "now" });
    expect(evidenceFor([now, old], "r_1", HASH)).toBe(now);
    expect(evidenceFor([now], "r_1", HASH2)).toBeNull();
  });

  it("never counts another run's evidence, not even for the same hash", () => {
    const foreign = card([gate()], { runId: "r_2" });
    expect(evidenceFor([foreign], "r_1", HASH)).toBeNull();
    for (const over of [
      { detail: detail({ evidence: [] }), evidence: foreign },
      { detail: detail({ evidence: [foreign] }) },
      // The details on screen are another run's
      { detail: detail({ run: { id: "r_2" } }), evidence: card([gate()]) },
    ]) {
      expect(text(over)).not.toContain("Required checks passed");
      expect(text(over)).toContain("There is no evidence for this version.");
      expect(off(html({ tab: "commit", ...over }), "Push &amp; open draft PR")).toBe(true);
    }
    // This run's own card still counts when it comes on its own
    const own = { detail: detail({ evidence: [] }), evidence: card([gate()]) };
    expect(text(own)).toContain("Required checks passed");
  });
});

describe("the missing scanner", () => {
  const scan = gate({ name: "secret_scan", kind: "builtin.secret_scan", result: "error" });

  it("blocks and leads to Setup, and installs nothing", () => {
    expect(gateVerdict(scan, [HASH], "secret_scan").state).toBe("blocked");
    const shown = text({
      detail: detail({ evidence: [card([scan])] }),
      missingScanner: "secret_scan",
    });
    expect(shown).toContain("Fix gitleaks");
    expect(shown).toContain("Install the pinned gitleaks");
    expect(shown).toContain("Nothing is installed from this page");
  });

  it("isn't offered for a secret that was found", () => {
    const found = {
      ...scan,
      result: "fail" as const,
      findings: [{ severity: "high" as const, message: "A key" }],
    };
    expect(gateVerdict(found, [HASH], "secret_scan").state).toBe("fail");
    const shown = text({
      detail: detail({ evidence: [card([found])] }),
      missingScanner: "secret_scan",
    });
    expect(shown).not.toContain("Fix gitleaks");
  });
});

describe("staging files", () => {
  const some = [
    hunk("a"),
    hunk("b", { included: false }),
    hunk("c", { accepted: false, included: false }),
  ];

  it("reads a file's box from its accepted hunks", () => {
    expect(stagesOf(some)).toEqual([
      { path: "src/refund.ts", accepted: ["a", "b"], included: ["a"], locked: false },
    ]);
  });

  it("brings back what was in, not what had been left out", () => {
    const [file] = stagesOf(some);
    if (!file) throw new Error("no file");
    const out = toggleFile(file, undefined);
    expect(out).toEqual({ include: [], remember: ["a"] });
    const empty = { ...file, included: [] };
    expect(toggleFile(empty, out.remember).include).toEqual(["a"]);
    // Hunks that are gone can't come back, and without a memory everything accepted does
    expect(toggleFile(empty, ["gone"]).include).toEqual(["a", "b"]);
    expect(toggleFile(empty, undefined).include).toEqual(["a", "b"]);
  });
});

describe("committing", () => {
  const form = { message: "Raise the limit", attested: true };
  const open = props({ committed: null });

  it("needs proof, a signer who agrees, a message and something staged", () => {
    expect(commitLocks(open, form, ready)).toEqual([]);
    const failing = readinessOf(card([gate({ result: "fail" })]), [HASH]);
    expect(commitLocks(open, form, failing)).toEqual(["unit_tests: Failed."]);
    expect(commitLocks(open, { ...form, attested: false }, ready).length).toBe(1);
    expect(commitLocks(open, { ...form, message: " \n" }, ready).length).toBe(1);
    expect(commitLocks({ ...open, signer: null }, form, ready).length).toBe(1);
    expect(commitLocks({ ...open, status: null }, form, ready).length).toBe(1);
    expect(commitLocks({ ...open, canCommit: false }, form, ready).length).toBe(1);
    expect(commitLocks({ ...open, onCommit: undefined }, form, ready).length).toBe(1);
    const none = { ...open, hunks: [hunk("a", { included: false })] };
    expect(commitLocks(none, form, ready)).toEqual(["Nothing is staged."]);
  });

  it("doesn't commit the same version twice", () => {
    expect(commitLocks(props(), form, ready)[0]).toContain("already committed");
  });

  it("shows who signs off and never ticks the box for them", () => {
    const shown = html({ tab: "commit", committed: null });
    expect(textOf(shown)).toContain("Signed-off-by: Ana Diaz <ana@example.com>");
    const box = shown.slice(0, shown.indexOf("I certify")).lastIndexOf("<input");
    expect(shown.slice(box, shown.indexOf(">", box))).not.toContain("checked");
    expect(off(shown, "Commit with sign-off")).toBe(true);
  });
});

describe("publishing", () => {
  it("is open only when everything known agrees", () => {
    expect(publishLocks(props(), ready)).toEqual([]);
    expect(off(html({ tab: "commit" }), "Push &amp; open draft PR")).toBe(false);
  });

  it("locks on each thing that is missing, unknown or about another version", () => {
    const cases: Partial<Props>[] = [
      { publishBlockers: null },
      { publishBlockers: ["The base moved."] },
      { committed: null },
      { committed: { sha: revision.headSha, hash: HASH2 } },
      { committed: { sha: "9".repeat(40), hash: HASH } },
      { status: null },
      { hunks: [] },
      { onPublish: undefined },
      { steward: steward({ state: "fixing", attempt: 1 }) },
      { detail: detail({ approvals: [approval({ status: "open" })] }) },
      { detail: detail({ approvals: [approval({ status: "invalidated" })] }) },
      { detail: detail({ evidence: [card([gate({ result: "error" })])] }) },
      { detail: detail({ evidence: [] }) },
      { state: { ...idle, stale: true } },
      { state: { ...idle, pending: true } },
      { state: { ...idle, error: "offline" } },
      { artifact: { ...props().artifact, supersededBy: HASH2 } },
    ];
    for (const over of cases)
      expect([over, off(html({ tab: "commit", ...over }), "Push &amp; open draft PR")]).toEqual([
        over,
        true,
      ]);
  });

  it("pushes to the pull request there is", () => {
    const artifact = {
      ...props().artifact,
      pullRequest: { number: 42, url: "javascript:alert(1)" },
    };
    const shown = html({ tab: "commit", artifact });
    expect(textOf(shown)).toContain("Push to pull request #42");
    expect(shown).not.toContain("javascript:");
  });

  it("confirms exactly what it sends, and nothing once the destination changed", () => {
    const sha = revision.headSha;
    const asked = askPublish(props(), sha);
    expect(asked.intent).toEqual({ revision, commit: sha, target: "draft" });
    expect(askText(asked).title).toBe("Push and open a draft pull request?");
    expect(sameAsk(asked, askPublish(props(), sha))).toBe(true);

    // A pull request turned up at the same revision while the draft was being confirmed
    const pullRequest = { number: 42, url: "https://example.com/pull/42" };
    const found = askPublish(props({ artifact: { ...props().artifact, pullRequest } }), sha);
    expect(sameAsk(asked, found)).toBe(false);
    expect(found.intent.target).toBe("existing");
    const other = { ...asked, intent: { ...asked.intent, target: "existing" as const } };
    expect(sameAsk(asked, other)).toBe(false);
    expect(askText(found).title).toBe("Push to pull request #42?");
    // What was asked still says what it would send
    expect(askText(asked).title).not.toContain("#42");

    const status = props().status;
    if (!status) throw new Error("no status");
    const pr = { number: 43, url: "https://example.com/pull/43" };
    for (const now of [
      askPublish(props({ status: { ...status, pr } }), sha),
      askPublish(props({ status: { ...status, branch: "other" } }), sha),
      askPublish(props(), "9".repeat(40)),
      askPublish(props({ revision: { ...revision, hash: HASH2 } }), sha),
    ])
      expect(sameAsk(found, now) || sameAsk(asked, now)).toBe(false);
  });

  it("listens to the newest approval of each policy, on this version only", () => {
    const at = (approvals: object[]) => approvalLocks(detail({ approvals }), HASH);
    expect(at([approval({ status: "changes_requested" }), approval()])).toEqual([]);
    expect(at([approval({ status: "open" })])).toEqual(["code_owners: 1 of 2 from owners."]);
    const plan = approval({ status: "open", bindsTo: [{ name: "plan", hash: HASH2 }] });
    expect(at([plan])).toEqual([]);
  });
});

describe("CI Steward", () => {
  it("shows the state in words with the attempts it has", () => {
    expect(stewardText(steward({ state: "fixing", attempt: 2 })).text).toBe("Fixing 2/3");
    expect(stewardText(steward({ state: "new" as never })).tone).toBe("fail");
    const shown = text({
      tab: "commit",
      steward: steward({
        state: "exhausted",
        attempt: 3,
        attempts: [
          {
            number: 3,
            headSha: "4".repeat(40),
            artifactHash: null,
            outcome: "still_failing",
            summary: "Fixed a type",
            startedAt: "2026-11-24T15:00:00Z",
            finishedAt: null,
          },
        ],
      }),
      onSteward: async () => ({ ok: false, error: "unused" }),
    });
    expect(shown).toContain("Exhausted");
    expect(shown).toContain("3 of 3 attempts");
    expect(shown).toContain("a person has to look at this");
    expect(shown).toContain("still failing");
  });

  it("never hands out more attempts", () => {
    expect(stewardActions(steward({ state: "exhausted", attempt: 3 })).resume).toBe(false);
    expect(stewardActions(steward({ state: "stopped", attempt: 3 })).resume).toBe(false);
    expect(stewardActions(steward({ state: "paused", attempt: 2 })).resume).toBe(true);
    expect(stewardActions(steward({ state: "paused", canEnable: false })).resume).toBe(false);
  });

  it("can be stopped whenever it may still act", () => {
    for (const state of ["watching", "fixing", "checking", "paused", "error"] as const)
      expect(stewardActions(steward({ state })).stop).toBe(true);
    for (const state of ["off", "stopping", "stopped"] as const)
      expect(stewardActions(steward({ state })).stop).toBe(false);
  });

  it("can be stopped from a view that is locked", () => {
    const shown = html({
      tab: "commit",
      state: { ...idle, stale: true },
      steward: steward({ state: "fixing", attempt: 1 }),
      onSteward: async () => ({ ok: false, error: "unused" }),
    });
    expect(off(shown, "Stop")).toBe(false);
  });

  it("says when nothing was sent and when nobody knows", () => {
    expect(stewardProblem({ ok: false, error: "x", status: 409 }, "stop")).toContain(
      "changed since",
    );
    expect(stewardProblem({ ok: false, error: "Not yours", status: 403 }, "stop")).toContain(
      "refused",
    );
    expect(stewardProblem({ ok: false, error: "Offline" }, "stop")).toContain("may have arrived");
  });
});

describe("what the gates view shows", () => {
  it("keeps the agent's claims apart from what was checked", () => {
    const shown = text();
    expect(shown).toContain("What the agent says Unverified");
    expect(shown).toContain("Required checks passed");
  });

  it("never says passed for a version that isn't current", () => {
    for (const over of [
      { state: { ...idle, stale: true } },
      { artifact: { ...props().artifact, supersededBy: HASH2 } },
      { revision: { ...revision, hash: HASH2 } },
    ])
      expect(text(over)).not.toContain("Required checks passed");
  });

  it("offers a re-run only where it can be asked for", () => {
    expect(html()).toContain('aria-label="Re-run unit_tests"');
    expect(html({ canRerun: false })).not.toContain("Re-run unit_tests");
    expect(html({ state: { ...idle, stale: true } })).not.toContain("Re-run unit_tests");
    const running = detail({ evidence: [card([gate({ state: "running", result: undefined })])] });
    expect(html({ detail: running })).not.toContain("Re-run unit_tests");
    expect(html({ state: { ...idle, pending: true } })).not.toContain("Re-run unit_tests");
  });
});
