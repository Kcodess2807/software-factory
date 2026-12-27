import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { SandboxError } from "@agentrail/sandbox";
import { createDockerProvider, dockerCapabilities } from "@agentrail/sandbox/docker";
import { sandboxConformance } from "@agentrail/sandbox/testkit";
import { afterEach, describe, expect, it } from "vitest";

import {
  buildImages,
  gatewayImage,
  modelFixture,
  runnerImage,
  sendPlaceholder,
  testToken,
} from "./gateway-fixtures.ts";

import { previewBytes } from "./preview-fixture.ts";

let model: Awaited<ReturnType<typeof modelFixture>> | undefined;
afterEach(async () => {
  if (model) await model.close();
  model = undefined;
});

async function drain(stream: AsyncIterable<Uint8Array>) {
  for await (const _chunk of stream) {
    // The probe reports via its exit status.
  }
}

sandboxConformance(
  { describe, it },
  "Docker",
  async () => {
    await buildImages();
    return createDockerProvider({
      image: runnerImage,
      gatewayImage,
      previewGatewayImage: runnerImage,
      containerNamePrefix: "sf-p2-10-conformance",
      resolveSecret: async ({ name, host }) =>
        name === "model" && host === model?.host ? testToken : undefined,
    });
  },
  {
    ...(process.env.SANDBOX_REFERENCE_TESTS === "1" ? {} : { skip: "run fixtures/check.sh" }),
    caseTimeoutMs: 480_000,
    capabilities: { ...dockerCapabilities, secretInjection: true },
    capabilityChecks: {
      exposedPorts: {
        spec: { ports: [38101], network: { mode: "deny-all" } },
        async verify(box) {
          await previewBytes(box, 38101);
        },
      },
      secretInjection: {
        async spec() {
          model = await modelFixture();
          return {
            network: { mode: "allowlist", allow: [model.host] },
            secretBindings: [{ name: "model", host: model.host }],
          };
        },
        async verify(box) {
          assert(model);
          await sendPlaceholder(box, model.host);
          assert(
            model.received.length === 2 &&
              model.received[0]?.key === testToken &&
              model.received[1]?.bearer === `Bearer ${testToken}`,
          );
        },
      },
      egressControl: {
        spec: { network: { mode: "deny-all" } },
        async verify(box) {
          const proc = await box.exec([
            "python3",
            "-c",
            `
import errno, socket

with socket.socket() as client:
    client.settimeout(2)
    try:
        client.connect(("192.0.2.1", 57123))
    except OSError as error:
        assert error.errno == errno.ENETUNREACH
    else:
        raise AssertionError("Deny-all sandbox has an outbound route")
`,
          ]);
          const [exit] = await Promise.all([proc.exit, drain(proc.stdout), drain(proc.stderr)]);
          assert.deepEqual(exit, { code: 0, reason: "exit" });
        },
      },
    },
  },
);

(process.env.SANDBOX_REFERENCE_TESTS === "1" ? it : it.skip)(
  "Docker refuses a required disk quota it cannot enforce",
  async () => {
    const provider = createDockerProvider({
      image: "python:3.12-alpine",
      containerNamePrefix: "sf-p2-10-quota",
    });
    const box = await provider
      .create({ ttlMs: 60_000, resources: { diskGiB: 0.0625 } })
      .catch((error: SandboxError) => assert.equal(error.code, "unsupported"));
    if (!box) return;
    try {
      const proc = await box.exec(["sh", "-c", "head -c 134217728 /dev/zero > /fill"]);
      const [exit] = await Promise.all([proc.exit, drain(proc.stdout), drain(proc.stderr)]);
      assert.notEqual(exit.code, 0, "wrote 128 MiB past a 64 MiB quota");
    } finally {
      await box.destroy();
    }
  },
  60_000,
);

/** Creates sandboxes in one provider against a fake `docker`, and reports what it did. */
async function withFakeDocker(input: { driverStatus: string; specs: object[] }) {
  const dir = await mkdtemp(join(tmpdir(), "sf-fake-docker-"));
  try {
    const runs = join(dir, "runs.txt");
    await writeFile(
      join(dir, "docker"),
      `#!/bin/sh
case "$*" in
  "info --format {{json .DriverStatus}}") printf '%s' '${input.driverStatus}' ;;
  "run --storage-opt"*) echo quota >> '${runs}'; echo '--storage-opt is supported only for overlay over xfs' >&2; exit 125 ;;
  run*) echo plain >> '${runs}' ;;
esac
`,
      { mode: 0o755 },
    );
    const probe = join(dir, "probe.ts");
    await writeFile(
      probe,
      `import { createDockerProvider } from ${JSON.stringify(resolve(import.meta.dirname, "../src/docker.ts"))};
const warnings: string[] = [];
const results: string[] = [];
const provider = createDockerProvider({ image: "fake", onWarning: (message) => warnings.push(message) });
for (const resources of ${JSON.stringify(input.specs)}) {
  try {
    const box = await provider.create({ ttlMs: 60_000, resources });
    results.push("created");
    await box.destroy();
  } catch (error) {
    results.push((error as { code: string }).code);
  }
}
console.log(JSON.stringify({ warnings, results }));
`,
    );
    // A subprocess, because transport.ts reads PATH when it loads.
    const { stdout } = await promisify(execFile)(process.execPath, [probe], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
      timeout: 20_000,
    });
    const started = await readFile(runs, "utf8").catch(() => "");
    return { ...JSON.parse(stdout), started: started.trim().split("\n").filter(Boolean) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === "win32")("Docker default disk quota", () => {
  const WARNING =
    "Docker can't enforce the default 10 GiB disk limit on this host, so sandboxes run without one";
  const overlay = '[["Backing Filesystem","extfs"]]';
  const containerd = '[["driver-type","io.containerd.snapshotter.v1"]]';

  it("warns once and still creates sandboxes when the storage driver refuses it", async () => {
    const out = await withFakeDocker({
      driverStatus: overlay,
      specs: [{ defaultDiskGiB: 10 }, { defaultDiskGiB: 10 }],
    });
    expect(out).toEqual({
      warnings: [WARNING],
      results: ["created", "created"],
      started: ["quota", "plain", "plain"],
    });
  }, 30_000);

  it("warns when the containerd image store would ignore it", async () => {
    const out = await withFakeDocker({
      driverStatus: containerd,
      specs: [{ defaultDiskGiB: 10 }],
    });
    expect(out).toEqual({ warnings: [WARNING], results: ["created"], started: ["plain"] });
  }, 30_000);

  it("still refuses an explicit limit, and warns when a default is dropped after it", async () => {
    const out = await withFakeDocker({
      driverStatus: overlay,
      specs: [{ diskGiB: 10 }, { defaultDiskGiB: 10 }],
    });
    expect(out).toEqual({
      warnings: [WARNING],
      results: ["unsupported", "created"],
      started: ["quota", "plain"],
    });
  }, 30_000);

  it("doesn't warn for an explicit limit, or when no limit is set", async () => {
    const out = await withFakeDocker({
      driverStatus: containerd,
      specs: [{ diskGiB: 10 }, { cpus: 1 }],
    });
    expect(out).toEqual({
      warnings: [],
      results: ["unsupported", "created"],
      started: ["plain"],
    });
  }, 30_000);
});
