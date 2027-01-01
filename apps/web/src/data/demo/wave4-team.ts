/**
 * Synthetic team-mode stores for Phase 2 Wave 4, in the API's own shapes (`packages/contracts/src/
 * api.ts`): the team policy with its versions (ADR-0019 §2: `expect`, `stale_policy`,
 * `invalid_policy`, an identical policy recording nothing), the spend windows, the weekly findings
 * report with its two blobs, and a script of live harness events for the running demo attempt
 * (ADR-0020 §5). They back the fixture client and the tests' fake server, as `backend.ts` does.
 *
 * Fake data only.
 */
import type {
  BudgetsResponse,
  FindingsReportInboxItem,
  Principal,
  SessionEvent,
  TeamPolicy,
  TeamPolicyPut,
  TeamPolicyResponse,
} from "@agentrail/contracts";
import { canonical } from "./canonical.ts";
import { fakeSha, OWNER } from "./scenarios.ts";
import { budgetBlock } from "./wave4.ts";

export { canonical };

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const iso = (t: number) => new Date(t).toISOString();

/* ------------------------------------------------------------------ the team policy */

/** The demo's policy: the ADR's example, trimmed. */
export const DEMO_POLICY: TeamPolicy = {
  apiVersion: "factory/v1beta1",
  kind: "TeamPolicy",
  description: "Demo team, after the November incident review",
  spec: {
    floors: {
      gates: [
        { kind: "builtin.secret_scan", enforcement: "hard_mandatory", required: true },
        { kind: "builtin.protected_paths", enforcement: "hard_mandatory" },
        { kind: "command", enforcement: "soft_mandatory" },
      ],
      approvals: {
        exclude: ["requester", "run_initiator", "agent", "last_pusher"],
        min_count: 1,
        before_effectors: ["github.merge_pull_request"],
      },
      never_auto: { tiers: ["high"], classes: ["deps"], paths: ["infra/**"] },
    },
    allow: {
      harnesses: ["claude-code", "codex"],
      providers: ["anthropic", "openai"],
      models: ["anthropic/*", "openai/gpt-6.2*"],
    },
    budgets: { monthly: { max_cost_usd: 2000 } },
  },
};

export type PolicyOutcome =
  | { ok: true; value: TeamPolicyResponse }
  | {
      ok: false;
      status: 409 | 422;
      code: "stale_policy" | "invalid_policy";
      error: string;
      current?: TeamPolicyResponse;
      problems?: { pointer: string; message: string }[];
    };

export type DemoPolicy = {
  get(): TeamPolicyResponse;
  /** As the coordinator decides `set_team_policy` (the caller checks the role first) */
  put(put: TeamPolicyPut, by: Principal): PolicyOutcome;
  /** Someone else sets a new version, so a save naming the old one is stale */
  simulateSet(by: Principal): TeamPolicyResponse;
};

/**
 * What the schema and the policy's own rules refuse, as far as the demo checks: a gate kind listed
 * twice, and a judge floor above soft mandatory (the gate schema refuses a hard-mandatory judge).
 */
export function policyProblems(policy: TeamPolicy): { pointer: string; message: string }[] {
  const out: { pointer: string; message: string }[] = [];
  const gates = policy.spec?.floors?.gates ?? [];
  const seen = new Set<string>();
  gates.forEach((g, i) => {
    if (seen.has(g.kind))
      out.push({
        pointer: `/spec/floors/gates/${i}/kind`,
        message: `${g.kind} is listed twice: one floor per gate kind`,
      });
    seen.add(g.kind);
    if (g.kind === "llm_judge" && g.enforcement === "hard_mandatory")
      out.push({
        pointer: `/spec/floors/gates/${i}/enforcement`,
        message: "An llm_judge floor can't be above soft_mandatory",
      });
  });
  return out;
}

export function createDemoPolicy(now: () => number, start: TeamPolicy = DEMO_POLICY): DemoPolicy {
  let current: TeamPolicyResponse = {
    version: 3,
    digest: fakeSha(canonical(start)),
    policy: structuredClone(start),
    setBy: OWNER,
    setAt: iso(now() - 6 * DAY),
  };
  const set = (policy: TeamPolicy, by: Principal) => {
    current = {
      version: current.version + 1,
      digest: fakeSha(canonical(policy)),
      policy: structuredClone(policy),
      setBy: by,
      setAt: iso(now()),
    };
    return structuredClone(current);
  };
  return {
    get: () => structuredClone(current),
    put(put, by) {
      if (put.expect !== current.version)
        return {
          ok: false,
          status: 409,
          code: "stale_policy",
          error: `expected version ${put.expect}, the policy is at ${current.version}`,
          current: structuredClone(current),
        };
      const problems = policyProblems(put.policy);
      if (problems.length > 0)
        return {
          ok: false,
          status: 422,
          code: "invalid_policy",
          error: "the policy isn't valid",
          problems,
        };
      // An identical policy records nothing (ADR-0019 §2)
      if (fakeSha(canonical(put.policy)) === current.digest)
        return { ok: true, value: structuredClone(current) };
      return { ok: true, value: set(put.policy, by) };
    },
    simulateSet(by) {
      const next = structuredClone(current.policy ?? DEMO_POLICY);
      next.spec.allow = { ...next.spec.allow, profiles: ["bugfix-small", "docs"] };
      return set(next, by);
    },
  };
}

