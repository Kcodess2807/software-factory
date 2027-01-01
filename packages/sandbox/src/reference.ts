import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import {
  type ExecOptions,
  type Labels,
  type Sandbox,
  type SandboxCapabilities,
  SandboxError,
  type SandboxProcess,
  type SandboxProvider,
  type SandboxRef,
  type SandboxSpec,
  type SnapshotRef,
} from "./index.ts";
import { capture, exchange, type Invocation, supervised, type Transport } from "./transport.ts";
import { fileTool, supervisor } from "./workspace-tools.ts";

type Backend = {
  id?: string;
  validateEnv?(env: Readonly<Record<string, string>>): void;
  root: string;
  invoke: Transport;
  expose?(port: number): Promise<URL>;
  stop?(): Promise<void>;
  snapshotStops?: boolean;
  snapshot?(): Promise<SnapshotRef>;
  destroy(): Promise<void>;
};

type ReferenceOptions = {
  id: string;
  isolation: SandboxRef["isolation"];
  capabilities: SandboxCapabilities;
  provision(id: string, spec: SandboxSpec, signal?: AbortSignal): Promise<Backend>;
};

export function unsupported(setting: string): never {
  throw new SandboxError("unsupported", `Sandbox provider does not support ${setting}`);
}

export function positiveNumber(value: number, label: string, integer = true): void {
  if (!Number.isFinite(value) || value <= 0 || (integer && !Number.isSafeInteger(value))) {
    throw new SandboxError("invalid", `${label} must be positive`);
  }
}

function duration(value: number, label: string) {
  positiveNumber(value, label);
  if (value > 2_147_483_647) throw new SandboxError("invalid", `${label} exceeds timer range`);
}

export function workspacePath(path: string): string {
  if (!path || path.includes("\0") || path.startsWith("/") || path.split("/").includes("..")) {
    throw new SandboxError("invalid", "Expected a workspace-relative path");
  }
  return posix.normalize(path);
}

function validateEnv(env: Readonly<Record<string, string>>) {
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || value.includes("\0")) {
      throw new SandboxError("invalid", "Invalid sandbox environment entry");
    }
  }
}

function validate(spec: SandboxSpec, caps: SandboxCapabilities) {
  duration(spec.ttlMs, "ttlMs");
  validateEnv(spec.env ?? {});
  if (spec.snapshot && !caps.snapshots) unsupported("snapshots");
  if (spec.ports?.length && !caps.exposedPorts) unsupported("exposed ports");
  if (spec.ports?.some((port) => !Number.isInteger(port) || port < 1024 || port > 65535))
    throw new SandboxError("invalid", "Preview ports must be integers from 1024 to 65535");
  if (spec.ports && new Set(spec.ports).size !== spec.ports.length)
    throw new SandboxError("invalid", "Preview ports must be unique");
  if (spec.resources?.gpu && !caps.gpu) unsupported("GPU");
  if (spec.volumes?.length && !caps.persistentVolumes) unsupported("persistent volumes");
  if (spec.secretBindings?.length && !caps.secretInjection) unsupported("secret injection");
  if (spec.network && spec.network.mode !== "allow-all" && !caps.egressControl) {
    unsupported("egress control");
  }
}

export function rejectHostResources(spec: SandboxSpec) {
  if (spec.image !== undefined || spec.devcontainer !== undefined) unsupported("custom images");
  if (Object.keys(spec.resources ?? {}).length) unsupported("resource limits");
}

async function* bytes(data: Uint8Array): AsyncGenerator<Uint8Array> {
  yield data;
}

async function* framed(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  for await (const chunk of chunks) {
    for (let offset = 0; offset < chunk.length; offset += 65536) {
      const slice = chunk.subarray(offset, offset + 65536);
      const header = Buffer.allocUnsafe(4);
      header.writeUInt32BE(slice.length, 0);
      yield header;
      yield slice;
    }
  }
  yield Buffer.alloc(4);
}

