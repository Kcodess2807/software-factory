import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot, type RootOptions } from "react-dom/client";
import { AccessRefused, RefusalGate } from "@/components/team/AccessRefused";
import { type FetchLike, stillCopying } from "@/data/http-client";
import { FactoryProvider, NodeProvider } from "@/data/react";
import { fixtureMode, selectClient } from "@/data/select";
import type { EventSourceFactory } from "@/data/sse";
import { type HostedSessionResponse, probeHostedSession } from "@/hosted/client";
import { holdStillWhileHidden } from "@/lib/still";
import { applyTheme, initialTheme, PrefsProvider } from "@/theme/prefs";
import { router } from "./router.tsx";
// AgentRail's typefaces, bundled so the app works offline and under font-src 'self'
import "@fontsource-variable/outfit/wght.css";
import "@fontsource-variable/jetbrains-mono/wght.css";
import "@fontsource/chakra-petch/500.css";
import "@fontsource/chakra-petch/600.css";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/factory.css";

// Set the theme before the first paint so nothing flashes
applyTheme(initialTheme());
// A page rendered while hidden draws no frames, so entrance motion would leave it half drawn
holdStillWhileHidden(document, window);

const root = document.getElementById("root");
if (!root) throw new Error("missing #root");
const container = root;

const fetchFn: FetchLike = (input, init) => window.fetch(input, init);
const askCopying = () => stillCopying(fetchFn);
const reload = () => window.location.reload();

const env = {
  search: window.location.search,
  fetch: fetchFn,
  EventSource:
    typeof window.EventSource === "function"
      ? (window.EventSource as unknown as EventSourceFactory)
      : undefined,
};

async function start() {
  const hosted = await probeHostedSession(env.search, env.fetch);
  const loading = hosted ? hostedTree(hosted) : factoryTree();
  // Hold a failed load until reporting has started. The await below then raises it.
  loading.catch(() => {});
  const options = hosted?.sentry && (await reporting(hosted.sentry));
  const tree = await loading;
  createRoot(container, options).render(
    <StrictMode>
      <PrefsProvider>{tree}</PrefsProvider>
    </StrictMode>,
  );
}

async function reporting(
  config: NonNullable<HostedSessionResponse["sentry"]>,
): Promise<RootOptions | undefined> {
  try {
    const { startSentry } = await import("./hosted/sentry.ts");
    return startSentry(config, router);
  } catch {
    console.warn("Error reporting unavailable");
    return undefined;
  }
}

async function hostedTree(hosted: HostedSessionResponse) {
  const { HostedGate } = await import("./hosted/HostedGate.tsx");
  const { replay } = hosted;
  // The approval and invitation pages handle one-time codes, so they are never recorded.
  if (hosted.user && replay && !/^\/(?:runner\/approve|invite)/.test(window.location.pathname)) {
    // Load outside React so StrictMode remounts cannot start a second recorder.
    void import("./hosted/replay.ts")
      .then(({ startReplay }) => startReplay(replay))
      .catch(() => console.warn("Session replay unavailable"));
  }
  return <HostedGate initial={hosted} env={env} />;
}

async function factoryTree() {
  // Same-origin API v0 when factory up answers, and fixtures when no server answered.
  const selection = await selectClient(env);
  let tree: React.ReactNode;
  if (selection.source === "api") {
    // A session lost while the app is open swaps the whole app for the refused page
    tree = (
      <RefusalGate
        source={selection.client}
        health={selection.health}
        stillCopying={askCopying}
        reload={reload}
      >
        <FactoryProvider client={selection.client} serverVersion={selection.version}>
          <NodeProvider>
            <RouterProvider router={router} />
          </NodeProvider>
        </FactoryProvider>
      </RefusalGate>
    );
  } else if (selection.source === "refused") {
    tree = (
      <AccessRefused
        access={selection.access}
        health={selection.health}
        stillCopying={askCopying}
        reload={reload}
      />
    );
  } else {
    const { createFixtureClient } = await import("./data/fixture-client.ts");
    const client = createFixtureClient({
      now: Date.now(),
      latency: 120,
      ...fixtureMode(window.location.search),
    });
    client.startLive();
    // The demo's controls, for scripted checks of the demo (scripts/browser-check.ts) only
    (window as { __sfDemo?: unknown }).__sfDemo = client;
    tree = (
      <FactoryProvider client={client} controls={client} demoReason={selection.reason}>
        <NodeProvider>
          <RouterProvider router={router} />
        </NodeProvider>
      </FactoryProvider>
    );
  }
  return tree;
}

void start();
