// SPDX-License-Identifier: Apache-2.0
/**
 * Everything that waits for a person, and the one place where a version is approved.
 *
 * A decision names the approval and the full hashes the person was shown. If any of them is no
 * longer current, nothing can be decided until the new version has been loaded and read. There is
 * no way to decide about several approvals at once, and none to decide about an old version.
 */
import {
  type ActionRefusal,
  type ApprovalView,
  type AwayModePolicy,
  type Binding,
  type DiffLineComment,
  type EvidenceCard,
  type GateRow,
  type InboxItem,
  type InboxResponse,
  isSha256,
  type MeResponse,
  type PlanComment,
  parseDiffLineComments,
  type RunActionRequest,
  type RunDetailResponse,
  type RunId,
  type Sha256,
  type Timestamp,
} from "@agentrail/contracts";
import {
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { REFUSAL_TEXT } from "../../data/actions.ts";
import type { Result } from "../../data/client.ts";
import { plural, relative } from "../../lib/format.ts";
import { guidanceProblem } from "../../model/session.ts";
import { BLOCKED } from "../../model/states.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Card, CardContent, CardHeader } from "../ui/card.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { Kbd } from "../ui/kbd.tsx";
import { Select } from "../ui/select.tsx";
import { Loading, Skeleton } from "../ui/skeleton.tsx";
import { Switch } from "../ui/switch.tsx";
import { TextArea } from "../ui/text-area.tsx";
import { TextField } from "../ui/text-field.tsx";
import type { Act, ViewState } from "./FactoryShell.tsx";
import {
  type EvalReads,
  evidenceFor,
  gateVerdict,
  isMandatory,
  type Readiness,
  readinessOf,
} from "./GatesAndCommitPanel.tsx";
import { HashLine, usePatchLock } from "./PatchDiffPane.tsx";
import { checkKey, disclosureOf, type Fact } from "./ReviewProof.ts";
import {
  holdReason,
  Icon,
  type KeyPress,
  keyOf,
  LoadError,
  OutcomeNote,
  pressOf,
  type ShellGuard,
  ShellGuardContext,
  StaleNote,
  Status,
  stageName,
  tabTarget,
  useHandoff,
  useKept,
  useMedia,
  useSend,
  useTabLink,
} from "./ThreadWorkspace.tsx";

/** What the person was shown when the review was opened. It never changes under them. */
export type Reviewed = {
  runId: RunId;
  approvalId: string;
  bindsTo: Binding[];
  git: readonly { name: string; base: string; head: string }[];
  viewed: boolean;
};
export type GrantChoice = "once" | "hour" | "always" | "deny" | "revoke";
export type Grant = {
  id: string;
  repo: string;
  actor: string;
  operation: string;
  reason: string;
  expiresAt: Timestamp | null;
  allowed: readonly GrantChoice[];
  status: "pending" | "active" | "revoked" | "expired";
};
export type Away = AwayModePolicy;
/** The proof of the pinned version, as the page that loaded it shows it. */
export type ProofParts = {
  summary: ReactNode;
  tour: ReactNode;
  shots: ReactNode;
  facts: readonly Fact[];
  /** Scorecards as they were read, by `checkKey` */
  evals: EvalReads["byCheck"];
  /** The evidence isn't what it was when this review opened. Nothing is decided on the new one
   * before it has been loaded. */
  changed: { text: string; was: readonly Sha256[]; now: Sha256 | null } | null;
  /** A check's findings with what can be done about them */
  findings: (card: EvidenceCard, row: GateRow) => ReactNode;
};
export interface Props {
  variant: "inbox" | "drawer" | "embedded";
  tab: "approvals" | "blocked" | "permissions";
  state: ViewState;
  viewer: MeResponse;
  rows: InboxResponse;
  selectedId: string | null;
  detail: RunDetailResponse | null;
  approval: ApprovalView | null;
  reviewed: Reviewed | null;
  comments: PlanComment[];
  diffComments: DiffLineComment[];
  grants: readonly Grant[] | null;
  away: Away | null;
  onSelect: (id: string) => void;
  onTab: (tab: Props["tab"]) => void;
  onOpenRun: (runId: RunId) => void;
  onConnect?: (runId: RunId, connection: string) => void;
  onViewArtifact: (binding: Binding) => void;
  onAct: Act;
  onGrant?: (id: string, choice: GrantChoice) => void;
  /** Carries the version that was read. The server refuses it when there is a newer one. */
  onAway?: (policy: Away) => Promise<Result<Away>>;
  onReload: () => void;
  onClose: () => void;
  parts?: ProofParts;
  /** What comes first. It changes the order and nothing else. */
  density?: "L3" | "L4" | "L5";
  /** The rows the list shows. A selected row opens whether it is listed or not. */
  listed?: ReadonlySet<string>;
  listNote?: ReactNode;
  detailNote?: ReactNode;
}

/* ------------------------------------------------------------------ is it still what was read */

/** The same names with the same full hashes, each name once. Two equal typos aren't a match. */
export function sameBindings(a: readonly Binding[], b: readonly Binding[]): boolean {
  const names = new Map(a.map((x) => [x.name, x.hash]));
  return (
    a.length > 0 &&
    a.length === b.length &&
    names.size === a.length &&
    new Set(b.map((x) => x.name)).size === b.length &&
    a.every((x) => isSha256(x.hash)) &&
    b.every((x) => names.get(x.name) === x.hash)
  );
}

export type Moved = { text: string; changes: { name: string; was: Sha256; now: Sha256 | null }[] };
export const CHANGED = "The code changed after you opened this.";

/** What replaced the reviewed version, or null while every part of it is still current. */
export function movedSince(
  reviewed: Reviewed,
  approval: ApprovalView,
  detail: Pick<RunDetailResponse, "run" | "artifacts">,
): Moved | null {
  const artifacts = detail.artifacts ?? [];
  const main = detail.run.artifact;
  const currentOf = (b: Binding): Sha256 | null => {
    const latest = artifacts.findLast((a) => a.name === b.name);
    if (latest) return latest.supersededBy ?? latest.hash;
    return main?.name === b.name ? main.hash : null;
  };
  const changes = reviewed.bindsTo.flatMap((b) => {
    const now = currentOf(b);
    const asked = approval.bindsTo.find((x) => x.name === b.name)?.hash ?? null;
    if (now === b.hash && asked === b.hash) return [];
    return [{ name: b.name, was: b.hash, now: now === b.hash ? asked : now }];
  });
  if (
    changes.length > 0 ||
    approval.status === "invalidated" ||
    !sameBindings(reviewed.bindsTo, approval.bindsTo)
  )
    return { text: CHANGED, changes };
  for (const b of reviewed.bindsTo) {
    const git = artifacts.find((a) => a.name === b.name && a.hash === b.hash)?.git;
    if (!git) continue;
    const was = reviewed.git.find((g) => g.name === b.name);
    if (was?.base !== git.baseSha || was.head !== git.headSha)
      return { text: "The branch or its base moved after you opened this.", changes: [] };
  }
  return null;
}

/** Artifacts that are read, not run. Everything else needs checks that passed. */
const READ_ONLY_TYPES = new Set(["text/spec", "factory/triage"]);

const isReadOnly = (detail: Pick<RunDetailResponse, "artifacts">, b: Binding): boolean => {
  const type = detail.artifacts?.find((a) => a.hash === b.hash && a.name === b.name)?.type;
  return type !== undefined && READ_ONLY_TYPES.has(type);
};

/** Each card this run has for what is decided on, once, with the artifacts it is about. */
export function cardsFor(
  detail: Pick<RunDetailResponse, "run" | "evidence">,
  bindsTo: readonly Binding[],
): Map<EvidenceCard, Binding[]> {
  const cards = new Map<EvidenceCard, Binding[]>();
  for (const b of bindsTo) {
    const card = evidenceFor(detail.evidence, detail.run.id, b.hash, b.name);
    if (card) cards.set(card, [...(cards.get(card) ?? []), b]);
  }
  return cards;
}

/**
 * Whether the checks allow an approval of all of these artifacts. Each is judged on its own card,
 * and one required check that isn't met on any of them stops the approval.
 */
export function proofOf(
  detail: Pick<RunDetailResponse, "run" | "artifacts" | "evidence">,
  bindsTo: readonly Binding[],
): Readiness & { recorded: boolean } {
  const cards = cardsFor(detail, bindsTo);
  const covered = new Set([...cards.values()].flat());
  const blockers: string[] = [];
  const warnings: string[] = [];
  const named = (about: readonly Binding[], lines: readonly string[]) =>
    bindsTo.length > 1 ? lines.map((l) => `${about.map((b) => b.name).join(", ")}: ${l}`) : lines;
  if (bindsTo.length === 0) blockers.push("Nothing is bound to this approval.");
  for (const b of bindsTo) {
    if (covered.has(b)) continue;
    // The same bytes under another name were checked as something else. That proves nothing here,
    // and it isn't the same as having no checks either, so even a plan waits for its own.
    const other = evidenceFor(detail.evidence, detail.run.id, b.hash)?.approving.find(
      (a) => a.hash === b.hash,
    );
    if (other)
      blockers.push(...named([b], [`The evidence for these bytes is for “${other.name}”.`]));
    else if (!isReadOnly(detail, b))
      blockers.push(...named([b], ["There is no evidence for this version."]));
  }
  const main = detail.run.artifact?.hash;
  for (const [card, about] of cards) {
    const needsChecks = about.some((b) => !isReadOnly(detail, b));
    if (!needsChecks && card.gates.length === 0 && card.gateSummary.total === 0) continue;
    // The server's own verdict calls every card but the one of the run's main artifact outdated.
    // For the others only their checks speak. Whether they are current is `movedSince`'s business.
    const speaks = main === undefined || about.some((b) => b.hash === main);
    const { readiness: _, ...checks } = card;
    const read = readinessOf(
      speaks ? card : checks,
      about.map((b) => b.hash),
      { needsChecks },
    );
    blockers.push(...named(about, read.blockers));
    warnings.push(...named(about, read.warnings));
  }
  return { ok: blockers.length === 0, blockers, warnings, recorded: cards.size > 0 };
}

/* ------------------------------------------------------------------ who may decide what */

export type DecisionKind = "approve" | "request_changes" | "reject";
export type Friction = { viewArtifact: boolean; reason: boolean; channels: readonly string[] };
export type Review = {
  viewer: MeResponse;
  detail: RunDetailResponse;
  approval: ApprovalView;
  reviewed: Reviewed;
  /** What the policy asks of this viewer first. Null: it isn't known. */
  friction: Friction | null;
  /**
   * What the server lets this viewer do about it, with its reasons. Only the inbox says that
   * another group approves first. Null: it hasn't said.
   */
  actions: InboxItem["actions"] | null;
  /** Why nothing may be sent at all right now */
  hold: string | null;
  now: number;
};

const CLOSED: Record<ApprovalView["status"], string> = {
  open: "",
  satisfied: "This approval has every decision it needs.",
  changes_requested: "Changes were requested, so this approval is closed.",
  rejected: "This was rejected.",
  expired: "This approval has expired.",
  invalidated: CHANGED,
};

/** Why nothing may be sent this moment. A request that is still open counts, whoever sent it. */
const sendHold = (guard: ShellGuard, state: ViewState): string | null =>
  holdReason(guard, state) ?? (state.pending ? "Waiting for the last request to finish." : null);

/** Why this approval takes no decision from anyone here, whatever the viewer may do. */
function closedText(r: Review): string | null {
  const { approval, reviewed, detail, hold } = r;
  if (hold) return hold;
  if (reviewed.approvalId !== approval.approvalId || reviewed.runId !== detail.run.id)
    return "Loading this review.";
  const moved = movedSince(reviewed, approval, detail);
  if (moved) return moved.text;
  if (approval.status !== "open") return CLOSED[approval.status];
  if (approval.expiresAt && Date.parse(approval.expiresAt) <= r.now) return CLOSED.expired;
  return null;
}

/** Why this viewer can decide nothing here, or null. */
export function decisionLock(r: Review): string | null {
  const closed = closedText(r);
  if (closed) return closed;
  const { viewer, approval, friction } = r;
  if (!approval.viewer.canDecide)
    return approval.viewer.refusal
      ? `${REFUSAL_TEXT[approval.viewer.refusal]}.`
      : "You can read this but not decide it.";
  if (viewer.can && !viewer.can.includes("approvals.decide"))
    return "Your role doesn't include deciding approvals.";
  for (const channels of [approval.rules?.channels, friction?.channels])
    if (channels && !channels.includes("web"))
      return "The policy doesn't take decisions on this from the web.";
  return null;
}

/** Why this one decision isn't possible, or null. A failed check only stops an approval. */
export function decisionBlock(r: Review, decision: DecisionKind): string | null {
  const lock = decisionLock(r);
  if (lock) return lock;
  const offered = r.approval.rules?.decisions;
  if (offered && !offered.includes(decision)) return "The policy doesn't offer this decision.";
  if (r.actions) {
    const action = r.actions.find((a) => a.id === decision);
    if (!action) return "The policy doesn't offer this decision.";
    if (action.disabledReason !== undefined)
      return `${action.disabledReason || "You can't do this now"}.`.replace(/\.\.$/, ".");
  }
  if (decision !== "approve") return null;
  // Without the server's word nobody knows whether it is this viewer's turn to approve
  if (!r.actions) return "It isn't known yet whether you may approve this. Reload to see.";
  const proof = proofOf(r.detail, r.reviewed.bindsTo);
  if (!proof.ok) return proof.blockers[0] ?? "The required checks haven't passed.";
  if ((r.friction?.viewArtifact ?? true) && !r.reviewed.viewed)
    return "Open the version you are approving first.";
  return null;
}

/** A requester may take their own request back, even though they can't decide it. */
export const withdrawBlock = (r: Review): string | null =>
  closedText(r) ?? (r.approval.viewer.canWithdraw ? null : "Only the requester can withdraw this.");

/** How long the reason has to be. */
export function reasonLength(
  decision: DecisionKind | "withdraw",
  r: Pick<Review, "approval" | "friction">,
): number {
  if (decision === "reject" || decision === "withdraw") return 10;
  if (r.approval.rules?.reason || r.friction?.reason) return 10;
  return decision === "request_changes" ? 1 : 0;
}

/** The letters of a review. They do nothing for someone who is typing. */
export function decisionKey(e: KeyPress, typing: boolean): DecisionKind | undefined {
  if (typing || e.repeat || e.isComposing) return undefined;
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return undefined;
  switch (e.key.toLowerCase()) {
    case "a":
      return "approve";
    case "r":
      return "request_changes";
    case "x":
      return "reject";
    default:
      return undefined;
  }
}

const TYPING =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="combobox"], [role="listbox"], [aria-haspopup="listbox"], .xterm, [data-terminal]';
export const isTypingIn = (el: Pick<Element, "closest"> | null): boolean =>
  el !== null && el.closest(TYPING) !== null;

