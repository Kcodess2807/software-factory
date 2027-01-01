import { parseArgs as parseOptions } from "node:util";
import type { ApplyArgs } from "./apply.ts";
import { BACKUP_USAGE, type BackupArgs, parseBackupArgs } from "./backup.ts";
import {
  BASELINE_USAGE,
  BASELINE_USAGE_LINE,
  type BaselineArgs,
  parseBaselineArgs,
} from "./baseline-args.ts";
import type { BenchArgs } from "./bench.ts";
import { parseChangeGroupArgs } from "./change-group.ts";
import {
  COMPLETION_USAGE,
  COMPLETION_USAGE_LINE,
  parseCompletionArgs,
  type Shell,
} from "./completion.ts";
import { CONNECT_USAGE, type ConnectArgs, parseConnect } from "./connect.ts";
import { COORDINATOR_USAGE, type CoordinatorArgs, parseCoordinatorArgs } from "./coordinator.ts";
import {
  DAEMON_USAGE,
  DAEMON_USAGE_LINE,
  type DaemonArgs,
  parseDaemonArgs,
} from "./daemon-args.ts";
import {
  DOCTOR_USAGE,
  DOCTOR_USAGE_LINE,
  type DoctorArgs,
  parseDoctorArgs,
} from "./doctor-args.ts";
import {
  EXPLAIN_USAGE,
  EXPLAIN_USAGE_LINE,
  type ExplainArgs,
  parseExplainArgs,
} from "./explain-args.ts";
import {
  FINDINGS_USAGE,
  FINDINGS_USAGE_LINE,
  type FindingsArgs,
  parseFindingsArgs,
} from "./findings-args.ts";
import {
  GATE_RESOLVE_USAGE,
  GATE_RESOLVE_USAGE_LINE,
  GATE_USAGE,
  GATE_USAGE_LINE,
  type GateResolveArgs,
  type GateRunArgs,
  parseGateArgs,
  parseGateResolveArgs,
} from "./gate-args.ts";
import { APP_USAGE } from "./github-app.ts";
import {
  IMPORT_SYMPHONY_USAGE,
  IMPORT_SYMPHONY_USAGE_LINE,
  type ImportSymphonyArgs,
  parseImportSymphonyArgs,
} from "./import-symphony-args.ts";
import {
  INIT_USAGE,
  INIT_USAGE_LINE,
  type InitArgs,
  parseInitArgs,
  parseSchemasArgs,
  SCHEMAS_USAGE,
  SCHEMAS_USAGE_LINE,
  type SchemasArgs,
} from "./init-args.ts";
import {
  LEDGER_USAGE,
  LEDGER_USAGE_LINE,
  type LedgerImportArgs,
  parseLedgerArgs,
} from "./ledger-args.ts";
import { LOGIN_USAGE, LOGIN_USAGE_LINE, type LoginArgs, parseLoginArgs } from "./login-args.ts";
import { MCP_SESSION_USAGE, type McpSessionArgs, parseMcpSession } from "./mcp-session.ts";
import {
  EXPORT_USAGE,
  type ExportArgs,
  IMPORT_USAGE,
  type ImportArgs,
  parseExportArgs,
  parseImportArgs,
} from "./migration-args.ts";
import { NODE_USAGE, type NodeArgs, parseNodeArgs } from "./node-args.ts";
import type { PackArgs } from "./pack.ts";
import { PHASE4_USAGE, PHASE4_USAGE_LINES } from "./phase4/usage.ts";
import { PLAN_USAGE, PLAN_USAGE_LINE, type PlanArgs, parsePlanArgs } from "./plan-args.ts";
import { parseRelayArgs, RELAY_USAGE, RELAY_USAGE_LINE, type RelayArgs } from "./relay-args.ts";
import {
  parseReplicaArgs,
  REPLICA_USAGE,
  REPLICA_USAGE_LINE,
  type ReplicaArgs,
} from "./replica-args.ts";
import { parseRunArgs, RUN_USAGE, RUN_USAGE_LINE, type RunArgs } from "./run-args.ts";
import {
  parseRunnerCommand,
  RUNNER_USAGE,
  RUNNER_USAGE_LINE,
  type RunnerArgs,
} from "./runner-args.ts";
import {
  parseRunnerServiceCommand,
  RUNNER_SERVICE_USAGE_LINE,
  type RunnerServiceArgs,
} from "./runner-service-args.ts";
import { isRecordKind, KINDS, type Kind, RECORD_KINDS } from "./seams.ts";
import {
  parseReplayArgs,
  parseSimulateArgs,
  REPLAY_USAGE,
  REPLAY_USAGE_LINE,
  type ReplayArgs,
  SIMULATE_USAGE,
  SIMULATE_USAGE_LINE,
  type SimulateArgs,
} from "./simulate-args.ts";
import { parseTeamArgs, TEAM_USAGE, TEAM_USAGE_LINE, type TeamArgs } from "./team-args.ts";
import { parseTeamPolicyArgs, type TeamPolicyArgs } from "./team-policy.ts";

