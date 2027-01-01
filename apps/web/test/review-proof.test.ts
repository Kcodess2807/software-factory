/**
 * The proof of one version: what the summary leads with, which numbers it takes, where a tour may
 * lead, and that no picture is shown before its bytes are checked.
 */
import type { EvidenceCard, GateRow, RunDetailResponse } from "@agentrail/contracts";
import * as fc from "fast-check";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  CognitiveTourPanel,
  marksOf,
  stepStop,
  type Props as TourProps,
  tourKey,
} from "../src/components/factory/CognitiveTourPanel.tsx";
import {
  blastOf,
  factText,
  headlineOf,
  PyramidSummaryCard,
  type Props as SummaryProps,
} from "../src/components/factory/PyramidSummaryCard.tsx";
import {
  type Brief,
  checkKey,
  disclosureOf,
  executionHref,
  parsePlace,
  placeHash,
  type ReviewKey,
  readBrief,
  readTour,
  type Stop,
  scopeChange,
  scopeKeyOf,
  summaryOf,
  type Tour,
  targetOf,
  tourGaps,
} from "../src/components/factory/ReviewProof.ts";
import {
  captureOf,
  checkPng,
  groupCaptures,
  ScreenshotProofCard,
} from "../src/components/factory/ScreenshotProofCard.tsx";
import { inviteCaptures } from "../src/data/demo/invite-captures.ts";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import { landingOf, newKey } from "../src/screens/factory/RunScreen.tsx";
import { type changeOf, hunksOf } from "../src/screens/factory/run.ts";
import { HASH, HASH2, manualScheduler } from "./helpers.ts";
import { textOf } from "./wave4-render.ts";

const EVIDENCE = `sha256:${"e".repeat(64)}`;
const TOUR = `sha256:${"d".repeat(64)}`;
const base = "1".repeat(40);
const head = "2".repeat(40);
const EXECUTION = "https://app.agentrail.co/executions/10000000-0000-4000-8000-000000000001";

const gate = (over: Partial<GateRow> = {}): GateRow => ({
  name: "tests",
  kind: "command",
  enforcement: "hard_mandatory",
  state: "done",
  result: "pass",
  artifactHash: HASH,
  ...over,
});
const card = (gates: GateRow[], over: Partial<EvidenceCard> = {}): EvidenceCard =>
  ({
    runId: "r_1",
    evidenceHash: EVIDENCE,
    approving: [{ name: "change", type: "git/change", hash: HASH }],
    gates,
    gateSummary: { total: gates.length },
    claims: [],
    ...over,
  }) as unknown as EvidenceCard;
const key = { evidenceHash: EVIDENCE, artifactHash: HASH };
const tests = {
  ...key,
  kind: "tests",
  gate: "tests",
  passed: 41,
  failed: 0,
  skipped: 1,
  total: 42,
};
const brief = (facts: object[], over: object = {}) => ({
  evidenceHash: EVIDENCE,
  affected: ["src/invites.ts"],
  rationale: [{ source: "verifier", text: "Ready" }],
  facts,
  ...over,
});
const scope = (over: Partial<ReviewKey> = {}): ReviewKey => ({
  viewerId: "me",
  repo: "acme/web",
  worktree: null,
  runId: "r_1",
  stage: { id: "review", attempt: 1 },
  approvalId: "ap1",
  bindings: [{ name: "change", hash: HASH }],
  revisions: [{ runId: "r_1", hash: HASH, baseSha: base, headSha: head }],
  evidenceHashes: [EVIDENCE],
  ...over,
});

/** Runs something as a page would that has only this much of Web Crypto, as on plain HTTP. */
async function withCrypto(value: object | undefined, run: () => unknown) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  if (!original) throw new Error("missing crypto");
  Object.defineProperty(globalThis, "crypto", { configurable: true, value });
  try {
    await run();
  } finally {
    Object.defineProperty(globalThis, "crypto", original);
  }
}

describe("the key of one act", () => {
  // What the server takes as an idempotency key
  const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

  it("is new each time, with or without a secure page", async () => {
    const { crypto } = globalThis;
    const getRandomValues = crypto.getRandomValues.bind(crypto);
    for (const has of [crypto, { getRandomValues }, {}, undefined])
      await withCrypto(has, () => {
        const made = Array.from({ length: 50 }, newKey);
        expect(new Set(made).size).toBe(50);
        for (const key of made) expect(key).toMatch(ID);
        if (has !== crypto) for (const key of made) expect(key).toMatch(/^[0-9a-f]{32}$/);
      });
  });
});

