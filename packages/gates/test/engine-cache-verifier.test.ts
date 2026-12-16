import { describe, expect, it } from "vitest";
import type { GateCache, GatePassSummary, GateRunDone } from "../src/index.ts";
import { createMemoryGateCache, runGatePass } from "../src/index.ts";
import {
  ARTIFACT,
  BASE_SHA,
  errored,
  fail,
  fakeEvaluator,
  fakeVerifier,
  gate,
  type Harness,
  harness,
  inconclusive,
  makeChange,
  manualClock,
  pass,
  type Step,
  sha,
  tick,
  typesOf,
} from "./support.ts";

async function run(h: Harness, input: Parameters<typeof runGatePass>[0]) {
  const result = await runGatePass(input, h.deps);
  if (!result.ok) throw new Error(`pass did not complete: ${result.error.message}`);
  return result.summary;
}
const done = (summary: GatePassSummary, name: string): GateRunDone => {
  const found = summary.results.find((r) => r.gate === name);
  if (found?.status !== "done") throw new Error(`${name} did not run`);
  return found;
};

describe("the result cache (§5.5: keyed by definition digest, artifact hash and base SHA)", () => {
  const tests = (digest = sha("d")) =>
    gate("tests", { kind: "command", enforcement: "hard_mandatory", run: "bun test" }, { digest });
  const setup = (steps: Step[] = [{ ...pass("412 passed"), costUsd: 0.1 }]) => {
    const evaluator = fakeEvaluator("command", "static", steps);
    return { evaluator, h: harness([evaluator]) };
  };

  it("reuses a result for the same definition, artifact and base, and marks it cached", async () => {
    const { evaluator, h } = setup();
    const first = await run(h, h.input([tests()]));
    expect(done(first, "tests")).toMatchObject({ cached: false, execution: 1 });
    expect(first.costUsd).toBe(0.1);

    const second = await run(h, h.input([tests()]));
    expect(evaluator.calls.length).toBe(1);
    const reused = done(second, "tests");
    expect(reused).toMatchObject({ result: "pass", cached: true, durationMs: 0 });
    expect(reused.execution).toBeUndefined();
    expect(reused.outcome.summary).toBe("412 passed");
    expect(second.rows[0]).toMatchObject({ cached: true, result: "pass" });
    // The money was spent the first time.
    expect(second.costUsd).toBe(0);
    const recorded = h.events.filter((e) => e.type === "gate.result_recorded").at(-1);
    expect(recorded?.payload).toMatchObject({ cached: true, result: "pass" });
    expect(recorded?.payload).not.toHaveProperty("execution");
  });

  it("runs again when the definition, the artifact or the base changes", async () => {
    const { evaluator, h } = setup();
    await run(h, h.input([tests()]));
    await run(h, h.input([tests(sha("e"))]));
    expect(evaluator.calls.length).toBe(2);
    await run(h, h.input([tests()], { change: makeChange({ artifactHash: sha("f") }) }));
    expect(evaluator.calls.length).toBe(3);
    await run(
      h,
      h.input([tests()], { change: makeChange({ base: { ref: "main", sha: "1".repeat(40) } }) }),
    );
    expect(evaluator.calls.length).toBe(4);
    // And all four are now cached.
    await run(h, h.input([tests()]));
    expect(evaluator.calls.length).toBe(4);
  });

  it("runs a gate that reads the change again when its metadata changes (GATE-01)", async () => {
    const policy = fakeEvaluator("policy", "static", [fail("title is wrong"), pass("title ok")]);
    const command = fakeEvaluator("command", "execution", [pass("412 passed")]);
    const h = harness([policy, command], { verifier: fakeVerifier().provider });
    const gates = () => [
      // Advisory, so the failing policy doesn't stop the pass before the command runs.
      gate("title", { kind: "policy", enforcement: "advisory" }, { digest: sha("1") }),
      gate("tests", { kind: "command", enforcement: "advisory", run: "t" }, { digest: sha("2") }),
    ];
    const titled = (title: string, labels = ["factory"]) =>
      makeChange({
        pullRequest: { number: 3, title, body: "", url: "https://example.test/3", draft: false },
        workItem: { id: "w_1", title },
        labels,
      });
    const first = await run(h, h.input(gates(), { change: titled("Update readme") }));
    expect(done(first, "title").result).toBe("fail");
    // Same metadata: both results are reused.
    const again = await run(h, h.input(gates(), { change: titled("Update readme") }));
    expect(done(again, "title").cached).toBe(true);
    expect(done(again, "tests").cached).toBe(true);
    expect(policy.calls.length).toBe(1);
    // A corrected title re-runs the policy; the command only sees the checkout, so it is reused.
    const fixed = await run(h, h.input(gates(), { change: titled("Update README") }));
    expect(done(fixed, "title")).toMatchObject({ result: "pass", cached: false });
    expect(done(fixed, "tests").cached).toBe(true);
    expect(command.calls.length).toBe(1);
    // So does a label, and an author.
    await run(h, h.input(gates(), { change: titled("Update README", ["factory", "urgent"]) }));
    expect(policy.calls.length).toBe(3);
    await run(
      h,
      h.input(gates(), {
        change: { ...titled("Update README"), author: { login: "someone", kind: "user" } },
      }),
    );
    expect(policy.calls.length).toBe(4);
    expect(command.calls.length).toBe(1);
  });

  it("lets an evaluator say which inputs its result depends on", async () => {
    const reads = fakeEvaluator("command", "execution", [pass()], { cacheInputs: "change" });
    const h = harness([reads], { verifier: fakeVerifier().provider });
    const tests = gate("tests", { kind: "command", enforcement: "advisory", run: "t" });
    await run(h, h.input([tests], { change: makeChange({ labels: ["a"] }) }));
    await run(h, h.input([tests], { change: makeChange({ labels: ["b"] }) }));
    expect(reads.calls.length).toBe(2);
  });

  it("caches a fail and an inconclusive result, with the fingerprint", async () => {
    for (const step of [fail("2 failed"), inconclusive()]) {
      const { evaluator, h } = setup([step]);
      const first = await run(h, h.input([tests()]));
      const second = await run(h, h.input([tests()]));
      expect(evaluator.calls.length).toBe(1);
      expect(done(second, "tests")).toMatchObject({ result: step.result, cached: true });
      expect(done(second, "tests").outcome.fingerprint).toBe(
        done(first, "tests").outcome.fingerprint,
      );
      expect(second.fingerprint).toBe(first.fingerprint);
      expect(second.outcome).toBe(first.outcome);
    }
  });

  it("never caches an error: it is neither reused nor written to the store", async () => {
    const cache = createMemoryGateCache();
    const evaluator = fakeEvaluator("command", "static", [errored()]);
    const h = harness([evaluator], { cache });
    await run(h, h.input([tests()]));
    expect(cache.size).toBe(0);
    await run(h, h.input([tests()]));
    // Two executions per pass: the error and its retry.
    expect(evaluator.calls.length).toBe(4);
    expect(cache.size).toBe(0);
  });

  it("never caches a timeout", async () => {
    const timers = manualClock();
    const evaluator = fakeEvaluator("command", "static", ["hang", pass()]);
    const h = harness([evaluator], { clock: timers.clock });
    const pending = runGatePass(h.input([tests()]), h.deps);
    await tick();
    timers.advance(60_000);
    expect((await pending).ok).toBe(true);
    const second = await run(h, h.input([tests()]));
    expect(evaluator.calls.length).toBe(2);
    expect(done(second, "tests")).toMatchObject({ result: "pass", cached: false });
  });

  it("caches the result of a retry that succeeded", async () => {
    const { evaluator, h } = setup([errored(), pass()]);
    await run(h, h.input([tests()]));
    const second = await run(h, h.input([tests()]));
    expect(evaluator.calls.length).toBe(2);
    expect(done(second, "tests").cached).toBe(true);
  });

  it("an external-tier gate caches only a pass: a failed check can be re-run upstream", async () => {
    const ci = () =>
      gate(
        "ci",
        { kind: "external_check", enforcement: "hard_mandatory", name: "ci/main" },
        { digest: sha("c") },
      );
    const evaluator = fakeEvaluator("external_check", "external", [
      fail("ci/main is red"),
      pass("ci/main is green"),
    ]);
    const h = harness([evaluator]);
    expect((await run(h, h.input([ci()]))).outcome).toBe("failed");
    expect((await run(h, h.input([ci()]))).outcome).toBe("satisfied");
    expect(evaluator.calls.length).toBe(2);
    const third = await run(h, h.input([ci()]));
    expect(evaluator.calls.length).toBe(2);
    expect(done(third, "ci").cached).toBe(true);
  });

  it("an evaluator can opt out with `cache: 'never'`, or narrow to `pass_only`", async () => {
    const never = fakeEvaluator("builtin.dedupe", "static", [pass()], { cache: "never" });
    const passOnly = fakeEvaluator("builtin.flaky_env", "static", [fail(), fail(), pass()], {
      cache: "pass_only",
    });
    const h = harness([never, passOnly]);
    const gates = () => [
      gate("dedupe", { kind: "builtin.dedupe", enforcement: "advisory" }, { digest: sha("1") }),
      gate(
        "flaky_env",
        { kind: "builtin.flaky_env", enforcement: "advisory" },
        { digest: sha("2") },
      ),
    ];
    for (let i = 0; i < 4; i++) await run(h, h.input(gates()));
    expect(never.calls.length).toBe(4);
    expect(passOnly.calls.length).toBe(3);
  });

  it("treats a cache that can't be read as a miss, and one that can't be written as a warning", async () => {
    const broken: GateCache = {
      get: async () => {
        throw new Error("redis is down");
      },
      set: async () => {
        throw new Error("redis is still down");
      },
    };
    const evaluator = fakeEvaluator("command", "static");
    const h = harness([evaluator], { cache: broken });
    const summary = await run(h, h.input([tests()]));
    expect(summary.outcome).toBe("satisfied");
    expect(evaluator.calls.length).toBe(1);
    expect(summary.warnings).toEqual([
      "The gate cache could not be read: redis is down",
      "The gate cache could not be written: redis is still down",
    ]);
  });

  it("does not reuse a failure from a shared cache for a gate that caches only a pass", async () => {
    const cache = createMemoryGateCache();
    await cache.set(
      { definitionDigest: sha("c"), artifactHash: ARTIFACT, baseSha: BASE_SHA },
      { outcome: fail("ci/main is red"), durationMs: 5, recordedAt: "2026-11-24T09:00:00.000Z" },
    );
    const evaluator = fakeEvaluator("external_check", "external", [pass("ci/main is green")]);
    const h = harness([evaluator], { cache });
    const summary = await run(
      h,
      h.input([
        gate(
          "ci",
          { kind: "external_check", enforcement: "hard_mandatory", name: "ci/main" },
          { digest: sha("c") },
        ),
      ]),
    );
    expect(evaluator.calls.length).toBe(1);
    expect(done(summary, "ci")).toMatchObject({ result: "pass", cached: false });
  });

  it("does not reuse an error a shared cache hands back", async () => {
    const cache = createMemoryGateCache();
    await cache.set(
      { definitionDigest: sha("d"), artifactHash: ARTIFACT, baseSha: BASE_SHA },
      { outcome: errored(), durationMs: 5, recordedAt: "2026-11-24T09:00:00.000Z" },
    );
    const evaluator = fakeEvaluator("command", "static");
    const h = harness([evaluator], { cache });
    const summary = await run(h, h.input([tests()]));
    expect(evaluator.calls.length).toBe(1);
    expect(done(summary, "tests")).toMatchObject({ result: "pass", cached: false });
  });
});

