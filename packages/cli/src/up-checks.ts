import type { EventId, FactoryEvent, WorkItem } from "@agentrail/contracts";
import type { CoreSource } from "@agentrail/server";
import {
  type AgentCheckPublisher,
  type AgentCheckPublisherDeps,
  agentRunFacts,
  createAgentCheckPublisher,
  type PullRequestRef,
} from "@agentrail/verify";
import { privateState } from "./up-people-state.ts";

const day = 24 * 60 * 60_000;
type Job = {
  passId: string;
  runId: string;
  pull: PullRequestRef;
  workItem: WorkItem;
  through: EventId;
  started: number;
  due: number;
  attempts: number;
};

type Publication = ReturnType<AgentCheckPublisher["publish"]>;

/** The single coordinator checkpoints the pass before sending, while the PR still lacks a receipt. */
export function wireChecks(
  options: AgentCheckPublisherDeps & {
    path: string;
    /** Publishes in place of GitHub's check run, under this effect name (a `--forge`, #103). */
    forge?: { effect: string; publisher: AgentCheckPublisher } | undefined;
    source: Pick<CoreSource, "append">;
    now: () => number;
    warn: (message: string) => void;
  },
) {
  const effect = options.forge?.effect ?? "github.publish_check";
  const file = privateState<Job[]>(options.path, () => []);
  let pending = file.read();
  const active = new Map<string, Publication>();
  const stop = new AbortController();
  const idle = { ok: true, value: {} } as const;

  function save(job: Job, remove = false) {
    const next = pending.filter((row) => row.passId !== job.passId);
    if (!remove) next.push(job);
    file.write(next);
    pending = next;
  }

  async function expire(job: Job) {
    const message = `Check run for ${job.runId} (pass ${job.passId}) remained unpublished for 24 hours`;
    await options.source.append([
      {
        key: `check-expired:${job.passId}`,
        type: "effect.failed",
        typeVersion: 1,
        // The catalog indexes the runId. Only the workflow engine writes its run stream.
        stream: "check-publications",
        actor: { kind: "system", component: "verifier" },
        payload: {
          runId: job.runId,
          effect,
          kind: "outbox",
          idempotencyKey: job.passId,
          error: { code: "check_publication_expired", message },
          retryable: false,
        },
      },
    ]);
    save(job, true);
    options.warn(message);
  }

  async function send(
    job: Job,
    signal: AbortSignal,
    snapshot?: readonly FactoryEvent[],
  ): Publication {
    if (options.now() >= job.started + day) {
      await expire(job);
      return idle;
    }
    let result: Awaited<Publication>;
    try {
      const events = snapshot ?? (await options.runEvents(job.runId));
      const end = events.findIndex((e) => e.id === job.through);
      if (end < 0) throw Error("The recorded gate pass history is unavailable");
      const publisher =
        options.forge?.publisher ??
        createAgentCheckPublisher({
          ...options,
          runEvents: async () => events.slice(0, end + 1),
        });
      result = await publisher.publish(job.runId, job, signal);
      // A forge publisher sends nothing for a pass that a newer change has replaced.
      if (!options.forge && result.ok && result.value.checkRunId === undefined)
        throw Error("The recorded gate pass has no publishable check");
    } catch (error) {
      result = {
        ok: false,
        error: {
          code: "check_run_failed",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
    if (result.ok) save(job, true);
    else {
      const backoff = Math.min(3_600_000, 1000 * 2 ** Math.min(12, job.attempts));
      save({
        ...job,
        attempts: job.attempts + 1,
        due: Math.min(job.started + day, options.now() + backoff),
      });
    }
    return result;
  }

  function attempt(job: Job, signal: AbortSignal, snapshot?: readonly FactoryEvent[]): Publication {
    const running = active.get(job.passId);
    if (running) return running;
    if (stop.signal.aborted || options.now() < job.due) return Promise.resolve(idle);
    const combined = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(120_000)]);
    const work = send(job, combined, snapshot).finally(() => active.delete(job.passId));
    active.set(job.passId, work);
    return work;
  }

  const publisher: AgentCheckPublisher = {
    async publish(runId, input, signal) {
      const events = await options.runEvents(runId);
      const facts = agentRunFacts(events);
      const passId = facts.pass?.passId;
      const through = events.at(-1)?.id;
      const pull = input.pull ?? facts.pull;
      const workItem = input.workItem ?? facts.workItem;
      if (!passId || !through || !pull || !workItem) return idle;
      const existing = pending.find((row) => row.passId === passId);
      if (existing) return attempt(existing, signal);
      if (
        events.some(
          (e) =>
            e.type === "effect.failed" &&
            e.payload.effect === effect &&
            e.payload.idempotencyKey === passId,
        )
      )
        return idle;
      const now = options.now();
      const job = { runId, passId, through, pull, workItem, started: now, due: now, attempts: 0 };
      save(job);
      return attempt(job, signal, events);
    },
  };

  async function tick() {
    for (const job of pending.filter((row) => row.due <= options.now())) {
      // An immediate publisher can settle another pass while this tick awaits a send.
      if (pending.includes(job)) await attempt(job, stop.signal);
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    ...publisher,
    tick,
    start(intervalMs: number) {
      const run = async () => {
        try {
          await tick();
        } catch (error) {
          options.warn(
            `Check publication queue: ${error instanceof Error ? error.message : String(error)}`,
          );
        } finally {
          if (!stop.signal.aborted) timer = setTimeout(run, intervalMs);
        }
      };
      void run();
    },
    async close() {
      stop.abort();
      clearTimeout(timer);
      await Promise.allSettled(active.values());
    },
  };
}
