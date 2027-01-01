import { createReadStream } from "node:fs";
import { posix } from "node:path";
import type { Runner } from "@agentrail/contracts";
import {
  digestOfSync,
  type EvidenceLink,
  type EvidenceSink,
  type ExecResult,
  type GateContext,
  type GateOutcome,
  MAX_TIMER_MS,
  type VerifierPass,
  type VerifierProvider,
  type VerifierWorkspace,
} from "@agentrail/gates";
import type { Sandbox, SandboxProvider } from "@agentrail/sandbox";
import { createDockerProvider, type DockerSandboxSpec } from "@agentrail/sandbox/docker";
import { createLocalProvider } from "@agentrail/sandbox/local";
import { type GitAuth, type Revision, stageCheckouts, VerifierError } from "./checkout.ts";
import { scannerBinary } from "./gitleaks.ts";

export const DEFAULT_VERIFIER_IMAGE =
  "python:3.13-slim@sha256:7249d5587b78209a006dc4a3b5340678f84ea729239193aa559962cd8c1fce50";
export const RUNNER_IMAGE_HINT =
  "Configure a runner image with Python 3.12+ and the repository's tools";
const evidenceLimit = 1024 * 1024;
export const REPORT_LIMIT = 4 * 1024 * 1024;

export type VerifierOptions = {
  evidence: EvidenceSink;
  /** Local is direct execution for trusted repos. It has no network or filesystem isolation. */
  isolation?: "docker" | "local";
  resolveRunner?: (name?: string) => VerifierRunnerSpec | Promise<VerifierRunnerSpec>;
  gitAuth?: GitAuth;
  /** Optional adapter, e.g. a Docker-compatible adapter that enforces runner allowlists. */
  sandboxProvider?: SandboxProvider;
  outputLimitBytes?: number;
  /** Optional host file containing an executable that matches a pinned checksum. Required for local scanning. */
  gitleaksPath?: string;
  /**
   * Prefix for the containers and temporary directories the verifier creates. Default
   * "agentrail-verifier". Tests pass their task prefix (AGENTS.md: `sf-p<phase>-<task>-*`).
   */
  namePrefix?: string;
};

type VerifierRunnerSpec = Runner["spec"] & {
  resources?: NonNullable<Runner["spec"]["resources"]> & { pids?: number };
};

/** Additional file operations used by the built-in gates and their in-process fakes. */
export interface ExecutionWorkspace extends VerifierWorkspace {
  readonly verifyCommands?: Record<string, string>;
  installScanner?(): Promise<void>;
  reset?(rev: Revision): Promise<void>;
}

interface LogCapturingWorkspace extends ExecutionWorkspace {
  writeFile: NonNullable<VerifierWorkspace["writeFile"]>;
  captureLogs(sink: EvidenceSink, links: EvidenceLink[]): void;
}

type Allocation = {
  box: Promise<Sandbox>;
  ready: Promise<Sandbox>;
  release?: Promise<void>;
};

type ScopeOptions = {
  runner?: string;
  signal: AbortSignal;
  scanOnly?: boolean;
  timeoutMs?: number;
};

export function relativePath(path: string): string {
  if (
    !path ||
    path.startsWith("/") ||
    path.includes("\0") ||
    path.split("/").some((part) => part === ".." || part.toLowerCase() === ".git")
  ) {
    throw new VerifierError("Expected a safe path relative to the checkout");
  }
  return posix.normalize(path);
}

async function collect(stream: AsyncIterable<Uint8Array>, limit: number) {
  let bytes = Buffer.alloc(0);
  let stored = 0;
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    const size = Math.min(chunk.length, limit - stored);
    if (!size) continue;
    if (stored + size > bytes.length) {
      const larger = Buffer.allocUnsafe(Math.min(limit, Math.max(stored + size, bytes.length * 2)));
      bytes.copy(larger, 0, 0, stored);
      bytes = larger;
    }
    bytes.set(chunk.subarray(0, size), stored);
    stored += size;
  }
  return { bytes: bytes.subarray(0, stored), total };
}

function evidenceBytes({ bytes, total }: Awaited<ReturnType<typeof collect>>) {
  if (bytes.length === total) return bytes;
  const note = Buffer.from(
    `\n[Output truncated: ${total} bytes received. Kept the initial bytes only.]\n`,
  );
  return Buffer.concat([bytes.subarray(0, evidenceLimit - note.length), note]);
}