function manage(ref: SandboxRef, spec: SandboxSpec, backend: Backend, remove: () => void): Sandbox {
  const live = new Set<SandboxProcess>();
  let stopping: Promise<void> | undefined;
  let destroying: Promise<void> | undefined;
  let destroyed = false;

  function assertRunning() {
    if (stopping || destroying || ref.state !== "running") {
      throw new SandboxError("closed", "Sandbox has stopped");
    }
  }

  async function exec(argv: readonly string[], options: ExecOptions = {}): Promise<SandboxProcess> {
    assertRunning();
    if (!argv[0] || argv.some((arg) => arg.includes("\0"))) {
      throw new SandboxError("invalid", "Expected a non-empty argv without NUL bytes");
    }
    if (options.timeoutMs !== undefined) duration(options.timeoutMs, "timeoutMs");
    validateEnv(options.env ?? {});
    backend.validateEnv?.(options.env ?? {});
    const stdin = options.stdin === undefined ? Buffer.alloc(0) : Buffer.from(options.stdin);
    if (options.interactiveStdin && options.stdin !== undefined)
      throw new SandboxError("invalid", "Interactive stdin cannot include initial input");
    const replaceEnv = options.envMode === "replace";
    const invocation = backend.invoke([
      "python3",
      "-c",
      supervisor,
      backend.root,
      workspacePath(options.cwd ?? "."),
      JSON.stringify(replaceEnv ? (options.env ?? {}) : { ...spec.env, ...options.env }),
      replaceEnv ? "replace" : "merge",
      options.timeoutMs === undefined ? "" : String(options.timeoutMs / 1000),
      options.interactiveStdin ? "-1" : String(stdin.length),
      ...argv,
    ]);
    const process = supervised(invocation, stdin, options.timeoutMs, options.interactiveStdin);
    live.add(process);
    void process.exit.then(() => live.delete(process));
    return process;
  }

  function fileInvocation(op: string, path: string, stdin: boolean, ...args: string[]): Invocation {
    assertRunning();
    return backend.invoke(
      ["python3", "-c", fileTool, backend.root, op, workspacePath(path), ...args],
      { stdin },
    );
  }

  async function stop() {
    if (destroyed || ref.state === "stopped") return;
    stopping ??= (async () => {
      const results = await Promise.allSettled(Array.from(live, (proc) => proc.kill("SIGKILL")));
      if (backend.stop) {
        await backend.stop();
      } else if (results.some((result) => result.status === "rejected")) {
        throw new SandboxError("unavailable", "Could not stop all sandbox commands");
      }
      ref.state = "stopped";
    })().finally(() => {
      stopping = undefined;
    });
    await stopping;
  }

  const ttl = setTimeout(() => {
    // Keep the handle listed on failure so the worker can retry cleanup.
    void destroy().catch(() => {});
  }, spec.ttlMs);
  ttl.unref();

  async function destroy() {
    if (destroyed) return;
    destroying ??= (async () => {
      const [stopped] = await Promise.allSettled([stop()]);
      await backend.destroy();
      clearTimeout(ttl);
      destroyed = true;
      ref.state = "stopped";
      remove();
      if (stopped.status === "rejected" && !backend.stop) throw stopped.reason;
    })().finally(() => {
      destroying = undefined;
    });
    await destroying;
  }

  const snapshot = backend.snapshot;
  return {
    id: ref.id,
    ...(snapshot
      ? {
          snapshot: async () => {
            assertRunning();
            const result = await snapshot();
            if (backend.snapshotStops) ref.state = "stopped";
            return result;
          },
        }
      : {}),
    exec,
    async expose(port) {
      assertRunning();
      if (!backend.expose) return unsupported("exposed ports");
      if (!spec.ports?.includes(port))
        throw new SandboxError("invalid", "Preview port was not declared");
      return backend.expose(port);
    },
    files: {
      async read(path, maxBytes) {
        if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0))
          throw new SandboxError("invalid", "maxBytes must be a nonnegative integer");
        const args = maxBytes === undefined ? [] : [String(maxBytes)];
        return capture(fileInvocation("read", path, false, ...args), undefined, maxBytes);
      },
      async write(path, data) {
        if (data.length === 0) {
          await capture(fileInvocation("write", path, false, "0"));
          return;
        }
        await capture(fileInvocation("write", path, true, String(data.length)), bytes(data));
      },
      async list(path = ".", maxBytes) {
        if (maxBytes !== undefined) positiveNumber(maxBytes, "maxBytes");
        const result = await capture(
          fileInvocation("list", path, false),
          undefined,
          maxBytes === undefined ? undefined : maxBytes + 1,
        );
        if (maxBytes !== undefined && result.length > maxBytes)
          throw new SandboxError("limit", "Directory listing exceeds byte limit");
        const names = JSON.parse(result.toString()) as string[];
        return names.sort();
      },
      async putTar(path, chunks) {
        await capture(fileInvocation("put-tar", path, true), framed(chunks));
      },
      async *getTar(path) {
        yield* exchange(fileInvocation("get-tar", path, false));
      },
    },
    stop,
    destroy,
  };
}

export function referenceProvider(options: ReferenceOptions): SandboxProvider {
  const boxes = new Map<string, SandboxRef>();
  return {
    id: options.id,
    capabilities: () => options.capabilities,
    async create(spec, signal) {
      signal?.throwIfAborted();
      spec = structuredClone(spec);
      validate(spec, options.capabilities);
      const id = randomUUID();
      const ref: SandboxRef = {
        id,
        isolation: options.isolation,
        labels: spec.labels ?? {},
        state: "running",
      };
      const backend = await options.provision(id, spec, signal);
      ref.id = backend.id ?? id;
      const sandbox = manage(ref, spec, backend, () => boxes.delete(ref.id));
      boxes.set(ref.id, ref);
      return sandbox;
    },
    async list(labels: Labels = {}) {
      return Array.from(boxes.values())
        .filter((ref) =>
          Object.entries(labels).every(
            ([key, value]) => Object.hasOwn(ref.labels, key) && ref.labels[key] === value,
          ),
        )
        .map((ref) => structuredClone(ref));
    },
  };
}