describe("createMemoryGateCache", () => {
  const key = (n: number) => ({
    definitionDigest: sha("d"),
    artifactHash: ARTIFACT,
    baseSha: String(n),
  });
  const value = (summary: string) => ({
    outcome: pass(summary),
    durationMs: 1,
    recordedAt: "2026-11-24T10:00:00.000Z",
  });

  it("returns what was stored under the same three-part key, and nothing for another", async () => {
    const cache = createMemoryGateCache();
    await cache.set(key(1), value("one"));
    expect((await cache.get(key(1)))?.outcome.summary).toBe("one");
    expect(await cache.get(key(2))).toBeUndefined();
    expect(await cache.get({ ...key(1), artifactHash: sha("9") })).toBeUndefined();
    expect(await cache.get({ ...key(1), definitionDigest: sha("9") })).toBeUndefined();
  });

  it("hands out copies, so a caller can't change a stored result", async () => {
    const cache = createMemoryGateCache();
    const stored = value("one");
    await cache.set(key(1), stored);
    stored.outcome.summary = "changed after set";
    const read = await cache.get(key(1));
    if (read) read.outcome.summary = "changed after get";
    expect((await cache.get(key(1)))?.outcome.summary).toBe("one");
  });

  it("drops the oldest entry past maxEntries", async () => {
    const cache = createMemoryGateCache({ maxEntries: 2 });
    await cache.set(key(1), value("one"));
    await cache.set(key(2), value("two"));
    await cache.set(key(3), value("three"));
    expect(cache.size).toBe(2);
    expect(await cache.get(key(1))).toBeUndefined();
    expect((await cache.get(key(3)))?.outcome.summary).toBe("three");
    cache.clear();
    expect(cache.size).toBe(0);
  });
});

