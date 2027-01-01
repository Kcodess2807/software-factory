import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import cliPackage from "../package.json" with { type: "json" };
import { applyCommand } from "./apply.ts";
import { BENCH_USAGE, parseArgs, USAGE } from "./args.ts";
import { baselineCommand } from "./baseline.ts";
import { CHANGE_GROUP_USAGE } from "./change-group.ts";
import { completionScript } from "./completion.ts";
import { DAEMON_USAGE } from "./daemon-args.ts";
import { defaultSeams } from "./defaults.ts";
import { type DoctorProbes, doctor, formatDoctor } from "./doctor.ts";
import { findingsCommand } from "./findings.ts";
import { formatHuman, formatJson } from "./format.ts";
import { importSymphony } from "./import-symphony.ts";
import { init, initAsync } from "./init.ts";
import type { StoreRuntime } from "./ledger.ts";
import { loginCommand } from "./login.ts";
import { mcpSessionCommand } from "./mcp-session.ts";
import { nodeCommand } from "./node.ts";
import { packCommand } from "./pack.ts";
import { RELAY_USAGE } from "./relay-args.ts";
import { replayCommand } from "./replay.ts";
import { RUN_USAGE } from "./run-args.ts";
import { RUNNER_USAGE } from "./runner-args.ts";
import { RUNNER_SERVICE_USAGE } from "./runner-service-args.ts";
import { schemas } from "./schemas-cmd.ts";
import type { Seams } from "./seams.ts";
import { simulateCommand } from "./simulate.ts";
import { teamCommand } from "./team.ts";
import { teamPolicyCommand } from "./team-policy.ts";
import { UPGRADE_USAGE } from "./upgrade-args.ts";
import { validateAndCompile, validateFactory } from "./validate.ts";

export const VERSION = cliPackage.version;

export interface Io {
  cwd: string;
  seams?: Seams;
  /** For `init`: the origin remote's URL for a directory. Default: asks git. */
  remoteUrl?: (dir: string) => string | undefined;
  /** For `doctor`: how it asks git and Docker, and the environment. Default: the real ones. */
  doctorProbes?: Partial<DoctorProbes>;
}