describe("one pinned version", () => {
  it("is the same only while nothing in it moved", () => {
    expect(scopeChange(scope(), scope())).toBeNull();
    expect(scopeKeyOf(scope())).not.toBe(scopeKeyOf(scope({ viewerId: "someone else" })));
  });

  it("tells new evidence from a new version and from a moved branch", () => {
    const fresh = `sha256:${"f".repeat(64)}`;
    expect(scopeChange(scope(), scope({ evidenceHashes: [fresh] }))).toMatchObject({
      replacement: fresh,
      evidenceOnly: true,
    });
    expect(
      scopeChange(scope(), scope({ bindings: [{ name: "change", hash: HASH2 }] })),
    ).toMatchObject({ replacement: HASH2, evidenceOnly: false });
    const moved = scope({
      revisions: [{ runId: "r_1", hash: HASH, baseSha: head, headSha: head }],
    });
    expect(scopeChange(scope(), moved)).toMatchObject({ replacement: null, evidenceOnly: false });
    expect(scopeChange(scope(), scope({ approvalId: "ap2" }))).not.toBeNull();
  });
});

describe("the server's numbers", () => {
  const read = (facts: object[], gates = [gate()]) => readBrief(brief(facts), card(gates))?.facts;

  it("are taken when they say the same as the check", () => {
    expect(read([tests])).toEqual([tests]);
  });

  it("are left out when they contradict the check, don't add up or are for something else", () => {
    expect(read([{ ...tests, total: 43 }])).toEqual([]);
    expect(read([{ ...tests, passed: 40, failed: 1 }])).toEqual([]);
    expect(read([{ ...tests, passed: -1, total: 0 }])).toEqual([]);
    expect(read([{ ...tests, artifactHash: HASH2 }])).toEqual([]);
    expect(read([{ ...tests, gate: "other" }])).toEqual([]);
    expect(read([tests], [gate({ state: "running", result: undefined })])).toEqual([]);
    expect(read([tests, { ...tests }])).toEqual([]);
    const judge = { ...key, kind: "judge", gate: "tests", outcome: "pass", attempt: 1 };
    expect(read([judge])).toEqual([]);
    expect(read([judge], [gate({ kind: "llm_judge", result: "fail" })])).toEqual([]);
    expect(read([judge], [gate({ kind: "llm_judge" })])).toEqual([judge]);
  });

  it("come from this card's own summary or not at all", () => {
    expect(readBrief(brief([], { evidenceHash: HASH2 }), card([gate()]))).toBeNull();
    expect(readBrief(undefined, card([gate()]))).toBeNull();
  });

  it("never count a skipped test as one that passed", () => {
    expect(factText(readBrief(brief([tests]), card([gate()]))?.facts[0] as never)).toBe(
      "41/42 passed · 1 skipped",
    );
  });
});

describe("the summary", () => {
  const fine = { ok: true, blockers: [], warnings: [] };
  it("leads with a failure before anything that is still running", () => {
    const proof = { ok: false, blockers: ["lint: Running.", "tests: Failed."], warnings: [] };
    expect(headlineOf([card([gate()])], proof, false)).toEqual({
      tone: "fail",
      text: "tests: Failed.",
      more: 1,
    });
    expect(
      headlineOf([card([gate()])], { ...proof, blockers: ["lint: Waiting to run."] }, false).text,
    ).toBe("Checks running");
  });

  it("doesn't claim a decision the server didn't make", () => {
    expect(headlineOf([card([gate()])], fine, false).text).toBe("Checks passed");
    expect(headlineOf([card([])], fine, true).text).toBe("Plan review requested");
    expect(headlineOf([card([gate()])], { ...fine, warnings: ["x"] }, false).tone).toBe("waiting");
  });

  it("counts one change once and says what isn't known", () => {
    const stat = { diffStat: { files: 2, added: 5, removed: 1 } };
    expect(blastOf([card([], stat), card([], stat)], [])).toEqual({
      files: 2,
      added: 5,
      removed: 1,
      guarded: null,
      affected: null,
    });
    expect(blastOf([card([])], []).files).toBeNull();
  });

  const props = (over: Partial<SummaryProps> = {}): SummaryProps => ({
    scope: scope(),
    state: { kind: "active" },
    placement: "run",
    detail: { run: { id: "r_1" }, evidence: [card([gate()])] } as unknown as RunDetailResponse,
    briefs: [readBrief(brief([tests]), card([gate()])) as Brief],
    proof: fine,
    onOpenArtifact: () => {},
    onOpenGate: () => {},
    onReload: () => {},
    ...over,
  });
  const html = (over: Partial<SummaryProps> = {}) =>
    renderToStaticMarkup(createElement(PyramidSummaryCard, props(over)));

  it("shows what is reported and names what isn't", () => {
    const text = textOf(html());
    expect(text).toContain("41/42 passed · 1 skipped");
    expect(text).toContain("Risk unknown");
    expect(text.match(/Not reported/g)).toHaveLength(2);
  });

  it("drops the old verdict once the evidence changed", () => {
    const text = textOf(
      html({ state: { kind: "stale", reason: "It moved.", replacement: HASH2 } }),
    );
    expect(text).toContain("Evidence changed");
    expect(text).toContain(EVIDENCE);
    expect(text).toContain(HASH2);
    expect(text).not.toContain("41/42");
  });
});