/* ------------------------------------------------------------------ spend windows */

/** Today's and this month's windows with a limit, as admission sees them at `now`. */
export function demoBudgets(now: number): BudgetsResponse {
  const d = new Date(now);
  const dayFrom = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const monthFrom = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const monthTo = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  const day = { from: iso(dayFrom), to: iso(dayFrom + DAY) };
  const month = { from: iso(monthFrom), to: iso(monthTo) };
  const block = budgetBlock(now);
  return {
    at: iso(now),
    windows: [
      {
        scope: { kind: "workflow", name: "dev.issue-to-pr" },
        window: "daily",
        ...day,
        limitUsd: 60,
        spentUsd: 21.35,
        reservedUsd: 6.1,
        holders: 3,
      },
      {
        scope: { kind: "group", id: "demo/web" },
        window: "daily",
        ...day,
        limitUsd: 40,
        spentUsd: 12.8,
        reservedUsd: 6.1,
        holders: 3,
      },
      {
        scope: block.scope,
        window: "monthly",
        ...month,
        limitUsd: block.limitUsd,
        spentUsd: block.spentUsd,
        reservedUsd: block.reservedUsd,
        holders: 3,
      },
      {
        scope: { kind: "factory" },
        window: "monthly",
        ...month,
        limitUsd: 1500,
        spentUsd: 742.15,
        reservedUsd: 8.3,
        holders: 4,
      },
      {
        scope: { kind: "team" },
        window: "monthly",
        ...month,
        limitUsd: 2000,
        spentUsd: 1210.6,
        reservedUsd: 8.3,
        holders: 4,
      },
    ],
  };
}

/* ------------------------------------------------------------------ the findings report */

export const FINDINGS_MARKDOWN = [
  "# Findings: 17 to 23 November",
  "",
  "Synthetic report for the demo data, in the shape `factory findings` writes.",
  "",
  "## Failures that keep coming back",
  "",
  "- **`tests` fails on `test/export/csv.test.ts`** in 4 runs: a fixture with Windows line endings. Fix the fixture, or normalise line endings in the reader.",
  "- **`typecheck` fails after dependency bumps** in 2 runs: `@types/node` moved ahead of the runtime.",
  "",
  "## Flaky tests",
  "",
  "- `test/cache/lru.test.ts > evicts by byte size` passed on a retry in 3 of 11 runs.",
  "",
  "## Spend",
  "",
  "- Cost per accepted outcome rose 12% week on week, driven by `feature` runs on `acme/web`.",
  "",
].join("\n");

export const FINDINGS_JSON = `${JSON.stringify(
  {
    window: { from: "2026-11-17T00:00:00.000Z", to: "2026-11-24T00:00:00.000Z" },
    findings: [
      { kind: "recurring_failure", gate: "tests", runs: 4 },
      { kind: "recurring_failure", gate: "typecheck", runs: 2 },
      { kind: "flaky_test", test: "test/cache/lru.test.ts > evicts by byte size", runs: 11 },
      { kind: "spend", detail: "cost per accepted outcome +12% week on week" },
    ],
  },
  null,
  2,
)}\n`;

/** The two blobs' SHA-256, checked against their text in the tests. */
export const FINDINGS_MARKDOWN_HASH =
  "sha256:c1adbdbc6506ec873f015115f283d4e3b73c6394280068c93d13bdd0ec46e99f";
export const FINDINGS_JSON_HASH =
  "sha256:530c54a6d7bf72639673c62e4cee88b959a141a498dd2fb0b74ff16c33e61005";

export type DemoFindings = {
  reports: FindingsReportInboxItem[];
  blob(hash: string): { mediaType: string; text: string } | null;
};