describe("the result cache and the verifier's environment", () => {
  const tests = (runner?: string) =>
    gate(
      "tests",
      {
        kind: "command",
        enforcement: "hard_mandatory",
        run: "bun test",
        ...(runner ? { runner } : {}),
      },
      // One digest whatever the runner, so only the environment tells two results apart.
      { digest: sha("d") },
    );
  /** A verifier whose runners resolve to `images`, read at the time of each pass. */
  const setup = (images: Record<string, string>) => {
    const evaluator = fakeEvaluator("command", "execution", [pass("ok")]);
    const verifier = Object.assign(fakeVerifier().provider, {
      environmentDigest: (runner: string | undefined) => sha(images[runner ?? "default"] ?? "?"),
    });
    return { evaluator, h: harness([evaluator], { verifier }) };
  };

  it("runs an execution gate again when only its runner changes, and reuses it otherwise", async () => {
    const images = { default: "a" };
    const { evaluator, h } = setup(images);
    await run(h, h.input([tests()]));
    expect(done(await run(h, h.input([tests()])), "tests").cached).toBe(true);
    expect(evaluator.calls.length).toBe(1);

    images.default = "b";
    expect(done(await run(h, h.input([tests()])), "tests").cached).toBe(false);
    expect(evaluator.calls.length).toBe(2);

    images.default = "a";
    expect(done(await run(h, h.input([tests()])), "tests").cached).toBe(true);
    expect(evaluator.calls.length).toBe(2);
  });

  it("keys on the runner the gate names", async () => {
    const { evaluator, h } = setup({ default: "a", big: "b" });
    await run(h, h.input([tests()]));
    expect(done(await run(h, h.input([tests("big")])), "tests").cached).toBe(false);
    expect(evaluator.calls.length).toBe(2);
  });

  it("still caches with a verifier that reports no environment, or one that can't resolve it", async () => {
    for (const verifier of [
      fakeVerifier().provider,
      Object.assign(fakeVerifier().provider, {
        environmentDigest: () => {
          throw new Error("runner big is not in .factory/runners");
        },
      }),
    ]) {
      const evaluator = fakeEvaluator("command", "execution", [pass("ok")]);
      const h = harness([evaluator], { verifier });
      await run(h, h.input([tests()]));
      expect(done(await run(h, h.input([tests()])), "tests").cached).toBe(true);
    }
  });

  it("an environment digest that never settles doesn't keep an aborted pass open", async () => {
    const controller = new AbortController();
    const evaluator = fakeEvaluator("command", "execution", [pass("ok")]);
    const verifier = Object.assign(fakeVerifier().provider, {
      environmentDigest: () => new Promise<string>(() => {}),
    });
    const h = harness([evaluator], { verifier, signal: controller.signal });
    const pending = runGatePass(h.input([tests()]), h.deps);
    await tick();
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, error: { kind: "aborted" } });
    expect(evaluator.calls.length).toBe(0);
  });
});

