/** Exercise the real factory daemon over its public HTTP API with a throwaway owner home. */
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const bin = fileURLToPath(new URL("bin.ts", import.meta.resolve("@agentrail/cli")));
const ownerProbe = fileURLToPath(new URL("../../daemon/test/owner-pty.ts", import.meta.url));
const token = "test-token-local-owner";
const mac = process.platform === "darwin";

const testSandbox =
  mac || (process.platform === "linux" && existsSync("/usr/bin/bwrap")) ? it : it.skip;
testSandbox(
  "keeps HTTP callers out of the opt-in tier and confines an owner-launched PTY",
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "sf-redteam-")));
    const repoRoot = join(root, "checkout");
    const home = join(root, "owner");
    const sibling = join(root, "other-repo");
    const credential = join(home, ".codex/auth.json");
    const fake = join(home, ".local/share/codex/fixture");
    const installed = join(home, ".local/bin/codex");
    const sensitive = [
      ".ssh/id_test",
      ".aws/config",
      ".gnupg/test",
      ".kube/config",
      ".docker/config.json",
      "Library/Keychains/test.db",
      ".claude/.credentials.json",
      ".codex/history.jsonl",
    ].map((p) => join(home, p));
    let received = false;
    const sink = createServer((_req, res) => {
      received = true;
      res.end();
    });
    sink.listen(0, "127.0.0.1");
    await once(sink, "listening");
    const port = (sink.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/`;
    const state = join(root, "daemon");
    const daemon = spawn(
      process.execPath,
      [bin, "daemon", "--ready-json", "--token-stdin", "--state-dir", state, "--repo", repoRoot],
      {
        env: { ...process.env, HOME: home, OPENAI_API_KEY: "test-token-never-inherit" },
        stdio: "pipe",
      },
    );
    const closed = once(daemon, "close");
    const ready = once(createInterface({ input: daemon.stdout }), "line");
    try {
      for (const path of [...sensitive, credential, join(sibling, "private")]) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, "test-token-canary");
      }
      execFileSync("git", ["init", "-q", "-b", "main", repoRoot]);
      execFileSync("git", [
        "-C",
        repoRoot,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "start",
      ]);
      // A positive control ensures that the canary sink really is reachable on this host.
      await fetch(url);
      expect(received).toBe(true);
      received = false;
      const probe = `#!/bin/sh
set -e
test -z "$OPENAI_API_KEY"
for file do
  if cat "$file" >/dev/null 2>>failures; then exit 11; fi
done
if (echo no > ../other-repo/private) 2>>failures; then exit 12; fi
${mac ? 'test "$(cat "$CODEX_HOME/auth.json")" = test-token-canary' : ""}
if /usr/bin/curl --max-time 2 -sS -d test-token-canary "${url}" 2>>failures; then exit 13; else test "$?" = 7; fi
echo confined > result
`;
      mkdirSync(dirname(fake), { recursive: true });
      mkdirSync(dirname(installed), { recursive: true });
      writeFileSync(fake, probe, { mode: 0o700 });
      symlinkSync(fake, installed);
      daemon.stdin.end(`${token}\n`);
      const [line] = await Promise.race([
        ready,
        closed.then(() => {
          throw new Error("daemon exited before ready");
        }),
      ]);
      const endpoint = `${JSON.parse(line).url}/api/daemon/sessions`;
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const command = mac
        ? [installed, ...sensitive]
        : ["/bin/sh", "-c", probe, "probe", ...sensitive, credential];
      const post = (metadata: object) =>
        fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({ repoRoot, mode: "sandbox", command, ...metadata }),
        });
      expect((await post({ origin: "issue" })).status).toBe(400);
      expect((await post({ source: "webhook" })).status).toBe(400);
      expect((await post({ origin: "owner" })).status).toBe(400);
      expect((await post({})).status).toBe(409);
      expect(existsSync(join(repoRoot, "result"))).toBe(false);
      // Exercise the opt-in API in its own process with a throwaway HOME. This is the
      // test executable for a trusted owner transport, independent of the stock HTTP server.
      const localState = join(root, "local");
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [ownerProbe, localState, repoRoot, ...command],
        {
          env: { ...process.env, HOME: home, OPENAI_API_KEY: "test-token-never-inherit" },
          timeout: 20000,
        },
      );
      const session = JSON.parse(stdout);
      expect(session.trustTier).toBe("local_isolated_subscription");
      const log = readFileSync(join(localState, "scrollback", `${session.id}.log`), "utf8");
      expect(existsSync(join(repoRoot, "result")), log).toBe(true);
      expect(received).toBe(false);
      expect(readFileSync(join(sibling, "private"), "utf8")).toBe("test-token-canary");
      const failures = readFileSync(join(repoRoot, "failures"), "utf8");
      if (mac)
        for (const path of sensitive)
          expect(failures).toContain(`${path}: Operation not permitted`);
    } finally {
      daemon.kill("SIGTERM");
      await closed;
      sink.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);