/**
 * `team-policy.ts`'s `TEAM_POLICY_USAGE`, one line per command. Kept here because the help is
 * built when this module loads, and team-policy.ts reaches this module again through
 * team-client.ts and up.ts, so its constant isn't set yet then. A test keeps the two equal.
 */
export const TEAM_POLICY_USAGE_LINES = [
  "factory team policy show [--json] [--state-dir <dir>]",
  "factory team policy set <file> --expect <version> [--reason <text>] [--state-dir <dir>]",
] as const;

import { parseUpArgs, UP_USAGE, UP_USAGE_LINE, type UpArgs } from "./up-args.ts";
import { parseUpgradeArgs, UPGRADE_USAGE_LINE, type UpgradeArgs } from "./upgrade-args.ts";
import {
  parseWorkerArgs,
  WORKER_USAGE,
  WORKER_USAGE_LINE,
  type WorkerArgs,
} from "./worker-args.ts";

export const BENCH_USAGE_LINE =
  "factory bench [dir] [--suite <path>] [--mode replay|live] [--json]";
export const BENCH_USAGE = `${BENCH_USAGE_LINE}
  Compare variants by pass rate, median USD cost and latency.
  Select a suite relative to dir, or use the only YAML suite in .factory/benchmarks.
  Replay (default) reads <suite>.cassettes.json beside the suite without credentials.
  Each {key, response} records a benchmarkKey and a BenchmarkObservation.
  A manifest_ref requires its adjacent .sha256 digest file.
  Live posts each case and variant to FACTORY_BENCH_URL for a BenchmarkObservation.
`;

export type Parsed =
  | { command: "bench-help" }
  | { command: "bench"; args: BenchArgs }
  | { command: "export"; args: ExportArgs }
  | { command: "import"; args: ImportArgs }
  | { command: "import-symphony"; args: ImportSymphonyArgs }
  | { command: "apply"; args: ApplyArgs }
  | { command: "pack"; args: PackArgs }
  | { command: "mcp-session"; args: McpSessionArgs }
  | { command: "connect"; args: ConnectArgs }
  | { command: "backup"; args: BackupArgs }
  | { command: "coordinator"; args: CoordinatorArgs }
  | { command: "node"; args: NodeArgs }
  | { command: "github-app"; argv: string[] }
  | {
      command: "validate";
      dir: string | undefined;
      json: boolean;
      kind: Kind | undefined;
      /** Wave 4 (ADR-0019 §5): `--team-policy <file|->`, the policy to check the floors of. */
      teamPolicy?: string;
    }
  | { command: "doctor"; args: DoctorArgs }
  | { command: "init"; args: InitArgs }
  | { command: "baseline"; args: BaselineArgs }
  | { command: "schemas"; args: SchemasArgs }
  | { command: "plan"; args: PlanArgs }
  | { command: "explain"; args: ExplainArgs }
  | { command: "simulate"; args: SimulateArgs }
  | { command: "run"; args: RunArgs }
  | { command: "run-help" }
  | ReturnType<typeof parseChangeGroupArgs>
  | { command: "replay"; args: ReplayArgs }
  | { command: "up"; args: UpArgs }
  | { command: "daemon"; args: DaemonArgs }
  | { command: "daemon-help" }
  | { command: "relay"; args: RelayArgs }
  | { command: "relay-help" }
  | { command: "runner"; args: RunnerArgs }
  | { command: "runner-help" }
  | { command: "runner-service"; args: RunnerServiceArgs }
  | { command: "runner-service-help" }
  | { command: "upgrade"; args: UpgradeArgs }
  | { command: "upgrade-help" }
  | { command: "worker"; args: WorkerArgs }
  | { command: "replica"; args: ReplicaArgs }
  | { command: "gate"; args: GateRunArgs }
  | { command: "gate-resolve"; args: GateResolveArgs }
  | { command: "ledger"; args: LedgerImportArgs }
  | { command: "findings"; args: FindingsArgs }
  | { command: "team"; args: TeamArgs }
  | { command: "team-policy"; args: TeamPolicyArgs }
  | { command: "login"; args: LoginArgs }
  | { command: "completion"; shell: Shell }
  | { command: "help" }
  | { command: "version" }
  | { command: "error"; message: string };