/** The request for exactly what was reviewed. Comments on other versions are left behind. */
export function decideRequest(
  reviewed: Reviewed,
  decision: DecisionKind,
  comment: string,
  comments: readonly PlanComment[],
  diffComments: readonly DiffLineComment[],
): Extract<RunActionRequest, { kind: "decide" }> | null {
  const hashes = new Set(reviewed.bindsTo.map((b) => b.hash));
  const mine = diffComments.filter((c) => c.artifactHash && hashes.has(c.artifactHash));
  if (!parseDiffLineComments(mine)) return null;
  const plan = comments.filter((c) => c.text.trim() !== "");
  const text = comment.trim();
  return {
    kind: "decide",
    approvalId: reviewed.approvalId,
    decision,
    bindsTo: reviewed.bindsTo.map(({ name, hash }) => ({ name, hash })),
    ...(text ? { comment: text } : {}),
    ...(plan.length > 0 ? { comments: plan } : {}),
    ...(mine.length > 0 ? { diffComments: mine } : {}),
  };
}

/* ------------------------------------------------------------------ shared bits */

/** Now, asked again the moment one of these times has passed. */
export function useNow(...times: (string | null | undefined)[]): number {
  const [now, tick] = useState(Date.now);
  const next = Math.min(
    ...times.map((t) => (t ? Date.parse(t) : Number.NaN)).filter((t) => t >= now),
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: a long wait is taken in several steps
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const wait = Math.min(Math.max(next - Date.now() + 1, 0), 2 ** 31 - 1);
    const timer = setTimeout(() => tick(Date.now()), wait);
    return () => clearTimeout(timer);
  }, [next, now]);
  return now;
}

/** Tabs where the arrows move the focus and Enter or Space opens the focused one. */
export function TabStrip<T extends string>({
  id,
  label,
  tabs,
  value,
  onChange,
}: {
  id: string;
  label: string;
  tabs: readonly { id: T; label: string; count?: number }[];
  value: T;
  onChange: (tab: T) => void;
}) {
  const [focused, setFocused] = useState<T | null>(null);
  const ids = tabs.map((t) => t.id);
  return (
    <div className="sf-fx-tabs" role="tablist" aria-label={label}>
      {tabs.map((t) => (
        <button
          key={t.id}
          id={`${id}-tab-${t.id}`}
          type="button"
          role="tab"
          aria-selected={t.id === value}
          aria-controls={t.id === value ? `${id}-panel` : undefined}
          tabIndex={t.id === (focused ?? value) ? 0 : -1}
          onFocus={() => setFocused(t.id)}
          onBlur={() => setFocused(null)}
          onClick={() => onChange(t.id)}
          onKeyDown={(e) => {
            const to = tabTarget(ids, t.id, e.key);
            if (to === undefined || e.altKey || e.ctrlKey || e.metaKey) return;
            e.preventDefault();
            document.getElementById(`${id}-tab-${to}`)?.focus();
          }}
        >
          {t.label}
          {t.count !== undefined && t.count > 0 && <span className="sf-fsh__count">{t.count}</span>}
        </button>
      ))}
    </div>
  );
}

