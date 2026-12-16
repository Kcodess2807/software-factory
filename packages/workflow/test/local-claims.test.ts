/**
 * The one-process path's claims run beside the scheduler's rounds (P2-R1a M7): preparing an
 * attempt's request (here a repository lookup that hangs) holds neither the round that granted
 * it nor the next one, so timers, effects and the lease sweep keep their pace. The claim is
 * in-flight work: `drain` waits for it, and only one runs at a time.
 */
import { expect, it, vi } from "vitest";
import { setup } from "./fixture.ts";

const within = <T>(work: Promise<T>, ms = 2000) =>
  Promise.race([
    work.then(() => "done" as const),
    new Promise<"stuck">((resolve) => setTimeout(() => resolve("stuck"), ms)),
  ]);

/** A repository lookup that answers only once released. */
function slowLookup() {
  let release!: () => void;
  const answered = new Promise<void>((resolve) => {
    release = resolve;
  });
  const lookup = {
    looked: 0,
    release,
    resolveRepo: async (slug: string) => {
      lookup.looked += 1;
      await answered;
      return {
        ok: true as const,
        value: {
          cloneUrl: `https://github.example/${slug}.git`,
          baseRef: "main",
          baseSha: "a".repeat(40),
        },
      };
    },
  };
  return lookup;
}

it("prepares a local claim's request in the background, without holding the rounds", async () => {
  const lookup = slowLookup();
  const release = () => lookup.release();
  const t = await setup({ scheduler: { resolveRepo: lookup.resolveRepo } });
  const runId = await t.submit();
  // The round grants the attempt's lease and returns while the lookup hangs.
  expect(await within(t.scheduler.tick())).toBe("done");
  expect(lookup.looked).toBe(1);
  expect((await t.view(runId)).current).toMatchObject({ kind: "agent", phase: "leased" });
  // Later rounds run too (a timer due now fires), and start no second claim meanwhile.
  t.clock.now += 1_000;
  expect(await within(t.scheduler.tick())).toBe("done");
  expect(await within(t.scheduler.tick())).toBe("done");
  expect(lookup.looked).toBe(1);
  expect(t.scheduler.inFlight()).toBeGreaterThan(0);
  // Once the lookup answers, the attempt runs and the run goes on.
  release();
  await t.drain();
  const v = await t.view(runId);
  expect(v.current.kind).not.toBe("agent");
  expect(t.executor.requests.length).toBeGreaterThan(0);
});

it("hands back, unrun, an attempt whose claim was still preparing at shutdown", async () => {
  const lookup = slowLookup();
  const t = await setup({ scheduler: { resolveRepo: lookup.resolveRepo, pollMs: 5 } });
  const runId = await t.submit();
  const stop = new AbortController();
  const running = t.scheduler.run(stop.signal);
  for (let i = 0; i < 500 && lookup.looked === 0; i++) await new Promise((r) => setTimeout(r, 2));
  expect(lookup.looked).toBe(1);
  stop.abort();
  lookup.release();
  await running;
  expect(t.executor.requests).toHaveLength(0);
  const released = (await t.events(runId)).filter((e) => e.type === "lease.released");
  expect(released.at(-1)?.payload).toMatchObject({ reason: "handed_over" });
  expect((await t.view(runId)).current).toMatchObject({ kind: "agent", phase: "ready" });
});

it("never starts an attempt whose run was canceled while its request was prepared (P2-R1f high 2)", async () => {
  const lookup = slowLookup();
  const t = await setup({ scheduler: { resolveRepo: lookup.resolveRepo } });
  const runId = await t.submit();
  expect(await within(t.scheduler.tick())).toBe("done");
  expect(lookup.looked).toBe(1);
  // The run is canceled while the in-process worker's claim prepares its request.
  const requester = (await t.view(runId)).workItem.requester;
  expect((await t.act(runId, { kind: "cancel" }, requester)).ok).toBe(true);
  lookup.release();
  await t.drain();
  // The final commit checks the run, so the agent never starts for the canceled run.
  expect(t.executor.requests).toHaveLength(0);
  expect((await t.view(runId)).status).toBe("canceled");
});

it("listens for the stop once, however long the scheduler idles", async () => {
  const t = await setup({ scheduler: { pollMs: 1 } });
  const stop = new AbortController();
  const listen = vi.spyOn(stop.signal, "addEventListener");
  const running = t.scheduler.run(stop.signal);
  await new Promise((r) => setTimeout(r, 60));
  stop.abort();
  expect(await within(running)).toBe("done");
  expect(listen.mock.calls.filter(([type]) => type === "abort")).toHaveLength(1);
});