const ALL_KINDS: readonly string[] = [...KINDS, ...RECORD_KINDS];

function configCommand(command: "apply" | "pack", args: string[]): Parsed {
  if (args.includes("--help") || args.includes("-h")) return { command: "help" };
  const op = command === "pack" ? args.shift() : "apply";
  try {
    if (op !== "apply" && op !== "add" && op !== "verify" && op !== "list")
      throw new Error("expected pack add, verify or list");
    if (command === "pack" && op === "apply") throw new Error("unknown pack command");
    const { values, positionals } = parseOptions({
      args,
      allowPositionals: true,
      options: {
        dir: { type: "string", default: "." },
        ...(op === "apply"
          ? { "dry-run": { type: "boolean" as const }, json: { type: "boolean" as const } }
          : {}),
        ...(op === "add" ? { "lock-only": { type: "boolean" as const } } : {}),
      },
    });
    const dir = values.dir as string;
    if (op === "verify" || op === "list") {
      if (positionals.length) throw new Error("unexpected pack argument");
      return { command: "pack", args: { op, dir } };
    }
    const [source] = positionals;
    if (!source || positionals.length !== 1) throw new Error("expected exactly one source");
    return op === "apply"
      ? {
          command: "apply",
          args: { source, dir, dryRun: !!values["dry-run"], json: !!values.json },
        }
      : { command: "pack", args: { op, source, dir, lockOnly: !!values["lock-only"] } };
  } catch (error) {
    return { command: "error", message: String(error) };
  }
}

