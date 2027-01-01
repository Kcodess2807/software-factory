// SPDX-License-Identifier: Apache-2.0
/**
 * What an evaluation or a model judge found, and what it was run against.
 *
 * A candidate is the change itself, a deployment is the live product, and a replay is a recording.
 * They never stand in for each other. The check's own result decides; a score only explains it.
 * A holdout shows its id and its outcome, and nothing that would say what it asks.
 */
import {
  type EvalScorecardView,
  type FactoryEvent,
  type GateRow,
  type JudgeRetryRecord,
  parseEvalScorecard,
  type Sha256,
} from "@agentrail/contracts";
import { useId } from "react";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Skeleton } from "../ui/skeleton.tsx";
import { EVAL_KIND, executionHref, type Fact, type ReadState } from "./ReviewProof.ts";
import { Icon, LoadError, Status, type Tone } from "./ThreadWorkspace.tsx";

export type EvalTarget = EvalScorecardView["target"];
/** What a check is set up to do, as far as the configuration says. */
export type Configured = {
  enforcement: GateRow["enforcement"] | null;
} & (
  | { kind: "agentrail_eval"; target: EvalTarget | null; holdout: boolean | null }
  | { kind: "judge"; retries: number | null }
);
/** A stored scorecard as it was read. `null`: none is attached. */
export type EvalRead = { scorecard: EvalScorecardView | null; scenarioId: string | null };
export type JudgeAttempt = JudgeRetryRecord & { id: string; artifactHash: Sha256 };
/** One judge in one place. Another stage or branch is another judge, not a later attempt. */
export type JudgeHistory = { place: string; attempts: readonly JudgeAttempt[] };
export type Props = {
  state: ReadState;
  gate: string;
  onReload: () => void;
} & (
  | { surface: "guardrails"; configured: Configured }
  | {
      surface: "gates";
      row: GateRow;
      /** The head of the version under review */
      headSha: string;
      read: EvalRead;
      /** The score the server's summary reports, where no scorecard is attached */
      fact: Extract<Fact, { kind: "agentrail_eval" }> | null;
      holdout: "open" | "holdout" | "unknown";
      history: readonly JudgeHistory[];
    }
);

/* ------------------------------------------------------------------ reading what was recorded */

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const SCENARIO = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A stored scorecard's text. Any field it shouldn't have makes all of it unusable. */
export function readScorecard(text: string): EvalScorecardView | null {
  try {
    return parseEvalScorecard(JSON.parse(text)) ?? null;
  } catch {
    return null;
  }
}

/** The one thing a holdout's own report may tell: which scenario it was. */
export function holdoutScenario(text: string): string | null {
  try {
    const v: unknown = JSON.parse(text);
    return isRecord(v) &&
      v.holdout === true &&
      typeof v.scenarioId === "string" &&
      SCENARIO.test(v.scenarioId)
      ? v.scenarioId
      : null;
  } catch {
    return null;
  }
}

const JUDGED = ["pass", "fail", "inconclusive", "missing"] as const;

/**
 * Every verdict a judge gave in this run, oldest first, out of the run's own log. A recorded
 * verdict that the policy overruled keeps both: what the model said, and that it was a veto.
 *
 * Attempts are counted in each stage and branch on its own. Only the places that judged this
 * version are told, with what they said about the versions before it.
 */
export function judgeHistory(
  events: readonly FactoryEvent[],
  gate: string,
  artifactHash: Sha256,
): JudgeHistory[] {
  const places = new Map<string, { place: string; attempts: JudgeAttempt[] }>();
  const seen = new Set<string>();
  for (const e of events) {
    if (e.type !== "gate.result_recorded" || e.payload.gate !== gate || seen.has(e.id)) continue;
    const p = e.payload;
    if (p.kind !== "llm_judge" || !p.judge || p.cached) continue;
    seen.add(e.id);
    const { id: stage, branch } = p.stage;
    const key = JSON.stringify([stage, branch ?? null]);
    const at = places.get(key) ?? {
      place: branch === undefined ? stage : `${stage}, branch ${branch}`,
      attempts: [],
    };
    places.set(key, at);
    const said = JUDGED.find((v) => p.metrics?.[`judge_verdict_${v}`] === 1);
    const { confidence } = p.judge;
    at.attempts.push({
      id: e.id,
      artifactHash: p.artifactHash,
      attempt: at.attempts.length + 1,
      model: p.judge.model,
      verdict:
        said === "missing"
          ? null
          : (said ?? (p.result === "error" ? null : (p.result as JudgeRetryRecord["verdict"]))),
      confidence:
        confidence !== undefined && confidence >= 0 && confidence <= 1 ? confidence : null,
      vetoed: p.result === "fail",
      findingsCount: p.findings?.length ?? 0,
      at: e.occurredAt,
    });
  }
  return [...places.values()].filter((p) =>
    p.attempts.some((a) => a.artifactHash === artifactHash),
  );
}

