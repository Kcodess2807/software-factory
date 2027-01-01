// SPDX-License-Identifier: Apache-2.0
/**
 * The decision first, then its scope, then the proof, then everything behind it.
 *
 * It repeats what the recorded checks say and never adds them up into a verdict of its own. One
 * failed check anywhere leads, whatever else passed.
 */
import type {
  Binding,
  EvidenceCard,
  GateRow,
  RunDetailResponse,
  Sha256,
} from "@agentrail/contracts";
import { useEffect, useId, useRef, useState } from "react";
import { plural } from "../../lib/format.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { type EvalReads, evidenceFor, gateVerdict, isMandatory } from "./GatesAndCommitPanel.tsx";
import { HashLine } from "./PatchDiffPane.tsx";
import {
  type Brief,
  checkKey,
  EVAL_KIND,
  type Fact,
  type ReviewKey,
  type Props as ReviewProps,
  scopeKeyOf,
  summaryOf,
} from "./ReviewProof.ts";
import { Icon, LoadError, Status, type Tone } from "./ThreadWorkspace.tsx";

export interface Props extends ReviewProps {
  placement: "run" | "drawer";
  detail: RunDetailResponse;
  briefs: readonly Brief[];
  /** Scorecards as they were read, by `checkKey` */
  evals?: EvalReads["byCheck"];
  proof: { ok: boolean; blockers: readonly string[]; warnings: readonly string[] };
  onOpenArtifact: (binding: Binding) => void;
  onOpenGate: (evidenceHash: Sha256, gate: GateRow["name"]) => void;
}

/** Each pinned evidence bundle once, in the order of what it is about. */
export function cardsIn(detail: Pick<RunDetailResponse, "evidence">, scope: ReviewKey) {
  const cards = new Set<EvidenceCard>();
  for (const b of scope.bindings) {
    const card = evidenceFor(detail.evidence, scope.runId, b.hash, b.name);
    if (card && scope.evidenceHashes.includes(card.evidenceHash)) cards.add(card);
  }
  return [...cards];
}

const SIGN = {
  pass: "check",
  fail: "close",
  running: "play",
  waiting: "warn",
  neutral: "dash",
} as const;
const WAITS = /: (?:Waiting to run|Running)\.$/;
export type Headline = { tone: keyof typeof SIGN; text: string; more: number };

/** The one sentence on top: the strongest reason against, or what the server says when there is none. */
export function headlineOf(
  cards: readonly EvidenceCard[],
  proof: Props["proof"],
  openPlan: boolean,
): Headline {
  const ready = cards.find((c) => c.readiness)?.readiness;
  if (proof.blockers.length > 0) {
    const hard = proof.blockers.find(
      (b) =>
        !WAITS.test(b) &&
        !(ready?.state === "pending" && b.replace(/\.$/, "").endsWith(ready.headline)),
    );
    if (hard) return { tone: "fail", text: hard, more: proof.blockers.length - 1 };
    return { tone: "running", text: "Checks running", more: 0 };
  }
  if (cards.every((c) => c.gates.length === 0))
    return openPlan
      ? { tone: "waiting", text: "Plan review requested", more: 0 }
      : { tone: "neutral", text: "No checks are recorded for this version", more: 0 };
  return {
    tone: proof.warnings.length > 0 ? "waiting" : "pass",
    text:
      ready?.state === "ready"
        ? ready.headline
        : proof.warnings.length > 0
          ? `Required checks passed, ${plural(proof.warnings.length, "advisory warning")}`
          : "Checks passed",
    more: 0,
  };
}

