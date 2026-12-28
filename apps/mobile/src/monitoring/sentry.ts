/** Optional error reporting, off unless the build sets `APP_SENTRY_DSN`. */
import * as Sentry from "@sentry/react-native";
import Constants from "expo-constants";
import type { ComponentType } from "react";
import { sentryOptions, touchOptions } from "./options.ts";

const { sentryDsn, appEnvironment, serverOrigin } = Constants.expoConfig?.extra ?? {};
const enabled = typeof sentryDsn === "string" && sentryDsn !== "";

if (enabled)
  Sentry.init({
    ...sentryOptions({
      dsn: sentryDsn,
      environment: String(appEnvironment),
      serverOrigin: String(serverOrigin ?? ""),
    }),
    integrations: [
      Sentry.consoleLoggingIntegration({ levels: ["warn", "error"] }),
      Sentry.mobileReplayIntegration({
        maskAllText: true,
        maskAllImages: true,
        maskAllVectors: true,
        // Android's strategy with no option to reveal text or images.
        screenshotStrategy: "canvas",
      }),
    ],
  });

/** Adds touch and startup tracking to the root component. */
export function withSentry<Props extends Record<string, unknown>>(Root: ComponentType<Props>) {
  return enabled ? Sentry.wrap(Root, { touchEventBoundaryProps: touchOptions }) : Root;
}
