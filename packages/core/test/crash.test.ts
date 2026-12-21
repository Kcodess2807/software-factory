import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { EventEnvelope } from "@agentrail/contracts";
import { expect, it } from "vitest";
import { type Backend, backends, withStores } from "./stores.ts";

function worker(dir: string, kind: Backend, schema: string, stage: string) {
  const script = fileURLToPath(new URL("./crash-worker.ts", import.meta.url));
  const child = spawn(process.execPath, [script, dir, kind, schema, stage], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise<string>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let killed = false;
    const timeout = setTimeout(() => child.kill("SIGKILL"), 10000);
    child.stdout.on("data", (data) => {
      stdout += data;
      if (!killed && stdout.includes(`READY ${stage}\n`)) killed = child.kill("SIGKILL");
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

for (const kind of backends)
  for (const stage of [
    "before-commit",
    "command-committed",
    "claimed",
    "receiver-committed",
    "result-committed",
  ]) {
    it(`${kind} recovers after SIGKILL at ${stage}`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "sf-p0-02-kill-"));
      try {
        await withStores(kind, async (_open, schema) => {
          await worker(dir, kind, schema, stage);
          const output = JSON.parse(await worker(dir, kind, schema, "recover")) as {
            history: EventEnvelope[];
            replay: { matches: boolean };
          };
          expect(output.history.map((e) => e.type)).toEqual([
            "toy.add",
            "effect.succeeded",
            "toy.alarm",
          ]);
          expect(output.history.map((e) => e.seq)).toEqual([1, 2, 3]);
          const result = output.history[1];
          expect(result?.causationId).toBe("test:1");
          expect(result?.correlationId).toBe("test-trigger");
          expect(result?.payload).toEqual({ key: "send-test:1", result: "send-test:1" });
          expect(output.replay.matches).toBe(true);
          expect((await readdir(dir)).filter((file) => file.startsWith("send-"))).toEqual([
            "send-test%3A1",
          ]);
          const calls = (await readFile(join(dir, "attempts"), "utf8")).trim().split("\n");
          expect(calls.length).toBe(stage === "receiver-committed" || stage === "claimed" ? 2 : 1);
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }, 25000);
  }
