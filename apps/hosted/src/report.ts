import { StoreUnavailable } from "@agentrail/store";
import {
  captureException,
  getActiveSpan,
  getIsolationScope,
  getRootSpan,
  updateSpanName,
} from "@sentry/core";

/** Opaque IDs only. Never pass names, titles, repository content or credentials. */
type Ids = { workspaceId?: string; runId?: string };

const OUTAGE_REPORT_MS = 60_000;
let outageReportedAt = 0;

/**
 * Sends an unexpected error to Sentry. Does nothing unless `bin.ts` started Sentry, so tests,
 * embedders and self-hosted servers without a DSN send nothing. While the database is away every
 * request and retry fails, so that is sent once a minute.
 */
export function captureError(error: unknown, ids: Ids = {}) {
  const cause = error instanceof Error ? error.cause : undefined;
  if (error instanceof StoreUnavailable || cause instanceof StoreUnavailable) {
    if (Date.now() < outageReportedAt + OUTAGE_REPORT_MS) return;
    outageReportedAt = Date.now();
  }
  captureException(error, { tags: ids });
}

/** Logs a fixed message, keeping error text out of the host's logs, and captures the error. */
export function reportError(message: string, error: unknown, ids?: Ids) {
  console.error(message);
  captureError(error, ids);
}

/** `/api/v0/runs/r_1a2b/actions` becomes `/api/v0/runs/:id/actions`. */
export function routeLabel(path: string) {
  const label = path
    .split("/")
    .map((part) => (/^(?:|v\d+|\.?[a-z]+(?:-[a-z]+)*)$/i.test(part) ? part : ":id"))
    .join("/");
  return label.length > 120 ? `${label.slice(0, 120)}…` : label;
}

/** Groups traces and errors by route instead of by each run's URL. */
export function nameRequest(method: string, path: string) {
  const name = `${method} ${routeLabel(path)}`;
  getIsolationScope().setTransactionName(name);
  const span = getActiveSpan();
  if (span) updateSpanName(getRootSpan(span), name);
}
