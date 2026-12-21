// A coordinator restart mid-run, with effects in flight: no effect is lost, and none is repeated
// beyond what its receiver's declared guarantee allows (ADR-0018). A real process is killed at
// each point of each delivery, and a new one opens the same store.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { EventEnvelope } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import type { EffectAttempt } from "../src/index.ts";
import { type Backend, backends, withStores } from "./stores.ts";

const KINDS = ["idempotent", "lookup", "notify"] as const;
type Kind = (typeof KINDS)[number];

/** Runs the worker to `stage` and kills it there; for "recover", runs it to the end. */
function worker(
  dir: string,
  kind: Backend,
  schema: string,
  stage: string,
  onLine: (line: string) => void = () => {},
) {
  const script = fileURLToPath(new URL("./restart-worker.ts", import.meta.url));
  const child = spawn(process.execPath, [script, dir, kind, schema, stage], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise<string>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let read = 0;
    let killed = false;
    const timeout = setTimeout(() => child.kill("SIGKILL"), 15000);
    child.stdout.on("data", (data) => {
      stdout += data;
      for (let end = stdout.indexOf("\n", read); end >= 0; end = stdout.indexOf("\n", read)) {
        const line = stdout.slice(read, end);
        read = end + 1;
        if (!killed && line === `READY ${stage}`) killed = child.kill("SIGKILL");
        else onLine(line);
      }
    });
    child.stderr.on("data", (data) => {
      stderr += data;
    });
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timeout);
      if (stage === "recover" ? code === 0 : killed && signal === "SIGKILL") resolve(stdout);
      else reject(Error(`child ${stage} exited ${code}/${signal}: ${stderr}`));
    });
  });
}

const lines = (file: string) =>
  existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0;

const stages = [
  "committed",
  ...KINDS.flatMap((kind) => [`claimed:${kind}`, `acted:${kind}`, `recorded:${kind}`]),
  // The lookup's request left, and the provider commits it only after the restart began.
  "sent:lookup",
];

for (const backend of backends)
  describe(`a coordinator restart on ${backend}`, () => {
    for (const stage of stages)
      it(`killed at ${stage}: every effect is recorded once, within its receiver's guarantee`, async () => {
        const dir = await mkdtemp(join(tmpdir(), "sf-p2-01a-restart-"));
        try {
          await withStores(backend, async (_open, schema) => {
            await worker(dir, backend, schema, stage);
            const output = await worker(dir, backend, schema, "recover", (line) => {
              // The provider commits the interrupted post late: after the restart first reached
              // the effect and held it, which is when a redelivery that didn't wait would have
              // looked and posted again.
              if (stage !== "sent:lookup" || line !== "WAITING") return;
              if (existsSync(join(dir, "marker"))) return;
              appendFileSync(join(dir, "posts"), "post\n");
              writeFileSync(join(dir, "marker"), "");
            });
            const result = JSON.parse(
              output
                .split("\n")
                .find((l) => l.startsWith("RESULT "))
                ?.slice(7) ?? "null",
            ) as {
              history: EventEnvelope[];
              attempts: Record<Kind, EffectAttempt[]>;
              pending: string[];
              replay: boolean;
              replica: boolean;
            };
            const [point, hit] = stage.split(":") as [string, Kind | undefined];
            const interrupted = point === "claimed" || point === "acted" || point === "sent";

            // Not lost: each effect's outcome is in the log. Not duplicated: exactly once.
            const outcomes = result.history
              .filter((e) => e.type === "note.result")
              .map((e) => (e.payload as { key: string }).key);
            expect(outcomes.sort()).toEqual(["post-writer:1", "post-writer:2", "post-writer:3"]);
            expect(result.history.filter((e) => e.type === "note.added").length).toBe(3);
            expect(result.pending).toEqual([]);
            expect(result.replay).toBe(true);
            expect(result.replica).toBe(true);

            // Each delivery was recorded before its call, so the restart knew of the one it cut.
            for (const kind of KINDS) {
              const attempts = result.attempts[kind];
              const cut = interrupted && kind === hit;
              expect(attempts.map((a) => a.n)).toEqual(cut ? [1, 2] : [1]);
              expect(lines(join(dir, `calls-${kind}`))).toBe(attempts.length);
              // The redelivery was another process's: a new incarnation.
              if (cut) expect(attempts[1]?.incarnation).not.toBe(attempts[0]?.incarnation);
            }

            // idempotent: the receiver keeps one result, however often it is asked.
            expect(readdirSync(dir).filter((f) => f.startsWith("done-"))).toEqual([
              "done-post-writer%3A1",
            ]);
            // lookup: one post. The redelivery waited for the interrupted call, then looked.
            expect(lines(join(dir, "posts"))).toBe(1);
            // at least once: never lost, and repeated only by a redelivery.
            const sent = lines(join(dir, "notified"));
            expect(sent).toBe(stage === "acted:notify" ? 2 : 1);
            expect(sent).toBeLessThanOrEqual(result.attempts.notify.length);
          });
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }, 30000);
  });
