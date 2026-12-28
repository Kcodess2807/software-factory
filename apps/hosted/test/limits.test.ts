import { expect, it } from "vitest";
import { defaultLimits, executionSlots, hostedLimits, workItemThrottle } from "../src/limits.ts";

const never = new AbortController().signal;
const settle = () => new Promise((r) => setTimeout(r, 0));

it("refills each allowance over time and charges nothing for a refusal", () => {
  const throttle = workItemThrottle({
    user: { burst: 2, perMinute: 6 },
    workspace: { burst: 3, perMinute: 60 },
    global: { burst: 4, perMinute: 60 },
  });
  expect([throttle("u1", "a", 0), throttle("u1", "a", 0)]).toEqual([0, 0]);
  for (let i = 0; i < 5; i++) expect(throttle("u1", "a", 0)).toBe(10);
  expect(throttle("u1", "a", 9_500)).toBe(1);
  expect(throttle("u1", "a", 10_000)).toBe(0);
  expect(throttle("u1", "a", 10_000)).toBe(10);
});

it("limits a workspace across its members, and everyone together", () => {
  const throttle = workItemThrottle({
    user: { burst: 2, perMinute: 60 },
    workspace: { burst: 3, perMinute: 60 },
    global: { burst: 4, perMinute: 60 },
  });
  expect([throttle("u1", "a", 0), throttle("u1", "a", 0), throttle("u2", "a", 0)]).toEqual([
    0, 0, 0,
  ]);
  expect(throttle("u2", "a", 0)).toBe(1);
  // The refusal above left the other workspace's share of the global allowance.
  expect(throttle("u3", "b", 0)).toBe(0);
  expect(throttle("u4", "c", 0)).toBe(1);
});

it("bounds execution per workspace and in total, without one workspace blocking another", async () => {
  const slots = executionSlots({ workspace: 2, global: 3 });
  const started: string[] = [];
  const gates = new Map<string, () => void>();
  const run = (key: string, name: string) =>
    slots(key, never, async () => {
      started.push(name);
      await new Promise<void>((r) => gates.set(name, r));
    });
  const jobs = [run("a", "a1"), run("a", "a2"), run("a", "a3"), run("b", "b1"), run("b", "b2")];
  await settle();
  expect(started).toEqual(["a1", "a2", "b1"]);
  gates.get("b1")!();
  await settle();
  expect(started).toEqual(["a1", "a2", "b1", "b2"]);
  gates.get("a1")!();
  await settle();
  expect(started.at(-1)).toBe("a3");
  for (const name of ["a2", "a3", "b2"]) gates.get(name)!();
  await Promise.all(jobs);
});

it("gives back a failed run's slot and forgets a run canceled while waiting", async () => {
  const slots = executionSlots({ workspace: 1, global: 1 });
  const gate = Promise.withResolvers<void>();
  const first = slots("a", never, () => gate.promise);
  const canceled = new AbortController();
  let ran = false;
  const second = slots("a", canceled.signal, async () => {
    ran = true;
  });
  canceled.abort(Error("canceled"));
  await expect(second).rejects.toThrow("canceled");
  gate.reject(Error("executor failed"));
  await expect(first).rejects.toThrow("executor failed");
  expect(await slots("a", never, async () => "next")).toBe("next");
  expect(ran).toBe(false);
});

it("lets work with a free slot start after an abort, and turns away work that would wait", async () => {
  const slots = executionSlots({ workspace: 1, global: 1 });
  const aborted = AbortSignal.abort(Error("closing"));
  const gate = Promise.withResolvers<string>();
  const first = slots("a", aborted, () => gate.promise);
  await expect(slots("b", aborted, async () => "late")).rejects.toThrow("closing");
  gate.resolve("finished");
  expect(await first).toBe("finished");
  expect(await slots("b", aborted, async () => "next")).toBe("next");
});

it("refuses limits that would stall runs or let every work item through", () => {
  expect(hostedLimits()).toEqual(defaultLimits);
  expect(hostedLimits({ unfinishedRuns: 5 }).unfinishedRuns).toBe(5);
  const { user } = defaultLimits.workItems;
  for (const rate of [{ perMinute: 0 }, { burst: 0 }, { perMinute: Number.NaN }])
    expect(() =>
      hostedLimits({ workItems: { ...defaultLimits.workItems, user: { ...user, ...rate } } }),
    ).toThrow("per user");
  for (const n of [0, -1, 1.5, Number.NaN]) {
    expect(() => hostedLimits({ unfinishedRuns: n })).toThrow("Run limits");
    expect(() => hostedLimits({ executing: { workspace: n, global: 1 } })).toThrow("Run limits");
    expect(() => hostedLimits({ executing: { workspace: 1, global: n } })).toThrow("Run limits");
  }
});