/** The newest weekly report, for maintainers and admins (`mine` per the viewer's roles). */
export function demoFindings(mine: boolean): DemoFindings {
  const report: FindingsReportInboxItem = {
    id: "findings:2026-11-17",
    kind: "findings_report",
    title: "Weekly findings",
    why: "4 findings in the week to 23 November",
    since: "2026-11-24T06:00:00.000Z",
    mine,
    audience: ["maintainer", "admin"],
    report: {
      reportId: "fr_2026-11-17",
      window: { from: "2026-11-17T00:00:00.000Z", to: "2026-11-24T00:00:00.000Z" },
      markdown: FINDINGS_MARKDOWN_HASH,
      json: FINDINGS_JSON_HASH,
      findings: 4,
    },
    actions: [{ id: "open", label: "Read the report", primary: true }],
  };
  return {
    reports: [report],
    blob(hash) {
      if (hash === FINDINGS_MARKDOWN_HASH)
        return { mediaType: "text/markdown", text: FINDINGS_MARKDOWN };
      if (hash === FINDINGS_JSON_HASH)
        return { mediaType: "application/json", text: FINDINGS_JSON };
      return null;
    },
  };
}

/* ------------------------------------------------------------------ a live session */

/** A normalized harness event (packages/harness), as the session stream carries it. */
export type HarnessEvent = { type: string } & Record<string, unknown>;

/** What the demo agent does live, as normalized harness events (packages/harness). */
const SCRIPT: HarnessEvent[] = [
  { type: "turn.started", turn: 1 },
  { type: "session.started", turn: 1, model: "anthropic/claude-sonnet-5-5" },
  {
    type: "message.completed",
    turn: 1,
    messageId: "m1",
    channel: "text",
    text: "I'll read how the account pages pick their colours, then follow the system theme.",
  },
  {
    type: "tool.started",
    turn: 1,
    callId: "c1",
    name: "Grep",
    kind: "search",
    input: { pattern: "color-scheme", path: "src/account" },
  },
  { type: "tool.completed", turn: 1, callId: "c1", status: "ok" },
  {
    type: "tool.started",
    turn: 1,
    callId: "c2",
    name: "Read",
    kind: "read",
    input: { path: "src/account/theme.ts" },
  },
  { type: "tool.completed", turn: 1, callId: "c2", status: "ok" },
  {
    type: "message.completed",
    turn: 1,
    messageId: "m2",
    channel: "text",
    text: "The pages hard-code light colours. Moving them to tokens with a dark set.",
  },
  { type: "file.changed", turn: 1, path: "src/account/theme.ts" },
  { type: "file.changed", turn: 1, path: "src/account/tokens.css" },
  {
    type: "tool.started",
    turn: 1,
    callId: "c3",
    name: "Bash",
    kind: "execute",
    input: { command: "pnpm dev --port 5173 --host 127.0.0.1" },
  },
  { type: "tool.completed", turn: 1, callId: "c3", status: "ok" },
  {
    type: "message.completed",
    turn: 1,
    messageId: "m3",
    channel: "text",
    text: "The preview is up. Adding the switch to the account menu next.",
  },
  {
    type: "tool.started",
    turn: 1,
    callId: "c4",
    name: "Edit",
    kind: "edit",
    input: { path: "src/account/menu.tsx" },
  },
];

/** A guidance turn: after interrupting the running one, or once it ended. */
export function guidanceScript(
  turn: number,
  message: string,
  interrupted: boolean,
): HarnessEvent[] {
  return [
    { type: "turn.completed", turn: turn - 1, status: interrupted ? "interrupted" : "completed" },
    { type: "turn.started", turn, resumeSessionId: "sess_demo" },
    {
      type: "message.completed",
      turn,
      messageId: `g${turn}`,
      channel: "text",
      text: `Taking the guidance: ${message.slice(0, 200)}`,
    },
  ];
}

/** The script as `SessionEvent`s from `seq`, one every `stepMs` before `now`. */
export function sessionEvents(
  runId: string,
  leaseId: string,
  stage: SessionEvent["stage"],
  events: readonly HarnessEvent[],
  firstSeq: number,
  at: number,
): SessionEvent[] {
  return events.map((event, i) => ({
    runId,
    stage,
    leaseId,
    seq: firstSeq + i,
    at: iso(at + i * 1000),
    event: { ...event },
  }));
}

export const DEMO_SESSION_SCRIPT: readonly HarnessEvent[] = SCRIPT;

/* ------------------------------------------------------------------ the ledger's groups */

/**
 * The team demo's ledger entries with `groups` (P2-44 writes them when a run finishes, from the
 * directory's owners of its repository): most are the web group's, a third SRE's, a few both.
 */
export function withDemoGroups<T extends { groups?: string[] }>(entries: readonly T[]): T[] {
  return entries.map((e, i) => ({
    ...e,
    groups: i % 7 === 0 ? ["demo/web", "sre"] : i % 3 === 0 ? ["sre"] : ["demo/web"],
  }));
}