function cappedText(text: string): string | Uint8Array {
  const total = Buffer.byteLength(text);
  if (total <= evidenceLimit) return text;
  return evidenceBytes({
    bytes: Buffer.from(text.slice(0, evidenceLimit)).subarray(0, evidenceLimit),
    total,
  });
}

function clipped(bytes: Uint8Array, limit: number) {
  return new TextDecoder().decode(bytes.subarray(0, limit), { stream: bytes.length > limit });
}

async function execute(
  box: Sandbox,
  cwd: string,
  command: Parameters<VerifierWorkspace["exec"]>[1],
  signal: AbortSignal,
  limit: number,
) {
  signal.throwIfAborted();
  const started = performance.now();
  const { argv, ...options } = command;
  const process = await box.exec(argv, { ...options, cwd });
  let killing: Promise<void> | undefined;
  const cancel = () => {
    killing = process.kill("SIGKILL").catch(() => {});
  };
  try {
    // Attach both readers before a pending cancellation can drain their pipes.
    const stdout = collect(process.stdout, limit);
    const stderr = collect(process.stderr, limit);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    const [exit, out, err] = await Promise.all([process.exit, stdout, stderr]);
    return { exit, out, err, durationMs: Math.round(performance.now() - started) };
  } finally {
    signal.removeEventListener("abort", cancel);
    await killing;
  }
}

async function run(
  box: Sandbox,
  cwd: string,
  command: Parameters<VerifierWorkspace["exec"]>[1],
  signal: AbortSignal,
  limit: number,
  evidence: EvidenceSink,
  label: string,
  links?: EvidenceLink[],
): Promise<ExecResult> {
  const { exit, out, err, durationMs } = await execute(box, cwd, command, signal, evidenceLimit);
  const stored = await Promise.all([
    evidence.put({
      kind: "log",
      label: `${label} stdout`,
      mediaType: "text/plain",
      content: evidenceBytes(out),
    }),
    evidence.put({
      kind: "log",
      label: `${label} stderr`,
      mediaType: "text/plain",
      content: evidenceBytes(err),
    }),
  ]);
  links?.push(...stored);
  return {
    ...exit,
    reason: exit.reason === "killed" ? "signal" : exit.reason,
    stdout: clipped(out.bytes, limit),
    stderr: clipped(err.bytes, limit),
    durationMs,
  };
}

// The limit is enforced before bytes cross the sandbox transport. Read at most limit + 1
// even if a process grows the file after the initial size check.
const readBounded = `
import os, pathlib, stat, sys

root = pathlib.Path.cwd()
target = (root / sys.argv[1]).resolve(strict=False)
limit = int(sys.argv[2])
try:
    if not target.is_relative_to(root):
        sys.exit(1)
    with os.fdopen(os.open(target, os.O_RDONLY | os.O_NONBLOCK), "rb") as src:
        info = os.fstat(src.fileno())
        if not stat.S_ISREG(info.st_mode):
            sys.exit(1)
        if info.st_size > limit:
            sys.exit(2)
        remaining = limit + 1
        while remaining:
            chunk = src.read(min(65536, remaining))
            if not chunk:
                break
            sys.stdout.buffer.write(chunk)
            remaining -= len(chunk)
except OSError:
    sys.exit(1)
`;

/**
 * Redact before cutting text: half a credential matches no pattern. `authorization` matches a
 * scheme and its value. The default takes any word after "Bearer" or "Basic" for a value.
 */
export function redactCredentials(
  text: string,
  authorization = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,
): string {
  return (
    text
      // Finds `://` first: starting at the scheme takes seconds on one long word of output.
      // Goes up to the last `@`, for a password with one in it.
      .replace(/(?<=[a-z][a-z0-9+.-]*):\/\/[^/?#\s]+@/gi, "://***@")
      .replace(authorization, "[redacted]")
      .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+|AKIA[0-9A-Z]{16})\b/g, "[redacted]")
  );
}

