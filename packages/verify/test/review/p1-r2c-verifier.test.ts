import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { fixtureRepo } from "../support.ts";

const exec = promisify(execFile);

describe("p1-r2c verifier sandbox hardening", () => {
  it("[SYS-01] buildVerifier configures Docker verifier containers with non-root user, dropped caps, no-new-privileges, and pids-limit", async () => {
    const repo = await fixtureRepo("sf-p1-r2c-repo-");
    const binDir = await mkdtemp(join(tmpdir(), "sf-p1-r2c-docker-"));
    const logFile = join(binDir, "docker-run-args.txt");
    const dockerShim = join(binDir, "docker");
    try {
      const baseSha = await repo.commit({ "hello.txt": "base\n" }, "base");
      const headSha = await repo.commit({ "hello.txt": "head\n" }, "head");
      await repo.git(["config", "uploadpack.allowAnySHA1InWant", "true"]);
      await repo.git(["branch", "base-ref", baseSha]);
      await repo.git(["branch", "feature", headSha]);
      await writeFile(
        dockerShim,
        [
          "#!/bin/sh",
          'if [ "$1" = "info" ]; then echo 4; exit 0; fi',
          'if [ "$1 $2" = "network ls" ]; then exit 0; fi',
          'if [ "$1" = "ps" ] || [ "$1" = "rm" ] || [ "$1" = "volume" ] || [ "$1" = "inspect" ]; then exit 0; fi',
          'if [ "$1" = "run" ]; then',
          `  printf "%s\\n" "$@" > ${JSON.stringify(logFile)}`,
          "  exit 1",
          "fi",
          "exit 1",
          "",
        ].join("\n"),
      );
      await chmod(dockerShim, 0o755);

      const evaluatorsPath = resolve(import.meta.dirname, "../../src/evaluators.ts");
      const probe = join(binDir, "probe.ts");
      await writeFile(
        probe,
        [
          `import { buildVerifier } from ${JSON.stringify(evaluatorsPath)};`,
          `const verifier = buildVerifier({`,
          `  settings: { isolation: "docker", containerPrefix: "sf-p1-f7-verifier" },`,
          `  evidence: { put: async () => ({ kind: "log", hash: "sha256:" + "0".repeat(64), mediaType: "text/plain" }) },`,
          `  runner: "default",`,
          `  runners: { default: { environment: { image: "node:24-slim" }, verify_commands: { test: "true" } } },`,
          `});`,
          `const signal = AbortSignal.timeout(5000);`,
          `const pass = await verifier({`,
          `  artifactHash: "sha256:" + "a".repeat(64),`,
          `  repo: { slug: "acme/widgets", url: ${JSON.stringify(repo.dir)} },`,
          `  base: { ref: "main", sha: ${JSON.stringify(baseSha)} },`,
          `  head: { ref: "feature", sha: ${JSON.stringify(headSha)} },`,
          `  author: { kind: "user", id: "tester" },`,
          `  files: [{ path: "hello.txt", status: "modified", added: 1, removed: 1 }],`,
          `}, { runner: "default", signal });`,
          `try {`,
          `  await pass.exec("head", { argv: ["true"], timeoutMs: 5000 }, signal).catch(() => {});`,
          `} finally {`,
          `  await pass.dispose();`,
          `}`,
        ].join("\n"),
      );

      // Run in a subprocess so transport.ts captures the shimmed PATH before module init.
      await exec(process.execPath, [probe], {
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          SF_P1_R2C_DOCKER_LOG: logFile,
        },
        timeout: 10_000,
      });

      const args = (await readFile(logFile, "utf8")).trim().split("\n");
      expect(args).toContain("--cap-drop=ALL");
      expect(args).toContain("--security-opt=no-new-privileges");
      expect(args).toContain("--user");
      expect(args).toContain("65534:65534");
      expect(args).toContain("--pids-limit");
    } finally {
      await rm(binDir, { recursive: true, force: true });
      await repo.dispose();
    }
  });
});
