import { MOBILE_URL_SCHEME } from "@agentrail/contracts";
import type { ExpoConfig } from "expo/config";

const appEnvironment = process.env.APP_ENV ?? "production";
if (
  appEnvironment !== "staging" &&
  appEnvironment !== "preview" &&
  appEnvironment !== "production"
) {
  throw new Error("APP_ENV must be staging, preview, or production.");
}

const apnsEnvironment =
  process.env.APP_APNS_ENVIRONMENT ??
  (appEnvironment === "production" ? "production" : "development");
if (apnsEnvironment !== "development" && apnsEnvironment !== "production") {
  throw new Error("APP_APNS_ENVIRONMENT must be development or production.");
}

const applicationId =
  appEnvironment === "production" ? MOBILE_URL_SCHEME : `${MOBILE_URL_SCHEME}.${appEnvironment}`;

const appGroupIdentifier =
  appEnvironment === "production"
    ? `group.${MOBILE_URL_SCHEME}`
    : `group.${MOBILE_URL_SCHEME}.${appEnvironment}`;

// Off by default: the widget extension needs `@bacons/apple-targets` installed to prebuild.
const iosWidgets = process.env.APP_IOS_WIDGETS === "1";

// The owner supplies a verified HTTPS origin for each deployed environment.
const configuredOrigin = process.env.APP_SERVER_ORIGIN?.trim();
if (
  !configuredOrigin &&
  (process.env.EAS_BUILD === "true" ||
    (process.env.EXPO_OFFLINE !== "1" && appEnvironment !== "staging"))
) {
  throw new Error(
    `APP_SERVER_ORIGIN is required for ${appEnvironment} builds (refusing placeholder origin).`,
  );
}
const serverOrigin = new URL(configuredOrigin || "https://factory.example.invalid");
if (
  serverOrigin.protocol !== "https:" ||
  serverOrigin.href !== `${serverOrigin.origin}/` ||
  serverOrigin.port
) {
  throw new Error("APP_SERVER_ORIGIN must be a bare HTTPS origin on the default port.");
}

// Error reporting is off unless a build sets this. The value ships in the app and is public.
const sentryDsn = process.env.APP_SENTRY_DSN?.trim();
if (sentryDsn && !/^https:\/\/\w+@[\w.-]+\/\d+$/.test(sentryDsn)) {
  throw new Error("APP_SENTRY_DSN must be a public Sentry DSN.");
}

// Uploads source maps and debug symbols. Its build step fails without a token, so it is left out.
const { SENTRY_AUTH_TOKEN, SENTRY_ORG, SENTRY_PROJECT } = process.env;
const sentryUpload: NonNullable<ExpoConfig["plugins"]> =
  SENTRY_AUTH_TOKEN && SENTRY_ORG && SENTRY_PROJECT
    ? [["@sentry/react-native/expo", { organization: SENTRY_ORG, project: SENTRY_PROJECT }]]
    : [];

// The brand tile behind the white mark (apps/web/public/favicon.svg).
const INK_NAVY = "#050D24";

const config: ExpoConfig = {
  name: "AgentRail Factory",
  slug: "agentrail-factory",
  owner: "agentrail",
  version: "0.2.0",
  platforms: ["ios", "android"],
  scheme: MOBILE_URL_SCHEME,
  userInterfaceStyle: "automatic",
  icon: "./assets/icon.png",
  ios: {
    bundleIdentifier: applicationId,
    // Signs the extension targets; EAS Build supplies it from the credentials otherwise.
    ...(process.env.APPLE_TEAM_ID ? { appleTeamId: process.env.APPLE_TEAM_ID } : {}),
    supportsTablet: true,
    // Only HTTPS and the system Keychain, so no export compliance question on each upload.
    config: { usesNonExemptEncryption: false },
    associatedDomains: [`applinks:${serverOrigin.hostname}`],
    entitlements: {
      "aps-environment": apnsEnvironment,
      ...(iosWidgets ? { "com.apple.security.application-groups": [appGroupIdentifier] } : {}),
    },
    infoPlist: {
      NSCameraUsageDescription:
        "AgentRail uses the camera to scan one-time QR pairing codes from your local desktop.",
      NSMicrophoneUsageDescription:
        "AgentRail uses the microphone when you choose to dictate task descriptions or review comments.",
      NSSpeechRecognitionUsageDescription:
        "AgentRail uses on-device speech recognition when you dictate task descriptions or review comments.",
      NSFaceIDUsageDescription:
        "AgentRail uses Face ID to unlock the app and confirm protected actions.",
      NSLocalNetworkUsageDescription:
        "AgentRail connects over your local network to pair with your AgentRail desktop daemon.",
      NSBonjourServices: ["_agentrail._tcp"],
      ...(iosWidgets
        ? {
            NSSupportsLiveActivities: true,
            // Lets Siri take "Check Factory approvals" for the shortcut phrases.
            INAlternativeAppNames: [{ INAlternativeAppName: "Factory" }],
          }
        : {}),
    },
    privacyManifests: {
      NSPrivacyTracking: false,
      NSPrivacyAccessedAPITypes: [
        {
          NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryFileTimestamp",
          NSPrivacyAccessedAPITypeReasons: ["C617.1"],
        },
        {
          NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryUserDefaults",
          NSPrivacyAccessedAPITypeReasons: ["CA92.1", "1C8F.1"],
        },
        {
          NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategorySystemBootTime",
          NSPrivacyAccessedAPITypeReasons: ["35F9.1"],
        },
      ],
      // Sentry works out each user's city from their IP address, hence the location entry.
      NSPrivacyCollectedDataTypes: sentryDsn
        ? ["CrashData", "PerformanceData", "OtherDiagnosticData", "CoarseLocation"].map((type) => ({
            NSPrivacyCollectedDataType: `NSPrivacyCollectedDataType${type}`,
            NSPrivacyCollectedDataTypeLinked: false,
            NSPrivacyCollectedDataTypeTracking: false,
            NSPrivacyCollectedDataTypePurposes: [
              "NSPrivacyCollectedDataTypePurposeAppFunctionality",
            ],
          }))
        : [],
    },
  },
  android: {
    package: applicationId,
    adaptiveIcon: {
      foregroundImage: "./assets/adaptive-foreground.png",
      monochromeImage: "./assets/adaptive-foreground.png",
      backgroundColor: INK_NAVY,
    },
    ...(process.env.GOOGLE_SERVICES_JSON
      ? { googleServicesFile: process.env.GOOGLE_SERVICES_JSON }
      : {}),
    intentFilters: [
      {
        action: "VIEW",
        autoVerify: true,
        category: ["BROWSABLE", "DEFAULT"],
        data: [
          {
            scheme: "https",
            host: serverOrigin.hostname,
            pathPattern: "/workspaces/..*/runs/r_..*",
          },
          { scheme: "https", host: serverOrigin.hostname, pathPattern: "/runs/r_..*" },
        ],
      },
    ],
  },
  plugins: [
    "expo-router",
    "expo-secure-store",
    ["expo-notifications", { icon: "./assets/notification-icon.png", color: INK_NAVY }],
    // Builds the extension in `targets/widget`.
    ...(iosWidgets ? ["@bacons/apple-targets"] : []),
    ...sentryUpload,
  ],
  extra: {
    appEnvironment,
    appGroupIdentifier,
    iosWidgets,
    serverOrigin: serverOrigin.origin,
    ...(sentryDsn ? { sentryDsn } : {}),
    eas: { projectId: "68900550-5f37-4509-850a-94411a527534" },
  },
};

export default config;
