import type { MobileLiveActivityRegistrationRequest, RunSummary } from "@agentrail/contracts";
import type { LiveActivityDriver } from "@agentrail/notify";
import type { CoreSource } from "@agentrail/server";
import { TERMINAL } from "@agentrail/workflow";
import type { Catalog } from "./model.ts";
import { reportError } from "./report.ts";
import type { HostedDirectory } from "./scim.ts";

type CatalogAccess = <T>(write: boolean, fn: (s: Catalog) => Promise<T>) => Promise<T>;

/** Swift `Date` Codable default encoding is seconds since 2001-01-01T00:00:00Z. */
const APPLE_REFERENCE_EPOCH_SEC = 978_307_200;

export type LiveActivityStage = "plan" | "code" | "verify" | "approve";

export type LiveActivityContentState = {
  stage: LiveActivityStage;
  status: string;
  gatesPassed: number;
  gatesTotal: number;
  needsApproval: boolean;
  elapsedOrigin: number;
  updatedAt: number;
};

function toAppleReferenceSeconds(iso: string | undefined, fallbackMs: number): number {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  return Math.floor((Number.isFinite(ms) ? ms : fallbackMs) / 1000) - APPLE_REFERENCE_EPOCH_SEC;
}

function liveActivityStage(run: RunSummary): LiveActivityStage {
  switch (run.status) {
    case "queued":
    case "provisioning":
      return "plan";
    case "verifying":
      return "verify";
    case "awaiting_approval":
    case "approved":
    case "applying":
    case "verifying_live":
    case "succeeded":
      return "approve";
    default:
      break;
  }
  const stage =
    run.stages.find(({ id }) => id === run.currentStage) ??
    run.stages.find(({ state }) => state === "running" || state === "waiting");
  if (stage?.kind === "approval" || stage?.kind === "effect") return "approve";
  if (stage?.kind === "gate" || stage?.kind === "verify_live") return "verify";
  return stage?.id.includes("plan") ? "plan" : "code";
}

/** Matches `FactoryRunActivityAttributes.ContentState` in the iOS WidgetKit extension. */
export function toLiveActivityContentState(
  run: RunSummary,
  redacted: boolean,
  nowMs = Date.now(),
): LiveActivityContentState {
  const needsApproval = run.status === "awaiting_approval";
  return {
    stage: redacted ? (needsApproval ? "approve" : "code") : liveActivityStage(run),
    status: run.status,
    gatesPassed: redacted ? 0 : run.gates.passed,
    gatesTotal: redacted ? 0 : run.gates.total,
    needsApproval,
    elapsedOrigin: toAppleReferenceSeconds(run.createdAt, nowMs),
    updatedAt: toAppleReferenceSeconds(run.updatedAt, nowMs),
  };
}

/** Neutral terminal state sent when a device, account, or access grant is revoked. */
export function endedLiveActivityState(nowMs = Date.now()): LiveActivityContentState {
  const appleNow = Math.floor(nowMs / 1000) - APPLE_REFERENCE_EPOCH_SEC;
  return {
    stage: "approve",
    status: "canceled",
    gatesPassed: 0,
    gatesTotal: 0,
    needsApproval: false,
    elapsedOrigin: appleNow,
    updatedAt: appleNow,
  };
}

/** Sends an immediate APNs `end` event for revoked/deleted Live Activity registrations. */
export async function endLiveActivities(
  registrations: readonly Pick<
    MobileLiveActivityRegistrationRequest,
    "environment" | "pushToken"
  >[],
  driver: LiveActivityDriver | undefined,
  nowMs = Date.now(),
): Promise<void> {
  if (!driver || registrations.length === 0) return;
  const state = endedLiveActivityState(nowMs);
  const dismissalDate = Math.floor(nowMs / 1000);
  await Promise.allSettled(
    registrations.map((row) =>
      driver.send(row, { event: "end", state, dismissalDate }, AbortSignal.timeout(10_000)),
    ),
  );
}