export function parseArgs(argv: readonly string[]): Parsed {
  const args = [...argv];
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help" || args[0] === "help") {
    return { command: "help" };
  }
  if (args[0] === "-v" || args[0] === "--version" || args[0] === "version") {
    return { command: "version" };
  }
  const command = args.shift();
  if (command === "apply" || command === "pack") return configCommand(command, args);
  if (command === "mcp") return parseMcpSession(args);
  if (command === "connect") return parseConnect(args);
  if (command === "change-group") return parseChangeGroupArgs(args);
  if (command === "coordinator") return parseCoordinatorArgs(args);
  if (command === "import") return parseImportArgs(args);
  if (command === "export") return parseExportArgs(args);
  if (command === "backup") return parseBackupArgs(args);
  if (command === "node") return parseNodeArgs(args);
  if (command === "completion") return parseCompletionArgs(args);
  if (command === "github-app")
    return args.includes("--help") ? { command: "help" } : { command, argv: args };
  if (command === "up") {
    const up = parseUpArgs(args);
    if (up === "help") return { command: "help" };
    return up.ok ? { command: "up", args: up.args } : { command: "error", message: up.message };
  }
  if (command === "daemon") {
    const daemon = parseDaemonArgs(args);
    if (daemon === "help") return { command: "daemon-help" };
    return daemon.ok
      ? { command: "daemon", args: daemon.args }
      : { command: "error", message: daemon.message };
  }
  if (command === "relay") {
    const relay = parseRelayArgs(args);
    if (relay === "help") return { command: "relay-help" };
    return relay.ok
      ? { command: "relay", args: relay.args }
      : { command: "error", message: relay.message };
  }
  if (command === "runner" && args[0] === "service") {
    const service = parseRunnerServiceCommand(args.slice(1));
    if (service === "help") return { command: "runner-service-help" };
    return service.ok
      ? { command: "runner-service", args: service.args }
      : { command: "error", message: service.message };
  }
  if (command === "upgrade") {
    const upgrade = parseUpgradeArgs(args);
    if (upgrade === "help") return { command: "upgrade-help" };
    return upgrade.ok
      ? { command: "upgrade", args: upgrade.args }
      : { command: "error", message: upgrade.message };
  }
  if (command === "runner") {
    const runner = parseRunnerCommand(args);
    if (runner === "help") return { command: "runner-help" };
    return runner.ok
      ? { command, args: runner.args }
      : { command: "error", message: runner.message };
  }
  if (command === "worker") {
    const worker = parseWorkerArgs(args);
    if (worker === "help") return { command: "help" };
    return worker.ok
      ? { command: "worker", args: worker.args }
      : { command: "error", message: worker.message };
  }
  if (command === "replica") {
    const replica = parseReplicaArgs(args);
    if (replica === "help") return { command: "help" };
    return replica.ok
      ? { command: "replica", args: replica.args }
      : { command: "error", message: replica.message };
  }
  if (command === "gate") {
    if (args[0] === "resolve") {
      const parsed = parseGateResolveArgs(args.slice(1));
      if (parsed === "help") return { command: "help" };
      return parsed.ok
        ? { command: "gate-resolve", args: parsed.args }
        : { command: "error", message: parsed.message };
    }
    const gate = parseGateArgs(args);
    if (gate === "help") return { command: "help" };
    return gate.ok
      ? { command: "gate", args: gate.args }
      : { command: "error", message: gate.message };
  }
  if (command === "ledger") {
    const ledger = parseLedgerArgs(args);
    if (ledger === "help") return { command: "help" };
    return ledger.ok
      ? { command: "ledger", args: ledger.args }
      : { command: "error", message: ledger.message };
  }
  if (command === "findings") {
    const findings = parseFindingsArgs(args);
    if (findings === "help") return { command: "help" };
    return findings.ok
      ? { command: "findings", args: findings.args }
      : { command: "error", message: findings.message };
  }
  if (command === "team" && args[0] === "policy") {
    const policy = parseTeamPolicyArgs(args.slice(1));
    if (policy === "help") return { command: "help" };
    return policy.ok
      ? { command: "team-policy", args: policy.args }
      : { command: "error", message: policy.message };
  }
  if (command === "team") {
    const team = parseTeamArgs(args);
    if (team === "help") return { command: "help" };
    return team.ok
      ? { command: "team", args: team.args }
      : { command: "error", message: team.message };
  }
  if (command === "login") {
    const login = parseLoginArgs(args);
    if (login === "help") return { command: "help" };
    return login.ok
      ? { command: "login", args: login.args }
      : { command: "error", message: login.message };
  }
  if (command === "doctor") {
    const doctor = parseDoctorArgs(args);
    if (doctor === "help") return { command: "help" };
    return doctor.ok
      ? { command: "doctor", args: doctor.args }
      : { command: "error", message: doctor.message };
  }
  if (command === "init") {
    const init = parseInitArgs(args);
    if (init === "help") return { command: "help" };
    return init.ok
      ? { command: "init", args: init.args }
      : { command: "error", message: init.message };
  }
  if (command === "import-symphony") {
    const symphony = parseImportSymphonyArgs(args);
    if (symphony === "help") return { command: "help" };
    return symphony.ok
      ? { command, args: symphony.args }
      : { command: "error", message: symphony.message };
  }
  if (command === "baseline") {
    const baseline = parseBaselineArgs(args);
    if (baseline === "help") return { command: "help" };
    return baseline.ok
      ? { command: "baseline", args: baseline.args }
      : { command: "error", message: baseline.message };
  }
  if (command === "schemas") {
    const schemas = parseSchemasArgs(args);
    if (schemas === "help") return { command: "help" };
    return schemas.ok
      ? { command: "schemas", args: schemas.args }
      : { command: "error", message: schemas.message };
  }
  if (command === "plan") {
    const plan = parsePlanArgs(args);
    if (plan === "help") return { command: "help" };
    return plan.ok
      ? { command: "plan", args: plan.args }
      : { command: "error", message: plan.message };
  }
  if (command === "explain") {
    const explain = parseExplainArgs(args);
    if (explain === "help") return { command: "help" };
    return explain.ok
      ? { command: "explain", args: explain.args }
      : { command: "error", message: explain.message };
  }
  if (command === "bench") {
    if (args.includes("--help") || args.includes("-h")) return { command: "bench-help" };
    try {
      const { values, positionals } = parseOptions({
        args,
        allowPositionals: true,
        strict: true,
        options: {
          suite: { type: "string" },
          mode: { type: "string", default: "replay" },
          json: { type: "boolean" },
        },
      });
      if (
        positionals.length > 1 ||
        values.suite === "" ||
        (values.mode !== "live" && values.mode !== "replay")
      )
        return { command: "error", message: BENCH_USAGE_LINE };
      return {
        command: "bench",
        args: {
          mode: values.mode,
          json: !!values.json,
          ...(positionals[0] && { dir: positionals[0] }),
          ...(values.suite && { suite: values.suite }),
        },
      };
    } catch (error) {
      return { command: "error", message: String(error) };
    }
  }
  if (command === "simulate") {
    const simulate = parseSimulateArgs(args);
    if (simulate === "help") return { command: "help" };
    return simulate.ok
      ? { command: "simulate", args: simulate.args }
      : { command: "error", message: simulate.message };
  }
  if (command === "run") {
    const run = parseRunArgs(args);
    if (run === "help") return { command: "run-help" };
    return run.ok ? { command, args: run.args } : { command: "error", message: run.message };
  }
  if (command === "replay") {
    const replay = parseReplayArgs(args);
    if (replay === "help") return { command: "help" };
    return replay.ok
      ? { command: "replay", args: replay.args }
      : { command: "error", message: replay.message };
  }
  if (command !== "validate") {
    return { command: "error", message: `unknown command: ${command}` };
  }
  let json = false;
  let dir: string | undefined;
  let kind: Kind | undefined;
  let teamPolicy: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--json") json = true;
    else if (a === "--team-policy" || a.startsWith("--team-policy=")) {
      const value = a === "--team-policy" ? args[++i] : a.slice("--team-policy=".length);
      if (value === undefined || value === "")
        return { command: "error", message: "--team-policy needs a file, or - for standard input" };
      teamPolicy = value;
    } else if (a === "-h" || a === "--help") return { command: "help" };
    else if (a === "--kind" || a.startsWith("--kind=")) {
      const value = a === "--kind" ? args[++i] : a.slice("--kind=".length);
      if (value === undefined || !ALL_KINDS.includes(value)) {
        return {
          command: "error",
          message: `--kind needs one of: ${ALL_KINDS.join(", ")}`,
        };
      }
      kind = (KINDS.find((k) => k === value) ?? (isRecordKind(value) ? value : undefined)) as Kind;
    } else if (a.startsWith("-")) return { command: "error", message: `unknown option: ${a}` };
    else if (dir !== undefined) return { command: "error", message: `unexpected argument: ${a}` };
    else dir = a;
  }
  return {
    command: "validate",
    dir,
    json,
    kind,
    ...(teamPolicy === undefined ? {} : { teamPolicy }),
  };
}