/* ------------------------------------------------------------------ the tour */

const stop = (over: Partial<Stop>): Stop => ({
  id: "intent",
  kind: "intent",
  title: "Trim invites",
  summary: "Accept pasted addresses.",
  source: "agent",
  ...over,
});
const stops: Stop[] = [
  stop({}),
  stop({
    id: "h1",
    kind: "hunk",
    source: "verifier",
    target: { path: "src/a.ts", hunkId: "h1", artifactHash: HASH },
  }),
  stop({ id: "proof:tests", kind: "proof", gate: "tests", source: "verifier" }),
  stop({ id: "risk", kind: "risk", source: "policy" }),
];
const tour: Tour = { hash: TOUR, evidenceHash: EVIDENCE, artifactHash: HASH, stops };

describe("the tour", () => {
  it("is taken whole, for this version only", () => {
    expect(readTour(tour, card([gate()]), HASH)).toEqual({ tour, problem: null });
    expect(readTour(undefined, card([gate()]), HASH)).toEqual({ tour: null, problem: null });
    expect(readTour(tour, card([gate()]), HASH2).problem).toContain("another version");
    const twice = { ...tour, stops: [...stops.slice(0, 2), stops[1], ...stops.slice(2)] };
    expect(readTour(twice, card([gate()]), HASH)).toMatchObject({ tour: null });
    expect(tourGaps({ ...tour, stops: [stops[0], stops[3]] })).toHaveLength(2);
  });

  it("moves one stop at a time and never wraps", () => {
    expect(stepStop(stops, "intent", 1)).toBe("h1");
    expect(stepStop(stops, "intent", -1)).toBeUndefined();
    expect(stepStop(stops, "risk", 1)).toBeUndefined();
  });

  it("listens to J and K, and not to someone who types or holds a modifier", () => {
    expect(tourKey({ key: "j" }, false)).toBe(1);
    expect(tourKey({ key: "K" }, false)).toBe(-1);
    expect(tourKey({ key: "j" }, true)).toBeUndefined();
    for (const off of ["repeat", "ctrlKey", "metaKey", "altKey", "shiftKey", "isComposing"])
      expect(tourKey({ key: "j", [off]: true }, false)).toBeUndefined();
  });

  it("counts marks of its own stops only", () => {
    expect(marksOf(tour, new Set(["h1", "gone"]))).toBe(1);
  });

  it("leads only where a stop says, with a reason where it can't", () => {
    expect(targetOf(stops[0], true)).toEqual({ to: "plan" });
    expect(targetOf(stops[0], false)).toMatchObject({ to: null });
    expect(targetOf(stops[1], false)).toEqual({ to: "hunk", path: "src/a.ts", hunkId: "h1" });
    expect(targetOf(stops[2], false)).toEqual({ to: "gate", gate: "tests" });
    expect(targetOf(stops[3], true)).toMatchObject({ to: null });
  });

  it("puts ids in a link and reads back nothing else", () => {
    for (const p of [
      { kind: "stop", tour: TOUR, stop: "proof:tests" },
      { kind: "gate", evidence: EVIDENCE, gate: "tests" },
    ] as const)
      expect(parsePlace(`#${placeHash(p)}`)).toEqual(p);
    for (const bad of [
      "",
      `tour=${TOUR}`,
      `tour=${TOUR}&stop=../x`,
      `tour=${TOUR}&stop=h1&path=src`,
      `tour=sha256:12&stop=h1`,
      `evidence=${EVIDENCE}&gate=Tests`,
    ])
      expect(parsePlace(bad)).toBeNull();
    fc.assert(
      fc.property(fc.string(), (s) => {
        const p = parsePlace(s);
        return p === null || placeHash(p) === s.replace(/^#/, "");
      }),
    );
  });

  const props = (over: Partial<TourProps> = {}): TourProps => ({
    scope: scope(),
    state: { kind: "active" },
    tour,
    problem: null,
    activeId: "h1",
    reviewedIds: new Set(["intent"]),
    open: true,
    returned: null,
    onOpen: () => {},
    onActivate: () => {},
    onReviewed: () => {},
    targetFor: (s) => targetOf(s, false),
    hrefFor: (s) => `/runs/r_1#${placeHash({ kind: "stop", tour: TOUR, stop: s.id })}`,
    onNavigate: () => {},
    onReload: () => {},
    ...over,
  });
  const html = (over: Partial<TourProps> = {}) =>
    renderToStaticMarkup(createElement(CognitiveTourPanel, props(over)));

  it("shows one open stop, its real link and the marks", () => {
    const markup = html();
    expect(markup.match(/aria-current="step"/g)).toHaveLength(1);
    expect(markup).toContain(`href="/runs/r_1#tour=${TOUR}&amp;stop=h1"`);
    expect(textOf(markup)).toContain("1 of 4 stops reviewed");
  });

  it("locks when stale and says when there is none", () => {
    const stale = html({ state: { kind: "stale", reason: "It moved.", replacement: null } });
    expect(stale).not.toContain("Mark reviewed");
    expect(textOf(stale)).toContain("Load new version");
    expect(textOf(html({ tour: null }))).toContain("No walkthrough supplied.");
    expect(textOf(html({ tour: null }))).not.toContain("stops reviewed");
  });
});

describe("landing on a stop's lines", () => {
  const client = createFixtureClient({ scheduler: manualScheduler(), latency: 0 } as never);
  const load = async () => {
    const patch = await client.getPatchDiff?.("r_a05");
    if (!patch?.ok) throw new Error("no diff");
    const { revision, diff } = patch.value;
    const change = { revision, artifact: { hash: revision.hash } } as unknown as NonNullable<
      ReturnType<typeof changeOf>
    >;
    const own: Tour = {
      ...tour,
      artifactHash: revision.hash,
      stops: stops.map((s) =>
        s.target
          ? {
              ...s,
              target: {
                path: "test/invites/send.test.ts",
                hunkId: "h2",
                artifactHash: revision.hash,
              },
            }
          : s,
      ),
    };
    const lines = { data: { hunks: hunksOf(diff), exact: true }, loading: false, error: null };
    return { change, own, lines };
  };
  const at = { kind: "stop", tour: TOUR, stop: "h1" } as const;
  const active = { kind: "active" } as const;

  it("finds exactly the hunk the server numbered", async () => {
    const { change, own, lines } = await load();
    expect(landingOf(at, { state: active, tour: own }, change, lines)).toEqual({
      at: "here",
      path: "test/invites/send.test.ts",
      label: "hunk 1 of 1. Old lines 8, new lines 8–26",
    });
  });

  it("opens nothing in its place when anything doesn't match", async () => {
    const { change, own, lines } = await load();
    const go = (...a: Partial<Parameters<typeof landingOf>>) =>
      landingOf(
        a[0] === undefined ? at : a[0],
        a[1] ?? { state: active, tour: own },
        a[2] ?? change,
        a[3] ?? lines,
      ).at;
    expect(go({ ...at, tour: HASH2 })).toBe("missing");
    expect(go({ ...at, stop: "gone" })).toBe("missing");
    expect(go({ ...at, stop: "intent" })).toBe("missing");
    const other = { ...change, revision: { ...change.revision, hash: HASH2 } };
    expect(go(at, undefined, other)).toBe("missing");
    expect(go(at, undefined, undefined, { ...lines, data: { ...lines.data, exact: false } })).toBe(
      "missing",
    );
    expect(go(at, undefined, undefined, { ...lines, data: { hunks: [], exact: true } })).toBe(
      "missing",
    );
    const stale = { kind: "stale", reason: "", replacement: null } as const;
    expect(go(at, { state: stale, tour: own })).toBe("missing");
    expect(go(at, { state: { kind: "loading" }, tour: null })).toBe("wait");
    expect(go(at, undefined, undefined, { ...lines, data: undefined as never })).toBe("wait");
    expect(go(null)).toBe("none");
  });
});

/* ------------------------------------------------------------------ text and links */

describe("an evaluation's own text", () => {
  const row = (over: Partial<GateRow> = {}) =>
    gate({
      name: "invite",
      kind: "builtin.agentrail_simulation",
      summary: "secret ask",
      ...over,
    });
  const fact = (score: number | null) =>
    ({
      ...key,
      kind: "agentrail_eval",
      gate: "invite",
      score,
      unit: "/100",
      target: "candidate",
    }) as const;

  it("is shown only when the record says it isn't a holdout", () => {
    expect(disclosureOf(gate())).toBe("open");
    expect(disclosureOf(row())).toBe("unknown");
    expect(disclosureOf(row(), [fact(96)])).toBe("open");
    expect(disclosureOf(row(), [fact(null)])).toBe("holdout");
    expect(disclosureOf(row(), [fact(96)], { holdout: true })).toBe("holdout");
    const report = { hash: HASH, kind: "report" as const };
    expect(disclosureOf(row({ evidence: [{ ...report, url: EXECUTION }] }))).toBe("open");
    const held = { ...report, label: "Agentrail holdout execution 1" };
    expect(disclosureOf(row({ evidence: [held] }), [fact(96)])).toBe("holdout");
    expect(summaryOf(row())).toBeNull();
    expect(summaryOf(row(), [fact(96)])).toBe("secret ask");
  });

  it("links to one kind of address", () => {
    expect(executionHref(EXECUTION)).toBe(EXECUTION);
    expect(executionHref(`${EXECUTION}?attempt=2`)).toBe(`${EXECUTION}?attempt=2`);
    for (const bad of [
      undefined,
      EXECUTION.replace("https", "http"),
      EXECUTION.replace("app.agentrail.co", "app.agentrail.co.evil.example"),
      EXECUTION.replace("app.agentrail.co", "app.agentrail.co:8443"),
      EXECUTION.replace("https://", "https://user@"),
      `${EXECUTION}?attempt=0`,
      `${EXECUTION}?attempt=1&attempt=2`,
      `${EXECUTION}?next=https://example.com`,
      `${EXECUTION}#x`,
      ` ${EXECUTION}`,
      `${EXECUTION}\n`,
      "javascript:alert(1)",
    ])
      expect(executionHref(bad)).toBeNull();
  });
});

describe("two artifacts with a check of the same name", () => {
  const evaluation = (artifactHash: string, scorecard: string) =>
    gate({
      name: "invite",
      kind: "builtin.agentrail_simulation",
      artifactHash,
      evidence: [{ hash: scorecard, kind: "report", label: "Agentrail evaluation scorecard" }],
    });
  const open = evaluation(HASH, TOUR);
  const held = evaluation(HASH2, EVIDENCE);

  it("have a key and a fact each, whichever comes first", () => {
    expect(checkKey(open)).not.toBe(checkKey(held));
    // The same bytes under two names still differ by what was stored for each
    expect(checkKey(open)).not.toBe(checkKey({ ...open, evidence: held.evidence }));
    const fact = (artifactHash: string, score: number | null) =>
      ({
        evidenceHash: EVIDENCE,
        artifactHash,
        kind: "agentrail_eval",
        gate: "invite",
        score,
        unit: "/100",
        target: "candidate",
      }) as const;
    const facts = [fact(HASH, 96), fact(HASH2, null)];
    for (const order of [facts, [...facts].reverse()]) {
      expect(disclosureOf(open, order)).toBe("open");
      expect(disclosureOf(held, order)).toBe("holdout");
    }
    expect(disclosureOf(held, [facts[0]])).toBe("unknown");
  });
});

/* ------------------------------------------------------------------ screenshots */

const bytesOf = (base64: string) =>
  Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)).buffer as ArrayBuffer;
