import { randomUUID } from "node:crypto";
import type { RunStatus } from "@agentrail/contracts";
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
import { createJiraClient, JiraHttpError, JiraScopeError, type JiraTransport } from "./client.ts";
import {
  type JiraTransitionRule,
  type JiraWorkItem,
  openJiraStore,
  type TransitionReceipt,
} from "./store.ts";

export type { JiraBinding, JiraWebhook, JiraWebhookAuth } from "./auth.ts";
export type { JiraRelayRequest, JiraTransport } from "./client.ts";
export type { JiraIssueIdentity, JiraTransitionRule, JiraWorkItem } from "./store.ts";

export type JiraIntakeResult =
  | JiraWebhookFailure
  | { ok: false; code: "unavailable" }
  | {
      ok: true;
      outcome: "submitted" | "duplicate" | "stale" | "self_update" | "observed" | "ignored";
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
  /** Admission only, using the stable dedupe key and a configured factory principal. */
  submit: (item: JiraWorkItem) => Promise<void>;
};

export function createJiraBridge(options: JiraBridgeOptions) {
  const binding = Object.freeze({ ...options.binding, origin: jiraOrigin(options.binding).origin });
  const verify = createJiraWebhookVerifier(binding, options.auth);
  const client = createJiraClient(binding, options.transport);
  const store = openJiraStore(options.directory, binding);
  const submit = options.submit;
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

  async function finishAdmission(
    admission: { item: JiraWorkItem; completed: boolean } | undefined,
    save: () => void,
  ) {
    if (admission && !admission.completed) {
      await submit(structuredClone(admission.item));
      admission.completed = true;
      save();
    }
  }

  async function receive(webhook: JiraWebhook, signal?: AbortSignal): Promise<JiraIntakeResult> {
    const hint = await verify(webhook);
    if (!hint.ok) return hint;
    const { issueId } = hint;
    try {
      return await store.run(issueId, async (state, save): Promise<JiraIntakeResult> => {
        await finishAdmission(state.admission, save);
        if (state.deliveries[hint.digest]) return { ok: true, outcome: "duplicate" };
        const current = await client.readIssue(issueId, signal);
        const receipts = Object.values(state.receipts);
        const ownEffect = receipts.some(
          (receipt) =>
            receipt.marker &&
            (receipt.state === "applied" || receipt.state === "uncertain") &&
            (receipt.marker === hint.trace ||
              (receipt.marker === current.marker && receipt.targetStatusId === current.statusId)),
        );
        state.deliveries[hint.digest] = { ...(hint.deliveryId && { deliveryId: hint.deliveryId }) };
        if (ownEffect) {
          // A delayed trace can arrive after a human changes the issue again.
          save();
          return { ok: true, outcome: "self_update" };
        }
        if (state.updatedAt !== undefined && current.updatedAt <= state.updatedAt) {
          save();
          return { ok: true, outcome: "stale" };
        }
        state.updatedAt = current.updatedAt;
        // A return receipt also proves the factory already has a linked run. A bare,
        // delayed webhook cannot start work even if its trace was omitted or overwritten.
        if (state.admission || receipts.length) {
          save();
          return { ok: true, outcome: "observed" };
        }
        if (
          requiredLabels &&
          !current.labels.some((label) => requiredLabels.includes(label.toLowerCase()))
        ) {
          save();
          return { ok: true, outcome: "ignored" };
        }
        const externalId = `jira:${digest(JSON.stringify([binding.siteId, binding.projectId, issueId])).slice(7)}`;
        state.admission = {
          completed: false,
          item: {
            issue: { ...binding, issueId },
            source: { type: "jira.issue", externalId, deliveryId: externalId, url: current.url },
            title: current.title,
            labels: current.labels,
            bodyDigest: hint.digest.slice(7),
            dedupeKey: externalId,
            approvalAuthority: "none",
          },
        };
        save();
        await finishAdmission(state.admission, save);
        return { ok: true, outcome: "submitted" };
      });
    } catch (error) {
      return {
        ok: false,
        code: error instanceof JiraScopeError ? "scope_mismatch" : "unavailable",
      };
    }
  }

  async function resumeIntake() {
    for (const issueId of store.issueIds()) {
      await store.run(issueId, (state, save) => finishAdmission(state.admission, save));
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
