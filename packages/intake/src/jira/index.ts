import { randomUUID } from "node:crypto";
import type { IntakeEventReceivedPayload, RunStatus } from "@agentrail/contracts";
import { repository } from "../github.ts";
import { digest } from "../push/signature.ts";
import {
  createJiraWebhookVerifier,
  isJiraId,
  type JiraBinding,
  type JiraWebhook,
  type JiraWebhookAuth,
  type JiraWebhookFailure,
  jiraOrigin,
} from "./auth.ts";
import {
  createJiraClient,
  JiraHttpError,
  type JiraIssue,
  JiraScopeError,
  type JiraTransport,
} from "./client.ts";
import {
  type JiraAdmission,
  type JiraDeliveryEntry,
  type JiraSubmissionIntent,
  type JiraTransitionRule,
  type JiraWorkItem,
  openJiraStore,
  type TransitionReceipt,
} from "./store.ts";

export type { JiraBinding, JiraWebhook, JiraWebhookAuth } from "./auth.ts";
export type { JiraIssue, JiraRelayRequest, JiraTransport } from "./client.ts";
export type {
  JiraAdmission,
  JiraIssueIdentity,
  JiraSubmissionIntent,
  JiraTransitionRule,
  JiraWorkItem,
} from "./store.ts";

export type JiraIntakeResult =
  | JiraWebhookFailure
  | { ok: false; code: "unavailable" | "when_error"; audited?: boolean }
  | {
      ok: true;
      outcome: "submitted" | "duplicate" | "stale" | "self_update" | "observed" | "ignored";
      reason?: string;
      audited?: boolean;
    };

export type JiraRunTransition = {
  /** Resolve from the coordinator's persisted work-item link. */
  issueId: string;
  runId: string;
  /** Stable ID of the coordinator's run.status_changed event. */
  transitionId: string;
  status: RunStatus;
};

export type JiraReturnResult =
  | { ok: true; outcome: "applied" | "already_at_target" }
  | {
      ok: false;
      code: "unpermitted" | "conflict" | "scope_mismatch" | "retryable" | "rejected" | "unknown";
    };

export type JiraAuditInfo = {
  bodyDigest: string;
  outcome: "ignored" | "stale" | "observed" | "self_update" | "rejected";
  reason: string;
};

