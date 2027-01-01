import type { RunnerSpec } from "@agentrail/contracts";
export type Labels = Readonly<Record<string, string>>;

export type SandboxCapabilities = Readonly<{
  pauseResume: boolean;
  fork: boolean;
  snapshots: boolean;
  exposedPorts: boolean;
  egressControl: boolean;
  secretInjection: boolean;
  gpu: boolean;
  persistentVolumes: boolean;
  warmPool: boolean;
  costReport: boolean;
}>;

export type Capability = keyof SandboxCapabilities;

export const noCapabilities: SandboxCapabilities = Object.freeze({
  pauseResume: false,
  fork: false,
  snapshots: false,
  exposedPorts: false,
  egressControl: false,
  secretInjection: false,
  gpu: false,
  persistentVolumes: false,
  warmPool: false,
  costReport: false,
});

export type EgressPolicy =
  | { mode: "allow-all" | "deny-all" }
  | { mode: "allowlist"; allow: readonly string[] };

export type SnapshotRef = { id: string };

export type SandboxSpec = {
  /** Resolved by the worker from devcontainer.json and its runner overlay. */
  image?: string;
  devcontainer?: string;
  snapshot?: SnapshotRef;
  /** Docker only. Each sandbox owns a private internal network and its services. */
  services?: RunnerSpec["services"];
  resources?: {
    cpus?: number;
    pids?: number;
    memoryMiB?: number;
    /** Required quota. Fail provisioning if the driver cannot enforce it. */
    diskGiB?: number;
    /** Used when diskGiB is absent and the storage driver supports a writable-layer quota. */
    defaultDiskGiB?: number;
    gpu?: { type: string; count: number };
  };
  volumes?: readonly { id: string; mountPath: string }[];
  /** Outside-the-box credential bindings, supplied by reference. */
  secretBindings?: readonly { name: string; host: string }[];
  /** Non-secret environment only. */
  env?: Readonly<Record<string, string>>;
  labels?: Labels;
  /** Time remaining after create returns. Expiration destroys the sandbox. */
  ttlMs: number;
  /** Omit to create a sandbox with no network access. */
  network?: EgressPolicy;
  ports?: readonly number[];
};

export type ExecOptions = {
  /** Directory relative to the workspace root. Defaults to ".". */
  cwd?: string;
  /** Overrides the non-secret environment set at creation. */
  env?: Readonly<Record<string, string>>;
  /** Supply the entire child environment instead of inheriting or merging defaults. */
  envMode?: "merge" | "replace";
  /** UTF-8 text or raw bytes. The child's stdin is closed after the input. */
  stdin?: string | Uint8Array;
  /** Keep stdin open for protocol clients that exchange messages with the process. */
  interactiveStdin?: boolean;
  timeoutMs?: number;
};

export type SandboxSignal = "SIGINT" | "SIGTERM" | "SIGKILL";

export type ProcessExit =
  | { reason: "exit"; code: number }
  | { reason: "killed" | "timeout" | "error"; code: null };

export type SandboxProcess = {
  /** Drain both streams concurrently. Chunks are arbitrary byte boundaries. */
  stdout: AsyncIterable<Uint8Array>;
  stderr: AsyncIterable<Uint8Array>;
  /** Settles when the command exits, independently of fully consuming its output. */
  exit: Promise<ProcessExit>;
  /**
   * Sends a signal at the execution site and waits for exit. Defaults to SIGTERM.
   * A caller can request a stronger signal while an earlier call is still waiting.
   */
  writeStdin?(bytes: Uint8Array): Promise<void>;
  kill(signal?: SandboxSignal): Promise<void>;
};

export type SandboxFiles = {
  /** Workspace-relative. With maxBytes, return at most that many leading bytes. */
  read(path: string, maxBytes?: number): Promise<Uint8Array>;
  /** Creates parent directories as needed and replaces the file. */
  write(path: string, data: Uint8Array): Promise<void>;
  /** Direct child names in lexical order. */
  list(path?: string, maxBytes?: number): Promise<string[]>;
  /** Extracts a tar stream into a directory, rejecting entries that escape it. */
  putTar(path: string, chunks: AsyncIterable<Uint8Array>): Promise<void>;
  /** Streams a tar whose entries are relative to the specified directory. */
  getTar(path: string): AsyncIterable<Uint8Array>;
};

export type SandboxRef = {
  id: string;
  labels: Labels;
  state: "running" | "stopped";
  isolation: "direct" | "container" | "vm-per-run" | "microvm";
};

export type UsageReport = { wallTimeMs: number; costUsd?: number };

export interface Sandbox {
  readonly id: string;
  exec(argv: readonly string[], options?: ExecOptions): Promise<SandboxProcess>;
  readonly files: SandboxFiles;
  /** Returns an access URL for a port requested at create time. */
  expose(port: number): Promise<URL>;
  stop(): Promise<void>;
  // biome-ignore lint/suspicious/noConfusingVoidType: adapters may implement Promise<void>.
  destroy(): Promise<UsageReport | void>;
  pause?(): Promise<void>;
  resume?(): Promise<void>;
  fork?(count: number): Promise<Sandbox[]>;
  snapshot?(): Promise<SnapshotRef>;
}

export interface SandboxProvider {
  readonly id: string;
  capabilities(): SandboxCapabilities;
  create(spec: SandboxSpec, signal?: AbortSignal): Promise<Sandbox>;
  list(labels?: Labels): Promise<SandboxRef[]>;
}

export class SandboxError extends Error {
  readonly code: "invalid" | "unsupported" | "unavailable" | "closed" | "limit" | "timeout";

  constructor(code: SandboxError["code"], message: string) {
    super(message);
    this.name = "SandboxError";
    this.code = code;
  }
}

export {
  type SidecarExec,
  type SidecarGroup,
  type SidecarOptions,
  startSidecarServices,
} from "./services.ts";
export {
  type CacheExecFn,
  dirSizeBytes,
  isWorktreeDirty,
  materializeSharedCaches,
  normalizeCacheRelPath,
  type ParsedWorktree,
  parseWorktreePorcelain,
  pruneStaleWorktrees,
  type SharedCacheEntryResult,
  scanWorktreesAndDisk,
} from "./shared-caches.ts";
