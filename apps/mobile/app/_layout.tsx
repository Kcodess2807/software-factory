import { Stack } from "expo-router";
import { useMemo, useState } from "react";
import { StatusBar } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { MobileSessionProvider, useMobileSession } from "../src/auth/context.tsx";
import { withSentry } from "../src/monitoring/sentry.ts";
import { MobileNotificationsProvider } from "../src/notifications/context.tsx";
import { createNotificationsController } from "../src/notifications/controller.ts";
import { nativePush, serverOrigin } from "../src/notifications/native.ts";
import { MobileReviewRuntimeProvider } from "../src/review/context.tsx";
import { MobileThemeProvider, useMobileTheme } from "../src/ui/theme.ts";
import { MobileWidgetsProvider } from "../src/widgets/context.tsx";
import { createWidgetSyncController } from "../src/widgets/controller.ts";
import { widgetBridge } from "../src/widgets/native-bridge.ts";

function AppStack() {
  const { state } = useMobileSession();
  const { colors, isDark } = useMobileTheme();
  const session = state.status === "signed_in" ? state : null;
  const client = session?.workspaceClient;
  const workspaceId = session?.activeWorkspace?.id;
  const origin = session?.serverOrigin;
  const deviceSessionId = session?.deviceSessionId;
  const review = useMemo(
    () =>
      client && workspaceId && origin && deviceSessionId
        ? { client, workspaceId, serverOrigin: origin, deviceSessionId }
        : null,
    [client, workspaceId, origin, deviceSessionId],
  );
  const stack = (
    <>
      <StatusBar barStyle={isDark ? "light-content" : "dark-content"} />
      <Stack
        screenOptions={{
          title: "AgentRail Factory",
          headerStyle: { backgroundColor: colors.surface },
          headerTintColor: colors.ink,
          headerTitleStyle: { color: colors.ink, fontWeight: "700" },
          headerShadowVisible: false,
          contentStyle: { backgroundColor: colors.canvas },
        }}
      >
        <Stack.Protected guard={state.status === "hydrating"}>
          <Stack.Screen name="index" options={{ headerShown: false }} />
        </Stack.Protected>
        <Stack.Protected guard={!session && state.status !== "hydrating"}>
          <Stack.Screen name="(auth)/login" options={{ headerShown: false }} />
        </Stack.Protected>
        <Stack.Protected guard={!!session}>
          <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
          <Stack.Screen name="runs/[runId]" />
        </Stack.Protected>
      </Stack>
    </>
  );
  return review ? (
    <MobileReviewRuntimeProvider value={review}>{stack}</MobileReviewRuntimeProvider>
  ) : (
    stack
  );
}

function RootLayout() {
  const [notifications] = useState(() => createNotificationsController(nativePush, serverOrigin));
  const [widgets] = useState(() => createWidgetSyncController({ bridge: widgetBridge }));
  return (
    <SafeAreaProvider>
      <MobileThemeProvider>
        <MobileSessionProvider
          onSignedOut={async ({ client, deviceId, activeWorkspace }) => {
            // Widgets are wiped before the signed-out screen shows (ADR-0031).
            await Promise.all([
              widgets.clearAll(),
              notifications.unregisterOnSignOut(
                activeWorkspace ? { client, deviceId, workspaceId: activeWorkspace.id } : null,
              ),
            ]);
          }}
        >
          <MobileNotificationsProvider controller={notifications}>
            <MobileWidgetsProvider controller={widgets}>
              <AppStack />
            </MobileWidgetsProvider>
          </MobileNotificationsProvider>
        </MobileSessionProvider>
      </MobileThemeProvider>
    </SafeAreaProvider>
  );
}

export default withSentry(RootLayout);
