/** Optional browser error reporting for hosted deployments, configured by the server. */
import * as Sentry from "@sentry/react";
import type { RootOptions } from "react-dom/client";
import type { router as Router } from "../router.tsx";
import type { HostedSessionResponse } from "./client.ts";

type SentryConfig = NonNullable<HostedSessionResponse["sentry"]>;

/** Attributes such as `aria-label` and `title` can hold run titles and repository names. */
const structural = new Set(["id", "class", "type"]);

/** Selectors read `button.sf-tab[aria-label="Fix login"]`. Keep the part before any attribute. */
const withoutAttributes = (selector: string) => selector.split("[")[0]?.trimEnd() ?? "";

/** Web vitals name the element they measured. Every other span describes a route or a request. */
export function scrubSpan<T extends { name: string; attributes?: Record<string, unknown> }>(
  span: T,
): T {
  const attributes = { ...span.attributes };
  for (const [key, value] of Object.entries(attributes)) {
    if (key.startsWith("url.path.parameter.") || key.startsWith("params.")) delete attributes[key];
    else if (typeof value === "string" && /^(?:browser\.web_vital|lcp|cls)\./.test(key))
      attributes[key] = withoutAttributes(value);
  }
  const measuresElement = String(attributes["sentry.op"] ?? "").startsWith("ui.");
  return { ...span, name: measuresElement ? withoutAttributes(span.name) : span.name, attributes };
}

export function sentryConfig({ dsn, environment, release }: SentryConfig) {
  return {
    dsn,
    environment,
    ...(release && { release }),
    // The SDK collects identity, bodies and headers by default. The type check fails if an SDK
    // update adds a category.
    dataCollection: {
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
    } satisfies Sentry.ExhaustiveDataCollection,
    tracesSampleRate: environment === "production" ? 0.1 : 1,
    beforeSendSpan: scrubSpan,
  } satisfies Sentry.BrowserOptions;
}

/** Starts reporting and returns the React root's error hooks. */
export function startSentry(config: SentryConfig, router: typeof Router): RootOptions {
  Sentry.init({
    ...sentryConfig(config),
    integrations: [
      Sentry.tanstackRouterBrowserTracingIntegration(router),
      Sentry.breadcrumbsIntegration({
        dom: { maskAttribute: (key, value) => (structural.has(key) ? value : "") },
      }),
      Sentry.consoleLoggingIntegration({ levels: ["warn", "error"] }),
    ],
  });
  const unhandled = Sentry.reactErrorHandler();
  // These replace React's own logging, so keep the errors in the console too.
  return {
    onUncaughtError: (error, info) => {
      unhandled(error, info);
      console.error(error);
    },
    onCaughtError: Sentry.reactErrorHandler((error) => console.error(error)),
    onRecoverableError: Sentry.reactErrorHandler((error) => console.error(error)),
  };
}
