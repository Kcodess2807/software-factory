import {
  type ActionRefusal,
  isDaemonTrustTier,
  parseDiffLineComments,
  type RunActionRequest,
  type WorkItemCreateRequest,
} from "@agentrail/contracts";

const IDENTIFIER = /^[a-z][a-z0-9_]{0,62}$/;
const NAME = /^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** An effect's idempotency key, as the decider names it: printable ASCII without spaces. */
const EFFECT_KEY = /^[!-~]{1,512}$/;
export const SHA256 = /^sha256:[a-f0-9]{64}$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const text = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const matches = (pattern: RegExp) => (value: unknown) =>
  typeof value === "string" && pattern.exec(value)?.[0] === value;
const optional = (check: (value: unknown) => boolean) => (value: unknown) =>
  value === undefined || check(value);

type Fields = Record<string, (value: unknown) => boolean>;
function validateFields(body: Record<string, unknown>, fields: Fields): string | undefined {
  for (const key of Object.keys(body))
    if (!Object.hasOwn(fields, key)) return `unexpected field: ${key}`;
  for (const [key, check] of Object.entries(fields))
    if (!check(Object.hasOwn(body, key) ? body[key] : undefined)) return `invalid field: ${key}`;
}

function bindingList(value: unknown) {
  if (!Array.isArray(value) || value.length === 0) return false;
  const names = new Set<string>();
  for (const item of value) {
    if (
      !isRecord(item) ||
      validateFields(item, { name: matches(IDENTIFIER), hash: matches(SHA256) })
    )
      return false;
    const name = item.name as string;
    if (names.has(name)) return false;
    names.add(name);
  }
  return true;
}

const commentFields: Fields = {
  text,
  line: optional((value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 1),
  quote: optional((v) => typeof v === "string" && v.length >= 1 && v.length <= 500),
  path: optional((v) => typeof v === "string" && v.length >= 1 && v.length <= 512),
};
/** Comments on lines of a diff: at most 100, each on a path inside the repository. */
const diffComments = optional((value) => parseDiffLineComments(value) !== undefined);
const gateBinding = { gate: matches(IDENTIFIER), artifactHash: matches(SHA256), reason: text };
const actionFields: Record<RunActionRequest["kind"], Fields> = {
  rerun_gate: { gate: optional(matches(IDENTIFIER)) },
  decide: {
    approvalId: matches(ID),
    decision: (value) => value === "approve" || value === "request_changes" || value === "reject",
    bindsTo: bindingList,
    comment: optional(text),
    comments: optional(
      (value) =>
        Array.isArray(value) &&
        value.every((item) => isRecord(item) && !validateFields(item, commentFields)),
    ),
    diffComments,
  },
  answer: { questionId: matches(ID), text },
  // With `live` (ADR-0020): guidance for the attempt running now, into its session.
  guide: {
    message: text,
    live: optional((value) => value === "interrupt" || value === "next_turn"),
    diffComments,
  },
  // With `effect`: re-request that effect under its own key, after its outcome was unknown (H4).
  // With `overBudget` (ADR-0019): admit a run refused at admission past that window, with a
  // reason; the coordinator checks who may and how long the reason is.
  retry: {
    effect: optional(matches(EFFECT_KEY)),
    overBudget: optional((value) => isRecord(value) && !validateFields(value, { reason: text })),
  },
  cancel: { reason: optional(text) },
  waive_gate: gateBinding,
  resolve_gate: { ...gateBinding, pass: (value) => typeof value === "boolean" },
  revert: { reason: text },
};

/** Validates the wire shape. The coordinator checks decision policy and can refuse with a code. */
export function parseAction(body: unknown): RunActionRequest | string {
  if (!isRecord(body)) return "request body must be a JSON object";
  const { kind, ...rest } = body;
  if (typeof kind !== "string" || !Object.hasOwn(actionFields, kind))
    return `unknown action kind: ${JSON.stringify(kind)}`;
  return (
    validateFields(rest, actionFields[kind as RunActionRequest["kind"]]) ??
    (body as RunActionRequest)
  );
}

const formFields: Fields = {
  title: text,
  body: optional((value) => typeof value === "string"),
  repo: optional(matches(REPO)),
  workflow: optional(matches(NAME)),
  labels: optional(
    (value) => Array.isArray(value) && value.every(text) && new Set(value).size === value.length,
  ),
  params: optional(isRecord),
  mode: optional(isDaemonTrustTier),
  providerId: optional(text),
  worktreePath: optional(text),
  sources: optional((value) => Array.isArray(value) && value.every(text)),
};

export function parseWorkItem(body: unknown): WorkItemCreateRequest | string {
  if (!isRecord(body)) return "request body must be a JSON object";
  return validateFields(body, formFields) ?? (body as WorkItemCreateRequest);
}

const refusals = {
  not_eligible: true,
  stale_binding: true,
  not_applicable: true,
  already_decided: true,
  invalid_decision: true,
  reason_required: true,
  separation_of_duties: true,
} satisfies Record<ActionRefusal, true>;

export function isRefusal(code: string): code is ActionRefusal {
  return Object.hasOwn(refusals, code);
}
