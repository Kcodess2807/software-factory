import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { SandboxError, type SidecarExec, startSidecarServices } from "../src/index.ts";

const network = "sf-p2-04-test";
const db = {
  image: "postgres:16.4-alpine",
  ports: [5432],
  env: { POSTGRES_DB: "example" },
  healthcheck: { cmd: ["pg_isready", "-q"], interval: "1s", timeout: "5s", retries: 2 },
};
const cache = { image: `registry.example.com:5000/team/cache@sha256:${"a".repeat(64)}` };
const inspect = ["network", "inspect", "--format", "{{json .IPAM.Config}}", network];
function harness(
  onCall?: (...args: Parameters<SidecarExec>) => Promise<void>,
  pools = '[{"Subnet":"172.20.0.0/16","Gateway":""}]',
) {
  const calls: string[][] = [];
  const exec: SidecarExec = async (args, signal) => {
    calls.push([...args]);
    await onCall?.(args, signal);
    return args[0] === "network" && args[1] === "inspect" ? pools : "";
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
      "-o",
      "com.docker.network.bridge.gateway_mode_ipv4=isolated",
      "-o",
      "com.docker.network.bridge.gateway_mode_ipv6=isolated",
      "--label",
      "sf-sidecar=run-1",
      network,
    ]);
    expect(calls[1]).toEqual(inspect);
    const commands = calls.slice(2);
    expect(commands.map((c) => c[0])).toEqual(["run", "run", "exec", "exec", "inspect"]);
    for (const [i, alias, service] of [
      [0, "db", db],
      [1, "cache", cache],
    ] as const) {
      const args = commands[i] ?? [];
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
    expect(commands[0]).toContain("POSTGRES_DB=example");
    expect(commands[0]).toContain("--expose");
    expect(commands[2]).toEqual(["exec", commands[0]?.[3], "pg_isready", "-q"]);
    await Promise.all([group.destroy(), group.destroy()]);
    expect(calls.slice(-3)).toEqual([
      ["rm", "-f", "-v", commands[0]?.[3]],
      ["rm", "-f", "-v", commands[1]?.[3]],
      ["network", "rm", network],
    ]);
  });
  it("removes the bridge before starting containers if Docker silently ignored isolation", async () => {
    for (const pools of [
      '[{"Subnet":"172.20.0.0/16","Gateway":"172.20.0.1"}]',
      '[{"Subnet":"172.20.0.0/16"},{"Subnet":"fd00::/64","Gateway":"fd00::1"}]',
    ]) {
      const { calls, options } = harness(undefined, pools);
      await expect(startSidecarServices(network, { db }, options)).rejects.toThrow(SandboxError);
      expect(calls.slice(1)).toEqual([inspect, ["network", "rm", network]]);
    }
  });
  it("fails closed when bridge inspection fails or returns malformed pools", async () => {
    for (const pools of [
      undefined,
      "",
      "invalid",
      "null",
      "{}",
      "[]",
      "[null]",
      "[{}]",
      '[{"Subnet":"bad"}]',
      '[{"Subnet":"172.20.0.0/16","Gateway":false}]',
    ]) {
      const { calls, options } = harness(async (args) => {
        if (args[1] === "inspect" && pools === undefined) throw Error("inspect failed");
      }, pools);
      await expect(startSidecarServices(network, { db }, options)).rejects.toThrow(SandboxError);
      expect(calls.slice(1)).toEqual([inspect, ["network", "rm", network]]);
    }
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
  it("never falls back to a host gateway or removes a network it did not create", async () => {
    const { calls, options } = harness(async () => {
      throw Error("unsupported gateway mode");
    });
    await expect(startSidecarServices(network, { db }, options)).rejects.toThrow(
      "unsupported gateway mode",
    );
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

it.skipIf(process.env.SANDBOX_REFERENCE_TESTS !== "1")(
  "starts a reachable database on a real internal Docker bridge without a host gateway",
  async () => {
    const name = `sf-p2-04-${randomUUID()}`;
    const image = "postgres:18-alpine";
    const group = await startSidecarServices(
      name,
      {
        db: {
          image,
          env: { POSTGRES_HOST_AUTH_METHOD: "trust" },
          healthcheck: { cmd: ["pg_isready", "-h", "db", "-U", "postgres"], retries: 30 },
        },
      },
      { runId: name },
    );
    try {
      const { stdout } = await promisify(execFile)("docker", ["network", "inspect", name]);
      const [bridge] = JSON.parse(stdout);
      expect(bridge.Internal).toBe(true);
      expect(bridge.IPAM.Config.length).toBeGreaterThan(0);
      for (const pool of bridge.IPAM.Config) expect(pool.Gateway).toBeFalsy();
      expect(Object.keys(bridge.Containers)).toHaveLength(1);
    } finally {
      await group.destroy();
    }
  },
  120000,
);

// Exercise the real provider lifecycle in a child process. The Docker executable
// records argv instead of contacting a daemon (transport captures PATH on import).
it.skipIf(process.platform === "win32")(
  "starts the workload only after readiness and cleans up canceled provisioning",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-p2-04-"));
    try {
      const log = join(dir, "calls");
      await writeFile(
        join(dir, "docker"),
        `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
if [ "$1 $2" = "network inspect" ]; then echo '[{"Subnet":"172.20.0.0/16"}]'; fi
if [ "$3" = "never-ready" ]; then touch '${dir}/probing'; exit 1; fi
`,
        { mode: 0o755 },
      );
      const entry = join(dir, "provider.ts");
      await writeFile(
        entry,
        `import {createDockerProvider} from ${JSON.stringify(resolve(import.meta.dirname, "../src/docker.ts"))};
import {existsSync} from "node:fs";
import assert from "node:assert/strict";
const provider = createDockerProvider({image:"runner:1",containerNamePrefix:"sf-p2-04-test"});
const box = await provider.create({ttlMs:30000, labels:{"io.agentrail.run":"run-1"}, services:${JSON.stringify({ db })}});
await box.destroy();
const controller = new AbortController();
const poll = setInterval(() => {
  if (existsSync(${JSON.stringify(join(dir, "probing"))})) controller.abort(Error("canceled probe"));
}, 10);
try {
  const service = {image:"postgres:18-alpine", healthcheck:{cmd:["never-ready"], interval:"1m", retries:3}};
  await assert.rejects(provider.create({ttlMs:30000, services:{db:service}}, controller.signal), /canceled probe/);
} finally {
  clearInterval(poll);
}
`,
      );
      await promisify(execFile)(process.execPath, [entry], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
        timeout: 20000,
      });
      const logLines = (await readFile(log, "utf8")).trim().split("\n");
      const end = logLines.findIndex((c) => c.startsWith("network rm ")) + 1;
      const calls = logLines.slice(0, end);
      const canceled = logLines.slice(end);
      expect(canceled.filter((c) => c.startsWith("run "))).toHaveLength(1);
      expect(canceled).toContain(`network rm ${canceled[0]?.split(" ").at(-1)}`);
      expect(canceled.filter((c) => c.startsWith("rm -f -v "))).toHaveLength(1);
      expect(calls.find((c) => c.startsWith("network ls "))).toContain(
        '--format {{.ID}} {{.Label "io.agentrail.owner"}}',
      );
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
