/**
 * The run list, the inbox and one run, exactly as the API sends them.
 *
 * `FactoryClient` maps these answers to the older screens' view models and drops what those don't
 * show: the pull request on a run, the evidence cards, the event log. The factory views decide on
 * exactly those, so they read the same routes here. The client still owns the live stream, the
 * session and every write; this only reads.
 */
import {
  API_ROUTES,
  type InboxResponse,
  MOBILE_WORKSPACE_HEADER,
  type RunActionRequest,
  type RunActionResponse,
  type RunDetailResponse,
  type RunsResponse,
} from "@agentrail/contracts";
import type { FactoryClient, RunAction } from "../../data/client.ts";
import { NOT_AVAILABLE } from "../../data/client.ts";
import type { FetchLike } from "../../data/http-client.ts";
import { contractDetail, contractInbox, contractRun, type People } from "./contract.ts";

export type Reads = {
  runs(): Promise<RunsResponse>;
  inbox(): Promise<InboxResponse>;
  /** Null: there is no such run, or it isn't this viewer's to see */
  run(id: string): Promise<RunDetailResponse | null>;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isRun = (v: unknown): boolean =>
  isRecord(v) &&
  typeof v.id === "string" &&
  typeof v.status === "string" &&
  isRecord(v.workItem) &&
  Array.isArray(v.stages);
const isRuns = (v: unknown): v is RunsResponse => Array.isArray(v) && v.every(isRun);
const isInbox = (v: unknown): v is InboxResponse =>
  Array.isArray(v) &&
  v.every((i) => isRecord(i) && typeof i.id === "string" && isRecord(i.run) && "kind" in i);
const isDetail = (v: unknown): v is RunDetailResponse =>
  isRecord(v) && isRun(v.run) && Array.isArray(v.evidence) && Array.isArray(v.events);

function apiReads(client: FactoryClient, fetch: FetchLike, workspaceId: string | undefined): Reads {
  async function get<T>(route: string, is: (v: unknown) => v is T): Promise<T | null> {
    const res = await fetch(route, {
      cache: "no-store",
      headers: {
        accept: "application/json",
        // Another tab may have switched the shared cookie to another workspace
        ...(workspaceId === undefined ? {} : { [MOBILE_WORKSPACE_HEADER]: workspaceId }),
      },
    });
    const body: unknown = await res.json().catch(() => undefined);
    if (res.status === 404) return null;
    if (!res.ok) {
      // The client decides whether a refusal ends this session, and shows the page for it
      if ([401, 403, 503].includes(res.status)) void client.listInbox().catch(() => {});
      throw new Error(
        isRecord(body) && typeof body.error === "string" ? body.error : `HTTP ${res.status}`,
      );
    }
    if (!is(body)) throw new Error("The factory answered with something unexpected.");
    return body;
  }
  return {
    runs: async () => (await get(API_ROUTES.runs, isRuns)) ?? [],
    inbox: async () => (await get(API_ROUTES.inbox, isInbox)) ?? [],
    run: async (id) => {
      const detail = await get(API_ROUTES.run.replace(":id", encodeURIComponent(id)), isDetail);
      if (detail && detail.run.id !== id) throw new Error("The factory answered for another run.");
      return detail;
    },
  };
}

function demoReads(client: FactoryClient): Reads {
  const people = async (): Promise<People> =>
    new Map((await client.listPeople()).map((p) => [p.id, p]));
  return {
    async runs() {
      const [names, rows] = await Promise.all([people(), client.listRuns()]);
      // Only a run's detail says which repository and pull request it is about
      const all = await Promise.all(rows.map((r) => client.getRun(r.id)));
      return rows.map((r, i) => contractRun(all[i] ?? r, names));
    },
    async inbox() {
      const [names, rows] = await Promise.all([people(), client.listInbox()]);
      const all = await Promise.all(rows.map((r) => client.getRun(r.runId)));
      return rows.flatMap((r, i) => {
        const run = all[i];
        return run ? [contractInbox(r, run, names, client.me().id)] : [];
      });
    },
    async run(id) {
      const [names, run] = await Promise.all([people(), client.getRun(id)]);
      return run && contractDetail(run, names, client.me().id);
    },
  };
}

export const readsOf = (
  client: FactoryClient,
  fetch: FetchLike,
  workspaceId?: string | undefined,
): Reads =>
  client.source === "fixtures" ? demoReads(client) : apiReads(client, fetch, workspaceId);

/** The same action in the names the client uses. Undefined: it has no such action. */
function actionOf(request: Exclude<RunActionRequest, { kind: "decide" }>): RunAction | undefined {
  switch (request.kind) {
    case "answer":
      return { kind: "answer", questionId: request.questionId, text: request.text };
    case "guide":
      // The client can't carry attachments, and a message without them is another message
      return request.attachments?.length
        ? undefined
        : {
            kind: "guide",
            text: request.message,
            ...(request.live ? { live: request.live } : {}),
            ...(request.diffComments ? { diffComments: request.diffComments } : {}),
          };
    case "waive_gate":
      return {
        kind: "waive",
        gate: request.gate,
        artifactHash: request.artifactHash,
        reason: request.reason,
      };
    case "rerun_gate":
    case "retry":
    case "cancel":
    case "resolve_gate":
    case "revert":
      return request;
  }
}

/** Sends one action. A decision goes out with every binding it was made on. */
export async function sendAction(
  client: Pick<FactoryClient, "act" | "decide" | "capabilities">,
  runId: string,
  request: RunActionRequest,
): Promise<RunActionResponse> {
  // Nothing is sent, so the answer says for certain that nothing happened
  const never = (error: string): RunActionResponse => ({
    ok: false,
    code: "not_applicable",
    error,
  });
  if (request.kind === "decide") {
    const [first] = request.bindsTo;
    if (!client.capabilities.decide) return never(NOT_AVAILABLE);
    if (!first) return never("The decision names no version");
    const r = await client.decide({
      runId,
      decision: request.decision,
      approvalId: request.approvalId,
      bindsTo: request.bindsTo,
      artifactHash: first.hash,
      channel: "web",
      ...(request.comment ? { reason: request.comment } : {}),
      ...(request.comments ? { comments: request.comments } : {}),
      ...(request.diffComments ? { diffComments: request.diffComments } : {}),
    });
    return r.ok ? { ok: true } : r;
  }
  const action = actionOf(request);
  if (!action) return never("Attachments can't be sent from here");
  if (!client.capabilities.actions.has(action.kind)) return never(NOT_AVAILABLE);
  const r = await client.act(runId, action);
  return r.ok ? { ok: true } : r;
}
