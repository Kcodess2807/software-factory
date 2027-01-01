import { execFile } from "node:child_process";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, readlinkSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { isGitSha } from "@agentrail/contracts";
import { SandboxError } from "./index.ts";
import { capture } from "./transport.ts";

export type PreviewBinding = { runId: string; headSha: string; port: number };
type PreviewKey = PreviewBinding & { secret: string | Uint8Array };

function validBinding(key: PreviewKey) {
  return (
    typeof key.runId === "string" &&
    key.runId.trim() !== "" &&
    isGitSha(key.headSha) &&
    Number.isInteger(key.port) &&
    key.port >= 1024 &&
    key.port <= 65535 &&
    (typeof key.secret === "string" || key.secret instanceof Uint8Array) &&
    key.secret.length > 0
  );
}

// Only the expiry travels in clear text. Length-delimited JSON fields prevent ambiguous
// bindings, and the version separates these MACs from other uses of the coordinator key.
function signature(key: PreviewKey, expiresAt: number) {
  return createHmac("sha256", key.secret)
    .update(JSON.stringify(["preview-v1", key.runId, key.headSha, key.port, expiresAt]))
    .digest("base64url");
}

export function mintPreviewGrant(key: PreviewKey & { ttlMs: number }): string {
  const expiresAt = Date.now() + key.ttlMs;
  if (
    !validBinding(key) ||
    !Number.isSafeInteger(key.ttlMs) ||
    key.ttlMs <= 0 ||
    !Number.isSafeInteger(expiresAt)
  )
    throw new SandboxError("invalid", "Invalid preview grant binding or lifetime");
  return `${expiresAt}.${signature(key, expiresAt)}`;
}

export function verifyPreviewGrant(
  token: string,
  expected: PreviewKey & { now?: number },
): boolean {
  if (typeof token !== "string") return false;
  const match = /^([1-9][0-9]{0,15})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match?.[2] || !validBinding(expected)) return false;
  const expiresAt = Number(match[1]);
  return (
    Number.isSafeInteger(expiresAt) &&
    expiresAt > (expected.now ?? Date.now()) &&
    timingSafeEqual(Buffer.from(match[2]), Buffer.from(signature(expected, expiresAt)))
  );
}

