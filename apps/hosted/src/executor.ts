import { type Sandbox, SandboxError } from "@agentrail/sandbox";
import { E2BSandboxProvider } from "@agentrail/sandbox/e2b";
import { type CloudClient, hostedPool, type Placement } from "@agentrail/sandbox/hosted-pool";
import { VercelSandboxProvider } from "@agentrail/sandbox/vercel";
import type { EventStore, StoreTransaction, TeamScope } from "@agentrail/store";
import { choice } from "./model.ts";
import { Unstarted } from "./run-claims.ts";
import { syntheticTranscript } from "./runner-transcript.ts";
export const gates = ["protected_paths", "secret_scan", "tests", "typecheck", "lint"] as const;
export type Gate = (typeof gates)[number];
export type Task = TeamScope & {
  runId: string;
  title: string;
  body?: string;
  repo: string;
  repoId: string;
  modelKeyId: string;
  executorMode: Mode;
  revision: number;
  feedback?: string;
  /** Above 1 when an earlier server stopped short of a result for this revision. Its agent may
   * still be at work. */
  attempt?: number;
  /** Required for applying a runner-produced patch. Refuse if the base or resulting tree differs. */
  target?: Target;
};
export type Telemetry = {
  harness: "claude-code" | "codex" | "simulated";
  model?: string;
  activeMs: number;
  costUsd: number;
  inputTokens?: number;
  outputTokens?: number;
};
export type Target = { baseSha: string; treeSha: string };
export type GateResult = "pass" | "inconclusive" | "skipped" | "fail" | "error";
export type Verification = {
  evidence: Record<Gate, string>;
  results: Record<Gate, GateResult>;
};
export interface Change extends Verification {
  transcript?: string;
  telemetry?: Telemetry;
  diff: string;
  summary: string;
  treeSha?: string;
  /** Gates whose check also failed on the unmodified base; recorded as inconclusive. */
  baselineFailures?: Gate[];
  /** Commit the change was prepared against. */
  baseSha?: string;
}
export type Applied = { headSha: string; mergeSha: string; url?: string };
export class ApplyRefused extends Error {}
export interface HostedExecutor {
  prepare(task: Task, signal?: AbortSignal): Promise<Change>;
  /** Independently reconstruct the patch on target.baseSha and verify its tree and gates. */
  verify?(task: Task & { target: Target }, hash: string, diff: Uint8Array): Promise<Verification>;
  rerun?(
    task: Task,
    hash: string,
    selected: readonly Gate[],
  ): Promise<Partial<Record<Gate, { result: GateResult; evidence: string }>>>;
  /** Read-only lookup after an ambiguous dispatch. Undefined leaves the effect pending. */
  reconcile?(task: Task, hash: string): Promise<Applied | undefined>;
  /** Apply exact bytes idempotently under runId and hash. Throw ApplyRefused only for a known refusal. */
  apply(task: Task, hash: string, diff: Uint8Array): Promise<Applied>;
}
export function executorMode() {
  const e = process.env;
  return choice(
    e.HOSTED_EXECUTOR ?? (e.E2B_API_KEY ? "e2b" : e.VERCEL_TOKEN ? "vercel" : "simulated"),
    ["simulated", "e2b", "vercel", "byo_worker"],
  );
}
export type Mode = ReturnType<typeof executorMode>;
export const simulatedApply: HostedExecutor["apply"] = async (_task, hash) => ({
  headSha: hash.slice(7, 47),
  mergeSha: hash.slice(-40),
});