export interface Outcome {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs the CLI with no process side effects, so tests and the binary share one path. */
export function run(argv: readonly string[], io: Io): Outcome {
  const parsed = parseArgs(argv);
  switch (parsed.command) {
    case "help":
      return { code: 0, stdout: USAGE, stderr: "" };
    case "bench-help":
      return { code: 0, stdout: BENCH_USAGE, stderr: "" };
    case "daemon-help":
      return { code: 0, stdout: DAEMON_USAGE, stderr: "" };
    case "relay-help":
      return { code: 0, stdout: RELAY_USAGE, stderr: "" };
    case "change-group-help":
      return { code: 0, stdout: CHANGE_GROUP_USAGE, stderr: "" };
    case "run-help":
      return { code: 0, stdout: RUN_USAGE, stderr: "" };
    case "runner-help":
      return { code: 0, stdout: `${RUNNER_USAGE}\n${RUNNER_SERVICE_USAGE}`, stderr: "" };
    case "runner-service-help":
      return { code: 0, stdout: RUNNER_SERVICE_USAGE, stderr: "" };
    case "upgrade-help":
      return { code: 0, stdout: UPGRADE_USAGE, stderr: "" };
    case "version":
      return { code: 0, stdout: `${VERSION}\n`, stderr: "" };
    case "completion":
      return { code: 0, stdout: completionScript(parsed.shell), stderr: "" };
    case "error":
      return { code: 2, stdout: "", stderr: `factory: ${parsed.message}\n\n${USAGE}` };
    case "github-app":
      return {
        code: 2,
        stdout: "",
        stderr: "factory: github-app runs only from the factory binary\n",
      };
    case "up":
    case "daemon":
    case "change-group":
    case "run":
    case "relay":
    case "worker":
    case "runner":
    case "runner-service":
    case "upgrade":
    case "replica":
      // bin.ts owns the runtime adapters and signal handlers for long-running commands.
      return {
        code: 2,
        stdout: "",
        stderr: `factory: \`${parsed.command}\` runs only from the factory binary\n`,
      };
    case "init":
    case "schemas": {
      let stdout = "";
      let stderr = "";
      const rt = {
        cwd: io.cwd,
        out: (text: string) => {
          stdout += text;
        },
        err: (text: string) => {
          stderr += text;
        },
        ...(io.seams ? { seams: io.seams } : {}),
        ...(io.remoteUrl ? { remoteUrl: io.remoteUrl } : {}),
      };
      const code = parsed.command === "init" ? init(parsed.args, rt) : schemas(parsed.args, rt);
      return { code, stdout, stderr };
    }
    case "import-symphony":
    case "baseline":
    case "pack":
    case "apply":
    case "mcp-session":
    case "import":
    case "export":
    case "connect":
    case "coordinator":
    case "backup":
    case "node":
    case "gate":
    case "gate-resolve":
    case "ledger":
    case "plan":
    case "explain":
    case "simulate":
    case "bench":
    case "replay":
    case "findings":
    case "team":
    case "team-policy":
    case "login":
    case "doctor":
      // Asynchronous: bin.ts runs them with gateRun(), ledgerImport(), plan() and explain(), and
      // runAsync() runs simulate, replay, findings, team and login.
      return {
        code: 2,
        stdout: "",
        stderr: `factory: \`${parsed.command}\` runs only from the factory binary\n`,
      };
    case "validate": {
      // The floors need the engine's compile, which is asynchronous (runAsync).
      if (parsed.teamPolicy !== undefined)
        return {
          code: 2,
          stdout: "",
          stderr: "factory: validate --team-policy runs only from the factory binary\n",
        };
      const report = validateFactory({
        dir: parsed.dir,
        kind: parsed.kind,
        cwd: io.cwd,
        seams: io.seams ?? defaultSeams(),
      });
      return {
        code: report.ok ? 0 : 1,
        stdout: parsed.json ? formatJson(report) : formatHuman(report),
        stderr: "",
      };
    }
  }
}

export interface AsyncIo extends Io {
  /** Installation and state directories for export/import. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** For `replay`: opens a SQLite event store (bin.ts picks the runtime's driver). */
  openStore?: StoreRuntime["openStore"];
  /** For `findings`: the clock behind the default `--until`; for `login`, "expires in". Default: Date.now. */
  now?: () => number;
  /** For `team` and `login`: how long to wait for `factory up` on the owner socket. */
  ownerTimeoutMs?: number;
  /** For `validate --team-policy -`: standard input. Default: the process's. */
  stdin?: () => Promise<string>;
}

/** Reads the process's standard input to its end, as text. */
async function readStdin(): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Uint8Array);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * What the binary runs for `validate`, `init`, `simulate`, `replay` and `findings`: `run()`, plus the
 * asynchronous parts. `validate` and `init` also compile the agent workflow with the engine's
 * `compile` (see validateAndCompile); everything else is `run()`.
 */