// The Docker relay is a private byte transport (pinned socket or published loopback).
// Terminate HTTP auth here, outside the workload, before opening that transport.
export function createPreviewIngress(options: PreviewKey & { ttlMs: number; upstream: URL }) {
  const { upstream, runId, headSha, port, secret } = options;
  const binding = { runId, headSha, port, secret };
  const token = mintPreviewGrant(options);
  const expiresAt = Number(token.split(".")[0]);
  const destination =
    upstream.protocol === "unix:" && upstream.pathname.startsWith("/")
      ? { socketPath: upstream.pathname }
      : upstream.protocol === "http:" && upstream.hostname === "127.0.0.1" && upstream.port
        ? { hostname: upstream.hostname, port: Number(upstream.port) }
        : undefined;
  if (!destination) throw new SandboxError("invalid", "Expected a private sandbox relay");
  const server = createServer((req, res) => {
    const auth = req.headers.authorization;
    const bearer = /^Bearer ([^ ]+)$/i.exec(auth ?? "")?.[1];
    if (!bearer || Date.now() >= expiresAt || !verifyPreviewGrant(bearer, binding)) {
      if (!auth) res.setHeader("WWW-Authenticate", "Bearer");
      res.writeHead(auth ? 403 : 401).end();
      return;
    }
    if (!req.url?.startsWith("/")) {
      res.writeHead(400).end();
      return;
    }
    const headers = { ...req.headers };
    delete headers.authorization;
    delete headers["proxy-authorization"];
    delete headers.connection;
    delete headers.upgrade;
    const app = request({ ...destination, method: req.method, path: req.url, headers }, (reply) => {
      res.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.on("error", () => res.destroy());
      reply.pipe(res);
    });
    app.on("error", () => {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
    req.on("error", () => app.destroy());
    res.on("close", () => app.destroy());
    req.pipe(app);
  });
  return { server, token, runId, headSha, port };
}

export const previewMount = "/preview";
export const defaultPreviewGatewayImage =
  "node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5";

export const previewOwnerFile = "owner-start";
const previewGatewayUid = 65532;
const exec = promisify(execFile);

// A PID is meaningful only within its boot and PID namespace. Put that
// identity in the directory name so older sweepers also leave it alone.
export const previewNamespace = (() => {
  if (process.platform !== "linux") return undefined;
  try {
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return createHash("sha256")
      .update(boot + ":" + readlinkSync("/proc/self/ns/pid"))
      .digest("hex")
      .slice(0, 16);
  } catch {
    // Without procfs only this process can safely recognize its allocations.
    return randomUUID().replaceAll("-", "").slice(0, 16);
  }
})();

export function previewOwnerPid(
  name: string,
  namespace = previewNamespace,
  { allowLegacy = namespace === undefined } = {},
): number | undefined {
  const match = /^sf-pv-([1-9]\d{0,9})-(?:(?:v2|v3-([a-f0-9]{16}))-)?[a-zA-Z0-9]{6}$/.exec(name);
  if (!match) return undefined;
  const tag = match[2];
  if (tag === undefined ? !allowLegacy : tag !== namespace) return undefined;
  const pid = Number(match[1]);
  return pid <= 2147483647 ? pid : undefined;
}

export async function previewProcessStart(pid: number): Promise<string | undefined> {
  try {
    if (process.platform === "linux") {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      // The name is parenthesized and can contain spaces and parentheses. Field 22
      // is the start time in boot-relative ticks. Include the boot ID for persistent /tmp.
      const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      const boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
      return start ? `${boot}:${start}` : undefined;
    }
    const { stdout } = await exec("ps", ["-o", "lstart=", "-p", String(pid)], {
      env: { LC_ALL: "C", TZ: "UTC" },
      timeout: 5_000,
    });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function makePreviewDirectory(): Promise<string> {
  const owner = previewNamespace ? `v3-${previewNamespace}` : "v2";
  const path = await mkdtemp(`/tmp/sf-pv-${process.pid}-${owner}-`);
  try {
    const start = await previewProcessStart(process.pid);
    if (start) await writeFile(join(path, previewOwnerFile), start, { mode: 0o600 });
    return path;
  } catch (error) {
    await rm(path, { recursive: true, force: true });
    throw error;
  }
}

// The Desktop gateway sees the preview volume, with no host or egress-gateway sockets.
const desktopRelay = `
const { createServer, createConnection } = require("node:net");
const [ttl, ...ports] = process.argv.slice(1);
for (const port of ports) {
  createServer(client => {
    const app = createConnection("/preview/" + port + ".sock");
    client.on("error", () => app.destroy());
    app.on("error", () => client.destroy());
    client.pipe(app).pipe(client);
  }).listen(Number(port), "0.0.0.0");
}
setTimeout(() => process.exit(0), Number(ttl) * 1000);
`;

export type DockerPreview = {
  mount: string;
  expose(port: number): Promise<URL>;
  close(): Promise<void>;
};

export async function prepareDockerPreview(options: {
  name: string;
  ports: readonly number[];
  desktop: boolean;
  seconds: number;
  labels: Record<string, string>;
  gatewayImage?: string;
  remove(name: string, filter: string): Promise<void>;
  removeVolume(name: string): Promise<void>;
}): Promise<DockerPreview> {
  const { name, ports } = options;
  if (!options.desktop) {
    const base = await makePreviewDirectory();
    const writable = join(base, "relay");
    const close = () => rm(base, { recursive: true, force: true });
    try {
      await mkdir(writable);
      await chmod(writable, 0o1777);
      const pinnedPorts = new Map<number, Promise<URL>>();
      return {
        mount: `type=bind,src=${writable},dst=${previewMount}`,
        expose(port) {
          let target = pinnedPorts.get(port);
          if (!target) {
            target = (async () => {
              const pinned = join(base, `${port}.sock`);
              // The worker owns the sticky directory and can move another UID's socket.
              // Validate in the private parent, where the workload cannot swap the inode.
              await rename(join(writable, `${port}.sock`), pinned);
              if (!(await lstat(pinned)).isSocket()) {
                throw new SandboxError("unavailable", "Preview relay did not create a socket");
              }
              return new URL(`unix:${pinned}`);
            })().catch((error) => {
              pinnedPorts.delete(port);
              throw error;
            });
            pinnedPorts.set(port, target);
          }
          return target;
        },
        close,
      };
    } catch (error) {
      await close();
      throw error;
    }
  }

  const docker = (args: readonly string[]) => capture({ command: "docker", args });
  const labels = Object.entries(options.labels).flatMap(([key, value]) => [
    "--label",
    `${key}=${value}`,
  ]);
  const mount = `type=volume,src=${name},dst=${previewMount},volume-nocopy`;
  const close = async () => {
    await options.remove(name, `name=^/${name}$`);
    await options.removeVolume(name);
  };
  const image = options.gatewayImage ?? defaultPreviewGatewayImage;
  if (!image || image.startsWith("-"))
    throw new SandboxError("invalid", "Invalid preview gateway image");
  try {
    // Created sticky and world-writable, so the gateway needs no root to prepare it.
    await docker([
      "volume",
      "create",
      ...labels,
      ...["--opt", "type=tmpfs", "--opt", "device=tmpfs"],
      ...["--opt", `o=uid=${previewGatewayUid},gid=${previewGatewayUid},mode=1777,size=1m`],
      name,
    ]);
    await docker([
      "run",
      "--detach",
      "--pull",
      "never",
      "--rm",
      "--init",
      "--name",
      name,
      ...labels,
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--user",
      `${previewGatewayUid}:${previewGatewayUid}`,
      "--read-only",
      "--mount",
      mount,
      ...ports.flatMap((port) => ["--publish", `127.0.0.1::${port}`]),
      "--entrypoint",
      "node",
      image,
      "-e",
      desktopRelay,
      String(options.seconds),
      ...ports.map(String),
    ]);
    // Check the volume is writable by the workload before starting the workload relay.
    await docker([
      "exec",
      name,
      "node",
      "-e",
      `
const { statSync } = require("node:fs");
const deadline = Date.now() + 10000;
const timer = setInterval(() => {
  if ((statSync("/preview").mode & 0o7777) === 0o1777) clearInterval(timer);
  else if (Date.now() >= deadline) process.exit(1);
}, 25);`,
    ]);
    return {
      mount,
      async expose(port) {
        const address = (await docker(["port", name, `${port}/tcp`])).toString().trim();
        if (!/^127\.0\.0\.1:[1-9]\d{0,4}$/.test(address))
          throw new SandboxError("unavailable", "Preview gateway did not publish on loopback");
        return new URL(`http://${address}`);
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