const nameOf = (p: { id: string; displayName?: string }): string => p.displayName ?? p.id;
const when = (at: string): string =>
  new Date(at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

/* ------------------------------------------------------------------ one review */

type FormKind = DecisionKind | "withdraw";
const FORM: Record<FormKind, { title: string; field: string; send: string; done: string }> = {
  approve: {
    title: "Approve exactly this version?",
    field: "Comment",
    send: "Approve this version",
    done: "Your approval was sent.",
  },
  request_changes: {
    title: "Request changes",
    field: "What should change?",
    send: "Send the request",
    done: "Your request was sent.",
  },
  reject: {
    title: "Reject this version",
    field: "Why?",
    send: "Reject",
    done: "Your rejection was sent.",
  },
  withdraw: {
    title: "Withdraw your request",
    field: "Why?",
    send: "Withdraw",
    done: "Your withdrawal was sent.",
  },
};
const BUTTONS: readonly { kind: DecisionKind; label: string; key: string }[] = [
  { kind: "approve", label: "Approve", key: "A" },
  { kind: "request_changes", label: "Request changes", key: "R" },
  { kind: "reject", label: "Reject", key: "X" },
];

function DecisionForm({
  kind,
  review,
  text,
  busy,
  why,
  attached,
  onText,
  onSend,
  onCancel,
}: {
  kind: FormKind;
  review: Review;
  text: string;
  busy: boolean;
  /** Why it can't be sent this moment */
  why: string | null;
  /** Said when comments go along or stay behind */
  attached: string | null;
  onText: (text: string) => void;
  onSend: () => void;
  onCancel: () => void;
}) {
  const words = FORM[kind];
  const min = reasonLength(kind, review);
  const short = text.trim().length < min;
  const field = useRef<HTMLTextAreaElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (min > 0) field.current?.focus();
    else confirm.current?.focus();
  }, [min]);
  // The dialog around it takes Escape before React sees it, so the form listens for itself. Only
  // the form closes then, not the drawer.
  const form = useRef<HTMLFormElement>(null);
  const cancel = useRef(onCancel);
  useLayoutEffect(() => {
    cancel.current = onCancel;
  });
  useEffect(() => {
    const el = form.current;
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      cancel.current();
    };
    el?.addEventListener("keydown", onEscape);
    return () => el?.removeEventListener("keydown", onEscape);
  }, []);
  return (
    <form
      ref={form}
      className="sf-ad__form"
      aria-label={words.title}
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && !short && why === null) onSend();
      }}
    >
      <h4>{words.title}</h4>
      {kind === "approve" && (
        <ul className="sf-fv__plain">
          {review.reviewed.bindsTo.map((b) => (
            <li key={b.name}>
              {b.name} <code>{b.hash}</code>
            </li>
          ))}
        </ul>
      )}
      <TextArea
        ref={field}
        label={words.field}
        optional={min === 0}
        hint={min > 1 ? `At least ${min} characters.` : undefined}
        minRows={2}
        value={text}
        disabled={busy}
        onChange={(e) => onText(e.target.value)}
      />
      {(why ?? attached) && <p className="sf-muted">{why ?? attached}</p>}
      <div className="sf-fx-row">
        <Button
          ref={confirm}
          type="submit"
          size="sm"
          variant={kind === "reject" || kind === "withdraw" ? "destructive" : "primary"}
          loading={busy}
          disabled={short || why !== null}
        >
          {words.send}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function ReviewPanel({
  props,
  detail,
  approval,
  reviewed,
  focusRef,
}: {
  props: Props;
  detail: RunDetailResponse;
  approval: ApprovalView;
  reviewed: Reviewed;
  focusRef: React.RefObject<HTMLElement | null>;
}) {
  const { state, viewer, onReload } = props;
  const id = useId();
  const guard = useContext(ShellGuardContext);
  const patch = usePatchLock(detail.run.id);
  const toDiff = useTabLink("diff");
  const row = props.rows.find(
    (r) =>
      "approval" in r &&
      r.run.id === detail.run.id &&
      r.approval.approvalId === approval.approvalId,
  );
  const friction = row && "approval" in row ? row.approval.friction : null;
  const now = useNow(approval.expiresAt);
  /** One draft and one answer per version: neither carries over to the next */
  const key = keyOf(
    "decide",
    reviewed.runId,
    reviewed.approvalId,
    ...reviewed.bindsTo.flatMap((b) => [b.name, b.hash]),
    ...reviewed.git.flatMap((g) => [g.base, g.head]),
  );
  const [text, setText] = useKept(keyOf("reason", key), "");
  const [refusal, setRefusal] = useKept<ActionRefusal | null>(keyOf("refusal", key), null);
  const { send, busy, blocked, outcome, arrived, lost } = useSend(
    async (run, request) => {
      const answer = await props.onAct(run, request);
      setRefusal(() => (answer.ok ? null : (answer.code ?? null)));
      return answer;
    },
    reviewed.runId,
    key,
  );
  // A refusal stands until the view has been loaded again
  const loading = useRef(state.loading);
  useEffect(() => {
    if (loading.current && !state.loading && state.error === null) setRefusal(() => null);
    loading.current = state.loading;
  }, [state.loading, state.error, setRefusal]);

  const over =
    refusal === "stale_binding"
      ? CHANGED
      : refusal === "already_decided" ||
          refusal === "not_applicable" ||
          refusal === "not_eligible" ||
          refusal === "separation_of_duties"
        ? `${REFUSAL_TEXT[refusal]}.`
        : null;
  const outdated = state.stale || guard.stale;
  const changed = props.parts?.changed ?? null;
  /** What a refresh of the same version doesn't undo */
  const firm: Review = {
    viewer,
    detail,
    approval,
    reviewed,
    friction,
    actions: row?.actions ?? null,
    hold: patch?.text ?? (outdated ? holdReason(guard, state) : (over ?? changed?.text ?? null)),
    now,
  };
  const review: Review = { ...firm, hold: firm.hold ?? sendHold(guard, state) };
  const moved = movedSince(reviewed, approval, detail);
  const stale =
    moved !== null || patch !== null || refusal === "stale_binding" || outdated || changed !== null;
  /** Only the evidence is new. The artifacts are still the ones that were opened. */
  const reproved = moved === null && patch === null && refusal === null ? changed : null;
  const lock = decisionLock(review);
  const recorded = approval.decisions.some((d) => d.actor.id === viewer.id);
  const pending = blocked || (outcome?.ok === true && !recorded);
  const blockOf = (kind: FormKind, r: Review = review) =>
    pending
      ? busy
        ? "Sending your decision."
        : outcome?.ok
          ? "Your decision was sent. Waiting for it to be recorded."
          : "Waiting for the last request to finish."
      : kind === "withdraw"
        ? withdrawBlock(r)
        : decisionBlock(r, kind);

  const [opened, setOpened] = useState<{ kind: FormKind; key: string } | null>(null);
  // Whatever locks the decision also cancels the confirmation that was open. A refresh only holds
  // it up.
  const form =
    opened && opened.key === key && (busy || blockOf(opened.kind, firm) === null)
      ? opened.kind
      : null;
  useEffect(() => {
    if (opened && form === null) setOpened(null);
  }, [opened, form]);
  const close = () => {
    setOpened(null);
    focusRef.current?.focus();
  };
  const open = (kind: FormKind) => {
    if (form === null && blockOf(kind) === null) setOpened({ kind, key });
  };

  const plan = reviewed.bindsTo.some(
    (b) =>
      detail.artifacts?.find((a) => a.name === b.name && a.hash === b.hash)?.type === "text/spec",
  );
  const planComments = plan ? props.comments : [];
  const hashes = reviewed.bindsTo.map((b) => b.hash);
  const lines = props.diffComments.filter((c) => c.artifactHash && hashes.includes(c.artifactHash));
  const left = props.diffComments.length - lines.length;
  const along = lines.length + planComments.filter((c) => c.text.trim() !== "").length;
  const attached =
    [
      along > 0 &&
        `${plural(along, "comment")} on this version ${along === 1 ? "goes" : "go"} along.`,
      left > 0 &&
        `${plural(left, "comment")} on another version ${left === 1 ? "stays" : "stay"} behind.`,
    ]
      .filter(Boolean)
      .join(" ") || null;

  const [problem, setProblem] = useState<string | null>(null);
  const submit = async (kind: FormKind) => {
    // The clock may have run out while the reason was being typed
    const again = { ...review, now: Date.now() };
    if (kind === "withdraw" ? withdrawBlock(again) : decisionBlock(again, kind)) return;
    const request = decideRequest(
      reviewed,
      kind === "withdraw" ? "reject" : kind,
      text,
      planComments,
      props.diffComments,
    );
    if (!request) {
      setProblem("The comments can't be sent as they are. A decision takes at most 100.");
      return;
    }
    setProblem(null);
    if (await send(request, `${FORM[kind].done} It counts once the run has recorded it.`, text)) {
      setOpened(null);
      focusRef.current?.focus();
    }
  };

  const cards = [...cardsFor(detail, reviewed.bindsTo)];
  const claims = cards.flatMap(([card]) => card.claims);
  const proof = proofOf(detail, reviewed.bindsTo);
  const { requester, lastPusher } = detail.run;
  const level = props.density ?? "L4";
  const [full, setFull] = useState(false);
  // The lock above says it all, so nothing that was proven for another version stays beside it
  const parts = stale ? undefined : props.parts;
  const binding = (
    <section className="sf-ad__binding" aria-label="What this decision is about">
      <h4>You decide on exactly this</h4>
      {reviewed.bindsTo.map((b) => {
        const git = reviewed.git.find((g) => g.name === b.name);
        return (
          <div key={b.name}>
            <HashLine label={b.name} hash={b.hash} struck={stale} />
            {git && (
              <span className="sf-fv__hash">
                <span className="sf-muted">Base</span> <code>{git.base}</code>{" "}
                <span className="sf-muted">Head</span> <code>{git.head}</code>
              </span>
            )}
            <div className="sf-fx-row">
              <Button size="sm" variant="secondary" onClick={() => props.onViewArtifact(b)}>
                View {b.name}
              </Button>
            </div>
          </div>
        );
      })}
      <div className="sf-fx-row">
        <span className="sf-muted">
          {reviewed.viewed ? "You opened this version." : "You haven't opened this version yet."}
        </span>
        {toDiff && (
          <Button size="sm" variant="ghost" onClick={toDiff}>
            Full diff
          </Button>
        )}
      </div>
    </section>
  );
  const groups = (
    <div className="sf-ad__groups">
      <section aria-label="Checks of this version">
        <h4>Checks of this version</h4>
        {cards.map(([card, about]) => (
          <ul
            key={card.evidenceHash}
            className="sf-fv__plain"
            aria-label={`Checks of ${about.map((b) => b.name).join(", ")}`}
          >
            {cards.length > 1 && (
              <li>
                <strong>{about.map((b) => b.name).join(", ")}</strong>
              </li>
            )}
            {card.gates.map((g) => {
              // A finding quotes its scenario as a summary may, so one answer covers both
              const scorecard = props.parts?.evals.get(checkKey(g))?.scorecard;
              const facts = props.parts?.facts.filter((f) => f.evidenceHash === card.evidenceHash);
              const open = disclosureOf(g, facts, scorecard) === "open";
              const v = gateVerdict(
                g,
                about.map((b) => b.hash),
              );
              return (
                <li key={g.name}>
                  <Status
                    tone={
                      v.met
                        ? v.state === "waived"
                          ? "waiting"
                          : "pass"
                        : v.state === "running"
                          ? "running"
                          : isMandatory(g)
                            ? v.state === "blocked"
                              ? "blocked"
                              : "fail"
                            : "waiting"
                    }
                  >
                    {v.text}
                  </Status>{" "}
                  {g.name}
                  {open ? (
                    <>
                      {g.summary && <span className="sf-muted"> {g.summary}</span>}
                      {parts?.findings(card, g)}
                    </>
                  ) : (
                    g.findings &&
                    g.findings.length > 0 && (
                      <span className="sf-muted">
                        {" "}
                        {plural(g.findings.length, "finding")}, not shown: this may be a holdout
                      </span>
                    )
                  )}
                </li>
              );
            })}
          </ul>
        ))}
        {proof.recorded ? (
          proof.blockers.length > 0 && (
            <p>
              <strong>Can't be approved yet.</strong> {proof.blockers[0]}
            </p>
          )
        ) : proof.ok ? (
          <p className="sf-muted">No checks are recorded for this version.</p>
        ) : (
          <p>{proof.blockers[0]}</p>
        )}
        {claims.length > 0 && (
          <>
            <h4>
              What the agent says <Badge>Unverified</Badge>
            </h4>
            <ul className="sf-fv__plain">
              {claims.map((c) => (
                <li key={c.text}>{c.text}</li>
              ))}
            </ul>
          </>
        )}
      </section>
      <section aria-label="Who decides">
        <h4>Who decides</h4>
        <ul className="sf-fv__plain">
          {approval.quorum.map((q) => (
            <li key={q.group}>
              {q.group}: {q.approvals} of {q.required}
              {q.eligible.length > 0 && (
                <span className="sf-muted">
                  {" "}
                  · may still decide: {q.eligible.map(nameOf).join(", ")}
                </span>
              )}
            </li>
          ))}
          {approval.excluded.length > 0 && (
            <li>Can't decide: {approval.excluded.map(nameOf).join(", ")}</li>
          )}
          {requester && <li>Requested by {nameOf(requester)}</li>}
          {lastPusher && <li>Last pushed by {nameOf(lastPusher)}</li>}
          {approval.expiresAt && (
            <li>
              {Date.parse(approval.expiresAt) <= now ? "Expired" : "Expires"}{" "}
              {when(approval.expiresAt)}
            </li>
          )}
        </ul>
        {approval.decisions.length > 0 && (
          <ul className="sf-fv__plain" aria-label="Decisions so far">
            {approval.decisions.map((d) => (
              <li key={`${d.actor.id}|${d.at}`}>
                {nameOf(d.actor)}: {d.decision.replaceAll("_", " ")}
                {d.comment && `, “${d.comment}”`} <span className="sf-muted">{when(d.at)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
  const plans = detail.artifacts?.filter(
    (a) => a.type === "text/spec" && a.stage.branch === undefined,
  );
  const plan0 = plans?.find((a) => hashes.includes(a.hash)) ?? plans?.at(-1);
  const spec = (
    <p className="sf-rp-spec">
      <strong>Spec</strong>{" "}
      {plan0 ? (
        <Button
          size="sm"
          variant="secondary"
          onClick={() => props.onViewArtifact({ name: plan0.name, hash: plan0.hash })}
        >
          Read {plan0.name}
        </Button>
      ) : (
        <span className="sf-muted">No spec supplied. The title above is only a title.</span>
      )}
    </p>
  );
  const changes = cards.flatMap(([card]) => card.files ?? []);
  const change = reviewed.bindsTo.find((b) => reviewed.git.some((g) => g.name === b.name));
  const files = (
    <section className="sf-rp-files" aria-label="Changed files">
      <div className="sf-fx-row">
        <h4>{plural(changes.length, "changed file")}</h4>
        {change && (
          <Button size="sm" onClick={() => props.onViewArtifact(change)}>
            Full diff
          </Button>
        )}
      </div>
      {changes.length === 0 ? (
        <p className="sf-muted">No files are listed for this version. Open it below.</p>
      ) : (
        <ul className="sf-fv__plain">
          {changes.map((f) => (
            <li key={f.path}>
              <code>{f.path}</code>{" "}
              <span className="sf-muted">
                +{f.added} −{f.removed}
              </span>{" "}
              {f.protected && <Badge tone="warning">Protected</Badge>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
  return (
    <section
      ref={focusRef}
      className="sf-ad__review"
      aria-labelledby={`${id}-title`}
      aria-busy={state.loading || busy}
      data-locked={stale || undefined}
      tabIndex={-1}
      onKeyDown={(e) => {
        const kind = decisionKey(
          pressOf(e),
          isTypingIn(e.target instanceof Element ? e.target : null),
        );
        if (!kind || e.defaultPrevented || form !== null || blockOf(kind) !== null) return;
        e.preventDefault();
        open(kind);
      }}
    >
      <header className="sf-ad__title">
        <h3 id={`${id}-title`}>{detail.run.workItem.title}</h3>
        <div className="sf-fx-row">
          <Status tone={stale ? "stale" : approval.status === "open" ? "waiting" : "neutral"}>
            {stale ? "Locked" : approval.status.replaceAll("_", " ")}
          </Status>
          {!parts?.summary && detail.run.riskTier && <Badge>{detail.run.riskTier} risk</Badge>}
          <span className="sf-muted">
            {approval.policy}, {stageName(approval.stage)}
          </span>
        </div>
      </header>

      {stale && (
        <div className="sf-fx-note sf-s sf-fv__lock" data-s="stale" role="alert">
          <Icon name="lock" />
          <div>
            <p>
              {moved?.text ??
                patch?.text ??
                reproved?.text ??
                (refusal ? CHANGED : "This view is out of date.")}
            </p>
            {(moved?.changes.length
              ? moved.changes
              : reproved
                ? reproved.was.map((was) => ({ name: "evidence", was, now: reproved.now }))
                : reviewed.bindsTo.map((b) => ({
                    name: b.name,
                    was: b.hash,
                    now: patch?.to ?? null,
                  }))
            ).map((c) => (
              <div key={`${c.name}|${c.was}`}>
                <HashLine label={`${c.name}, as you opened it`} hash={c.was} struck />
                {c.now && c.now !== c.was ? (
                  <HashLine label={`${c.name}, now`} hash={c.now} />
                ) : (
                  <span className="sf-muted">Checking current version</span>
                )}
              </div>
            ))}
            {text.trim() !== "" && <p>What you wrote is kept with the old version: “{text}”</p>}
          </div>
          <Button size="sm" onClick={onReload}>
            Load the new version
          </Button>
        </div>
      )}
      {!stale && state.error !== null && <LoadError text={state.error} onReload={onReload} />}

      {level === "L5" && row && <Ask item={row} now={now} />}
      {level === "L3" && files}
      {level === "L4" && spec}
      {level !== "L3" && parts?.summary}
      {level === "L4" && parts?.tour}
      {level === "L4" && parts?.shots}
      {binding}
      {level === "L3" && parts?.summary}
      {groups}
      {level === "L3" && parts?.tour}
      {level === "L3" && parts?.shots}
      {level === "L5" && parts && (
        <>
          <Button
            size="sm"
            variant="secondary"
            aria-expanded={full}
            aria-controls={`${id}-full`}
            onClick={() => setFull(!full)}
          >
            {full ? "Hide the walkthrough" : "Show the walkthrough and screenshots"}
          </Button>
          <div id={`${id}-full`} hidden={!full} className="sf-fv__stack">
            {full && (
              <>
                {spec}
                {parts.tour}
                {parts.shots}
              </>
            )}
          </div>
        </>
      )}

      <footer className="sf-ad__decide">
        <OutcomeNote
          outcome={outcome}
          state={state}
          onReload={onReload}
          onArrived={arrived}
          onLost={lost}
        />
        {problem && (
          <p className="sf-fx-note sf-s" data-s="fail" role="alert">
            <Icon name="warn" /> <span>{problem}</span>
          </p>
        )}
        {form !== null ? (
          <DecisionForm
            key={form}
            kind={form}
            review={review}
            text={text}
            busy={busy}
            why={busy ? null : blockOf(form)}
            attached={attached}
            onText={(next) => setText(() => next)}
            onSend={() => void submit(form)}
            onCancel={close}
          />
        ) : (
          <>
            <div className="sf-fx-row">
              {BUTTONS.map(({ kind, label, key: letter }) => {
                const why = blockOf(kind);
                return (
                  <Button
                    key={kind}
                    variant={kind === "approve" ? "primary" : "secondary"}
                    disabled={why !== null}
                    aria-keyshortcuts={why === null ? letter : undefined}
                    title={why ?? undefined}
                    iconRight={why === null ? <Kbd keys={letter} /> : undefined}
                    onClick={() => open(kind)}
                  >
                    {label}
                  </Button>
                );
              })}
              {approval.viewer.canWithdraw && (
                <Button
                  variant="ghost"
                  disabled={blockOf("withdraw") !== null}
                  onClick={() => open("withdraw")}
                >
                  Withdraw my request
                </Button>
              )}
            </div>
            <p className="sf-muted" role="status">
              {(pending ? null : lock) ??
                blockOf("approve") ??
                "Your decision counts for this version only."}
            </p>
          </>
        )}
        {over !== null && !stale && (
          <Button size="sm" variant="secondary" onClick={onReload}>
            Reload
          </Button>
        )}
      </footer>
    </section>
  );
}

/** Why this item needs somebody, until when, and what can be done. */
function Ask({ item, now }: { item: InboxItem; now: number }) {
  const can = item.actions.filter((a) => a.disabledReason === undefined).map((a) => a.label);
  return (
    <section className="sf-ad__binding" aria-label="Why this needs someone">
      <h4>{item.why}</h4>
      <dl className="sf-tw__facts">
        <div>
          <dt>Whose move</dt>
          <dd>{nameOf(item.owner)}</dd>
        </div>
        <div>
          <dt>Deadline</dt>
          <dd>
            {item.deadline
              ? `${item.deadline.action} ${relative(Date.parse(item.deadline.at), now)}`
              : "None set"}
          </dd>
        </div>
        <div>
          <dt>What you can do</dt>
          <dd>{can.length > 0 ? can.join(", ") : "Read it only"}</dd>
        </div>
      </dl>
    </section>
  );
}

/* ------------------------------------------------------------------ questions and blocks */

type AskAction = {
  id: string;
  label: string;
  needs: number;
  request: (text: string) => RunActionRequest;
};

/** What the viewer can do about a row right here. Everything else is done on the run. */
export function askActions(item: InboxItem): AskAction[] {
  const may = (id: InboxItem["actions"][number]["id"]) =>
    item.actions.some((a) => a.id === id && a.disabledReason === undefined);
  const actions: AskAction[] = [];
  if ("question" in item) {
    const { questionId } = item.question;
    if (may("answer"))
      actions.push({
        id: "answer",
        label: "Send the answer",
        needs: 1,
        request: (text) => ({ kind: "answer", questionId, text }),
      });
    return actions;
  }
  if ("gate" in item) {
    const { name: gate, artifactHash, enforcement } = item.gate;
    if (item.kind === "inconclusive" && may("resolve"))
      for (const pass of [true, false])
        actions.push({
          id: pass ? "pass" : "fail",
          label: pass ? "Settle as passed" : "Settle as failed",
          needs: 10,
          request: (reason) => ({ kind: "resolve_gate", gate, artifactHash, pass, reason }),
        });
    if (item.kind === "override_request" && enforcement === "soft_mandatory" && may("waive"))
      actions.push({
        id: "waive",
        label: `Waive ${gate} for this version`,
        needs: 10,
        request: (reason) => ({ kind: "waive_gate", gate, artifactHash, reason }),
      });
  }
  if (may("guide"))
    actions.push({
      id: "guide",
      label: "Send guidance",
      needs: 1,
      request: (message) => ({ kind: "guide", message }),
    });
  const reason = "blocked" in item ? item.blocked.reason : undefined;
  // Both need more than a retry: which effect to look up, or a reason to go over a budget
  if (may("retry") && reason !== "outcome_unknown" && reason !== "budget_exceeded")
    actions.push({ id: "retry", label: "Try again", needs: 0, request: () => ({ kind: "retry" }) });
  return actions;
}

/**
 * A row names its check but not what kind it is, so nobody can tell there whether the check's own
 * words are about a holdout. The row then only says which check it is.
 */
export const plainWhy = (item: InboxItem): string => {
  if (!("gate" in item) || !item.gate.summary || !item.why.includes(item.gate.summary))
    return item.why;
  const rest = item.why.replace(item.gate.summary, "").replace(/[\s:.]+$/, "");
  return rest === "" ? `${item.gate.name} needs a decision` : rest;
};

/** What the check behind a row found, once the run itself says that it may be shown. */
export function gateText(
  item: InboxItem,
  detail: Pick<RunDetailResponse, "run" | "evidence"> | null,
): string | null {
  if (!("gate" in item) || detail?.run.id !== item.run.id) return null;
  const { name, artifactHash, summary } = item.gate;
  const row = evidenceFor(detail.evidence, item.run.id, artifactHash)?.gates.find(
    (g) => g.name === name && g.artifactHash === artifactHash,
  );
  return row && disclosureOf(row) === "open" ? summary : null;
}

function AskPanel({
  props,
  item,
  focusRef,
}: {
  props: Props;
  item: InboxItem;
  focusRef: React.RefObject<HTMLElement | null>;
}) {
  const { state, onReload } = props;
  const id = useId();
  const guard = useContext(ShellGuardContext);
  const now = useNow(item.deadline?.at);
  const about =
    "gate" in item ? item.gate.artifactHash : "question" in item ? item.question.questionId : "";
  const key = keyOf("ask", item.run.id, item.id, about);
  const [text, setText] = useKept(keyOf("text", key), "");
  const { send, busy, blocked, outcome, arrived, lost } = useSend(props.onAct, item.run.id, key);
  const hold = sendHold(guard, state);
  const actions = askActions(item);
  const options = "question" in item ? (item.question.options ?? []) : [];
  const writes = actions.some((a) => a.needs > 0);
  const off = hold !== null || blocked || outcome?.ok === true;
  const tooLong = guidanceProblem(text);
  const info = "blocked" in item ? item.blocked : undefined;
  const told = gateText(item, props.detail);
  const barred = item.actions.find((a) => a.disabledReason !== undefined)?.disabledReason;
  return (
    <section
      ref={focusRef}
      className="sf-ad__review"
      aria-labelledby={`${id}-title`}
      aria-busy={state.loading || busy}
      tabIndex={-1}
    >
      <header className="sf-ad__title">
        <h3 id={`${id}-title`}>{item.title}</h3>
        <p>{told === null ? plainWhy(item) : item.why}</p>
      </header>
      {(state.stale || guard.stale) && <StaleNote onReload={onReload} />}
      {state.error !== null && <LoadError text={state.error} onReload={onReload} />}
      <dl className="sf-tw__facts">
        <div>
          <dt>Whose move</dt>
          <dd>{nameOf(item.owner)}</dd>
        </div>
        <div>
          <dt>Waiting</dt>
          <dd>since {when(item.since)}</dd>
        </div>
        {item.deadline && (
          <div>
            <dt>Deadline</dt>
            <dd>
              {item.deadline.action} {relative(Date.parse(item.deadline.at), now)}
            </dd>
          </div>
        )}
        {info && (
          <div>
            <dt>Blocked by</dt>
            <dd>
              {BLOCKED[info.reason]?.label ?? info.reason}
              {info.gate && `: ${info.gate}`}
              {info.retries && `, ${info.retries.used} of ${info.retries.max} retries used`}
            </dd>
          </div>
        )}
        {info?.conflictsWith && (
          <div>
            <dt>Conflicts with</dt>
            <dd>
              <button
                type="button"
                className="sf-link"
                onClick={() => info.conflictsWith && props.onOpenRun(info.conflictsWith)}
              >
                {info.conflictsWith}
              </button>
            </dd>
          </div>
        )}
      </dl>
      {info?.paths && info.paths.length > 0 && (
        <ul className="sf-fv__plain" aria-label="Paths">
          {info.paths.map((p) => (
            <li key={p}>
              <code>{p}</code>
            </li>
          ))}
        </ul>
      )}
      {"gate" in item && (
        <section className="sf-ad__binding" aria-label="The check">
          <h4>{item.gate.name}</h4>
          <p>
            {told ??
              (props.detail
                ? "What it found isn't shown, because it may be about a holdout."
                : "What it found shows once the run has loaded.")}
          </p>
          <HashLine label="For version" hash={item.gate.artifactHash} />
        </section>
      )}
      {"question" in item && <p className="sf-tw__text">{item.question.text}</p>}

      <footer className="sf-ad__decide">
        <OutcomeNote
          outcome={outcome}
          state={state}
          onReload={onReload}
          onArrived={arrived}
          onLost={lost}
        />
        {options.length > 0 && actions.length > 0 && (
          <fieldset className="sf-fx-options sf-ad__options">
            <legend className="sf-sr">Answers</legend>
            {options.map((o) => (
              <label key={o} className="sf-fx-option" data-checked={text === o || undefined}>
                <input
                  type="radio"
                  name={`${id}-option`}
                  checked={text === o}
                  disabled={off}
                  onChange={() => setText(() => o)}
                />
                <span>{o}</span>
              </label>
            ))}
          </fieldset>
        )}
        {writes && (options.length === 0 || !("question" in item)) && (
          <TextArea
            label={"question" in item ? "Your answer" : "Reason or guidance"}
            hint={
              "gate" in item
                ? "Settling or waiving a check needs at least 10 characters."
                : undefined
            }
            minRows={2}
            value={text}
            disabled={off}
            onChange={(e) => {
              const { value } = e.target;
              setText(() => value);
            }}
          />
        )}
        <div className="sf-fx-row">
          {actions.map((a) => (
            <Button
              key={a.id}
              size="sm"
              variant={a.id === "waive" || a.id === "fail" ? "secondary" : "primary"}
              loading={busy}
              disabled={
                off || (a.needs > 0 && (text.trim().length < a.needs || tooLong !== undefined))
              }
              onClick={() =>
                void send(a.request(text.trim()), "Sent. It shows here once it is recorded.", text)
              }
            >
              {a.label}
            </Button>
          ))}
          {info?.connection && props.onConnect && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => info.connection && props.onConnect?.(item.run.id, info.connection)}
            >
              Connect {info.connection}
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => props.onOpenRun(item.run.id)}>
            Open the thread
          </Button>
        </div>
        {(hold ??
          (actions.length === 0 ? (barred ?? "You can't act on this from here.") : null)) && (
          <p className="sf-muted">{hold ?? barred ?? "You can't act on this from here."}</p>
        )}
      </footer>
    </section>
  );
}

/* ------------------------------------------------------------------ permissions */

const GRANT_LABEL: Record<GrantChoice, string> = {
  once: "Allow once",
  hour: "Allow for 1h",
  always: "Always allow",
  deny: "Deny",
  revoke: "Revoke",
};
const GRANT_ORDER: readonly GrantChoice[] = ["once", "hour", "always", "deny", "revoke"];

function Permissions({ props }: { props: Props }) {
  const { grants, state, onGrant, onReload } = props;
  const guard = useContext(ShellGuardContext);
  const now = useNow(...(grants ?? []).map((g) => g.expiresAt));
  const [asking, setAsking] = useState<string | null>(null);
  const sent = useHandoff(state, "grants", keyOf("grants"), () => {});
  if (!grants)
    return (
      <EmptyState
        title="Permissions aren't available here"
        text="This factory doesn't report permission requests yet."
      />
    );
  if (grants.length === 0)
    return <EmptyState title="No permission requests" text="Nothing asks for more access." />;
  const off =
    holdReason(guard, state, sent.refused) !== null || sent.blocked || state.pending || !onGrant;
  const choose = (id: string, choice: GrantChoice) => {
    if (off || !onGrant) return;
    setAsking(null);
    if (sent.start({ id, choice })) onGrant(id, choice);
  };
  return (
    <div className="sf-fv__stack">
      <p className="sf-muted">
        A permission lets an agent do something. It never approves a change.
      </p>
      {sent.refused && state.error !== null && <LoadError text={state.error} onReload={onReload} />}
      <OutcomeNote
        outcome={sent.unsure}
        state={state}
        onReload={onReload}
        onArrived={sent.arrived}
        onLost={sent.lost}
      />
      <ul className="sf-ad__grants">
        {grants.map((g) => {
          const past = g.expiresAt !== null && Date.parse(g.expiresAt) <= now;
          const status = past && g.status !== "revoked" ? "expired" : g.status;
          return (
            <li key={g.id}>
              <div className="sf-fx-row">
                <Status
                  tone={status === "pending" ? "waiting" : status === "active" ? "pass" : "neutral"}
                >
                  {status}
                </Status>
                <strong>{g.operation}</strong>
              </div>
              <p>
                {g.actor} in {g.repo}: {g.reason}
              </p>
              <p className="sf-muted">
                {g.expiresAt === null
                  ? "No end"
                  : `${past ? "Ended" : "Ends"} ${relative(Date.parse(g.expiresAt), now)}`}
              </p>
              {asking === g.id ? (
                <div className="sf-fx-note sf-s" data-s="waiting">
                  <span>
                    Let {g.actor} always do “{g.operation}” in {g.repo}, until someone revokes it?
                  </span>
                  <Button size="sm" disabled={off} onClick={() => choose(g.id, "always")}>
                    Always allow
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setAsking(null)}>
                    Cancel
                  </Button>
                </div>
              ) : (
                <div className="sf-fx-row">
                  {GRANT_ORDER.filter((c) => !past && g.allowed.includes(c)).map((c) => (
                    <Button
                      key={c}
                      size="sm"
                      variant={c === "deny" || c === "revoke" ? "destructive" : "secondary"}
                      aria-label={`${GRANT_LABEL[c]}: ${g.operation}, ${g.actor}`}
                      disabled={off}
                      onClick={() => (c === "always" ? setAsking(g.id) : choose(g.id, c))}
                    >
                      {GRANT_LABEL[c]}
                    </Button>
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {!onGrant && <p className="sf-muted">Permissions can't be changed from here.</p>}
    </div>
  );
}

/* ------------------------------------------------------------------ away mode */

type AwayRule = Away["rules"][number];
/** What the person changed, on the version they read. */
export type AwayDraft = Pick<
  Away,
  | "version"
  | "enabled"
  | "until"
  | "rules"
  | "notifyChannels"
  | "allowAutoProceedTiers"
  | "holdProtectedPaths"
>;
export const awayDraft = (p: Away): AwayDraft => ({
  version: p.version,
  enabled: p.enabled,
  until: p.until,
  rules: p.rules,
  notifyChannels: p.notifyChannels,
  allowAutoProceedTiers: p.allowAutoProceedTiers,
  holdProtectedPaths: p.holdProtectedPaths,
});

/** The policy to save, or null when it was written on another version. Locked rules never change. */
export function awayRequest(policy: Away, draft: AwayDraft): Away | null {
  if (draft.version !== policy.version || draft.rules.length !== policy.rules.length) return null;
  return {
    ...policy,
    ...draft,
    version: policy.version,
    rules: policy.rules.map((r, i) => {
      const next = draft.rules[i];
      if (r.locked || !next || next.label !== r.label) return r;
      const { effect } = next;
      const recipient = effect === "hold" ? null : next.recipient?.trim() || null;
      return { label: r.label, locked: false, effect, recipient };
    }),
  };
}

const EFFECT = { hold: "Hold", delegate: "Delegate", notify: "Notify" } as const;
const CHANNEL: Record<Away["notifyChannels"][number], string> = {
  web: "Web",
  github_review: "GitHub",
  slack: "Slack",
  teams: "Teams",
  mobile_push: "Phone",
};
const TIERS = ["low", "medium", "high"] as const;
const ruleText = (r: AwayRule): string =>
  `${EFFECT[r.effect]}${r.recipient ? ` to ${r.recipient}` : ""}`;

/** What saving would change, one line each. */
export function awayChanges(from: Away, to: Away): string[] {
  const changes: string[] = [];
  if (from.enabled !== to.enabled) changes.push(`Away Mode: ${to.enabled ? "on" : "off"}`);
  if (from.until !== to.until)
    changes.push(`Ends: ${to.until === null ? "when you turn it off" : when(to.until)}`);
  to.rules.forEach((r, i) => {
    const was = from.rules[i];
    if (was && ruleText(was) !== ruleText(r)) changes.push(`${r.label}: ${ruleText(r)}`);
  });
  const list = (all: readonly string[]) => (all.length === 0 ? "none" : [...all].join(", "));
  const same = (a: readonly string[], b: readonly string[]) =>
    [...a].sort().join() === [...b].sort().join();
  if (!same(from.notifyChannels, to.notifyChannels))
    changes.push(`Tell you by: ${list(to.notifyChannels.map((c) => CHANNEL[c]))}`);
  if (!same(from.allowAutoProceedTiers, to.allowAutoProceedTiers))
    changes.push(`Go on without you at risk: ${list(to.allowAutoProceedTiers)}`);
  if (from.holdProtectedPaths !== to.holdProtectedPaths)
    changes.push(`Hold changes to protected paths: ${to.holdProtectedPaths ? "yes" : "no"}`);
  return changes;
}

/** Why it can't be saved as it is, or null. */
export function awayProblem(to: Away, now: number): string | null {
  if (to.enabled && to.until !== null && !(Date.parse(to.until) > now))
    return "Choose an end that is still to come.";
  const open = to.rules.find((r) => r.effect === "delegate" && !r.recipient);
  return open ? `Say who takes over “${open.label}”.` : null;
}

const toLocal = (iso: string): string => {
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

type AwaySent = { busy: boolean; seen: string | null; answer: Away | null; problem: string | null };
const AWAY_QUIET: AwaySent = { busy: false, seen: null, answer: null, problem: null };

export function AwayPanel({
  away,
  state,
  onAway,
  onReload,
  onOpenRun,
}: Pick<Props, "away" | "state" | "onAway" | "onReload" | "onOpenRun">) {
  const id = useId();
  const guard = useContext(ShellGuardContext);
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const repo = away?.repo ?? "";
  const [draft, setDraft] = useKept<AwayDraft | null>(keyOf("away", repo), null);
  const [sent, setSent] = useKept<AwaySent>(keyOf("away-sent", repo), AWAY_QUIET);
  const [hidden, setHidden] = useKept(keyOf("away-summary", repo), "");
  // The server's own answer, until the view has caught up with it
  const policy = away && sent.answer && sent.seen === away.version ? sent.answer : away;
  const now = useNow(policy?.until, draft?.until);
  if (!policy)
    return <p className="sf-muted">Away Mode isn't available here: no policy was reported.</p>;

  const ended = policy.until !== null && Date.parse(policy.until) <= now;
  const on = policy.enabled && !ended;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const conflict = draft !== null && draft.version !== policy.version;
  const form = draft && !conflict ? draft : awayDraft(policy);
  const next = awayRequest(policy, form);
  const changes = next ? awayChanges(policy, next) : [];
  const problem = next ? awayProblem(next, now) : null;
  const hold = sendHold(guard, state);
  const off = !onAway || sent.busy || conflict || hold !== null;
  const edit = (change: Partial<AwayDraft>) => {
    setConfirming(false);
    setDraft((d) => ({ ...(d && !conflict ? d : awayDraft(policy)), ...change }));
  };
  const editRule = (at: number, change: Partial<AwayRule>) =>
    edit({ rules: form.rules.map((r, i) => (i === at && !r.locked ? { ...r, ...change } : r)) });
  const toggle = <T extends string>(all: readonly T[], one: T): T[] =>
    all.includes(one) ? all.filter((x) => x !== one) : [...all, one];

  const save = async () => {
    if (off || !onAway || !next || changes.length === 0 || awayProblem(next, Date.now())) return;
    setConfirming(false);
    setSent((s) => ({ ...s, busy: true, problem: null }));
    let answer: Away | null = null;
    let text: string | null = null;
    try {
      const r = await onAway(next);
      if (r.ok) answer = r.value;
      else if (r.status === 409)
        text =
          "The policy changed since you opened it, so nothing was saved. Your changes are kept.";
      else if (r.status !== undefined && r.status < 500) text = `This wasn't saved: ${r.error}`;
      else text = `${r.error}. It may have been saved all the same. Reload to see.`;
    } catch {
      text = "The connection dropped, so this may have been saved. Reload to see.";
    }
    setSent((s) => ({
      busy: false,
      seen: answer ? (away?.version ?? null) : s.seen,
      answer: answer ?? s.answer,
      problem: text,
    }));
    if (answer) setDraft((d) => (d === draft ? null : d));
  };
  const summary = JSON.stringify(policy.summary);

  return (
    <section className="sf-ad__away" aria-label="Away Mode">
      <div className="sf-fx-row">
        <Status tone={on ? "running" : "neutral"}>
          {on ? "Away" : ended && policy.enabled ? "Ended" : "Off"}
        </Status>
        <span>
          Away Mode in {policy.repo}
          {on &&
            (policy.until === null
              ? ", until you turn it off"
              : `, until ${when(policy.until)} (${zone})`)}
          {policy.enabled && ended && policy.until !== null && `, ended ${when(policy.until)}`}
        </span>
        <span className="sf-fv__push" />
        <Button
          size="sm"
          variant="secondary"
          aria-expanded={open}
          aria-controls={`${id}-panel`}
          onClick={() => setOpen(!open)}
        >
          {open ? "Close" : "Away Mode"}
        </Button>
      </div>
      {policy.summary.length > 0 && hidden !== summary && (
        <section className="sf-ad__summary" aria-label="While you were away">
          <strong>While you were away</strong>
          <ul className="sf-fv__plain">
            {policy.summary.map((s) => (
              <li key={s.label}>
                {s.label}: {s.count}{" "}
                {s.runIds.map((run) => (
                  <button
                    key={run}
                    type="button"
                    className="sf-link"
                    onClick={() => onOpenRun(run)}
                  >
                    {run}
                  </button>
                ))}
              </li>
            ))}
          </ul>
          <Button size="sm" variant="ghost" onClick={() => setHidden(() => summary)}>
            Dismiss
          </Button>
        </section>
      )}
      <div id={`${id}-panel`} hidden={!open} className="sf-fv__stack">
        {open && (
          <>
            <p className="sf-muted">
              This narrows what happens without you. Required checks, the number of approvals and
              who may give them stay as they are.
            </p>
            {sent.problem && (
              <div className="sf-fx-note sf-s" data-s="fail" role="alert">
                <Icon name="warn" /> <span>{sent.problem}</span>
                <Button size="sm" variant="secondary" onClick={onReload}>
                  Reload
                </Button>
              </div>
            )}
            {conflict && draft && (
              <div className="sf-fx-note sf-s" data-s="stale" role="alert">
                <Icon name="lock" />
                <div>
                  <p>
                    The policy is at version {policy.version} now. You changed version{" "}
                    {draft.version}, so your changes can't be saved.
                  </p>
                  <ul className="sf-fv__plain" aria-label="What you had chosen">
                    <li>Away Mode: {draft.enabled ? "on" : "off"}</li>
                    <li>
                      Ends: {draft.until === null ? "when you turn it off" : when(draft.until)}
                    </li>
                    {draft.rules
                      .filter((r) => !r.locked)
                      .map((r) => (
                        <li key={r.label}>
                          {r.label}: {ruleText(r)}
                        </li>
                      ))}
                  </ul>
                </div>
                <Button size="sm" onClick={() => setDraft(() => null)}>
                  Start from the current policy
                </Button>
              </div>
            )}
            <Switch
              label="Away Mode"
              description={`For your part in ${policy.repo}`}
              checked={form.enabled}
              disabled={off}
              onChange={(e) => edit({ enabled: e.target.checked })}
            />
            <TextField
              type="datetime-local"
              label={`Ends (${zone})`}
              hint="Empty: when you turn it off."
              value={form.until === null ? "" : toLocal(form.until)}
              disabled={off}
              onChange={(e) => {
                const at = new Date(e.target.value);
                edit({ until: Number.isNaN(at.getTime()) ? null : at.toISOString() });
              }}
            />
            <ul className="sf-ad__rules" aria-label="Rules">
              {form.rules.map((r, i) => (
                <li key={r.label} data-locked={r.locked || undefined}>
                  <strong>{r.label}</strong>
                  {r.locked ? (
                    <span>
                      <Icon name="lock" size={12} /> {ruleText(r)}. Set by the repository's policy.
                    </span>
                  ) : (
                    <>
                      <Select
                        size="sm"
                        aria-label={`What happens with ${r.label}`}
                        value={r.effect}
                        disabled={off}
                        options={(["hold", "delegate", "notify"] as const).map((e) => ({
                          value: e,
                          label: EFFECT[e],
                        }))}
                        onChange={(effect) => editRule(i, { effect: effect as AwayRule["effect"] })}
                      />
                      {r.effect !== "hold" && (
                        <TextField
                          size="sm"
                          aria-label={`Who for ${r.label}`}
                          placeholder={r.effect === "delegate" ? "Who takes over" : "Who to tell"}
                          value={r.recipient ?? ""}
                          disabled={off}
                          onChange={(e) => editRule(i, { recipient: e.target.value || null })}
                        />
                      )}
                    </>
                  )}
                </li>
              ))}
            </ul>
            <Switch
              label="Hold changes to protected paths"
              checked={form.holdProtectedPaths}
              disabled={off}
              onChange={(e) => edit({ holdProtectedPaths: e.target.checked })}
            />
            <fieldset className="sf-ad__checks">
              <legend>Go on without you, where the policy allows it, at risk</legend>
              {TIERS.map((t) => (
                <Checkbox
                  key={t}
                  label={t}
                  checked={form.allowAutoProceedTiers.includes(t)}
                  disabled={off}
                  onChange={() =>
                    edit({ allowAutoProceedTiers: toggle(form.allowAutoProceedTiers, t) })
                  }
                />
              ))}
            </fieldset>
            <fieldset className="sf-ad__checks">
              <legend>Tell you by</legend>
              {(Object.keys(CHANNEL) as (keyof typeof CHANNEL)[]).map((c) => (
                <Checkbox
                  key={c}
                  label={CHANNEL[c]}
                  checked={form.notifyChannels.includes(c)}
                  disabled={off}
                  onChange={() => edit({ notifyChannels: toggle(form.notifyChannels, c) })}
                />
              ))}
            </fieldset>
            {changes.length > 0 && !conflict && (
              <div className="sf-ad__preview">
                <strong>What changes</strong>
                <ul className="sf-fv__plain">
                  {changes.map((c) => (
                    <li key={c}>{c}</li>
                  ))}
                </ul>
                <div className="sf-fx-row">
                  {confirming ? (
                    <Button
                      size="sm"
                      disabled={off || problem !== null}
                      onClick={() => void save()}
                    >
                      Confirm for version {policy.version}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      loading={sent.busy}
                      disabled={off || problem !== null}
                      onClick={() => setConfirming(true)}
                    >
                      Review and save
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={sent.busy}
                    onClick={() => {
                      setConfirming(false);
                      setDraft(() => null);
                    }}
                  >
                    Discard
                  </Button>
                </div>
                {problem && <p role="status">{problem}</p>}
              </div>
            )}
            {(!onAway || hold) && (
              <p className="sf-muted">{hold ?? "Away Mode can't be changed from here."}</p>
            )}
          </>
        )}
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ the list */

const TAB_KINDS: Record<Exclude<Props["tab"], "permissions">, ReadonlySet<string>> = {
  approvals: new Set(["approval", "stale_approval", "returned"]),
  blocked: new Set(["question", "blocked", "override_request", "inconclusive"]),
};
export const rowsIn = (tab: Props["tab"], rows: InboxResponse): InboxItem[] =>
  tab === "permissions" ? [] : rows.filter((r) => TAB_KINDS[tab].has(r.kind));

const KIND_TEXT: Record<InboxItem["kind"], string> = {
  approval: "Approval",
  stale_approval: "Changed since you approved",
  returned: "New version ready",
  question: "Question",
  blocked: "Blocked",
  override_request: "Override",
  inconclusive: "Inconclusive check",
};

function quorumNote(item: InboxItem): string | null {
  const q = "approval" in item ? item.approval.quorum : null;
  return q ? `${q.received} of ${q.required} approvals` : null;
}

function Comparison({ item }: { item: InboxItem }) {
  const { was, now, diff } =
    "stale" in item
      ? { was: item.stale.previousHash, now: item.stale.currentHash, diff: item.stale.interdiff }
      : "returned" in item
        ? { was: null, now: item.returned.currentHash, diff: item.returned.interdiff }
        : { was: null, now: null, diff: undefined };
  if (!now) return null;
  return (
    <section className="sf-ad__binding" aria-label="What changed since">
      <h4>{item.why}</h4>
      {was && <HashLine label="You approved" hash={was} struck />}
      <HashLine label="Now" hash={now} />
      {diff && (
        <p className="sf-muted">
          {plural(diff.files, "file")}, {diff.added} added, {diff.removed} removed since then
        </p>
      )}
    </section>
  );
}

export function ApprovalHashDrawer(props: Props) {
  const { variant, tab, state, rows, selectedId, onReload, onClose } = props;
  const id = useId();
  const guard = useContext(ShellGuardContext);
  const narrow = useMedia("(max-width: 900px)");
  const region = useRef<HTMLElement>(null);
  const picked = useRef<string | null>(null);
  const mine = rowsIn(tab, rows);
  const shown = props.listed ? mine.filter((r) => props.listed?.has(r.id)) : mine;
  const selected = rows.find((r) => r.id === selectedId) ?? null;
  const detail =
    props.detail && (!selected || props.detail.run.id === selected.run.id) ? props.detail : null;
  const { approval, reviewed } = props;
  const now = useNow(...mine.map((r) => r.deadline?.at));

  const kind = selected ? selected.kind : null;
  const asks = kind !== null && TAB_KINDS.blocked.has(kind);
  /** The review that is loaded belongs to another row */
  const other =
    selected !== null &&
    "approval" in selected &&
    selected.approval.approvalId !== approval?.approvalId;
  let body: ReactNode;
  if (asks && selected)
    body = <AskPanel key={selected.id} props={props} item={selected} focusRef={region} />;
  else if (approval && reviewed && detail && !other)
    body = (
      <>
        {selected && <Comparison item={selected} />}
        <ReviewPanel
          key={`${reviewed.runId}|${reviewed.approvalId}`}
          props={props}
          detail={detail}
          approval={approval}
          reviewed={reviewed}
          focusRef={region}
        />
      </>
    );
  else if (state.loading)
    body = (
      <Loading label="Loading the review" className="sf-fv__stack">
        <Skeleton height={24} />
        <Skeleton height={120} />
        <Skeleton height={80} />
      </Loading>
    );
  else if (state.error !== null) body = <LoadError text={state.error} onReload={onReload} />;
  else if (selected)
    body = (
      <>
        <Comparison item={selected} />
        <EmptyState
          title="This review isn't loaded"
          text="Reload it, or open the thread."
          action={
            <>
              <Button size="sm" variant="secondary" onClick={onReload}>
                Reload
              </Button>
              <Button size="sm" variant="ghost" onClick={() => props.onOpenRun(selected.run.id)}>
                Open the thread
              </Button>
            </>
          }
        />
      </>
    );
  else
    body = (
      <EmptyState
        title={selectedId ? "This item is no longer waiting" : "Nothing selected"}
        text={
          selectedId
            ? "Someone dealt with it, or it was replaced. Choose another one from the list."
            : "Choose an item to see exactly what it asks for."
        }
      />
    );

  // The focus follows a choice made here into the review once it is there. Nothing else moves it.
  useLayoutEffect(() => {
    if (picked.current === null || picked.current !== selectedId || !region.current) return;
    picked.current = null;
    region.current.focus();
  });

  const title = asks ? "Needs you" : "Review and decide";
  const drawer = (
    <Dialog
      open
      className="sf-ad__drawer"
      title={title}
      initialFocus={region}
      closeOnBackdrop={false}
      closeLabel="Back"
      onOpenChange={(open) => !open && onClose()}
    >
      <div className="sf-fv">
        {props.detailNote}
        {body}
      </div>
    </Dialog>
  );
  if (variant === "embedded") return <div className="sf-fv sf-ad">{body}</div>;
  if (variant === "drawer") return drawer;

  const tabs = [
    {
      id: "approvals" as const,
      label: "Approvals",
      count: rowsIn("approvals", rows).filter((r) => r.mine).length,
    },
    {
      id: "blocked" as const,
      label: "Blocked on you",
      count: rowsIn("blocked", rows).filter((r) => r.mine).length,
    },
    {
      id: "permissions" as const,
      label: "Permissions",
      count: props.grants?.filter((g) => g.status === "pending").length ?? 0,
    },
  ];
  return (
    <div className="sf-fv sf-ad" aria-busy={state.loading}>
      <AwayPanel
        away={props.away}
        state={state}
        onAway={props.onAway}
        onReload={onReload}
        onOpenRun={props.onOpenRun}
      />
      <TabStrip id={id} label="What needs you" tabs={tabs} value={tab} onChange={props.onTab} />
      {(state.stale || guard.stale) && <StaleNote onReload={onReload} />}
      {props.listNote}
      <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-tab-${tab}`}>
        {tab === "permissions" ? (
          <Permissions props={props} />
        ) : mine.length === 0 && !selectedId ? (
          state.loading ? (
            <Loading label="Loading what needs you">
              <Skeleton height={64} />
            </Loading>
          ) : (
            <EmptyState
              title={tab === "approvals" ? "No approvals are waiting" : "Nothing is blocked on you"}
              text="You're caught up here."
            />
          )
        ) : (
          <div className="sf-ad__columns">
            <Card as="section" className="sf-ad__list" aria-label="Waiting items">
              <CardHeader title={tab === "approvals" ? "Approvals" : "Blocked on you"} />
              <CardContent>
                {shown.length === 0 && (
                  <EmptyState bare title="No exceptions" text="Nothing here needs you now." />
                )}
                <ul>
                  {shown.map((r) => (
                    <li key={r.id}>
                      <button
                        type="button"
                        aria-current={r.id === selectedId ? "true" : undefined}
                        onClick={() => {
                          picked.current = r.id;
                          props.onSelect(r.id);
                        }}
                      >
                        <span className="sf-fx-row">
                          <Status tone={r.kind === "stale_approval" ? "stale" : "waiting"}>
                            {KIND_TEXT[r.kind]}
                          </Status>
                          {r.riskTier && <Badge>{r.riskTier} risk</Badge>}
                        </span>
                        <strong>{r.title}</strong>
                        <span>{plainWhy(r)}</span>
                        <span className="sf-muted">
                          {[
                            nameOf(r.owner),
                            quorumNote(r),
                            r.deadline &&
                              `${r.deadline.action} ${relative(Date.parse(r.deadline.at), now)}`,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
            {narrow ? (
              selectedId && drawer
            ) : (
              <div className="sf-ad__detail">
                {props.detailNote}
                {body}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