function sanitizeVerifierError(error: unknown): string {
  if (!(error instanceof Error) || !error.message.trim()) return "Verifier operation failed";
  const cleaned = redactCredentials(error.message).replace(/\s+/g, " ").trim().slice(0, 240);
  return cleaned ? `Verifier operation failed: ${cleaned}` : "Verifier operation failed";
}

function sandboxSpec(runner: VerifierRunnerSpec, local: boolean): DockerSandboxSpec {
  if (runner.isolation && !runner.isolation.includes(local ? "direct" : "container")) {
    throw new VerifierError("The runner does not permit this verifier isolation tier");
  }
  if (local && runner.services && Object.keys(runner.services).length)
    throw new VerifierError("Runner services require Docker");
  const { devcontainer, image } = runner.environment ?? {};
  if (devcontainer && !image)
    throw new VerifierError("Resolve the runner devcontainer to an image first");
  const ttl = runner.lifetime?.ttl ?? "1h";
  const units: Record<string, number> = {
    s: 1000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
    w: 604_800_000,
  };
  const ttlMs = Number(ttl.slice(0, -1)) * (units[ttl.slice(-1)] ?? 0);
  const allowed = runner.egress?.allow ?? [];
  const resources = runner.resources;
  return {
    ttlMs,
    ...(!local
      ? {
          image: image ?? DEFAULT_VERIFIER_IMAGE,
          ...(runner.services && { services: runner.services }),
          network: allowed.length ? { mode: "allowlist", allow: allowed } : { mode: "deny-all" },
          resources: {
            cpus: resources?.cpu ?? 2,
            memoryMiB: Math.ceil((resources?.memory_gb ?? 2) * 1024),
            pids: resources?.pids ?? 512,
            ...(resources?.disk_gb !== undefined ? { diskGiB: resources.disk_gb } : {}),
            ...(resources?.gpu !== undefined
              ? { gpu: { type: "runner", count: resources.gpu } }
              : {}),
          },
        }
      : {}),
    labels: { workload: "verifier" },
  };
}