export async function runAsync(argv: readonly string[], io: AsyncIo): Promise<Outcome> {
  const parsed = parseArgs(argv);
  let stdout = "";
  let stderr = "";
  const rt = {
    cwd: io.cwd,
    out: (text: string) => {
      stdout += text;
    },
    err: (text: string) => {
      stderr += text;
    },
    ...(io.seams ? { seams: io.seams } : {}),
    ...(io.remoteUrl ? { remoteUrl: io.remoteUrl } : {}),
  };
  switch (parsed.command) {
    case "pack":
      return packCommand(parsed.args, io);
    case "apply":
      return applyCommand(parsed.args, io);
    case "mcp-session":
      return mcpSessionCommand(parsed.args, io.cwd);
    case "coordinator":
    case "import":
    case "export":
    case "backup": {
      const driver = process.versions.bun
        ? await import("@agentrail/store/sqlite-bun")
        : await import("@agentrail/store/sqlite-node");
      if (parsed.command === "import")
        return (await import("./import.ts")).runImport(parsed.args, io.cwd, driver.open, io.env);
      if (parsed.command === "export")
        return (await import("./export.ts")).runExport(parsed.args, io.cwd, driver.open, io.env);
      const { authorityCommand } = await import("./authority-command.ts");
      return authorityCommand(parsed, io.cwd, driver.open);
    }
    case "node":
      return nodeCommand(parsed.args, io);
    case "validate": {
      let teamPolicy: { source: string; text: string } | undefined;
      if (parsed.teamPolicy !== undefined) {
        try {
          teamPolicy = {
            source: parsed.teamPolicy,
            text:
              parsed.teamPolicy === "-"
                ? await (io.stdin ?? readStdin)()
                : readFileSync(resolve(io.cwd, parsed.teamPolicy), "utf8"),
          };
        } catch (error) {
          return {
            code: 2,
            stdout: "",
            stderr: `factory: --team-policy ${parsed.teamPolicy}: ${error instanceof Error ? error.message : String(error)}\n`,
          };
        }
      }
      const report = await validateAndCompile({
        dir: parsed.dir,
        kind: parsed.kind,
        cwd: io.cwd,
        seams: io.seams ?? defaultSeams(),
        ...(teamPolicy === undefined ? {} : { teamPolicy }),
      });
      return {
        code: report.ok ? 0 : 1,
        stdout: parsed.json ? formatJson(report) : formatHuman(report),
        stderr: "",
      };
    }
    case "doctor": {
      const report = await doctor(parsed.args, {
        cwd: io.cwd,
        ...(io.seams ? { seams: io.seams } : {}),
        ...(io.doctorProbes ? { probes: io.doctorProbes } : {}),
      });
      return {
        code: report.ok ? 0 : 1,
        stdout: parsed.args.json ? `${JSON.stringify(report, null, 2)}\n` : formatDoctor(report),
        stderr: "",
      };
    }
    case "init":
      return { code: await initAsync(parsed.args, rt), stdout, stderr };
    case "import-symphony":
      return { code: await importSymphony(parsed.args, rt), stdout, stderr };
    case "baseline":
      return { code: await baselineCommand(parsed.args, rt), stdout, stderr };
    case "simulate":
      return { code: await simulateCommand(parsed.args, rt), stdout, stderr };
    case "bench":
      return (await import("./bench.ts")).benchCommand(parsed.args, io);
    case "replay": {
      const openStore = io.openStore;
      if (!openStore)
        return { code: 2, stdout: "", stderr: "factory: replay needs an event store driver\n" };
      return { code: await replayCommand(parsed.args, { ...rt, openStore }), stdout, stderr };
    }
    case "findings": {
      // A ledger file needs no store; the store driver is only called for --state-dir.
      const openStore =
        io.openStore ?? (() => Promise.reject(new Error("findings needs an event store driver")));
      return {
        code: await findingsCommand(parsed.args, {
          ...rt,
          openStore,
          ...(io.now ? { now: io.now } : {}),
        }),
        stdout,
        stderr,
      };
    }
    case "team":
      return {
        code: await teamCommand(parsed.args, {
          ...rt,
          ...(io.ownerTimeoutMs !== undefined && { timeoutMs: io.ownerTimeoutMs }),
        }),
        stdout,
        stderr,
      };
    case "team-policy":
      return {
        code: await teamPolicyCommand(parsed.args, {
          ...rt,
          ...(io.ownerTimeoutMs !== undefined && { timeoutMs: io.ownerTimeoutMs }),
        }),
        stdout,
        stderr,
      };
    case "login":
      return {
        code: await loginCommand(parsed.args, {
          ...rt,
          ...(io.now ? { now: io.now } : {}),
          ...(io.ownerTimeoutMs !== undefined && { timeoutMs: io.ownerTimeoutMs }),
        }),
        stdout,
        stderr,
      };
    default:
      return run(argv, io);
  }
}
