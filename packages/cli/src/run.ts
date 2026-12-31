import { setTimeout as delay } from "node:timers/promises";
import {
  API_ROUTES,
  type FactoryEvent,
  type RunDetailResponse,
  type WorkItemCreated,
  type WorkItemCreateRequest,
} from "@agentrail/contracts";
import { TERMINAL } from "@agentrail/workflow";
import { DEFAULT_RUN_URL, type RunArgs } from "./run-args.ts";
import { isRec } from "./util.ts";

const POLL_INTERVAL_MS = 1000;

export interface RunRuntime {
  env: Readonly<Record<string, string | undefined>>;
  out(text: string): void;
  err(text: string): void;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
}

function coordinatorUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("HTTP URL required");
  if (url.username || url.password || url.search || url.hash)
    throw new Error("expected a base URL without credentials, query or fragment");
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

function isCreated(value: unknown): value is WorkItemCreated {
  return (
    isRec(value) &&
    value.ok === true &&
    typeof value.workItemId === "string" &&
    typeof value.runId === "string" &&
    typeof value.duplicate === "boolean"
  );
}

function isRunDetail(value: unknown, runId: string): value is RunDetailResponse {
  return (
    isRec(value) &&
    isRec(value.run) &&
    value.run.id === runId &&
    typeof value.run.status === "string" &&
    Array.isArray(value.events)
  );
}

async function responseJson(response: Response, operation: string): Promise<unknown> {
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const detail = isRec(body) && typeof body.error === "string" ? ` ${body.error}` : "";
    throw new Error(`${operation} failed (HTTP ${response.status}).${detail}`);
  }
  return body;
}

function stageTransition(event: FactoryEvent) {
  switch (event.type) {
    case "stage.started":
      return { stage: event.payload.stage, status: "started" };
    case "stage.skipped":
      return { stage: event.payload.stage, status: "skipped" };
    case "stage.completed":
      return {
        stage: event.payload.stage,
        status: event.payload.outcome,
        error: event.payload.error,
      };
  }
}

export async function runCommand(args: RunArgs, rt: RunRuntime): Promise<number> {
  let base: URL;
  try {
    base = coordinatorUrl(args.url ?? rt.env.FACTORY_URL ?? DEFAULT_RUN_URL);
  } catch {
    rt.err("factory run: invalid coordinator URL. Use an HTTP or HTTPS base URL.\n");
    return 2;
  }
  const token = args.token ?? rt.env.FACTORY_TOKEN;
  const fetchFn = rt.fetch ?? fetch;
  const sleep = rt.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
  const getUrl = (path: string) => new URL(path.slice(1), base);
  const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
  const signal = rt.signal;
  const request = (path: string, init: RequestInit) =>
    fetchFn(getUrl(path).href, { ...init, ...(signal && { signal }), redirect: "error" });
  const json = (record: object) => rt.out(`${JSON.stringify(record)}\n`);
  let runId: string | undefined;
  try {
    signal?.throwIfAborted();
    const body: WorkItemCreateRequest = {
      title: args.title,
      ...(args.body !== undefined && { body: args.body }),
      ...(args.workflow !== undefined && { workflow: args.workflow }),
      ...(args.labels.length > 0 && { labels: args.labels }),
    };
    const submitted = await responseJson(
      await request(API_ROUTES.workItems, {
        method: "POST",
        headers: {
          ...headers,
          origin: base.origin,
          "content-type": "application/json",
          ...(args.dedupeKey !== undefined && { "idempotency-key": args.dedupeKey }),
        },
        body: JSON.stringify(body),
      }),
      "Work item submission",
    );
    if (!isCreated(submitted)) throw new Error("Unexpected work item response from coordinator.");
    runId = submitted.runId;
    if (args.json) json(args.follow ? { type: "submitted", ...submitted } : submitted);
    else {
      const action = submitted.duplicate ? "Already submitted" : "Submitted";
      rt.out(`${action} work item ${submitted.workItemId} (run ${runId})\n`);
    }
    if (!args.follow) return 0;

    const id = encodeURIComponent(runId);
    const path = API_ROUTES.run.replace(":id", id);
    const seen = new Set<string>();
    let lastStatus: string | undefined;
    while (true) {
      signal?.throwIfAborted();
      const detail = await responseJson(await request(path, { headers }), "Run status request");
      if (!isRunDetail(detail, runId)) throw new Error("Unexpected run response from coordinator.");
      for (const event of detail.events) {
        if (seen.has(event.id)) continue;
        const transition = stageTransition(event);
        if (!transition) continue;
        seen.add(event.id);
        const { stage, status, error } = transition;
        if (args.json) json({ type: "stage", runId, stage, status, error });
        else {
          const iteration = stage.iteration === undefined ? "" : ` i${stage.iteration}`;
          const branch = stage.branch === undefined ? "" : ` ${stage.branch}`;
          const reason = error ? ` (${error.code}): ${error.message}` : "";
          rt.out(`Stage ${stage.id}#${stage.attempt}${iteration}${branch} ${status}${reason}\n`);
        }
      }

      const { status } = detail.run;
      const approvalUrl =
        status === "awaiting_approval" ? getUrl(`/runs/${id}?tab=decision`).href : undefined;
      if (status !== lastStatus) {
        if (args.json) json({ type: "status", runId, status, ...(approvalUrl && { approvalUrl }) });
        else {
          rt.out(`Run status: ${status}\n`);
          if (approvalUrl) rt.out(`${approvalUrl}\n`);
        }
        lastStatus = status;
      }
      if (approvalUrl) return 0;
      if (TERMINAL.has(status)) return status === "succeeded" || status === "no_op" ? 0 : 1;
      await sleep(POLL_INTERVAL_MS, signal);
    }
  } catch (error) {
    if (signal?.aborted) return 130;
    const operation = runId ? `following run ${runId}` : "submitting work item";
    rt.err(
      `factory run: ${operation}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}