export function createVerifierProvider(options: VerifierOptions): VerifierProvider {
  const kind = options.isolation ?? "docker";
  const namePrefix = options.namePrefix ?? "agentrail-verifier";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(namePrefix))
    throw new Error("Invalid verifier name prefix");
  const provider =
    options.sandboxProvider ??
    (kind === "local"
      ? createLocalProvider()
      : createDockerProvider({
          image: DEFAULT_VERIFIER_IMAGE,
          containerNamePrefix: namePrefix,
          untrusted: true,
        }));
  const limit = options.outputLimitBytes ?? 64 * 1024;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid verifier output limit");

  const verifier: VerifierProvider = async (change, pass) => {
    if (kind === "docker" && !options.sandboxProvider) await provider.list();
    const staged = await stageCheckouts(change, pass.signal, options.gitAuth, namePrefix);
    const boxes = new Set<Allocation>();
    const lifecycle = new AbortController();
    let disposal: Promise<void> | undefined;

    async function scope(config: ScopeOptions): Promise<LogCapturingWorkspace> {
      const signal = AbortSignal.any([pass.signal, config.signal, lifecycle.signal]);
      signal.throwIfAborted();
      const name = config.runner ?? pass.runner;
      if (name && !options.resolveRunner)
        throw new VerifierError("The named verifier runner is unresolved");
      const runner = (await options.resolveRunner?.(name)) ?? {};
      signal.throwIfAborted();
      if (
        runner.egress?.allow.length &&
        (!options.sandboxProvider || !provider.capabilities().egressControl)
      ) {
        throw new VerifierError("This sandbox provider cannot enforce the runner egress allowlist");
      }
      const spec = sandboxSpec(runner, kind === "local");
      const revisions = new Map<Revision, Allocation>();
      let closed = false;
      let evidence = options.evidence;
      let links: EvidenceLink[] | undefined;

      async function prepare(box: Sandbox, rev: Revision): Promise<Sandbox> {
        signal.throwIfAborted();
        if (!config.scanOnly) {
          await box.files.putTar("checkout", createReadStream(staged.archive(rev), { signal }));
          const omitted = staged.omitted[rev];
          if (omitted) {
            const link = await evidence.put({
              kind: "log",
              label: `${rev} checkout`,
              mediaType: "text/plain",
              content: `Omitted ${omitted} unsafe symbolic link(s) while staging the checkout.\n`,
            });
            links?.push(link);
          }
          for (const setup of runner.setup ?? []) {
            const result = await run(
              box,
              "checkout",
              {
                argv: ["/bin/sh", "-c", setup],
                ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
              },
              signal,
              limit,
              evidence,
              `${rev} setup`,
              links,
            );
            if (result.reason === "timeout")
              throw new DOMException("Runner setup timed out", "TimeoutError");
            if (result.code === 126 || result.code === 127)
              throw new VerifierError(
                `${rev} runner setup could not execute. ${RUNNER_IMAGE_HINT}.`,
              );
            if (result.reason !== "exit" || result.code !== 0)
              throw new VerifierError(`${rev} runner setup failed`);
          }
        } else {
          // Create a neutral checkout path for scanner input and tooling.
          await box.files.write("checkout/control/empty", new Uint8Array());
        }
        signal.throwIfAborted();
        return box;
      }

      function forRev(rev: Revision) {
        if (lifecycle.signal.aborted || closed)
          throw new VerifierError("Verifier workspace has been disposed");
        signal.throwIfAborted();
        const existing = revisions.get(rev);
        if (existing) return existing.ready;
        const box = provider.create(spec, signal);
        const pending = { box, ready: box.then((sandbox) => prepare(sandbox, rev)) };
        revisions.set(rev, pending);
        boxes.add(pending);
        return pending.ready;
      }

      return {
        verifyCommands: runner.verify_commands ?? {},
        captureLogs(sink, destination) {
          evidence = sink;
          links = destination;
        },
        async exec(rev, command, commandSignal) {
          const cwd = posix.join("checkout", relativePath(command.cwd ?? "."));
          const combined = commandSignal ? AbortSignal.any([signal, commandSignal]) : signal;
          combined.throwIfAborted();
          return run(await forRev(rev), cwd, command, combined, limit, evidence, rev, links);
        },
        async readFile(rev, path) {
          const target = relativePath(path);
          const { exit, out } = await execute(
            await forRev(rev),
            "checkout",
            { argv: ["python3", "-I", "-c", readBounded, target, String(REPORT_LIMIT)] },
            signal,
            REPORT_LIMIT,
          );
          if (exit.code === 2 || out.total > REPORT_LIMIT) {
            throw new VerifierError("Verifier file exceeds the 4 MiB report limit");
          }
          return exit.code === 0 ? out.bytes : null;
        },
        async writeFile(rev, path, data) {
          const relative = relativePath(path);
          if (relative.split("/")[0]?.toLowerCase() === ".factory") {
            throw new VerifierError("Cannot overlay a file in the base factory controls");
          }
          const target = posix.join("checkout", relative);
          const box = await forRev(rev);
          await box.files.write(target, data);
        },
        async installScanner() {
          if (!config.scanOnly)
            throw new VerifierError("Scanner tooling requires a dedicated workspace");
          const binary = await scannerBinary(kind, signal, options.gitleaksPath, namePrefix);
          const box = await forRev("head");
          await box.files.write("checkout/control/gitleaks", binary);
        },
        async reset(rev) {
          const pending = revisions.get(rev);
          if (!pending) return;
          await release(pending);
          revisions.delete(rev);
        },
        async dispose() {
          closed = true;
          await Promise.all([...revisions.values()].map(release));
        },
      };
    }

    function release(pending: Allocation) {
      if (!boxes.has(pending)) return Promise.resolve();
      pending.release ??= (async () => {
        await pending.ready.catch(() => {});
        const box = await pending.box.catch(() => undefined);
        await box?.destroy();
        boxes.delete(pending);
      })().finally(() => {
        delete pending.release;
      });
      return pending.release;
    }

    let direct: Promise<LogCapturingWorkspace> | undefined;
    function directScope() {
      direct ??= scope({ signal: pass.signal });
      return direct;
    }
    const workspace: VerifierPass = {
      forGate(gate, signal) {
        return scope({
          signal,
          ...(gate.spec.runner ? { runner: gate.spec.runner } : {}),
          timeoutMs: gate.timeoutMs,
          scanOnly: gate.spec.kind === "builtin.secret_scan",
        });
      },
      async exec(rev, command, signal) {
        return (await directScope()).exec(rev, command, signal);
      },
      async readFile(rev, path) {
        return (await directScope()).readFile(rev, path);
      },
      async writeFile(rev, path, data) {
        await (await directScope()).writeFile(rev, path, data);
      },
      async dispose() {
        lifecycle.abort();
        disposal ??= (async () => {
          const results = await Promise.allSettled([...boxes].map(release));
          await staged.dispose();
          if (results.some((result) => result.status === "rejected")) {
            throw new VerifierError("Could not dispose every verifier sandbox");
          }
        })().finally(() => {
          disposal = undefined;
        });
        await disposal;
      },
    };
    return workspace;
  };
  // The engine keys cached results by this, so one runner's result is never reused for another.
  return Object.assign(verifier, {
    environmentDigest: async (name: string | undefined) =>
      digestOfSync({ isolation: kind, runner: (await options.resolveRunner?.(name)) ?? {} }),
  });
}