/** The safe part of a gate's configuration: what it runs against and how much it counts. */
export function configuredOf(spec: unknown): Configured | null {
  if (!isRecord(spec)) return null;
  const enforcement = (["hard_mandatory", "soft_mandatory", "advisory", "shadow"] as const).find(
    (e) => e === spec.enforcement,
  );
  if (spec.kind === EVAL_KIND) {
    const given = isRecord(spec.with) ? spec.with : {};
    return {
      kind: "agentrail_eval",
      enforcement: enforcement ?? null,
      target: given.target === "candidate" || given.target === "deployed" ? given.target : null,
      holdout: given.holdout === true ? true : given.holdout === undefined ? false : null,
    };
  }
  if (spec.kind === "llm_judge") {
    const retry = isRecord(spec.veto_retry) ? spec.veto_retry.max_attempts : undefined;
    return {
      kind: "judge",
      enforcement: enforcement ?? null,
      retries: typeof retry === "number" && Number.isSafeInteger(retry) ? retry : null,
    };
  }
  return null;
}

/* ------------------------------------------------------------------ saying it */

const TARGET: Record<EvalTarget, { label: string; note: string }> = {
  candidate: {
    label: "Candidate PR",
    note: "Ran against a preview of this change.",
  },
  deployed: {
    label: "Deployed · live product",
    note: "Ran against the live product, so it says nothing about whether this change works.",
  },
  local_replay: {
    label: "Local replay · recorded cases",
    note: "Ran on recorded cases. No live browser was involved.",
  },
};
const ENFORCED: Record<GateRow["enforcement"], string> = {
  hard_mandatory: "Required",
  soft_mandatory: "Required, can be waived",
  advisory: "Advisory",
  shadow: "Recorded only",
};
/** Only the change itself can be a condition for the change. */
const misconfigured = (target: EvalTarget | null, enforcement: GateRow["enforcement"] | null) =>
  target === "deployed" && (enforcement === "hard_mandatory" || enforcement === "soft_mandatory");

const rounded = (n: number): string => {
  const r = Math.round(n * 100) / 100;
  return String(r === 0 ? 0 : r);
};
export const scoreText = (n: number, unit: EvalScorecardView["unit"]): string =>
  `${rounded(n)}${unit}`;

/** The difference in words, or why there is none. A missing baseline is never a zero. */
export function deltaText(
  card: Pick<EvalScorecardView, "score" | "unit" | "baseline" | "comparable" | "delta">,
): string {
  const { baseline, comparable, delta, score, unit } = card;
  if (baseline === null) return "No baseline";
  if (!comparable) return "Not comparable";
  if (delta === null) return "Delta unavailable";
  if (Math.abs(delta - (score - baseline)) > 0.01 + 1e-9)
    return "Delta unavailable: it doesn't match the scores";
  const shown = rounded(delta);
  const points = unit === "%" ? "percentage points" : "points";
  return `${Number(shown) > 0 ? "+" : ""}${shown.replace("-", "−")} ${points}`;
}

/** Why a candidate's result can't speak for the version on screen, or null. */
export function headProblem(
  target: EvalTarget | null,
  tested: string | undefined,
  headSha: string,
): string | null {
  if (target !== "candidate") return null;
  if (!tested)
    return "The tested commit isn't recorded, so this result alone doesn't show that this version works.";
  return tested === headSha
    ? null
    : "It tested another commit, so it says nothing about this version.";
}

