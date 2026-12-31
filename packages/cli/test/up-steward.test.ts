import { demoData, memorySource, toEvents } from "@agentrail/server";
import { describe, expect, it } from "vitest";
import { stewardHost } from "../src/up.ts";

const owner = { kind: "user", id: "owner" } as const;

describe("workspace required checks", () => {
  it("replays a current run, observes persisted checks and interrupts a pending repair on terminal status", async () => {
    const events = toEvents(demoData(Date.now(), owner).seed);
    const result = events.find(
      (e) => e.type === "gate.result_recorded" && e.payload.gate === "required_checks",
    );
    if (result?.type !== "gate.result_recorded") throw new Error("expected a required check");
    const runId = result.payload.runId;
    const stream = events.filter((e) => e.stream === result.stream);
    const source = memorySource(stream.slice(0, stream.indexOf(result) + 1));
    const repairs = Promise.withResolvers<AbortSignal>();
    const host = stewardHost(
      source,
      async () => false,
      async ({ signal }) => {
        repairs.resolve(signal);
        return new Promise(() => {});
      },
      () => {},
    );
    const replay = Promise.withResolvers<void>();
    const updated = Promise.withResolvers<void>();
    const later = {
      ...result,
      id: "later:1" as const,
      payload: { ...result.payload, result: "fail" as const },
    };
    const stop = host.subscribe(async (id) => {
      if (id !== runId) return;
      const run = await source.getRun(id);
      if (run?.events.some((e) => e.id === later.id)) updated.resolve();
      else replay.resolve();
    });
    try {
      await replay.promise;
      source.append([later]);
      await updated.promise;
      const input = {
        reviewed: {
          runId,
          hash: result.payload.artifactHash,
          baseSha: "a".repeat(40),
          headSha: "b".repeat(40),
        },
        scopeId: "local/checkout#1",
        attempt: 1,
        actor: owner,
        signal: new AbortController().signal,
      };
      const pending = host.fix(input);
      const signal = await repairs.promise;
      expect(signal.aborted).toBe(false);
      source.append(
        toEvents(
          [
            {
              type: "run.status_changed",
              typeVersion: 1,
              stream: result.stream,
              actor: { kind: "system", component: "coordinator" },
              payload: { runId, from: "verifying", to: "canceled" },
            },
          ],
          "end",
        ),
      );
      await expect(pending).rejects.toThrow();
      expect(signal.aborted).toBe(true);
      await expect(
        stewardHost(
          source,
          async () => false,
          undefined,
          () => {},
        ).fix(input),
      ).rejects.toThrow("unavailable");
    } finally {
      stop();
    }
  });
});
