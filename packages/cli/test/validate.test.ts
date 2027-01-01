import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runAsync } from "../src/main.ts";
import { BUN_REPO, tempRepo } from "./repos.ts";

it("factory validate accepts mandatory candidate holdouts and rejects inline prompts and mandatory deployed gates", async () => {
  const repo = tempRepo(BUN_REPO);
  const options = { cwd: repo.dir, remoteUrl: () => undefined };
  try {
    const init = await runAsync(["init", "--no-editor", "--agentrail-job", "Test signup"], options);
    expect(init.code).toBe(0);
    const candidate = `apiVersion: factory/v1beta1
kind: Gate
metadata: { name: agentrail }
spec:
  kind: builtin.agentrail_simulation
  enforcement: hard_mandatory
  with:
    target: candidate
    preview_port: 3000
    holdout: true
    scenario_id: 20000000-0000-4000-8000-000000000002
`;
    const validate = async (gate: string) => {
      writeFileSync(join(repo.dir, ".factory/gates/agentrail.yaml"), gate);
      return runAsync(["validate", "--json"], options);
    };
    const good = await validate(candidate);
    expect(good.code, good.stdout + good.stderr).toBe(0);
    for (const bad of [
      `${candidate}    ask: private\n`,
      candidate.replace("target: candidate", "target: deployed"),
    ]) {
      const result = await validate(bad);
      expect(result.code).toBe(1);
      expect(result.stdout).toContain("agentrail.yaml");
    }
  } finally {
    repo.dispose();
  }
});
