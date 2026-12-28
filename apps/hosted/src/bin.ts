import { createHostedApp } from "./index.ts";
import { sentryEnvironment, sentryRelease, startSentry } from "./sentry.ts";

const sentry = await startSentry();
try {
  await main();
} catch (error) {
  sentry?.captureException(error);
  await sentry?.close(2000);
  throw error;
}

async function main() {
  const port = Number(process.env.PORT ?? 7347),
    hostname = process.env.HOST ?? "0.0.0.0";
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error("Invalid PORT");
  const serve = process.versions.bun
    ? (await import("@agentrail/server/serve-bun")).serveBun
    : (await import("@agentrail/server/serve-node")).serveNode;
  const app = await createHostedApp({
    posthogProjectToken: process.env.HOSTED_POSTHOG_PROJECT_TOKEN,
    posthogRegion: process.env.HOSTED_POSTHOG_REGION,
    webSentry: {
      dsn: process.env.HOSTED_SENTRY_WEB_DSN,
      environment: sentryEnvironment(process.env),
      release: sentryRelease(process.env),
    },
  });
  try {
    const server = await serve({ port, hostname, fetch: app.fetch });
    console.info(`Hosted factory listening on port ${server.port}`);
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      await server.close();
      await app.close();
      await sentry?.close(2000);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch (error) {
    await app.close();
    throw error;
  }
}
