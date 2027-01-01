import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { delimiter, resolve } from "node:path";
import { promisify } from "node:util";
import { dockerOwnerLabels } from "@agentrail/sandbox/docker";
import { VerifierError } from "./checkout.ts";

export const GITLEAKS_VERSION = "8.30.1";
export const GITLEAKS_DOCKER_IMAGE =
  "zricethezav/gitleaks@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f";
const executableDigests = new Map([
  ["88f91962aa2f93ac6ab281d553b9e125f5197bbbce38f9f2437f7299c32e5509", "linux-x64"], // release Linux amd64
  ["db4d43dd4ab54f047a2d18d210a8d2294e2e5cc26d1e26a299a9675916f5647d", "linux-arm64"], // OCI Linux arm64
  ["09d435057df51b800201bc3bbe0820554b1cac3cd98162e9e02b20c8b441b5bd", "linux-x64"], // OCI Linux amd64
  ["ba52fb1bfabbcde42f032afad3d6e0b19dff8ed105229a16e7caa338bbc0e84f", "darwin-arm64"], // release macOS arm64
]);

const exec = promisify(execFile);

const installHint = `Use scripts/ci/install-gitleaks.sh (gitleaks ${GITLEAKS_VERSION}, macOS arm64 or Linux x64) and add its directory to PATH, or start Docker. No pinned native macOS x64 or Windows build is configured.`;

async function pinned(path: string, signal: AbortSignal, kind: "local" | "docker") {
  try {
    // Hash exactly the bytes that will be staged, never execute the PATH entry itself.
    const file = await stat(path);
    if (!file.isFile() || file.size > 64 * 1024 * 1024) return;
    const binary = await readFile(path, { signal });
    const target = executableDigests.get(createHash("sha256").update(binary).digest("hex"));
    if (
      kind === "local"
        ? target === `${process.platform}-${process.arch}`
        : target?.startsWith("linux-")
    )
      return binary;
  } catch {
    signal.throwIfAborted();
  }
}

const quote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;

// installScanner writes these bytes into a disposable, scan-only workspace. Its
// caller runs from control/ with a scrubbed PATH, so resolve Docker up front.
// Keep the same relative paths in the report as on the host. The only writable
// output is stdout, redirected to the caller's private report for projection.
async function dockerLauncher(signal: AbortSignal, namePrefix: string) {
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    DOCKER_HOST: process.env.DOCKER_HOST,
    DOCKER_CONTEXT: process.env.DOCKER_CONTEXT,
  };
  let docker: string;
  try {
    const { stdout } = await exec("/bin/sh", ["-c", "command -v docker"], { env, signal });
    docker = resolve(stdout.trim());
    await exec(docker, ["info", "--format", "{{.ServerVersion}}"], { env, signal, timeout: 10000 });
  } catch {
    signal.throwIfAborted();
    throw new VerifierError(`No pinned local gitleaks or available Docker daemon. ${installHint}`);
  }
  const name = `${namePrefix}-gitleaks-${randomUUID()}`;
  const labels = Object.entries(dockerOwnerLabels(namePrefix))
    .map(([key, value]) => `--label ${quote(`${key}=${value}`)}`)
    .join(" ");
  const environment = Object.entries(env)
    .flatMap(([key, value]) => (value === undefined ? [] : [`export ${key}=${quote(value)}`]))
    .join("\n");
  return Buffer.from(`#!/bin/sh
set -eu
${environment}
checkout=\${PWD%/*}
# Translate only the dedicated scanner's paths. Forward all of its rule and redaction flags.
for arg do
  shift
  case "$arg" in
    "$checkout/input") arg=input ;;
    "$PWD/rules.toml") arg=control/rules.toml ;;
    "$PWD/empty") arg=control/empty ;;
    "$PWD/raw.json") arg=- ;;
  esac
  set -- "$@" "$arg"
done
docker=${quote(docker)}
name=${quote(name)}
trap '"$docker" rm --force "$name" >/dev/null 2>&1' INT TERM
"$docker" run --rm --network none --name "$name" ${labels} -v "$checkout:/repo:ro" --workdir /repo ${GITLEAKS_DOCKER_IMAGE} "$@" > raw.json
`);
}

export async function scannerBinary(
  kind: "docker" | "local",
  signal: AbortSignal,
  path?: string,
  namePrefix = "agentrail-verifier",
) {
  signal.throwIfAborted();
  const explicit = path ?? (kind === "local" ? process.env.FACTORY_GITLEAKS_PATH : undefined);
  if (explicit !== undefined) {
    const bytes = await pinned(explicit, signal, kind);
    if (!bytes)
      throw new VerifierError(
        `Explicit gitleaks must match a pinned ${GITLEAKS_VERSION} executable checksum. ${installHint}`,
      );
    return bytes;
  }
  if (kind === "local") {
    for (const dir of (process.env.PATH ?? "").split(delimiter)) {
      if (!dir) continue;
      const bytes = await pinned(resolve(dir, "gitleaks"), signal, kind);
      if (bytes) return bytes;
    }
    return dockerLauncher(signal, namePrefix);
  }
  let binary: Buffer;
  const name = `${namePrefix}-gitleaks-${randomUUID()}`;
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  try {
    const { stdout } = await exec(
      "docker",
      [
        "run",
        "--rm",
        "--network",
        "none",
        "--name",
        name,
        ...Object.entries(dockerOwnerLabels(namePrefix)).flatMap(([key, value]) => [
          "--label",
          `${key}=${value}`,
        ]),
        "--entrypoint",
        "cat",
        GITLEAKS_DOCKER_IMAGE,
        "/usr/bin/gitleaks",
      ],
      { signal, env, encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
    );
    binary = stdout;
  } catch {
    // A cancelled Docker client does not necessarily stop its container.
    await exec("docker", ["rm", "--force", name], { env }).catch(() => {});
    signal.throwIfAborted();
    throw new VerifierError("Could not obtain the pinned gitleaks image");
  }
  if (!executableDigests.has(createHash("sha256").update(binary).digest("hex"))) {
    throw new VerifierError(`gitleaks must match a pinned ${GITLEAKS_VERSION} executable checksum`);
  }
  return binary;
}
