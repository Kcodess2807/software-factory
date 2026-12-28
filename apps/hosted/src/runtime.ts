import type { ApprovalChannel } from "@agentrail/contracts";
import { createWithdrawalProxy } from "@agentrail/model-proxy";
import type { Notifier } from "@agentrail/notify";
import { coreSource, createApp } from "@agentrail/server";
import { coordinator } from "./coordinator.ts";
import { workflows } from "./events.ts";
import { type Mode, pooledExecutor, simulatedExecutor } from "./executor.ts";
import type { HostedOptions } from "./index.ts";
import type { RunLimits } from "./limits.ts";
import type { Role, User, Workspace } from "./model.ts";
import { globalPolicyStore, reconcileHosted } from "./phase5-governance.ts";
import { hostedSinks } from "./placement.ts";
import { captureError } from "./report.ts";
import { nativeExecutor } from "./runners.ts";
import type { openStorage } from "./storage.ts";

const RESTRICTED_ROLES: ReadonlySet<Role> = new Set(["owner", "admin", "maintainer"]);

export async function runtime(
  w: Workspace,
  storage: Awaited<ReturnType<typeof openStorage>>,
  getWorkspace: () => Promise<Workspace>,
  options: HostedOptions,
  mode: Mode,
  delay: number,
  limits: RunLimits,
  version: string,
  notifier?: Notifier,
  directory?: import("./scim.ts").HostedDirectory,
  sinks = hostedSinks(options.placement),
  watch?: (source: Awaited<ReturnType<typeof coreSource>>) => {
    wake(): void;
    close(): Promise<void>;
  },
) {
  const scope = { tenantId: w.tenantId, teamId: w.teamId },
    base = await storage.open(scope),
    withdrawal = options.governance?.modelWithdrawal,
    store = withdrawal ? globalPolicyStore(base, storage.catalog, withdrawal.withdrawal) : base;
  try {
    const blobs = storage.blobs(scope),
      source = await coreSource(base, { pollMs: storage.mode === "postgres" ? 1000 : 0 });
    const providerId = options.governance?.nativeProviderFor?.(w);
    const provider = providerId && options.governance?.nativeProviders?.[providerId];
    if (providerId && (!provider || !options.poolDriver)) throw Error("Native runner unavailable");
    const adapter =
      provider && options.poolDriver
        ? nativeExecutor(w, provider, options.poolDriver)
        : (options.executor ??
          (mode === "simulated"
            ? simulatedExecutor()
            : (mode === "e2b" || mode === "vercel") && options.poolDriver
              ? pooledExecutor(mode, sinks.store(scope, storage.catalog), scope, options.poolDriver)
              : undefined));
    const worker = coordinator(
      store,
      source,
      blobs,
      getWorkspace,
      adapter,
      mode,
      delay,
      limits,
      notifier,
      directory,
      options.governance,
      providerId,
    );
    const clients = new Map<string, ReturnType<typeof createApp>>();
    const proxy =
      withdrawal &&
      createWithdrawalProxy({
        heartbeatMs: 30000,
        withBinding: (selection, accept) =>
          store.transaction(async (tx) => {
            const binding = await withdrawal.withdrawal.binding(tx, selection.runId, selection);
            if (!binding) throw Error("Model authority revoked");
            accept(binding);
          }),
        revokeTokens: withdrawal.reconcile.revokeGrants,
        revokeGrants: () => {},
        terminateWorker: worker.terminateWithdrawal,
      });
    const governance = {
      proxy,
      worker,
      workspace: getWorkspace,
      directory,
      sync: async () => {
        await source.sync();
      },
    };
    if (withdrawal) {
      // Index runs that predate governance before replaying global withdrawals.
      await base.transaction((tx) => worker.indexExisting(tx, w));
      await reconcileHosted(withdrawal, governance);
    }
    await worker.resume();
    const activities = watch?.(source);
    return {
      governance,
      activities,
      claim: worker.claim,
      progress: worker.progress,
      report: worker.report,
      async receipt(forge: string, deliveryId: string) {
        await source.append([
          {
            key: `hosted-hook/${deliveryId}`,
            type: "intake.event_received",
            typeVersion: 1,
            stream: "intake:hooks",
            actor: { kind: "system", component: "intake" },
            payload: {
              deliveryId,
              sourceType: `${forge}.webhook`,
              outcome: "ignored",
              reason: "no_matching_workflow",
            },
          },
        ]);
      },
      forward(req: Request, u: User, channel: ApprovalChannel = "web") {
        const key = `${u.id}:${channel}`;
        let app = clients.get(key);
        if (!app) {
          app = createApp({
            version,
            actionChannel: channel,
            port: () => 7347,
            source,
            onError: (error) => captureError(error, { workspaceId: w.id }),
            me: { kind: "user", id: u.id, displayName: u.name },
            readRights: async () => {
              const current = await getWorkspace();
              const member = current.members.find((m) => m.userId === u.id);
              if (!member || (directory && !directory.active(u.id))) return null;
              return { restricted: RESTRICTED_ROLES.has(member.role) };
            },
            blobs,
            coordinator: worker.api,
            workflows: () => workflows,
            configStudio: { writable: false },
            benchmarks: {},
            resources: {},
          });
          clients.set(key, app);
        }
        const internal = "http://127.0.0.1:7347",
          url = new URL(req.url),
          headers = new Headers({ host: "127.0.0.1:7347", origin: internal });
        for (const k of [
          "content-type",
          "content-length",
          "idempotency-key",
          "last-event-id",
          "accept",
        ]) {
          const v = req.headers.get(k);
          if (v !== null) headers.set(k, v);
        }
        const forwarded = new Request(internal + url.pathname + url.search, req);
        return app.fetch(new Request(forwarded, { headers }));
      },
      async close() {
        proxy?.disconnect();
        for (const app of clients.values()) app.closeStreams();
        await worker.close();
        await activities?.close();
        await source.close();
        await store.close();
      },
    };
  } catch (err) {
    await store.close();
    throw err;
  }
}
