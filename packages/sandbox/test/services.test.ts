import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { type SidecarExec, startSidecarServices } from "../src/index.ts";

const network = "sf-p2-04-test";
const db = {
  image: "postgres:16.4-alpine",
  ports: [5432],
  env: { POSTGRES_DB: "example" },
  healthcheck: { cmd: ["pg_isready", "-q"], interval: "1s", timeout: "5s", retries: 2 },
};
const cache = { image: `registry.example.com:5000/team/cache@sha256:${"a".repeat(64)}` };
function harness(onCall?: SidecarExec) {
  const calls: string[][] = [];
  const exec: SidecarExec = async (args, signal) => {
    calls.push([...args]);
    await onCall?.(args, signal);
  };
  return { calls, options: { runId: "run-1", exec } };
}

describe("Docker runner services", () => {
  it("rejects a malformed plan before issuing even the first Docker command", async () => {
    const { calls, options } = harness();
    for (const image of [
      "redis",
      "db:latest",
      "db:main",
      "--privileged:1",
      "db@sha256:abcd",
      "db:1 --net=host",
    ])
      await expect(
        startSidecarServices(network, { db, cache: { image } }, options),
      ).rejects.toThrow("Invalid");
    for (const name of ["host", "none", "bridge", "--network=host", "container:x"])
      await expect(startSidecarServices(name, { db }, options)).rejects.toThrow("Invalid");
    await expect(startSidecarServices(network, { "../db": db }, options)).rejects.toThrow(
      "Invalid",
    );
    expect(calls).toEqual([]);
  });
  it("starts the whole group on one new internal network and awaits a successful probe", async () => {
    let probes = 0;
    const { calls, options } = harness(async (args) => {
      if (args[0] === "exec" && ++probes === 1) throw Error("not ready");
    });
    const group = await startSidecarServices(network, { db, cache }, options);
    expect(calls[0]).toEqual([
      "network",
      "create",
      "--internal",
      "--label",
      "sf-sidecar=run-1",
      network,
    ]);
    expect(calls.map((c) => c[0])).toEqual(["network", "run", "run", "exec", "exec", "inspect"]);
    for (const [i, alias, service] of [
      [1, "db", db],
      [2, "cache", cache],
    ] as const) {
      const args = calls[i] ?? [];
      expect(args.at(-1)).toBe(service.image);
      expect(args.join(" ")).toContain(
        `--network ${network} --network-alias ${alias} --label sf-sidecar=run-1`,
      );
      expect(args.join(" ")).toContain(
        "--security-opt no-new-privileges:true --cap-drop ALL --memory 512m --pids-limit 128 --cpus 1 --read-only",
      );
      expect(args.filter((a) => a === "--network")).toHaveLength(1);
      expect(
        args.some((a) =>
          [
            "--privileged",
            "--publish",
            "--publish-all",
            "-p",
            "-P",
            "--mount",
            "-v",
            "--volume",
          ].includes(a),
        ),
      ).toBe(false);
    }
    expect(calls[1]).toContain("POSTGRES_DB=example");
    expect(calls[1]).toContain("--expose");
    expect(calls[3]).toEqual(["exec", calls[1]?.[3], "pg_isready", "-q"]);
    await Promise.all([group.destroy(), group.destroy()]);
    expect(calls.slice(-3)).toEqual([
      ["rm", "-f", "-v", calls[1]?.[3]],
      ["rm", "-f", "-v", calls[2]?.[3]],
      ["network", "rm", network],
    ]);
  });
  it("removes every attempted container on a partial start or failed healthcheck", async () => {
    for (const failure of ["run", "exec"]) {
      const { calls, options } = harness(async (args) => {
        if (args[0] === failure && (failure === "exec" || args.includes("cache")))
          throw Error("failure");
      });
      await expect(
        startSidecarServices(
          network,
          { db: { ...db, healthcheck: { ...db.healthcheck, retries: 1 } }, cache },
          options,
        ),
      ).rejects.toThrow();
      expect(calls.filter((c) => c[0] === "rm")).toHaveLength(2);
      expect(calls.at(-1)).toEqual(["network", "rm", network]);
    }
  });
  it("never removes a network it did not create", async () => {
    const { calls, options } = harness(async () => {
      throw Error("already exists");
    });
    await expect(startSidecarServices(network, { db }, options)).rejects.toThrow("already exists");
    expect(calls).toHaveLength(1);
  });
  it("bounds hanging probes and cleans up on abort during or after startup", async () => {
    const { calls, options } = harness(async (args, signal) => {
      if (args[0] === "exec")
        await new Promise<void>((_, reject) =>
          signal?.addEventListener("abort", () => reject(Error("timeout"))),
        );
    });
    await expect(
      startSidecarServices(
        network,
        { db: { ...db, healthcheck: { ...db.healthcheck, timeout: "1s", retries: 1 } } },
        options,
      ),
    ).rejects.toThrow("ready");
    expect(calls.at(-1)).toEqual(["network", "rm", network]);
    for (const abortDuringStart of [true, false]) {
      const controller = new AbortController();
      const h = harness(async (args) => {
        if (abortDuringStart && args[0] === "run") controller.abort();
      });
      const startup = startSidecarServices(network, { db }, h.options, controller.signal);
      if (abortDuringStart) await expect(startup).rejects.toThrow();
      else {
        const group = await startup;
        controller.abort();
        expect(h.calls.at(-1)?.[0]).toBe("rm");
        await group.destroy();
      }
      expect(h.calls.filter((c) => c[0] === "rm")).toHaveLength(1);
      expect(h.calls.at(-1)).toEqual(["network", "rm", network]);
    }
  });
});

// Exercise the real provider lifecycle in a child process. The Docker executable
// records argv instead of contacting a daemon (transport captures PATH on import).
it.skipIf(process.platform === "win32")(
  "starts the workload only after readiness and removes its network last",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-p2-04-"));
    try {
      const log = join(dir, "calls");
      await writeFile(
        join(dir, "docker"),
        `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
`,
        { mode: 0o755 },
      );
      const entry = join(dir, "provider.ts");
      await writeFile(
        entry,
        `import {createDockerProvider} from ${JSON.stringify(resolve(import.meta.dirname, "../src/docker.ts"))};
const provider = createDockerProvider({image:"runner:1",containerNamePrefix:"sf-p2-04-test"});
const box = await provider.create({ttlMs:30000, labels:{"io.agentrail.run":"run-1"}, services:${JSON.stringify({ db })}});
await box.destroy();
`,
      );
      await promisify(execFile)(process.execPath, [entry], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
        timeout: 20000,
      });
      const calls = (await readFile(log, "utf8")).trim().split("\n");
      const create = calls.find((c) => c.startsWith("network create --internal"));
      const network = create?.split(" ").at(-1);
      expect(network).toMatch(/^sf-p2-04-/);
      const runs = calls.filter((c) => c.startsWith("run "));
      expect(runs).toHaveLength(2);
      expect(runs[0]).toContain("--label sf-sidecar=run-1");
      for (const call of runs) expect(call).toContain(`--network ${network}`);
      const probe = calls.findIndex((c) => c.endsWith("pg_isready -q"));
      expect(probe).toBeGreaterThan(calls.indexOf(runs[0] ?? ""));
      expect(probe).toBeLessThan(calls.indexOf(runs[1] ?? ""));
      expect(calls.at(-3)).toContain("rm --force sf-p2-04-test-");
      expect(calls.at(-2)).toContain("rm -f -v sf-p2-04-");
      expect(calls.at(-1)).toBe(`network rm ${network}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30000,
);