const BEHAVIOR: Record<string, { tone: Tone; text: string }> = {
  pass: { tone: "pass", text: "Pass" },
  fail: { tone: "fail", text: "Fail" },
  inconclusive: { tone: "blocked", text: "Inconclusive" },
};

function ConfiguredRow({ gate, configured }: { gate: string; configured: Configured }) {
  const bad =
    configured.kind === "agentrail_eval" &&
    misconfigured(configured.target, configured.enforcement);
  return (
    <section className="sf-rp-eval__configured" aria-label={`How ${gate} is configured`}>
      <strong>{gate}</strong>
      <Badge>Configured</Badge>
      {configured.kind === "agentrail_eval" ? (
        <>
          <span>
            {configured.target ? TARGET[configured.target].label : "Target not recognized"}
          </span>
          {configured.holdout !== false && (
            <Badge tone="purple">{configured.holdout ? "Holdout" : "Disclosure unknown"}</Badge>
          )}
        </>
      ) : (
        <span>
          Model judge
          {configured.retries !== null &&
            `, up to ${configured.retries} ${configured.retries === 1 ? "retry" : "retries"} after a veto`}
        </span>
      )}
      <span className="sf-muted">
        {configured.enforcement ? ENFORCED[configured.enforcement] : "Enforcement not stated"}
      </span>
      {bad && (
        <p className="sf-fx-note sf-s" data-s="fail" role="alert">
          <Icon name="warn" />{" "}
          <span>
            This check is required but tests the live product, so it can't show that a change works.
            Make it advisory, or test the candidate.
          </span>
        </p>
      )}
    </section>
  );
}