export async function inExecution(
  ctx: GateContext,
  evaluate: (
    workspace: ExecutionWorkspace,
    signal: AbortSignal,
    evidence: EvidenceLink[],
  ) => Promise<GateOutcome>,
): Promise<GateOutcome> {
  if (!ctx.workspace)
    return { result: "error", summary: "Execution gate needs a verifier workspace" };
  const evidence: EvidenceLink[] = [];
  // A timer longer than about 24.8 days overflows and fires after 1 ms.
  const deadline = AbortSignal.timeout(Math.min(ctx.gate.timeoutMs, MAX_TIMER_MS));
  const signal = AbortSignal.any([deadline, ctx.signal]);
  const provided: VerifierPass = ctx.workspace;
  let owned: VerifierWorkspace | undefined;
  let outcome: GateOutcome | undefined;
  try {
    // Direct evaluator callers can pass a VerifierPass. The engine already supplies the gate scope.
    owned = await provided.forGate?.(ctx.gate, signal);
    const workspace: ExecutionWorkspace = owned ?? provided;
    if ("captureLogs" in workspace && typeof workspace.captureLogs === "function") {
      workspace.captureLogs(ctx.evidence, evidence);
      outcome = await evaluate(workspace, signal, evidence);
    } else {
      outcome = await evaluate(withEvidence(workspace, ctx.evidence, evidence), signal, evidence);
    }
    signal.throwIfAborted();
  } catch (error) {
    const timedOut =
      signal.reason?.name === "TimeoutError" ||
      (error instanceof Error && error.name === "TimeoutError");
    outcome = timedOut
      ? {
          result: "fail",
          summary: "Verification timed out",
          ...(outcome?.reproduce ? { reproduce: outcome.reproduce } : {}),
        }
      : {
          result: "error",
          summary: signal.aborted
            ? "Verification was cancelled"
            : error instanceof VerifierError
              ? error.message
              : sanitizeVerifierError(error),
        };
  }
  if (owned) {
    try {
      await owned.dispose();
    } catch {
      outcome = { result: "error", summary: "Could not dispose the verifier sandbox" };
    }
  }
  return { ...outcome, ...(evidence.length ? { evidence } : {}) };
}

function withEvidence(
  workspace: ExecutionWorkspace,
  sink: EvidenceSink,
  links: EvidenceLink[],
): ExecutionWorkspace {
  return {
    ...(workspace.verifyCommands ? { verifyCommands: workspace.verifyCommands } : {}),
    ...(workspace.writeFile ? { writeFile: workspace.writeFile.bind(workspace) } : {}),
    ...(workspace.installScanner
      ? { installScanner: workspace.installScanner.bind(workspace) }
      : {}),
    ...(workspace.reset ? { reset: workspace.reset.bind(workspace) } : {}),
    readFile: workspace.readFile.bind(workspace),
    dispose: workspace.dispose.bind(workspace),
    async exec(rev, command, signal) {
      const result = await workspace.exec(rev, command, signal);
      links.push(
        ...(await Promise.all([
          sink.put({
            kind: "log",
            label: `${rev} stdout`,
            mediaType: "text/plain",
            content: cappedText(result.stdout),
          }),
          sink.put({
            kind: "log",
            label: `${rev} stderr`,
            mediaType: "text/plain",
            content: cappedText(result.stderr),
          }),
        ])),
      );
      return result;
    },
  };
}