// Coalesce projections while a provider call is in flight. Never hold the
// catalog lock during delivery or remove a registration that replaced it.
export function watchActivities(
  workspaceId: string,
  source: CoreSource,
  catalog: CatalogAccess,
  driver: LiveActivityDriver,
  directory?: HostedDirectory,
) {
  async function publish() {
    const rows = await catalog(false, async (s) => {
      const members = s.workspaces.find((w) => w.id === workspaceId)?.members;
      return (s.deviceFamilies ?? []).flatMap((f) => {
        const eligible =
          f.until > Date.now() &&
          Boolean(members?.some((m) => m.userId === f.userId)) &&
          (!directory || directory.eligible(f.userId, f.generation));
        return (f.liveActivities ?? [])
          .filter((row) => row.workspaceId === workspaceId)
          .map((row) => ({
            row,
            deviceSessionId: f.device.deviceSessionId,
            userId: f.userId,
            accessLost: !eligible,
          }));
      });
    });
    for (const entry of rows) {
      const { row } = entry;
      const restricted = entry.accessLost || ((await source.restrictedRun?.(row.runId)) ?? true);
      if (restricted) {
        const nowMs = Date.now();
        const result = await driver.send(
          row,
          {
            event: "end",
            state: endedLiveActivityState(nowMs),
            dismissalDate: Math.floor(nowMs / 1000),
          },
          AbortSignal.timeout(10_000),
        );
        if (!result.ok && !result.pruneToken) continue;
        await catalog(true, async (s) => {
          const family = s.deviceFamilies?.find(
            (f) => f.device.deviceSessionId === entry.deviceSessionId,
          );
          if (!family?.liveActivities) return;
          family.liveActivities = family.liveActivities.filter(
            (r) => r.registrationId !== row.registrationId,
          );
        });
        continue;
      }
      const run = (await source.getRun(row.runId))?.run;
      if (!run || run.workflow.name.startsWith("sre.") || row.sentAt === run.updatedAt) continue;
      const end = TERMINAL.has(run.status);
      const state = toLiveActivityContentState(run, Boolean(row.redacted));
      const live = await catalog(false, async (s) =>
        s.deviceFamilies?.find(
          (f) =>
            f.until > Date.now() &&
            (!directory || directory.eligible(f.userId, f.generation)) &&
            f.liveActivities?.some((r) => r.registrationId === row.registrationId) &&
            s.workspaces.some(
              (w) => w.id === workspaceId && w.members.some((m) => m.userId === f.userId),
            ),
        ),
      );
      if (!live) continue;
      const revoked = new AbortController();
      const off = directory?.onRevoked(live.userId, () => revoked.abort());
      const result = await driver
        .send(
          row,
          { event: end ? "end" : "update", state },
          AbortSignal.any([revoked.signal, AbortSignal.timeout(10_000)]),
        )
        .finally(off);
      if (!result.ok && !result.pruneToken) continue;
      await catalog(true, async (s) => {
        const family = s.deviceFamilies?.find(
          (f) => f.device.deviceSessionId === live.device.deviceSessionId,
        );
        const current = family?.liveActivities?.find(
          (r) => r.registrationId === row.registrationId,
        );
        if (!family?.liveActivities || !current) return;
        if (end || !result.ok)
          family.liveActivities = family.liveActivities.filter((r) => r !== current);
        else current.sentAt = run.updatedAt;
      });
    }
  }
  let pending: Promise<void> | undefined;
  let dirty = false;
  function wake() {
    dirty = true;
    pending ??= (async () => {
      try {
        while (dirty) {
          dirty = false;
          await publish();
        }
      } catch (error) {
        reportError("Live Activity delivery unavailable", error, { workspaceId });
      } finally {
        pending = undefined;
      }
    })();
  }
  const unsubscribe = source.subscribe(wake);
  wake();
  return {
    wake,
    async close() {
      unsubscribe();
      await pending;
    },
  };
}
