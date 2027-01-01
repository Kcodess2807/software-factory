// SPDX-License-Identifier: Apache-2.0
/**
 * The same waiting items and the same review, in the order a person wants to read them.
 *
 * A level only changes what comes first and which rows are listed. It never changes who may
 * decide, what a check means, or what is sent. A row is left out of the list only when the server
 * called it routine and nothing else about it asks for this person.
 */
import type {
  EvidenceCard,
  FindingFeedbackRequest,
  GateFinding,
  GateRow,
  InboxItem,
  SaveRepoRuleRequest,
  Sha256,
} from "@agentrail/contracts";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { plural } from "../../lib/format.ts";
import { Button } from "../ui/button.tsx";
import { TextArea } from "../ui/text-area.tsx";
import { ApprovalHashDrawer, type Props as DrawerProps, rowsIn } from "./ApprovalHashDrawer.tsx";
import { Icon, Status } from "./ThreadWorkspace.tsx";

export type Density = "L3" | "L4" | "L5";
export const DENSITIES: readonly { id: Density; label: string; note: string }[] = [
  { id: "L3", label: "Code first", note: "Changed files and the diff come first" },
  { id: "L4", label: "Spec and proof", note: "The spec, the summary and the proof come first" },
  { id: "L5", label: "Exceptions", note: "Only what needs a person, with the reason first" },
];

type Reason = FindingFeedbackRequest["reason"];
export const REASONS: readonly { id: Reason; label: string }[] = [
  { id: "false_positive", label: "False positive" },
  { id: "duplicate", label: "Duplicate" },
  { id: "not_actionable", label: "No actionable suggestion" },
  { id: "wrong_scope", label: "Wrong scope" },
  { id: "other", label: "Other" },
];
/** Exactly one finding of one version. Its text and its place in the list never identify it. */
export type FindingKey = {
  findingId: string;
  gate: GateRow["name"];
  artifactHash: Sha256;
  evidenceHash: EvidenceCard["evidenceHash"];
};
export type RuleOffer = Pick<
  SaveRepoRuleRequest,
  "targetFile" | "ruleText" | "mode" | "expectedDigest"
> & { repo: string };
export type WriteState =
  | { kind: "idle" | "pending" | "reconciling" }
  | { kind: "refused" | "conflict"; message: string }
  | { kind: "confirmed"; outcome: "recorded" | "saved" | "proposed" };
export type Finding = FindingKey & {
  feedback: WriteState;
  rule: WriteState;
  offer: RuleOffer | null;
  /** Why it can't be done, or null */
  feedbackDisabled: string | null;
  ruleDisabled: string | null;
};
export type FindingActions = {
  of: (key: FindingKey) => Finding;
  onFeedback: (key: FindingKey, reason: Reason, note: string) => void;
  onSaveRule: (key: FindingKey, offer: RuleOffer) => void;
};

export interface Props {
  drawer: DrawerProps & { variant: "inbox" };
  density: Density;
  /** The server's word for each row by its id. Null: it hasn't given any */
  dispositions: ReadonlyMap<string, "routine" | "escalation"> | null;
  onDensity: (value: Density) => void;
}

/* ------------------------------------------------------------------ which rows are listed */

/**
 * Whether a row stays in the list of exceptions. Only an approval can be routine, and only when
 * the server said so and no fact on the row speaks against it.
 */
export function isException(
  item: InboxItem,
  disposition: "routine" | "escalation" | undefined,
): boolean {
  if (disposition !== "routine" || item.kind !== "approval" || !("approval" in item)) return true;
  if (item.riskTier === "high" || item.deadline) return true;
  const g = item.gates;
  if (g && (g.failed > 0 || g.error > 0 || g.inconclusive > 0)) return true;
  return item.mine && !item.approval.viewerApproved;
}

/** The rows of a level, and how many of the whole it leaves out. */
export function listFor(
  rows: readonly InboxItem[],
  density: Density,
  dispositions: Props["dispositions"],
): { listed: ReadonlySet<string>; hidden: number } {
  const keep =
    density === "L5" && dispositions
      ? rows.filter((r) => isException(r, dispositions.get(r.id)))
      : rows;
  return { listed: new Set(keep.map((r) => r.id)), hidden: rows.length - keep.length };
}

/* ------------------------------------------------------------------ one finding */

export const noteProblem = (reason: Reason | null, note: string): string | null =>
  reason === null
    ? "Choose a reason."
    : reason === "other" && note.trim() === ""
      ? "Say what was wrong."
      : null;

const RULE_MAX = 500;
/** The same limits the server sets: one line of plain text that names no parent folder. */
export const ruleProblem = (text: string): boolean =>
  text.trim() === "" ||
  text.length > RULE_MAX ||
  /(?:^|[\s/\\])\.\.(?:[/\\]|$)/.test(text) ||
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text);

/**
 * A finding as a rule, in the check's own words. The file is new and named after the finding, so
 * saving it can't overwrite, or add to, a rule somebody else wrote.
 */