describe("the verifier sandbox (§5.5 'Where gates run')", () => {
  const command = (name: string, extra: Record<string, unknown> = {}) =>
    gate(name, {
      kind: "command",
      enforcement: "hard_mandatory",
      run: `bun run ${name}`,
      ...extra,
    });
  const staticGate = () =>
    gate("diff_limits", {
      kind: "builtin.diff_limits",
      enforcement: "hard_mandatory",
      max_files: 9,
    });

  it("is not made for a pass with no execution-tier gate", async () => {
    const verifier = fakeVerifier();
    const staticEvaluator = fakeEvaluator("builtin.diff_limits", "static");
    const h = harness([staticEvaluator, fakeEvaluator("llm_judge", "judge")], {
      verifier: verifier.provider,
    });
    await run(
      h,
      h.input([
        staticGate(),
        gate("review", { kind: "llm_judge", enforcement: "advisory", rubric: "r.md" }),
      ]),
    );
    expect(verifier.calls()).toBe(0);
    // Only execution-tier evaluators get a workspace.
    expect(staticEvaluator.calls[0]?.workspace).toBeUndefined();
  });

  it("is made once, on the first execution-tier gate, shared by the pass, and disposed", async () => {
    const verifier = fakeVerifier();
    const staticEvaluator = fakeEvaluator("builtin.diff_limits", "static", [
      () => {
        // Lazy: nothing is started while the static tier runs.
        expect(verifier.calls()).toBe(0);
        return pass();
      },
    ]);
    const commands = fakeEvaluator("command", "execution", [
      (ctx) => {
        expect((ctx.workspace as { disposed?: number }).disposed).toBe(0);
        return pass();
      },
    ]);
    const external = fakeEvaluator("external_check", "external", [
      (ctx) => {
        // The sandbox is gone before the pass waits on external checks.
        expect(verifier.workspaces[0]?.disposed).toBe(1);
        expect(ctx.workspace).toBeUndefined();
        return pass();
      },
    ]);
    const h = harness([staticEvaluator, commands, external], { verifier: verifier.provider });
    const summary = await run(
      h,
      h.input([
        staticGate(),
        command("build"),
        command("tests"),
        gate("ci", { kind: "external_check", enforcement: "hard_mandatory", name: "ci/main" }),
      ]),
    );
    expect(summary.outcome).toBe("satisfied");
    expect(verifier.calls()).toBe(1);
    expect(commands.calls.length).toBe(2);
    expect(commands.calls[0]?.workspace).toBe(verifier.workspaces[0]);
    expect(commands.calls[1]?.workspace).toBe(verifier.workspaces[0]);
    expect(verifier.workspaces[0]?.disposed).toBe(1);
  });

  it("is not made when the pass stops before the execution tier", async () => {
    const verifier = fakeVerifier();
    const h = harness(
      [
        fakeEvaluator("builtin.diff_limits", "static", [fail()]),
        fakeEvaluator("command", "execution"),
      ],
      {
        verifier: verifier.provider,
      },
    );
    await run(h, h.input([staticGate(), command("tests")]));
    expect(verifier.calls()).toBe(0);
  });

  it("gives parallel gates distinct workspaces and releases each on cancellation", async () => {
    const controller = new AbortController();
    const shared = fakeVerifier();
    const isolated = fakeVerifier();
    const evaluator = fakeEvaluator("command", "execution", [pass(), "hang"]);
    const h = harness([evaluator], {
      signal: controller.signal,
      verifier: async (change, options) => ({
        ...(await shared.provider(change, options)),
        forGate: (gate, signal) => isolated.provider(change, { runner: gate.name, signal }),
      }),
    });
    const pending = runGatePass(h.input([command("build"), command("tests")]), h.deps);
    await tick();
    expect(isolated.workspaces.map((workspace) => workspace.disposed)).toEqual([1, 0]);
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, error: { kind: "aborted" } });
    expect(isolated.workspaces).toHaveLength(2);
    expect(evaluator.calls[0]?.workspace).toBe(isolated.workspaces[0]);
    expect(evaluator.calls[1]?.workspace).toBe(isolated.workspaces[1]);
    expect(evaluator.calls[0]?.workspace).not.toBe(evaluator.calls[1]?.workspace);
    expect(isolated.workspaces.map((workspace) => workspace.disposed)).toEqual([1, 1]);
    expect(shared.workspaces[0]?.disposed).toBe(1);
  });

  it("disposes isolated workspaces after a failure, throw, error or evaluation timeout", async () => {
    for (const [step, starts] of [
      [fail(), 1],
      ["throw", 2],
      [errored(), 2],
      ["stuck", 1],
    ] satisfies [Step, number][]) {
      const timers = manualClock();
      const shared = fakeVerifier();
      const isolated = fakeVerifier();
      const evaluator = fakeEvaluator("command", "execution", [step]);
      const h = harness([evaluator], {
        clock: timers.clock,
        verifier: async (change, options) => ({
          ...(await shared.provider(change, options)),
          forGate: (gate, signal) => isolated.provider(change, { runner: gate.name, signal }),
        }),
      });
      const pending = runGatePass(h.input([command("tests")]), h.deps);
      await tick();
      timers.advance(60_000);
      const result = await pending;
      if (!result.ok) throw new Error(result.error.message);
      expect(result.summary.outcome).toBe(starts === 1 ? "failed" : "error");
      expect(isolated.workspaces).toHaveLength(starts);
      expect(isolated.workspaces.every((workspace) => workspace.disposed === 1)).toBe(true);
      expect(shared.workspaces[0]?.disposed).toBe(1);
      expect(timers.pending()).toBe(0);
    }
  });

  it("times out and retries a slow gate workspace without affecting its sibling", async () => {
    const timers = manualClock();
    let startPass: () => void = () => undefined;
    const shared = fakeVerifier({ delay: new Promise((resolve) => (startPass = resolve)) });
    let arrive: () => void = () => undefined;
    const delayed = fakeVerifier({ delay: new Promise((resolve) => (arrive = resolve)) });
    const fast = fakeVerifier();
    const evaluator = fakeEvaluator("command", "execution");
    const h = harness([evaluator], {
      clock: timers.clock,
      verifierStartTimeoutMs: 30_000,
      verifier: async (change, options) => ({
        ...(await shared.provider(change, options)),
        forGate: (gate, signal) =>
          (gate.name === "build" ? fast : delayed).provider(change, { signal }),
      }),
    });
    const pending = runGatePass(h.input([command("build"), command("tests")]), h.deps);
    await tick();
    timers.advance(10_000);
    startPass();
    await tick();
    expect(delayed.calls()).toBe(1);
    timers.advance(20_000);
    await tick();
    expect(delayed.calls()).toBe(2);
    expect(delayed.signals[0]?.aborted).toBe(true);
    timers.advance(30_000);
    const result = await pending;
    arrive();
    await tick();
    if (!result.ok) throw new Error(result.error.message);
    expect(done(result.summary, "build").result).toBe("pass");
    expect(done(result.summary, "tests")).toMatchObject({
      result: "error",
      execution: 2,
      outcome: { summary: "The verifier sandbox did not start: no sandbox after 30s" },
    });
    expect(delayed.workspaces.map((workspace) => workspace.disposed)).toEqual([1, 1]);
    expect(timers.pending()).toBe(0);
  });

  it("is not made when every execution-tier result comes from the cache", async () => {
    const verifier = fakeVerifier();
    const h = harness([fakeEvaluator("command", "execution")], { verifier: verifier.provider });
    const tests = () =>
      gate(
        "tests",
        { kind: "command", enforcement: "hard_mandatory", run: "bun test" },
        { digest: sha("d") },
      );
    await run(h, h.input([tests()]));
    await run(h, h.input([tests()]));
    expect(verifier.calls()).toBe(1);
    expect(verifier.workspaces[0]?.disposed).toBe(1);
  });

  it("is disposed when a gate fails, throws or times out", async () => {
    for (const step of [fail(), "throw" as const, "hang" as const]) {
      const timers = manualClock();
      const verifier = fakeVerifier();
      const h = harness([fakeEvaluator("command", "execution", [step])], {
        verifier: verifier.provider,
        clock: timers.clock,
      });
      const pending = runGatePass(h.input([command("tests")]), h.deps);
      await tick();
      timers.advance(60_000);
      const result = await pending;
      expect(result.ok && result.summary.outcome).not.toBe("satisfied");
      expect(verifier.workspaces.length).toBeGreaterThan(0);
      expect(verifier.workspaces.every((w) => w.disposed === 1)).toBe(true);
      expect(timers.pending()).toBe(0);
    }
  });

  it("is disposed when the pass is aborted", async () => {
    const controller = new AbortController();
    const verifier = fakeVerifier();
    const h = harness([fakeEvaluator("command", "execution", ["hang"])], {
      verifier: verifier.provider,
      signal: controller.signal,
    });
    const pending = runGatePass(h.input([command("tests")]), h.deps);
    await tick();
    expect(verifier.workspaces[0]?.disposed).toBe(0);
    controller.abort();
    const result = await pending;
    expect(result).toMatchObject({ ok: false, error: { kind: "aborted" } });
    expect(verifier.workspaces[0]?.disposed).toBe(1);
    // The provider's signal tells a sandbox that is still starting to stop.
    expect(verifier.signals[0]?.aborted).toBe(true);
  });

  it("is disposed when an event can't be emitted", async () => {
    const verifier = fakeVerifier();
    const h = harness([fakeEvaluator("command", "execution")], {
      verifier: verifier.provider,
      emit: (event) => {
        if (event.type === "gate.result_recorded") throw new Error("disk full");
      },
    });
    const result = await runGatePass(h.input([command("tests")]), h.deps);
    expect(result).toMatchObject({ ok: false, error: { kind: "emit_failed" } });
    expect(verifier.workspaces[0]?.disposed).toBe(1);
  });

  it("a sandbox that arrives after the pass was aborted is disposed on arrival", async () => {
    let arrive: () => void = () => undefined;
    const controller = new AbortController();
    const verifier = fakeVerifier({ delay: new Promise((resolve) => (arrive = resolve)) });
    const h = harness([fakeEvaluator("command", "execution")], {
      verifier: verifier.provider,
      signal: controller.signal,
    });
    const pending = runGatePass(h.input([command("tests")]), h.deps);
    await tick();
    controller.abort();
    expect((await pending).ok).toBe(false);
    expect(verifier.workspaces.length).toBe(0);
    arrive();
    await tick();
    expect(verifier.workspaces[0]?.disposed).toBe(1);
  });

  it("a dispose that throws is a warning, not a failed pass", async () => {
    const verifier = fakeVerifier({ disposeThrows: true });
    const h = harness([fakeEvaluator("command", "execution")], { verifier: verifier.provider });
    const summary = await run(h, h.input([command("tests")]));
    expect(summary.outcome).toBe("satisfied");
    expect(summary.warnings).toEqual([
      "The verifier sandbox could not be disposed: docker rm failed",
    ]);
    expect(verifier.workspaces[0]?.disposed).toBe(1);
  });

  it("a sandbox that doesn't start is an error: started once more, then the gates fail closed", async () => {
    const verifier = fakeVerifier({ fail: () => true });
    const evaluator = fakeEvaluator("command", "execution");
    const h = harness([evaluator], { verifier: verifier.provider });
    const summary = await run(h, h.input([command("build"), command("tests")]));
    // Two starts in all, shared by both gates: the first try and the one retry.
    expect(verifier.calls()).toBe(2);
    expect(evaluator.calls.length).toBe(0);
    expect(summary.outcome).toBe("error");
    for (const name of ["build", "tests"]) {
      expect(done(summary, name)).toMatchObject({
        result: "error",
        execution: 2,
        effect: "blocks",
      });
      expect(done(summary, name).outcome.summary).toBe(
        "The verifier sandbox did not start: the verifier died",
      );
    }
  });

  it("a sandbox that starts on the second try lets the gates run", async () => {
    const verifier = fakeVerifier({ fail: (call) => call === 1 });
    const evaluator = fakeEvaluator("command", "execution");
    const h = harness([evaluator], { verifier: verifier.provider });
    const summary = await run(h, h.input([command("build"), command("tests")]));
    expect(verifier.calls()).toBe(2);
    expect(summary.outcome).toBe("satisfied");
    expect(done(summary, "tests")).toMatchObject({ result: "pass", execution: 2 });
    expect(verifier.workspaces.length).toBe(1);
    expect(verifier.workspaces[0]?.disposed).toBe(1);
  });

  it("a sandbox that takes too long to start is an error, and is disposed if it still arrives", async () => {
    let arrive: () => void = () => undefined;
    const timers = manualClock();
    const verifier = fakeVerifier({ delay: new Promise((resolve) => (arrive = resolve)) });
    const h = harness([fakeEvaluator("command", "execution")], {
      verifier: verifier.provider,
      clock: timers.clock,
      verifierStartTimeoutMs: 30_000,
    });
    const pending = runGatePass(h.input([command("tests")]), h.deps);
    await tick();
    timers.advance(30_000);
    await tick();
    timers.advance(30_000);
    const result = await pending;
    if (!result.ok) throw new Error(result.error.message);
    expect(done(result.summary, "tests").outcome.summary).toBe(
      "The verifier sandbox did not start: no sandbox after 30s",
    );
    expect(result.summary.outcome).toBe("error");
    arrive();
    await tick();
    expect(verifier.workspaces.length).toBe(2);
    expect(verifier.workspaces.every((w) => w.disposed === 1)).toBe(true);
    expect(timers.pending()).toBe(0);
  });

  it("an execution-tier gate with no verifier configured is an error, without a retry", async () => {
    const evaluator = fakeEvaluator("command", "execution");
    const h = harness([evaluator]);
    const summary = await run(h, h.input([command("tests")]));
    expect(evaluator.calls.length).toBe(0);
    expect(done(summary, "tests")).toMatchObject({ result: "error", execution: 1 });
    expect(summary.outcome).toBe("error");
  });

  it("gates that name different runners get their own sandbox; all are disposed", async () => {
    const verifier = fakeVerifier();
    const evaluator = fakeEvaluator("command", "execution");
    const h = harness([evaluator], { verifier: verifier.provider });
    await run(
      h,
      h.input([command("build"), command("tests"), command("bench", { runner: "bench" })]),
    );
    expect(verifier.workspaces.map((w) => w.runner).sort()).toEqual(["bench", undefined]);
    expect(evaluator.calls[0]?.workspace).toBe(evaluator.calls[1]?.workspace);
    expect(evaluator.calls[2]?.workspace).not.toBe(evaluator.calls[0]?.workspace);
    expect(evaluator.calls[2]?.workspace).toBe(
      verifier.workspaces.find((w) => w.runner === "bench"),
    );
    expect(verifier.workspaces.every((w) => w.disposed === 1)).toBe(true);
  });

  it("emits the events in order even when the sandbox is slow", async () => {
    let arrive: () => void = () => undefined;
    const verifier = fakeVerifier({ delay: new Promise((resolve) => (arrive = resolve)) });
    const h = harness(
      [fakeEvaluator("builtin.diff_limits", "static"), fakeEvaluator("command", "execution")],
      {
        verifier: verifier.provider,
      },
    );
    const pending = runGatePass(h.input([command("tests"), staticGate()]), h.deps);
    await tick();
    expect(typesOf(h.events)).toEqual(["gate.pass_started", "gate.result_recorded"]);
    arrive();
    expect((await pending).ok).toBe(true);
    expect(typesOf(h.events)).toEqual([
      "gate.pass_started",
      "gate.result_recorded",
      "gate.result_recorded",
      "gate.pass_completed",
    ]);
  });
});