export type Blast = {
  files: number | null;
  added: number;
  removed: number;
  /** Null: the records don't say which paths are protected */
  guarded: number | null;
  affected: string[] | null;
};
/** Files, lines and areas. Two cards about the same artifact are one change, counted once. */
export function blastOf(cards: readonly EvidenceCard[], briefs: readonly Brief[]): Blast {
  const byChange = new Map<string, EvidenceCard>();
  for (const c of cards) {
    const key = c.approving.map((a) => a.hash).join();
    if (!byChange.has(key)) byChange.set(key, c);
  }
  const changes = [...byChange.values()];
  const counted = changes.filter((c) => c.diffStat);
  const listed = changes.filter((c) => c.files);
  const areas = briefs.flatMap((b) => b.affected ?? []);
  const known = briefs.length > 0 && briefs.every((b) => b.affected !== null);
  return {
    files:
      counted.length === changes.length && counted.length > 0
        ? counted.reduce((n, c) => n + (c.diffStat?.files ?? 0), 0)
        : null,
    added: counted.reduce((n, c) => n + (c.diffStat?.added ?? 0), 0),
    removed: counted.reduce((n, c) => n + (c.diffStat?.removed ?? 0), 0),
    guarded:
      listed.length === changes.length && listed.length > 0
        ? listed.flatMap((c) => c.files ?? []).filter((f) => f.protected).length
        : null,
    affected: known ? [...new Set(areas)] : null,
  };
}

const TARGET = { candidate: "Candidate", deployed: "Deployed", local_replay: "Local replay" };
/** A fact in words. A skipped test is never one that passed. */
export function factText(f: Fact): string {
  switch (f.kind) {
    case "tests":
      return [
        `${f.passed}/${f.total} passed`,
        f.failed > 0 && `${f.failed} failed`,
        f.skipped > 0 && `${f.skipped} skipped`,
      ]
        .filter(Boolean)
        .join(" · ");
    case "agentrail_eval":
      return `${TARGET[f.target]} ${f.score === null ? "· score withheld" : `${f.score}${f.unit}`}`;
    case "judge":
      return `${f.outcome[0].toUpperCase()}${f.outcome.slice(1)} · attempt ${f.attempt}`;
  }
}

const GROUPS = [
  { kind: "tests", label: "Tests", gate: null },
  { kind: "agentrail_eval", label: "Agentrail eval", gate: EVAL_KIND },
  { kind: "judge", label: "Judge", gate: "llm_judge" },
] as const;
const factTone = (row: GateRow, hashes: readonly Sha256[]): Tone => {
  const v = gateVerdict(row, hashes);
  if (v.met) return v.state === "waived" ? "waiting" : "pass";
  if (v.state === "running") return "running";
  if (!isMandatory(row)) return "waiting";
  return v.state === "blocked" ? "blocked" : "fail";
};