export function simulatedExecutor(): HostedExecutor {
  return {
    async prepare(task) {
      const lines = [
        task.title,
        ...(task.feedback ? [task.feedback] : []),
        `Run ${task.runId}, revision ${task.revision}`,
      ]
        .join("\n")
        .split(/\r?\n/);
      const diff = [
        "diff --git a/factory-task.md b/factory-task.md",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/factory-task.md",
        `@@ -0,0 +1,${lines.length} @@`,
        ...lines.map((s) => `+${s}`),
        "",
      ].join("\n");
      const telemetry: Telemetry = {
        harness: "simulated",
        model: "simulated/preview",
        activeMs: 120,
        inputTokens: 250,
        outputTokens: 120,
        costUsd: 0,
      };
      return {
        telemetry,
        transcript: syntheticTranscript(
          `${task.runId}-${task.revision}`,
          "Prepared factory-task.md.",
          telemetry,
          "factory-task.md",
        ),
        diff,
        summary: [
          `Record the requested change for ${task.repo}.`,
          task.title,
          task.body,
          task.feedback,
          `Revision ${task.revision}.`,
        ]
          .filter(Boolean)
          .join("\n\n"),
        results: {
          protected_paths: "pass",
          secret_scan: "pass",
          tests: "pass",
          typecheck: "pass",
          lint: "pass",
        },
        evidence: Object.fromEntries(
          gates.map((g) => [g, `Simulated ${g} passed for revision ${task.revision}.`]),
        ) as Change["evidence"],
      };
    },
    async rerun(task, hash, selected) {
      // A simulator cannot upgrade a real runner's evidence.
      if (task.target) return {};
      return Object.fromEntries(
        selected.map((g) => [
          g,
          {
            result: "pass" as const,
            evidence: `Simulated ${g} rerun passed on ${hash} in ${task.repo}.`,
          },
        ]),
      );
    },
    apply: simulatedApply,
  };
}
export type PoolDriver = {
  prepare(task: Task, sandbox: Sandbox, signal?: AbortSignal): Promise<Change>;
  verify?: HostedExecutor["verify"];
  apply: HostedExecutor["apply"];
  reconcile?: HostedExecutor["reconcile"];
};
export function pooledExecutor(
  mode: "e2b" | "vercel",
  store: EventStore,
  scope: TeamScope,
  driver: PoolDriver,
  open?: () => Promise<CloudClient>,
): HostedExecutor {
  const e = process.env,
    accountRef = `platform-${mode}`;
  const ttlMs = 300_000;
  const placements = async (tx: StoreTransaction): Promise<Placement[]> =>
    JSON.parse((await tx.get("checkpoint", "hosted-placements")) ?? "[]");
  const pool = hostedPool({
    store: {
      transaction: (tenant, work) =>
        store.transaction(async (tx) => {
          if (tenant !== scope.tenantId) throw Error("Invalid placement scope");
          const rows = await placements(tx);
          const result = await work(rows);
          await tx.put("checkpoint", "hosted-placements", JSON.stringify(rows));
          return result;
        }),
    },
    accounts: [
      {
        accountRef,
        provider: mode,
        computeOrigin: "hosted",
        pools: ["default"],
        priority: 1,
        region: "default",
        allowedImages: [],
        open:
          open ??
          (async () =>
            mode === "e2b"
              ? new E2BSandboxProvider({ apiKey: e.E2B_API_KEY ?? "" })
              : new VercelSandboxProvider({
                  token: e.VERCEL_TOKEN ?? "",
                  teamId: e.VERCEL_TEAM_ID ?? "",
                  projectId: e.VERCEL_PROJECT_ID ?? "",
                })),
      },
    ],
    quota: async () => ({
      tenantConcurrent: 4,
      teamConcurrent: 4,
      maxTtlMs: ttlMs,
      remainingSeconds: 1200,
    }),
    authorized: async (p) => p.tenantId === scope.tenantId && p.teamId === scope.teamId,
    settle: async () => {},
  });
  /** A sandbox still being created when its server died counts against the quota until it expires. */
  async function whenFree(error: unknown): Promise<never> {
    if (!(error instanceof SandboxError && error.code === "limit")) throw error;
    const now = Date.now();
    // The list has every tenant's placements. One that has already expired says nothing about when
    // to try again: only its own team clears it.
    const ends = (await store.transaction(placements))
      .filter((p) => p.tenantId === scope.tenantId && p.state !== "released" && p.expiresAt > now)
      .map((p) => p.expiresAt);
    throw new Unstarted(Math.min(now + ttlMs, ...ends), { cause: error });
  }
  return {
    apply: driver.apply,
    ...(driver.verify && { verify: driver.verify }),
    ...(driver.reconcile && { reconcile: driver.reconcile }),
    async prepare(task, signal) {
      signal?.throwIfAborted();
      await pool.reap(scope);
      // An earlier server's sandbox would keep working, and count against the quota.
      const lease = (attempt: number) => `${task.runId}-${task.revision}-${attempt}`;
      const attempt = task.attempt ?? 1;
      for (let n = 1; n < attempt; n++) await pool.release(scope, lease(n));
      const leaseId = lease(attempt);
      const { sandbox } = await pool
        .reserve({
          ...scope,
          leaseId,
          attemptId: leaseId,
          epoch: 1,
          pool: "default",
          computeOrigin: "hosted",
          providers: [mode],
          spec: { ttlMs, network: { mode: "deny-all" } },
        })
        .catch(whenFree);
      try {
        signal?.throwIfAborted();
        return await driver.prepare(task, sandbox, signal);
      } finally {
        await pool.release(scope, leaseId);
      }
    },
  };
}