function History({ place, attempts, hash }: JudgeHistory & { hash: Sha256 }) {
  return (
    <ol className="sf-rp-eval__history" aria-label={`Judge history in ${place}`}>
      {attempts.map((a, i) => {
        const next = attempts[i + 1];
        return (
          <li key={a.id}>
            <time dateTime={a.at}>
              {new Date(a.at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}
            </time>
            <div>
              <div className="sf-fx-row">
                <strong>Attempt {a.attempt}</strong>
                <Status
                  tone={
                    a.vetoed
                      ? "fail"
                      : a.verdict === "pass"
                        ? "pass"
                        : a.verdict === null
                          ? "neutral"
                          : "blocked"
                  }
                >
                  {a.vetoed
                    ? "Veto"
                    : a.verdict === null
                      ? "No verdict"
                      : a.verdict === "pass"
                        ? "Pass"
                        : a.verdict === "fail"
                          ? "Objected"
                          : "Inconclusive"}
                </Status>
                {a.artifactHash !== hash && <Badge>Earlier version</Badge>}
              </div>
              <p className="sf-muted">
                {a.model}
                {a.confidence !== null && `, confidence ${Math.round(a.confidence * 100)}%`}
                {`, ${a.findingsCount} ${a.findingsCount === 1 ? "finding" : "findings"}`}
              </p>
              {a.vetoed && (
                <p className="sf-muted">
                  {next ? `Judged again in attempt ${next.attempt}.` : "No later attempt recorded."}
                </p>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export function EvalScorecardPanel(props: Props) {
  const { state, gate, onReload } = props;
  const id = useId();
  if (props.surface === "guardrails")
    return <ConfiguredRow gate={gate} configured={props.configured} />;
  const { row, read, fact, history, headSha } = props;
  const judge = row.kind === "llm_judge";
  const card = read.scorecard;
  const target = card?.target ?? fact?.target ?? null;
  const frame = (body: React.ReactNode, busy = false) => (
    <section
      className="sf-fv sf-rp sf-rp-eval"
      aria-labelledby={`${id}-title`}
      aria-busy={busy || undefined}
    >
      <div className="sf-fx-row">
        <h4 id={`${id}-title`}>{judge ? "Judge" : target ? TARGET[target].label : "Evaluation"}</h4>
        {!judge && props.holdout === "holdout" && <Badge tone="purple">Holdout</Badge>}
      </div>
      {body}
    </section>
  );
  if (state.kind === "loading") return frame(<Skeleton height={48} />, true);
  if (state.kind === "error") return frame(<LoadError text={state.message} onReload={onReload} />);
  if (state.kind === "stale")
    return frame(
      <div className="sf-fx-note sf-s" data-s="stale" role="status">
        <Icon name="lock" /> <span>{state.reason}</span>
        <Button size="sm" onClick={onReload}>
          Load new version
        </Button>
      </div>,
    );

  if (judge)
    return frame(
      <>
        {row.judge && (
          <p>
            Judged by {row.judge.model}
            {row.judge.confidence !== undefined &&
              row.judge.confidence >= 0 &&
              row.judge.confidence <= 1 &&
              `, confidence ${Math.round(row.judge.confidence * 100)}%`}
          </p>
        )}
        <p className="sf-muted">
          Context unconfirmed: the record doesn't say whether the judge started fresh.
        </p>
        {history.length > 0 ? (
          history.map((h) => (
            <div key={h.place} className="sf-fv__stack">
              {history.length > 1 && <strong>{h.place}</strong>}
              <History {...h} hash={row.artifactHash} />
            </div>
          ))
        ) : (
          <p className="sf-muted">Retry history unavailable.</p>
        )}
      </>,
    );

  const trace = props.holdout === "open" ? executionHref(card?.traceUrl) : null;
  const problem = headProblem(target, card?.headSha, headSha);
  const score = card?.score ?? fact?.score ?? null;
  const unit = card?.unit ?? fact?.unit ?? "/100";
  const count = (s: string) => card?.behaviors.filter((b) => b.status === s).length ?? 0;
  return frame(
    <>
      <p className="sf-muted">
        {target ? TARGET[target].note : "The record doesn't say what it ran against."}
      </p>
      {card?.headSha && (
        <p>
          Tested commit <code>{card.headSha}</code>
        </p>
      )}
      {problem && (
        <p className="sf-fx-note sf-s" data-s="waiting">
          <Icon name="warn" /> <span>{problem}</span>
        </p>
      )}
      {misconfigured(target, row.enforcement) && (
        <p className="sf-fx-note sf-s" data-s="fail" role="alert">
          <Icon name="warn" />{" "}
          <span>This required check tested the live product instead of the change.</span>
        </p>
      )}
      {props.holdout === "holdout" && (
        <p>
          Scenario {read.scenarioId ? <code>{read.scenarioId}</code> : "id not reported"}. What it
          asks stays hidden so that agents can't prepare for it.
        </p>
      )}
      <dl className="sf-rp-eval__metrics">
        <div>
          <dt>Score</dt>
          <dd data-big={score !== null || undefined}>
            {score === null ? "Not reported" : scoreText(score, unit)}
          </dd>
        </div>
        <div>
          <dt>Baseline</dt>
          <dd>
            {!card
              ? "Not reported"
              : card.baseline === null
                ? "No baseline"
                : scoreText(card.baseline, card.unit)}
            {card?.baselineRef && <span className="sf-muted"> {card.baselineRef}</span>}
          </dd>
        </div>
        <div>
          <dt>Change</dt>
          <dd>{card ? deltaText(card) : "Not reported"}</dd>
        </div>
      </dl>
      {card && card.behaviors.length > 0 ? (
        <table className="sf-rp-eval__table">
          <caption>
            {count("pass")} passed, {count("fail")} failed, {count("inconclusive")} inconclusive
          </caption>
          <thead>
            <tr>
              <th scope="col">Behavior</th>
              <th scope="col">Result</th>
            </tr>
          </thead>
          <tbody>
            {card.behaviors.map((b, i) => (
              <tr key={b.id}>
                <th scope="row">{card.holdout ? `Behavior ${i + 1}` : (b.label ?? b.id)}</th>
                <td>
                  <Status tone={BEHAVIOR[b.status].tone}>{BEHAVIOR[b.status].text}</Status>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="sf-muted">No breakdown supplied.</p>
      )}
      {trace ? (
        <a href={trace} target="_blank" rel="noopener noreferrer">
          View execution in Agentrail (new tab)
        </a>
      ) : (
        props.holdout === "open" &&
        target !== "local_replay" && <p className="sf-muted">Trace unavailable</p>
      )}
    </>,
  );
}
