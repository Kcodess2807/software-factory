import type { ReactNativeOptions, TouchEventBoundaryProps } from "@sentry/react-native";

export interface SentrySettings {
  dsn: string;
  environment: string;
  serverOrigin: string;
}

type Breadcrumb = Parameters<NonNullable<ReactNativeOptions["beforeBreadcrumb"]>>[0];
type Span = Parameters<NonNullable<ReactNativeOptions["beforeSendSpan"]>>[0];

/** Query strings and fragments can hold sign-in codes and search text. */
const withoutQuery = (text: string) =>
  text.replace(/\b((?:https?|wss?):\/\/[^\s?#]*)[?#]\S*/g, "$1");

function scrubData<T extends Record<string, unknown>>(data: T): T {
  return Object.fromEntries(
    Object.entries(data)
      .filter(([key]) => !/^(?:http|url)\.(?:query|fragment)$/.test(key))
      .map(([key, value]) => [key, typeof value === "string" ? withoutQuery(value) : value]),
  ) as T;
}

/**
 * Touch breadcrumbs fall back to `accessibilityLabel`, which can hold run titles and repository
 * names. Keep the component names and drop the labels.
 */
export function scrubBreadcrumb(crumb: Breadcrumb): Breadcrumb {
  if (crumb.category !== "touch" && crumb.category !== "ui.multiClick")
    return { ...crumb, ...(crumb.data && { data: scrubData(crumb.data) }) };
  const path = Array.isArray(crumb.data?.path) ? crumb.data.path : [];
  const names = path.flatMap((part: { name?: unknown }) =>
    typeof part?.name === "string" ? [{ name: part.name }] : [],
  );
  return {
    ...crumb,
    message: `Touch in ${names[0]?.name ?? "unnamed element"}`,
    data: { path: names },
  };
}

export function scrubSpan(span: Span): Span {
  return {
    ...span,
    ...(span.description && { description: withoutQuery(span.description) }),
    data: scrubData(span.data),
  };
}

export const touchOptions = { extractTextFromChildren: false } satisfies TouchEventBoundaryProps;

export function sentryOptions({ dsn, environment, serverOrigin }: SentrySettings) {
  return {
    dsn,
    environment,
    sendDefaultPii: false,
    attachScreenshot: false,
    attachViewHierarchy: false,
    // Native breadcrumbs skip the JavaScript scrubbing below. These sources would add request URLs,
    // touched views and screen titles, and JavaScript already records requests, touches and routes.
    enableNetworkBreadcrumbs: false,
    enableUserInteractionBreadcrumbs: false,
    enableAutoBreadcrumbTracking: false,
    enableLogs: true,
    enableAutoConsoleLogs: false,
    logsOrigin: "js",
    tracesSampleRate: environment === "production" ? 0.1 : 1,
    // Paired desktops and other hosts must not receive trace headers.
    tracePropagationTargets: serverOrigin ? [`${serverOrigin}/`] : [],
    // Record nothing until an error happens, then keep the minute around it.
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 1,
    beforeBreadcrumb: scrubBreadcrumb,
    beforeSendSpan: scrubSpan,
  } satisfies ReactNativeOptions;
}
