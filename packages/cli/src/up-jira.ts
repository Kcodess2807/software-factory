/**
 * Jira Cloud admin-webhook intake for `factory up`: compile the `jira.issue` source, build the
 * work item, and name the audit record. The bridge itself stays in `@agentrail/intake`.
 */
import { createHash } from "node:crypto";
import type { IntakeEventReceivedPayload } from "@agentrail/contracts";
import {
  type JiraSubmissionIntent,
  type JiraTransport,
  type JiraWorkItem,
  repository,
  type WorkSourceConfig,
} from "@agentrail/intake";
import { type Coordinator, type WorkItemRequest, workItemIdFor } from "@agentrail/workflow";

const workflowRef = /^([a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?)(?:@[1-9][0-9]*)?$/;
const allowedFilters = new Set(["repo", "label", "labels"]);

export type CompiledJiraSource = {
  id: string;
  workflow: string;
  workflowName: string;
  labels: string[];
  repo: string;
  when?: string;
};

export type JiraIntakeSettings = {
  source: CompiledJiraSource;
  origin: string;
  siteId: string;
  projectId: string;
  hmacSecret: string;
  email: string;
  apiToken: string;
  transport?: JiraTransport;
};

type IntakeCoordinator = Pick<Coordinator, "recordIntake" | "submitWorkItem">;

function strings(value: unknown): string[] | undefined {
  if (typeof value === "string" && value) return [value];
  return Array.isArray(value) && value.every((v) => typeof v === "string" && v)
    ? (value as string[])
    : undefined;
}

/** Same checks `createPushIntake` and `github.issue_labeled` apply, for the one Jira source. */
export function compileJiraSource(source: WorkSourceConfig): CompiledJiraSource {
  const name = source.id ? `source ${source.id}` : `source ${source.type}`;
  if (!source.id) throw Error(`${name}: push sources need a snake_case id`);
  const workflowName = workflowRef.exec(source.workflow ?? "")?.[1];
  if (!workflowName) throw Error(`${name}: needs a workflow (name or name@version)`);
  const filter = source.filter ?? {};
  const unknown = Object.keys(filter).filter((key) => !allowedFilters.has(key));
  if (unknown.length) throw Error(`${name}: unknown filter fields (${unknown.join(", ")})`);
  if (filter.label !== undefined && filter.labels !== undefined)
    throw Error(`${name}: set label or labels, not both`);
  const labels = strings(filter.label ?? filter.labels);
  if (filter.label !== undefined || filter.labels !== undefined) {
    if (!labels) throw Error(`${name}: label(s) must be strings`);
  }
  if (!labels?.length) throw Error(`${name}: needs filter.label or filter.labels`);
  if (filter.repo === undefined) throw Error(`${name}: needs filter.repo`);
  const repo = repository(filter.repo);
  if (source.when !== undefined && typeof source.when !== "string")
    throw Error(`${name}: when must be a string`);
  return {
    id: source.id,
    workflow: source.workflow,
    workflowName,
    labels,
    repo,
    ...(source.when !== undefined ? { when: source.when } : {}),
  };
}

export function jiraAuditId(
  bodyDigestHex: string,
  record: Pick<
    IntakeEventReceivedPayload,
    "sourceId" | "outcome" | "reason" | "workflow" | "workItemId"
  >,
): string {
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        bodyDigestHex,
        record.sourceId ?? null,
        record.outcome,
        record.reason,
        record.workflow ?? null,
        record.workItemId ?? null,
      ]),
    )
    .digest("hex");
  return `jira-audit:${digest}`;
}

export function jiraBodyDigestHex(body: Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}

export function jiraWorkItemRequest(
  item: JiraWorkItem,
  source: CompiledJiraSource,
): WorkItemRequest {
  return {
    source: {
      type: "jira.issue",
      externalId: item.source.externalId,
      deliveryId: item.source.deliveryId,
      url: item.source.url,
    },
    title: item.title,
    requester: { kind: "system", id: "jira" },
    repo: source.repo,
    ...(item.labels.length ? { labels: item.labels } : {}),
    workflow: source.workflow,
    dedupeKey: item.dedupeKey,
  };
}

export function jiraAuditRecord(
  bodyDigestHex: string,
  source: CompiledJiraSource,
  fields: Omit<IntakeEventReceivedPayload, "deliveryId" | "sourceId" | "sourceType">,
): IntakeEventReceivedPayload {
  const record = {
    sourceId: source.id,
    sourceType: "jira.issue",
    ...fields,
  };
  return { ...record, deliveryId: jiraAuditId(bodyDigestHex, record) };
}

export function jiraSubmissionIntent(
  item: JiraWorkItem,
  source: CompiledJiraSource,
): JiraSubmissionIntent {
  return {
    record: jiraAuditRecord(item.bodyDigest, source, {
      ...(item.source.externalId ? { externalId: item.source.externalId } : {}),
      outcome: "matched",
      reason: "label_matched",
      workflow: source.workflowName,
      workItemId: workItemIdFor(item.dedupeKey),
    }),
    request: jiraWorkItemRequest(item, source),
  };
}

export async function admitJira(coordinator: IntakeCoordinator, intent: JiraSubmissionIntent) {
  const recorded = await coordinator.recordIntake(intent.record);
  if (!recorded.ok) throw Error("Jira intake record failed");
  const submitted = await coordinator.submitWorkItem(intent.request);
  if (!submitted.ok) throw Error("Jira intake submission failed");
}

export function jiraDirectTransport(email: string, apiToken: string): JiraTransport {
  const authorization = `Basic ${Buffer.from(`${email}:${apiToken}`, "utf8").toString("base64")}`;
  return { kind: "direct", authorization: () => authorization };
}