export function draftRule(
  finding: Pick<GateFinding, "message" | "path" | "findingId">,
): Pick<RuleOffer, "targetFile" | "ruleText" | "expectedDigest"> | null {
  const slug = (finding.findingId ?? "")
    .replace(/^sha256:/, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  const message = finding.message.replace(/\s+/g, " ").trim();
  const ruleText = finding.path ? `In ${finding.path}: ${message}` : message;
  return slug === "" || ruleProblem(ruleText)
    ? null
    : { targetFile: `.factory/policy/review-${slug}.txt`, ruleText, expectedDigest: null };
}

const busy = (w: WriteState) => w.kind === "pending" || w.kind === "reconciling";
function WriteNote({ id, state }: { id: string; state: WriteState }) {
  const DONE = {
    recorded: "Feedback recorded. This check still counts.",
    saved: "Rule saved.",
    proposed: "Rule proposed, not applied. Add the text above to that file in a pull request.",
  };
  const textOf = () => {
    switch (state.kind) {
      case "idle":
        return "";
      case "pending":
        return "Sending";
      case "reconciling":
        return "The answer didn't arrive. Checking what was recorded.";
      case "confirmed":
        return DONE[state.outcome];
      case "refused":
      case "conflict":
        return state.message;
    }
  };
  const text = textOf();
  const bad = state.kind === "refused" || state.kind === "conflict";
  return (
    <p id={id} className={text ? undefined : "sf-sr"} role={bad ? "alert" : "status"}>
      {state.kind === "confirmed" ? <Status tone="pass">Done</Status> : bad && <Icon name="warn" />}{" "}
      {text}
    </p>
  );
}

export function FindingControls({
  finding,
  onFeedback,
  onSaveRule,
}: {
  finding: Finding;
  onFeedback: (reason: Reason, note: string) => void;
  onSaveRule: (offer: RuleOffer) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<Reason | null>(null);
  const [note, setNote] = useState("");
  const [tried, setTried] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const first = useRef<HTMLInputElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const { feedback, rule, offer } = finding;
  const sent = feedback.kind === "confirmed";
  const showing = open && !sent && finding.feedbackDisabled === null;
  const close = () => {
    setOpen(false);
    opener.current?.focus();
  };
  const closer = useRef(close);
  closer.current = close;
  // The dialog around it takes Escape before React sees it, and only this form should close
  useEffect(() => {
    const el = form.current;
    if (!showing || !el) return;
    first.current?.focus();
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      closer.current();
    };
    el.addEventListener("keydown", onEscape);
    return () => el.removeEventListener("keydown", onEscape);
  }, [showing]);
  const problem = noteProblem(reason, note);
  return (
    <div className="sf-rp-find">
      <div className="sf-fx-row">
        <Button
          ref={opener}
          size="sm"
          variant="secondary"
          aria-expanded={showing}
          aria-controls={`${id}-form`}
          aria-describedby={`${id}-feedback`}
          disabled={finding.feedbackDisabled !== null || sent || busy(feedback)}
          onClick={() => setOpen(!open)}
        >
          Not Useful
        </Button>
        {finding.feedbackDisabled && <span className="sf-muted">{finding.feedbackDisabled}</span>}
      </div>
      <form
        ref={form}
        id={`${id}-form`}
        hidden={!showing}
        className="sf-rp-find__form"
        aria-label="Why this finding isn't useful"
        onSubmit={(e) => {
          e.preventDefault();
          setTried(true);
          if (busy(feedback)) return;
          if (problem || reason === null) {
            if (reason === null) first.current?.focus();
            else field.current?.focus();
            return;
          }
          onFeedback(reason, note.trim());
        }}
      >
        {showing && (
          <>
            <fieldset className="sf-rp-choice" disabled={busy(feedback)}>
              <legend>Why isn't it useful?</legend>
              {REASONS.map((r, i) => (
                <label key={r.id} data-checked={reason === r.id || undefined}>
                  <input
                    ref={i === 0 ? first : undefined}
                    type="radio"
                    name={`${id}-reason`}
                    checked={reason === r.id}
                    onChange={() => setReason(r.id)}
                  />
                  <span>{r.label}</span>
                </label>
              ))}
            </fieldset>
            <TextArea
              ref={field}
              label="Note"
              optional={reason !== "other"}
              minRows={2}
              value={note}
              disabled={busy(feedback)}
              onChange={(e) => setNote(e.target.value)}
            />
            <p className="sf-muted">This helps tune future findings. This check still counts.</p>
            {tried && problem && <p role="alert">{problem}</p>}
            <div className="sf-fx-row">
              <Button type="submit" size="sm" loading={busy(feedback)} disabled={busy(feedback)}>
                Send feedback
              </Button>
              <Button size="sm" variant="ghost" disabled={busy(feedback)} onClick={close}>
                Cancel
              </Button>
            </div>
          </>
        )}
      </form>
      <WriteNote id={`${id}-feedback`} state={feedback} />
      {offer ? (
        <div className="sf-rp-find__rule">
          <p className="sf-muted">
            {offer.mode === "pr"
              ? `Proposes a new file for ${offer.repo}:`
              : `Writes a new file in ${offer.repo}, or only proposes it where that path is protected:`}{" "}
            <code>{offer.targetFile}</code>
          </p>
          <blockquote>{offer.ruleText}</blockquote>
          <p className="sf-muted">
            It is read once a check or an agent's instructions name this file.
          </p>
          <Button
            size="sm"
            variant="secondary"
            aria-describedby={`${id}-rule`}
            loading={busy(rule)}
            disabled={
              finding.ruleDisabled !== null ||
              busy(rule) ||
              rule.kind === "confirmed" ||
              rule.kind === "conflict"
            }
            onClick={() => onSaveRule(offer)}
          >
            Save as repo rule
          </Button>
          {finding.ruleDisabled && <p className="sf-muted">{finding.ruleDisabled}</p>}
          <WriteNote id={`${id}-rule`} state={rule} />
        </div>
      ) : (
        <div className="sf-fx-row">
          <Button size="sm" variant="secondary" disabled aria-describedby={`${id}-rule`}>
            Save as repo rule
          </Button>
          <span id={`${id}-rule`} className="sf-muted">
            {finding.ruleDisabled ?? "This finding can't be written as one short rule."}
          </span>
        </div>
      )}
    </div>
  );
}

/** A check's findings with what can be done about each. Nothing here settles the check. */
export function FindingList({
  card,
  row,
  actions,
}: {
  card: EvidenceCard;
  row: GateRow;
  actions: FindingActions;
}): ReactNode {
  if (!row.findings?.length) return null;
  return (
    <ul className="sf-rp-finds" aria-label={`Findings of ${row.name}`}>
      {row.findings.map((f, i) => {
        const key = f.findingId
          ? {
              findingId: f.findingId,
              gate: row.name,
              artifactHash: row.artifactHash,
              evidenceHash: card.evidenceHash,
            }
          : null;
        return (
          <li key={f.findingId ?? `unnamed ${i}`}>
            <p>
              <strong>{f.severity}</strong>{" "}
              {f.path && (
                <code>
                  {f.path}
                  {f.line !== undefined && `:${f.line}`}
                </code>
              )}{" "}
              {f.message}
            </p>
            {key ? (
              <FindingControls
                key={`${key.evidenceHash}|${key.findingId}`}
                finding={actions.of(key)}
                onFeedback={(reason, note) => actions.onFeedback(key, reason, note)}
                onSaveRule={(offer) => actions.onSaveRule(key, offer)}
              />
            ) : (
              <p className="sf-muted">This finding has no id, so feedback can't be tied to it.</p>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/* ------------------------------------------------------------------ the view */

export function AdaptiveNeedsView({ drawer, density, dispositions, onDensity }: Props) {
  const id = useId();
  const inTab = rowsIn(drawer.tab, drawer.rows);
  const { listed, hidden } = listFor(inTab, density, dispositions);
  const selected = inTab.find((r) => r.id === drawer.selectedId);
  const outside = selected !== undefined && !listed.has(selected.id);
  const showAll = (
    <Button size="sm" variant="secondary" onClick={() => onDensity("L4")}>
      Show all
    </Button>
  );
  const note =
    density !== "L5" || drawer.tab === "permissions" ? null : dispositions === null ? (
      <p className="sf-fx-note sf-s" data-s="neutral" role="status">
        <span>Showing all pending work. This factory doesn't say which items are routine.</span>
      </p>
    ) : hidden > 0 ? (
      <p className="sf-fx-note sf-s" data-s="neutral" role="status">
        <span>
          {listed.size === 0 ? "No exceptions" : plural(listed.size, "exception")} ·{" "}
          {plural(hidden, "routine item")} hidden
        </span>
        {showAll}
      </p>
    ) : inTab.length > 0 ? (
      <p className="sf-muted" role="status">
        Nothing is left out. Each item needs you, has a deadline or was escalated.
      </p>
    ) : null;
  return (
    <div className="sf-fv sf-rp-needs">
      <fieldset className="sf-rp-choice sf-rp-needs__levels">
        <legend>Review level</legend>
        {DENSITIES.map((d) => (
          <label key={d.id} data-checked={density === d.id || undefined}>
            <input
              type="radio"
              name={`${id}-level`}
              aria-label={`${d.id}, ${d.label}`}
              aria-describedby={`${id}-note`}
              checked={density === d.id}
              onChange={() => onDensity(d.id)}
            />
            <span>
              <strong>{d.id}</strong> <span>{d.label}</span>
            </span>
          </label>
        ))}
        <p id={`${id}-note`} className="sf-muted">
          {DENSITIES.find((d) => d.id === density)?.note}. Who decides and what counts stay the
          same.
        </p>
      </fieldset>
      <ApprovalHashDrawer
        {...drawer}
        density={density}
        listed={listed}
        listNote={note}
        detailNote={
          outside ? (
            <div className="sf-fx-note sf-s" data-s="neutral" role="status">
              <span>Outside this filter. It is routine work, so the list leaves it out.</span>
              <Button size="sm" variant="secondary" onClick={drawer.onClose}>
                Back to the exceptions
              </Button>
            </div>
          ) : null
        }
      />
    </div>
  );
}
