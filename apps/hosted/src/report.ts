import {
  captureException,
  getActiveSpan,
  getIsolationScope,
  getRootSpan,
  updateSpanName,
} from "@sentry/core";

/** Opaque IDs only. Never pass names, titles, repository content or credentials. */
type Ids = { workspaceId?: string; runId?: string };

/**
 * Sends an unexpected error to Sentry. Does nothing unless `bin.ts` started Sentry, so tests,
 * embedders and self-hosted servers without a DSN send nothing.
 */
export function captureError(error: unknown, ids: Ids = {}) {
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
