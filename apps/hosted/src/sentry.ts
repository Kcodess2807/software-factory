/** Optional error reporting for the hosted server. See docs/deploy-render.md#optional-sentry-error-reporting. */
import { redact } from "@agentrail/hosted-runner/failures";
import type { BunOptions, ErrorEvent, ExhaustiveDataCollection, Log } from "@sentry/bun";

type Env = Record<string, string | undefined>;

/**
 * Requests carry passwords, model keys and customer code, and the SDK collects bodies, headers and
 * identity by default. `Exhaustive` fails the build if an SDK update adds a category.
 */
const dataCollection = {
  userInfo: false,
  cookies: false,
  httpHeaders: { request: false, response: false },
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
  frameContextLines: 5,
} satisfies ExhaustiveDataCollection;

/** Health checks, runner polling and event streams would drown out real requests. */
const untraced =
  /^\/(?:healthz|api\/hosted\/runner\/(?:heartbeat|claim)|api\/v0\/(?:.*\/)?events)$/;

/** Returns the DSN when it is a well-formed public one, and undefined when it is unset. */
export function parseDsn(name: string, value: string | undefined) {
  const dsn = value?.trim();
  if (!dsn) return undefined;
  const url = URL.parse(dsn);
  const secure =
    url?.protocol === "https:" || (url?.protocol === "http:" && url.hostname === "127.0.0.1");
  // A DSN with a password is the legacy secret form, which must never reach a browser. The SDK
  // drops a malformed key without an error, so refuse it here.
  if (
    !url ||
    !secure ||
    !/^\w+$/.test(url.username) ||
    url.password ||
    !/^\/\d+$/.test(url.pathname)
  )
    throw Error(`Expected ${name} to be a public Sentry DSN`);
  return { dsn, origin: url.origin };
}

export function sentryEnvironment(env: Env) {
  return env.HOSTED_SENTRY_ENVIRONMENT?.trim() || env.NODE_ENV || "development";
}

/** Render sets RENDER_GIT_COMMIT on every deploy. */
export function sentryRelease(env: Env) {
  return env.HOSTED_SENTRY_RELEASE?.trim() || env.RENDER_GIT_COMMIT || undefined;
}

function scrubEvent(event: ErrorEvent) {
  if (event.message) event.message = redact(event.message);
  for (const value of event.exception?.values ?? [])
    if (value.value) value.value = redact(value.value);
  for (const crumb of event.breadcrumbs ?? [])
    if (crumb.message) crumb.message = redact(crumb.message);
  return event;
}

function scrubLog(log: Log) {
  // The parameters repeat what the message already says, unredacted.
  return { ...log, message: redact(String(log.message)), attributes: {} };
}

export function sentryOptions(env: Env): BunOptions | undefined {
  const parsed = parseDsn("HOSTED_SENTRY_DSN", env.HOSTED_SENTRY_DSN);
  if (!parsed) return undefined;
  const environment = sentryEnvironment(env);
  const release = sentryRelease(env);
  const rate = environment === "production" ? 0.1 : 1;
  return {
    dsn: parsed.dsn,
    environment,
    ...(release && { release }),
    dataCollection,
    tracesSampler: ({ attributes, inheritOrSampleWith }) =>
      untraced.test(String(attributes?.["url.path"] ?? "")) ? 0 : inheritOrSampleWith(rate),
    beforeSend: scrubEvent,
    beforeSendLog: scrubLog,
  };
}

/** Starts Sentry when HOSTED_SENTRY_DSN is set. Call before the server starts listening. */
export async function startSentry(env: Env = process.env) {
  const options = sentryOptions(env);
  if (!options) return undefined;
  const sdk = (
    process.versions.bun ? await import("@sentry/bun") : await import("@sentry/node")
  ) as typeof import("@sentry/bun");
  sdk.init({
    ...options,
    integrations: [
      sdk.consoleLoggingIntegration({ levels: ["warn", "error"] }),
      // Without Sentry an unhandled rejection ends the process and Render restarts it. Keep that.
      sdk.onUnhandledRejectionIntegration({ mode: "strict" }),
    ],
  });
  return sdk;
}