export type JiraBridgeOptions = {
  binding: JiraBinding;
  auth: JiraWebhookAuth;
  transport: JiraTransport;
  /** Existing private state directory, owned by the coordinator's exclusive writer. */
  directory: string;
  transitions: Partial<Record<RunStatus, JiraTransitionRule>>;
  /**
   * When set, admit only an issue whose canonical labels include any of these (case-insensitive).
   * An unlabeled issue does not set `state.admission`, so labelling it later can still admit.
   */
  labels?: readonly string[];
  /** Optional condition checked against the canonical issue before persisting an admission. */
  condition?: (issue: JiraIssue, externalId: string) => "admit" | "ignore" | "error";
  /**
   * Build the immutable submission intent snapshot persisted with the admission before the first
   * submission attempt. When set, pending admissions missing a saved intent are refused rather
   * than rebuilt from current configuration.
   */
  prepare?: (item: JiraWorkItem) => JiraSubmissionIntent;
  /** Build a durable audit record for non-submitted outcomes so retries preserve the decision. */
  makeAudit?: (info: JiraAuditInfo) => IntakeEventReceivedPayload;
  /** Persist a durable audit record built by `makeAudit`. Throw on failure to keep it pending. */
  recordAudit?: (record: IntakeEventReceivedPayload) => Promise<void>;
  /** Admission only, using the stable dedupe key and a configured factory principal. */
  submit: (item: JiraWorkItem, intent?: JiraSubmissionIntent) => Promise<void>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const optionalNonEmpty = (value: unknown) => value === undefined || nonEmpty(value);
const requesterKinds = new Set(["system", "user", "bot"]);

function isRepo(value: unknown): boolean {
  try {
    return typeof value === "string" && repository(value) === value.toLowerCase();
  } catch {
    return false;
  }
}

function isValidIntent(value: unknown): value is JiraSubmissionIntent {
  if (!isRecord(value) || !isRecord(value.record) || !isRecord(value.request)) return false;
  const { record, request } = value;
  const { source, requester, labels } = request;
  if (!isRecord(source) || !isRecord(requester)) return false;
  return (
    nonEmpty(record.deliveryId) &&
    nonEmpty(record.sourceId) &&
    record.sourceType === "jira.issue" &&
    optionalNonEmpty(record.externalId) &&
    record.outcome === "matched" &&
    nonEmpty(record.reason) &&
    nonEmpty(record.workflow) &&
    nonEmpty(record.workItemId) &&
    source.type === "jira.issue" &&
    nonEmpty(source.deliveryId) &&
    optionalNonEmpty(source.externalId) &&
    optionalNonEmpty(source.url) &&
    nonEmpty(request.title) &&
    typeof requester.kind === "string" &&
    requesterKinds.has(requester.kind) &&
    nonEmpty(requester.id) &&
    isRepo(request.repo) &&
    (labels === undefined || (Array.isArray(labels) && labels.every(nonEmpty))) &&
    nonEmpty(request.workflow) &&
    nonEmpty(request.dedupeKey)
  );
}

function resultForAudit(record: IntakeEventReceivedPayload, audited = true): JiraIntakeResult {
  if (record.outcome === "rejected")
    return {
      ok: false,
      code: record.reason === "when_error" ? "when_error" : "unavailable",
      ...(audited ? { audited: true } : {}),
    };
  if (record.reason === "stale" || record.reason === "observed" || record.reason === "self_update")
    return { ok: true, outcome: record.reason, ...(audited ? { audited: true } : {}) };
  return {
    ok: true,
    outcome: "ignored",
    reason: record.reason,
    ...(audited ? { audited: true } : {}),
  };
}

export function createJiraBridge(options: JiraBridgeOptions) {
  const binding = Object.freeze({ ...options.binding, origin: jiraOrigin(options.binding).origin });
  const verify = createJiraWebhookVerifier(binding, options.auth);
  const client = createJiraClient(binding, options.transport);
  const store = openJiraStore(options.directory, binding);
  const { condition, prepare, makeAudit, recordAudit, submit } = options;
  const requiredLabels = options.labels?.map((label) => label.toLowerCase());
  const rules = new Map(
    Object.entries(options.transitions).map(([status, rule]) => {
      if (
        !rule ||
        [rule.jiraTransitionId, rule.fromStatusId, rule.targetStatusId].some(
          (id) => !isJiraId(id),
        ) ||
        rule.fromStatusId === rule.targetStatusId
      )
        throw Error("Invalid Jira return transition mapping");
      return [status, { ...rule }] as const;
    }),
  );

  async function finishAdmission(admission: JiraAdmission | undefined, save: () => void) {
    if (!admission || admission.completed) return;
    if (prepare && !isValidIntent(admission.intent))
      throw Error(
        "Pending Jira admission is missing a valid saved submission intent; refusing to replay with current configuration",
      );
    await submit(
      structuredClone(admission.item),
      admission.intent ? structuredClone(admission.intent) : undefined,
    );
    admission.completed = true;
    save();
  }

  async function finishAudit(entry: JiraDeliveryEntry, save: () => void) {
    if (!entry.pendingAudit || !recordAudit) return;
    await recordAudit(structuredClone(entry.pendingAudit));
    entry.audit = {
      outcome: entry.pendingAudit.outcome === "rejected" ? "rejected" : "ignored",
      reason: entry.pendingAudit.reason,
    };
    delete entry.pendingAudit;
    save();
  }

  async function settleAudit(
    entry: JiraDeliveryEntry,
    info: JiraAuditInfo,
    save: () => void,
  ): Promise<JiraIntakeResult> {
    if (makeAudit && recordAudit) entry.pendingAudit = makeAudit(info);
    save();
    if (entry.pendingAudit && recordAudit) {
      const pending = structuredClone(entry.pendingAudit);
      await finishAudit(entry, save);
      return resultForAudit(pending);
    }
    if (info.outcome === "rejected")
      return { ok: false, code: info.reason === "when_error" ? "when_error" : "unavailable" };
    return info.outcome === "ignored"
      ? { ok: true, outcome: "ignored", reason: info.reason }
      : { ok: true, outcome: info.outcome };
  }

  async function retryPendingAudits(
    deliveries: Record<string, JiraDeliveryEntry>,
    save: () => void,
  ) {
    if (!recordAudit) return;
    for (const entry of Object.values(deliveries)) {
      if (!entry.pendingAudit) continue;
      try {
        await finishAudit(entry, save);
      } catch {
        // Keep failed pending audits intact for a later delivery or startup recovery.
      }
    }
  }

  async function receive(webhook: JiraWebhook, signal?: AbortSignal): Promise<JiraIntakeResult> {
    const hint = await verify(webhook);
    if (!hint.ok) return hint;
    const { issueId } = hint;
    try {
      return await store.run(issueId, async (state, save): Promise<JiraIntakeResult> => {
        let pendingPrior: JiraDeliveryEntry | undefined;
        let pendingRecord: IntakeEventReceivedPayload | undefined;
        const result = await (async (): Promise<JiraIntakeResult> => {
          await finishAdmission(state.admission, save);
          const prior = state.deliveries[hint.digest];
          if (prior) {
            if (prior.pendingAudit && recordAudit) {
              pendingPrior = prior;
              pendingRecord = structuredClone(prior.pendingAudit);
              return resultForAudit(pendingRecord, false);
            }
            if (prior.audit)
              return prior.audit.outcome === "rejected"
                ? {
                    ok: false,
                    code: prior.audit.reason === "when_error" ? "when_error" : "unavailable",
                    audited: true,
                  }
                : { ok: true, outcome: "duplicate", reason: prior.audit.reason, audited: true };
            return state.admission
              ? { ok: true, outcome: "duplicate" }
              : { ok: true, outcome: "duplicate", reason: "already_processed" };
          }
          const current = await client.readIssue(issueId, signal);
          const receipts = Object.values(state.receipts);
          const ownEffect = receipts.some(
            (receipt) =>
              receipt.marker &&
              (receipt.state === "applied" || receipt.state === "uncertain") &&
              (receipt.marker === hint.trace ||
                (receipt.marker === current.marker && receipt.targetStatusId === current.statusId)),
          );
          const bodyDigest = hint.digest.slice(7);
          const entry: JiraDeliveryEntry = {
            ...(hint.deliveryId && { deliveryId: hint.deliveryId }),
          };
          if (ownEffect) {
            state.deliveries[hint.digest] = entry;
            // A delayed trace can arrive after a human changes the issue again.
            return await settleAudit(
              entry,
              { bodyDigest, outcome: "self_update", reason: "self_update" },
              save,
            );
          }
          if (state.updatedAt !== undefined && current.updatedAt <= state.updatedAt) {
            state.deliveries[hint.digest] = entry;
            return await settleAudit(
              entry,
              { bodyDigest, outcome: "stale", reason: "stale" },
              save,
            );
          }
          // A return receipt also proves the factory already has a linked run. A bare,
          // delayed webhook cannot start work even if its trace was omitted or overwritten.
          if (state.admission || receipts.length) {
            state.deliveries[hint.digest] = entry;
            state.updatedAt = current.updatedAt;
            return await settleAudit(
              entry,
              { bodyDigest, outcome: "observed", reason: "observed" },
              save,
            );
          }
          if (
            requiredLabels &&
            !current.labels.some((label) => requiredLabels.includes(label.toLowerCase()))
          ) {
            state.deliveries[hint.digest] = entry;
            state.updatedAt = current.updatedAt;
            return await settleAudit(
              entry,
              { bodyDigest, outcome: "ignored", reason: "label_missing" },
              save,
            );
          }
          const externalId = `jira:${digest(JSON.stringify([binding.siteId, binding.projectId, issueId])).slice(7)}`;
          if (condition) {
            let decision: "admit" | "ignore" | "error";
            try {
              decision = condition(current, externalId);
            } catch {
              decision = "error";
            }
            if (decision === "error") {
              return { ok: false, code: "when_error" };
            }
            if (decision === "ignore") {
              state.deliveries[hint.digest] = entry;
              state.updatedAt = current.updatedAt;
              return await settleAudit(
                entry,
                { bodyDigest, outcome: "ignored", reason: "when_false" },
                save,
              );
            }
          }
          const item: JiraWorkItem = {
            issue: { ...binding, issueId },
            source: { type: "jira.issue", externalId, deliveryId: externalId, url: current.url },
            title: current.title,
            labels: current.labels,
            bodyDigest,
            dedupeKey: externalId,
            approvalAuthority: "none",
          };
          const intent = prepare ? structuredClone(prepare(item)) : undefined;
          if (prepare && !isValidIntent(intent))
            throw Error("Compiled Jira submission intent is invalid");
          state.deliveries[hint.digest] = entry;
          state.updatedAt = current.updatedAt;
          state.admission = {
            completed: false,
            item,
            ...(intent !== undefined ? { intent } : {}),
          };
          save();
          await finishAdmission(state.admission, save);
          return { ok: true, outcome: "submitted" };
        })();
        await retryPendingAudits(state.deliveries, save);
        if (pendingPrior && pendingRecord) {
          return resultForAudit(pendingRecord, !pendingPrior.pendingAudit);
        }
        return result;
      });
    } catch (error) {
      return {
        ok: false,
        code: error instanceof JiraScopeError ? "scope_mismatch" : "unavailable",
      };
    }
  }

  async function resumeIntake() {
    type ReplayFailure = {
      issueId: string;
      kind: "admission" | "audit" | "issue";
      missingIntent: boolean;
      error: unknown;
    };
    const isMissingIntent = (error: unknown) =>
      error instanceof Error && error.message.includes("saved submission intent");
    const failures: ReplayFailure[] = [];
    for (const issueId of store.issueIds()) {
      try {
        await store.run(issueId, async (state, save) => {
          try {
            await finishAdmission(state.admission, save);
          } catch (error) {
            failures.push({
              issueId,
              kind: "admission",
              missingIntent: isMissingIntent(error),
              error,
            });
          }
          for (const entry of Object.values(state.deliveries)) {
            try {
              await finishAudit(entry, save);
            } catch (error) {
              failures.push({
                issueId,
                kind: "audit",
                missingIntent: false,
                error,
              });
            }
          }
        });
      } catch (error) {
        failures.push({
          issueId,
          kind: "issue",
          missingIntent: false,
          error,
        });
      }
    }
    if (failures.length) {
      const missing = failures.filter((f) => f.missingIntent);
      const other = failures.filter((f) => !f.missingIntent);
      const parts: string[] = [];
      if (missing.length)
        parts.push(
          `missing a valid saved submission intent for issue(s): ${[...new Set(missing.map((f) => f.issueId))].join(", ")}`,
        );
      if (other.length)
        parts.push(
          `replay failed for ${other.map((f) => `issue ${f.issueId} (${f.kind})`).join(", ")}`,
        );
      throw new AggregateError(
        failures.map((f) =>
          Error(
            `Jira intake replay failed for issue ${f.issueId} (${f.kind}${f.missingIntent ? ": missing saved submission intent" : ""})`,
            { cause: f.error },
          ),
        ),
        missing.length && !other.length
          ? `Pending Jira admission is ${parts[0]}; refusing to replay with current configuration`
          : `Could not replay pending Jira intake: ${parts.join("; ")}`,
      );
    }
  }

  async function transition(
    input: JiraRunTransition,
    signal?: AbortSignal,
  ): Promise<JiraReturnResult> {
    const { issueId, runId, transitionId, status } = input;
    if (!isJiraId(issueId) || !runId || !transitionId) return { ok: false, code: "scope_mismatch" };
    const rule = rules.get(status);
    if (!rule) return { ok: false, code: "unpermitted" };
    const key = digest(JSON.stringify([runId, transitionId, rule.targetStatusId]));
    try {
      return await store.run(issueId, async (state, save): Promise<JiraReturnResult> => {
        const prior = state.receipts[key];
        if (prior?.state === "applied" || prior?.state === "already_at_target")
          return { ok: true, outcome: prior.state };
        if (prior?.state === "rejected") return { ok: false, code: "rejected" };
        const current = await client.readIssue(issueId, signal);

        // The property is written within the Jira transition request. Target status alone
        // cannot distinguish a successful write from a concurrent user's transition.
        const uncertain = Object.values(state.receipts).find(
          (receipt) => receipt.state === "uncertain",
        );
        if (uncertain) {
          if (!uncertain.marker || uncertain.marker !== current.marker)
            return { ok: false, code: "unknown" };
          uncertain.state = "applied";
          save();
          if (uncertain === prior) return { ok: true, outcome: "applied" };
        }
        if (
          Object.values(state.receipts).some(
            (receipt) =>
              receipt.runId === runId &&
              receipt.transitionId === transitionId &&
              receipt.targetStatusId !== rule.targetStatusId,
          )
        )
          return { ok: false, code: "conflict" };

        const receipt: TransitionReceipt = prior ?? {
          ...rule,
          runId,
          transitionId,
          beforeUpdatedAt: current.updatedAt,
          state: "already_at_target",
        };
        if (!prior && current.statusId === rule.targetStatusId) {
          state.receipts[key] = receipt;
          save();
          return { ok: true, outcome: "already_at_target" };
        }
        if (
          current.statusId !== rule.fromStatusId ||
          current.updatedAt !== receipt.beforeUpdatedAt ||
          rule.fromStatusId !== receipt.fromStatusId ||
          rule.jiraTransitionId !== receipt.jiraTransitionId
        )
          return { ok: false, code: "conflict" };
        if (!(await client.permits(issueId, rule.jiraTransitionId, rule.targetStatusId, signal)))
          return { ok: false, code: "unpermitted" };
        const checked = await client.readIssue(issueId, signal);
        if (
          checked.statusId !== current.statusId ||
          checked.updatedAt !== current.updatedAt ||
          checked.marker !== current.marker
        )
          return { ok: false, code: "conflict" };

        signal?.throwIfAborted();
        const marker = receipt.marker ?? `agentrail:${randomUUID()}`;
        receipt.marker = marker;
        receipt.state = "uncertain";
        state.receipts[key] = receipt;
        save();
        try {
          await client.apply(issueId, rule.jiraTransitionId, marker, signal);
        } catch (error) {
          if (error instanceof JiraHttpError && error.status === 429) {
            receipt.state = "retryable";
            save();
            return { ok: false, code: "retryable" };
          }
          if (
            error instanceof JiraHttpError &&
            [400, 401, 403, 404, 409, 413, 422].includes(error.status)
          ) {
            receipt.state = "rejected";
            save();
            return { ok: false, code: "rejected" };
          }
          return { ok: false, code: "unknown" };
        }
        receipt.state = "applied";
        save();
        return { ok: true, outcome: "applied" };
      });
    } catch (error) {
      return { ok: false, code: error instanceof JiraScopeError ? "scope_mismatch" : "retryable" };
    }
  }

  return { receive, resumeIntake, transition };
}