const digestOf = async (bytes: ArrayBuffer) =>
  `sha256:${Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("")}`;

describe("a screenshot", () => {
  const [before, after] = inviteCaptures;
  const link = (side: string | undefined, hash: string = before.hash, viewport = "520x188") => ({
    hash,
    kind: "screenshot" as const,
    capture: { viewport, side, sha256: hash, capturedAt: "2026-11-24T15:00:00Z" } as never,
  });

  it("is checked byte by byte against its recorded digest", async () => {
    const bytes = bytesOf(before.base64);
    expect(await checkPng(bytes, before.hash)).toEqual({ ok: true, width: 520, height: 188 });
    expect(await checkPng(bytes, after.hash)).toEqual({ ok: false, reason: "mismatch" });
    const bad = new Uint8Array(bytes.slice(0));
    bad[300] ^= 1;
    expect(await checkPng(bad.buffer, before.hash)).toEqual({ ok: false, reason: "mismatch" });
  });

  it("is checked just as well on a page without Web Crypto", async () => {
    const bytes = bytesOf(before.base64);
    const bad = new Uint8Array(bytes.slice(0));
    bad[300] ^= 1;
    await withCrypto({}, async () => {
      expect(await checkPng(bytes, before.hash)).toEqual({ ok: true, width: 520, height: 188 });
      expect(await checkPng(bad.buffer, before.hash)).toEqual({ ok: false, reason: "mismatch" });
      expect(await checkPng(bytes, after.hash)).toEqual({ ok: false, reason: "mismatch" });
    });
  });

  it("is refused when the right bytes aren't a still image", async () => {
    const refused = async (change: (file: number[]) => number[]) => {
      const { buffer } = new Uint8Array(change([...new Uint8Array(bytesOf(before.base64))]));
      return checkPng(buffer as ArrayBuffer, await digestOf(buffer as ArrayBuffer));
    };
    const no = { ok: false, reason: "unsupported" };
    expect(
      await refused(() => [...new TextEncoder().encode("<svg onload=alert(1)>".repeat(9))]),
    ).toEqual(no);
    expect(await refused((f) => f.slice(0, 400))).toEqual(no);
    // An animation's control chunk right after the header
    const moves = [0, 0, 0, 0, ...new TextEncoder().encode("acTL"), 0, 0, 0, 0];
    expect(await refused((f) => [...f.slice(0, 33), ...moves, ...f.slice(33)])).toEqual(no);
    expect(await refused((f) => f.with(16, 0x7f))).toEqual(no);
  });

  it("is compared only with exactly one other side at the same size", () => {
    const of = (...links: ReturnType<typeof link>[]) =>
      groupCaptures(links.flatMap((l) => captureOf(l) ?? []));
    expect(of(link("before"), link("after"))[0].pair).not.toBeNull();
    // The same picture on both sides is a pair too
    expect(of(link("before"), link("after", before.hash))[0].pair).not.toBeNull();
    expect(of(link("before"))[0].pair).toBeNull();
    expect(of(link("before"), link("after"), link("after", after.hash))[0].pair).toBeNull();
    expect(of(link("before"), link("after", after.hash, "390x844"))).toHaveLength(2);
  });

  it("without usable details is only named", () => {
    expect(captureOf({ hash: HASH, kind: "screenshot" })).toBeNull();
    expect(captureOf({ ...link("before"), hash: after.hash })).toBeNull();
    expect(captureOf(link("before", before.hash, "wide"))).toBeNull();
    const html = (attachments: object[], over: object = {}) =>
      renderToStaticMarkup(
        createElement(ScreenshotProofCard, {
          scope: scope(),
          state: { kind: "active" },
          card: card([], { attachments } as never),
          onReload: () => {},
          ...over,
        } as never),
      );
    expect(textOf(html([{ hash: HASH, kind: "screenshot" }]))).toContain(
      "Capture metadata unavailable",
    );
    // Nothing is drawn, or even linked, before it was checked
    const waiting = html([{ ...link("before"), url: "https://example.com/a.png" }]);
    expect(waiting).not.toContain("<img");
    expect(waiting).not.toContain("example.com");
    expect(textOf(waiting)).toContain("Expected SHA-256");
    expect(
      html([link("before")], { state: { kind: "stale", reason: "x", replacement: null } }),
    ).not.toContain(before.hash);
  });
});