export const USAGE = `factory: the software factory CLI

Usage:
  factory pack add <source> [--dir <repo>] [--lock-only]
  factory pack list|verify [--dir <repo>]
  factory apply <file-or-dir> [--dir <repo>] [--dry-run] [--json]
  factory validate [dir] [--json] [--team-policy <file|->]
  factory validate <file.yaml> [--kind <Kind>] [--json]
  ${DOCTOR_USAGE_LINE}
  ${COORDINATOR_USAGE} [experimental]
  factory change-group <create|list|show|approve|apply> [--help]
  ${IMPORT_USAGE}
  ${EXPORT_USAGE}
  ${BACKUP_USAGE} [experimental]
  ${NODE_USAGE}
  ${INIT_USAGE_LINE}
  ${IMPORT_SYMPHONY_USAGE_LINE}
  ${BASELINE_USAGE_LINE}
  ${PLAN_USAGE_LINE}
  ${EXPLAIN_USAGE_LINE}
  ${BENCH_USAGE_LINE}
  ${SIMULATE_USAGE_LINE}
  ${RUN_USAGE_LINE}
  ${REPLAY_USAGE_LINE}
  ${SCHEMAS_USAGE_LINE}
  ${UP_USAGE_LINE}
  ${DAEMON_USAGE_LINE}
  ${RELAY_USAGE_LINE}
  ${WORKER_USAGE_LINE}
  ${RUNNER_USAGE_LINE}
  ${RUNNER_SERVICE_USAGE_LINE}
  ${UPGRADE_USAGE_LINE}
  ${REPLICA_USAGE_LINE}
  ${CONNECT_USAGE}
  ${MCP_SESSION_USAGE}
  ${APP_USAGE}
  ${GATE_USAGE_LINE}
  ${GATE_RESOLVE_USAGE_LINE}
  ${LEDGER_USAGE_LINE}
  ${FINDINGS_USAGE_LINE}
  ${TEAM_USAGE_LINE}
  ${TEAM_POLICY_USAGE_LINES.join("\n  ")}
  ${LOGIN_USAGE_LINE}
  ${COMPLETION_USAGE_LINE}
  ${PHASE4_USAGE_LINES.join("\n  ")}

[experimental] commands are not supported for production use yet: a team coordinator has no
standby, promotion or handoff, and restoring a live coordinator from a backup is unsupported
(see CHANGELOG.md and docs/runbooks/backups.md).

pack      Install a directory or tar archive containing pack.yaml or pack.json, or a YAML/JSON
          bundle. A manifest has name, version, optional description, and files with path and
          sha256. Bundles include each file's text in content. File paths are relative to
          .factory/. JSON config and approval-policies are installed as YAML and approvals/.
          --lock-only writes factory.lock after validation. verify checks installed bytes.

apply     Validate the combined .factory tree and report creates, updates and unchanged files.
          --dry-run produces the same plan without publishing. TeamPolicy is saved locally as
          team-policy.json and used for validation. The coordinator policy is set separately.

validate  Check .factory/ offline: schemas, references, extends chains and CEL expressions.
          For a factory that runs agents (one with .factory/agents/, or a workflow that extends
          the built-in dev.issue-to-pr), also every agent file (front matter against the schema,
          \`name\` equal to the file name, instructions present), that every agent stage names an
          agent that exists, and then the workflows compile as the engine compiles them.
          dir is a project directory or a .factory directory; without it, the nearest
          .factory at or above the current directory is used.
          Given one YAML file, check just that file. Its kind comes from --kind or its
          \`kind:\` field; runtime records (Event, InboxItem, ...) have none, so they need --kind.

Options:
  --json         Print the report as JSON: { ok, root, files, problems[], summary, seams,
                 teamPolicy }. Every problem has severity, code, message, hint (what to change),
                 file, line, column, pointer and keyword, in that order, null where one doesn't
                 apply. teamPolicy is null without --team-policy.
  --kind <Kind>  The schema for a single file: ${ALL_KINDS.join(", ")}.
  --team-policy <file|->
                 Also check the workflows against a team policy (a TeamPolicy document, or what
                 \`factory team policy show --json\` prints; - reads standard input), as the
                 coordinator compiles them: every value a floor raises and every place a floor
                 refuses is an error (team_policy_floor, team_policy_required_gate, ...).
  -h, --help     Show this help.
  -v, --version  Show the version.

validate exit code: 0 when there are no errors (warnings never fail the run), 1 when there are
errors, 2 when the command line is wrong.

${DOCTOR_USAGE}
${INIT_USAGE}
${IMPORT_SYMPHONY_USAGE}
${BASELINE_USAGE}
${PLAN_USAGE}
${EXPLAIN_USAGE}
${BENCH_USAGE}
${SIMULATE_USAGE}
${RUN_USAGE}
${REPLAY_USAGE}
${SCHEMAS_USAGE}
${UP_USAGE}
${DAEMON_USAGE}
${RELAY_USAGE}
${WORKER_USAGE}
${RUNNER_USAGE}
${REPLICA_USAGE}
${GATE_USAGE}
${GATE_RESOLVE_USAGE}
${LEDGER_USAGE}
${FINDINGS_USAGE}
${TEAM_USAGE}
team policy  Read or set the team policy (ADR-0019) on the running coordinator, over its owner
          socket. \`set\` reads a YAML or JSON TeamPolicy file and sends it against the version
          it just read, so a concurrent change is refused rather than overwritten.

  ${TEAM_POLICY_USAGE_LINES.join("\n  ")}

${LOGIN_USAGE}

${COMPLETION_USAGE}

${PHASE4_USAGE}`;
