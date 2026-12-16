/** The digest `createVerifierProvider` gives the gate engine's result cache (#129). */
import type { EnvironmentAwareVerifier } from "@agentrail/gates";
import { describe, expect, it } from "vitest";
import { createVerifierProvider, type VerifierOptions } from "../src/index.ts";
import { evidenceRecorder } from "./harness.ts";

type Runner = Awaited<ReturnType<NonNullable<VerifierOptions["resolveRunner"]>>>;

const digest = (runner: Runner, isolation: VerifierOptions["isolation"] = "local") =>
  (
    createVerifierProvider({
      evidence: evidenceRecorder().evidence,
      isolation,
      resolveRunner: () => runner,
    }) as EnvironmentAwareVerifier
  ).environmentDigest?.(undefined);

describe("createVerifierProvider().environmentDigest", () => {
  const base: Runner = {
    environment: { image: "runner:1" },
    setup: ["bun install"],
    verify_commands: { test: "bun test" },
  };

  it("is stable for the same runner and isolation", async () => {
    expect(await digest(base)).toBe(await digest({ ...base }));
  });

  it("changes with the image, the setup, the verify commands and the isolation", async () => {
    const same = await digest(base);
    const changed = await Promise.all([
      digest({ ...base, environment: { image: "runner:2" } }),
      digest({ ...base, setup: ["bun install --frozen-lockfile"] }),
      digest({ ...base, verify_commands: { test: "bun test --bail" } }),
      digest(base, "docker"),
    ]);
    for (const other of changed) expect(other).not.toBe(same);
    expect(new Set(changed).size).toBe(changed.length);
  });
});