export function PyramidSummaryCard(props: Props) {
  const { scope, state, detail, briefs, proof, placement, onReload } = props;
  const id = useId();
  const key = scopeKeyOf(scope);
  const [opened, setOpened] = useState<string | null>(null);
  const open = opened === key && state.kind === "active";
  const toggle = useRef<HTMLButtonElement>(null);
  const more = useRef<HTMLDivElement>(null);
  // A dialog takes Escape before React sees it, so the open part listens for itself
  useEffect(() => {
    const el = more.current;
    if (!open || !el) return;
    const close = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      setOpened(null);
      toggle.current?.focus();
    };
    el.addEventListener("keydown", close);
    return () => el.removeEventListener("keydown", close);
  }, [open]);

  const frame = (children: React.ReactNode, busy = false) => (
    <section
      className="sf-fv sf-rp sf-rp-sum"
      aria-labelledby={`${id}-title`}
      aria-busy={busy || undefined}
      data-placement={placement}
    >
      {children}
    </section>
  );
  const title = (text: string) => (
    <h3 id={`${id}-title`} className="sf-rp-sum__verdict">
      {text}
    </h3>
  );

  if (state.kind === "loading")
    return frame(
      <>
        <h3 id={`${id}-title`} className="sf-sr">
          Loading the summary
        </h3>
        <Skeleton height={20} width="60%" />
        <Skeleton height={48} />
      </>,
      true,
    );
  if (state.kind === "error")
    return frame(
      <>
        {title("The summary isn't available")}
        <LoadError text={state.message} onReload={onReload} />
      </>,
    );
  if (state.kind === "stale")
    return frame(
      <>
        {title("Evidence changed")}
        <div className="sf-fx-note sf-s sf-fv__lock" data-s="stale" role="alert">
          <Icon name="lock" />
          <div>
            <p>{state.reason}</p>
            {(scope.evidenceHashes.length > 0
              ? scope.evidenceHashes
              : scope.bindings.map((b) => b.hash)
            ).map((h) => (
              <HashLine key={h} label="As you opened it" hash={h} struck />
            ))}
            {state.replacement && <HashLine label="Now" hash={state.replacement} />}
          </div>
          <Button size="sm" onClick={onReload}>
            Load the new version
          </Button>
        </div>
      </>,
    );

  const cards = cardsIn(detail, scope);
  const openPlan = detail.approvals?.some(
    (a) =>
      a.status === "open" &&
      a.bindsTo.some((b) => scope.bindings.some((x) => x.name === b.name && x.hash === b.hash)),
  );
  if (cards.length === 0 && !(openPlan && proof.ok))
    return frame(
      <>
        {title("No evidence for this version")}
        {scope.bindings.map((b) => (
          <Button
            key={b.name}
            size="sm"
            variant="secondary"
            onClick={() => props.onOpenArtifact(b)}
          >
            View {b.name}
          </Button>
        ))}
      </>,
    );

  const hashes = scope.bindings.map((b) => b.hash);
  const head = headlineOf(cards, proof, openPlan === true);
  const blast = blastOf(cards, briefs);
  const tiers = new Set(cards.flatMap((c) => c.riskTier ?? []));
  const tier = cards.find((c) => c.riskTier)?.riskTier ?? detail.run.riskTier;
  const clash =
    tiers.size > 1 || (tier && detail.run.riskTier !== undefined && tier !== detail.run.riskTier);
  const facts = briefs.flatMap((b) => b.facts);
  const rows = cards.flatMap((card) => card.gates.map((row) => ({ card, row })));
  const claims = cards.flatMap((c) => c.claims);
  const scopeText = [
    blast.files !== null &&
      `${plural(blast.files, "file")}, ${blast.added} added, ${blast.removed} removed`,
    blast.guarded !== null &&
      (blast.guarded > 0 ? plural(blast.guarded, "protected path") : "no protected path"),
    blast.affected === null ? "Scope not reported" : plural(blast.affected.length, "affected path"),
  ]
    .filter(Boolean)
    .join(" · ");

  return frame(
    <>
      <div className="sf-rp-sum__head">
        <div role="status">
          <div className="sf-rp-sum__line">
            <span className="sf-s" data-s={head.tone}>
              <Icon name={SIGN[head.tone]} />
            </span>
            {title(head.text)}
          </div>
          {head.more > 0 && (
            <span className="sf-muted">{plural(head.more, "more blocker")} below</span>
          )}
        </div>
        <span className="sf-rp-sum__risk">
          <Status tone={tier === "high" ? "waiting" : "neutral"}>
            {tier ? `${tier} risk` : "Risk unknown"}
          </Status>
        </span>
      </div>
      <p className="sf-rp-sum__scope">{scopeText}</p>
      {clash && (
        <div className="sf-fx-note sf-s" data-s="waiting" role="alert">
          <Icon name="warn" /> <span>The records disagree about the risk. Reload to compare.</span>
          <Button size="sm" variant="secondary" onClick={onReload}>
            Reload
          </Button>
        </div>
      )}
      <dl className="sf-rp-sum__facts" aria-label="Proof">
        {GROUPS.map((g) => {
          const mine = facts.filter((f) => f.kind === g.kind);
          const waits = rows.some(({ row }) => row.kind === g.gate && row.state !== "done");
          return (
            <div key={g.kind}>
              <dt>{g.label}</dt>
              {mine.map((f) => {
                const row = rows.find(
                  (r) => r.row.name === f.gate && r.card.evidenceHash === f.evidenceHash,
                )?.row;
                return (
                  <dd key={`${f.evidenceHash}|${f.gate}`}>
                    <button
                      type="button"
                      className="sf-link"
                      aria-label={`${g.label}: ${factText(f)}. Open ${f.gate}`}
                      onClick={() => props.onOpenGate(f.evidenceHash, f.gate)}
                    >
                      {factText(f)}
                    </button>{" "}
                    {row && (
                      <Status tone={factTone(row, hashes)}>
                        {gateVerdict(row, hashes).met
                          ? row.result === "waived"
                            ? "Waived"
                            : "Pass"
                          : isMandatory(row)
                            ? "Blocks"
                            : "Advisory"}
                      </Status>
                    )}
                  </dd>
                );
              })}
              {mine.length === 0 && (
                <dd className="sf-muted">{waits ? "Running" : "Not reported"}</dd>
              )}
            </div>
          );
        })}
      </dl>
      <Button
        ref={toggle}
        size="sm"
        variant="ghost"
        className="sf-rp-sum__more"
        aria-expanded={open}
        aria-controls={`${id}-more`}
        onClick={() => setOpened(open ? null : key)}
      >
        {open ? "Hide rationale" : "Show rationale"}
      </Button>
      <div ref={more} id={`${id}-more`} hidden={!open} className="sf-rp-sum__why">
        {open && (
          <>
            {proof.blockers.length > 0 && (
              <section aria-label="Blockers">
                <h4>What stands in the way</h4>
                <ul className="sf-fv__plain">
                  {proof.blockers.map((b) => (
                    <li key={b}>{b}</li>
                  ))}
                </ul>
              </section>
            )}
            {proof.warnings.length > 0 && (
              <section aria-label="Warnings">
                <h4>Warnings that don't block</h4>
                <ul className="sf-fv__plain">
                  {proof.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </section>
            )}
            <section aria-label="Scope">
              <h4>Scope</h4>
              <ul className="sf-fv__plain">
                {briefs
                  .flatMap((b) => b.rationale)
                  .filter((r) => r.source !== "agent")
                  .map((r) => (
                    <li key={`${r.source}|${r.text}`}>
                      <Badge>{r.source === "policy" ? "Policy" : "Verifier"}</Badge> {r.text}
                    </li>
                  ))}
                {blast.affected?.map((p) => (
                  <li key={p}>
                    <code>{p}</code>
                  </li>
                ))}
              </ul>
            </section>
            {cards.map((c) => (
              <section key={c.evidenceHash} aria-label="Evidence">
                <h4>Evidence of {c.approving.map((a) => a.name).join(", ")}</h4>
                <p className="sf-muted">
                  {c.verifier
                    ? `Checked in ${c.verifier.isolation.replaceAll("_", " ")}${c.verifier.pool ? ` on ${c.verifier.pool}` : ""}`
                    : "Where it was checked isn't recorded"}
                  {c.verifiedAt &&
                    `, ${new Date(c.verifiedAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}`}
                </p>
                <HashLine label="Evidence" hash={c.evidenceHash} />
                {c.approving.map((a) => (
                  <HashLine key={a.name} label={a.name} hash={a.hash} />
                ))}
                <ul className="sf-fv__plain">
                  {c.gates.map((row) => {
                    const text = summaryOf(
                      row,
                      facts.filter((f) => f.evidenceHash === c.evidenceHash),
                      props.evals?.get(checkKey(row))?.scorecard,
                    );
                    return (
                      <li key={row.name}>
                        <Status tone={factTone(row, hashes)}>
                          {gateVerdict(row, hashes).text}
                        </Status>{" "}
                        <button
                          type="button"
                          className="sf-link"
                          onClick={() => props.onOpenGate(c.evidenceHash, row.name)}
                        >
                          {row.name}
                        </button>
                        {text && <span className="sf-muted"> {text}</span>}
                        {row.waiver && <span> Waived: {row.waiver.reason}</span>}
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
            {(claims.length > 0 ||
              briefs.some((b) => b.rationale.some((r) => r.source === "agent"))) && (
              <section aria-label="Agent claims">
                <h4>
                  Agent claims <Badge>Unverified</Badge>
                </h4>
                <ul className="sf-fv__plain">
                  {[
                    ...briefs
                      .flatMap((b) => b.rationale)
                      .filter((r) => r.source === "agent")
                      .map((r) => r.text),
                    ...claims.map((c) => c.text),
                  ].map((text) => (
                    <li key={text}>{text}</li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </div>
    </>,
  );
}
