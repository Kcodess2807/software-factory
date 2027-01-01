#!/usr/bin/env bun
import { join } from "node:path";
import { platformCredentialStore } from "@agentrail/github-app";
import { serveBun } from "@agentrail/server/serve-bun";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import { parseArgs } from "./args.ts";
import { baselineCommand } from "./baseline.ts";
import { renderHelpHeader, renderWelcome, styleValidateOutput } from "./brand.ts";
import { changeGroupCommand } from "./change-group.ts";
import { connectCommand } from "./connect.ts";
import { daemon } from "./daemon.ts";
import { explain } from "./explain.ts";
import { gateRun } from "./gate.ts";
import { gateResolve } from "./gate-resolve.ts";
import { githubApp } from "./github-app.ts";
import { isCompiled } from "./install-paths.ts";
import { ledgerImport } from "./ledger.ts";
import { run, runAsync, VERSION } from "./main.ts";
import { isPhase4Command, runPhase4OwnerCommand } from "./phase4/index.ts";
import { plan } from "./plan.ts";
import { relay } from "./relay.ts";
import { replica, replicaServer } from "./replica.ts";
import { runCommand } from "./run.ts";
import { runner } from "./runner.ts";
import { runnerService } from "./runner-service.ts";
import { checkoutWebDir, defaultStateDir, up } from "./up.ts";
import { dockerGatewaySandboxes } from "./up-docker-gateway.ts";
import { upgrade } from "./upgrade.ts";
import { worker } from "./worker.ts";

const argv = process.argv.slice(2);

/** Resolves with the first SIGINT or SIGTERM; a second one while shutting down exits at once. */
function stopSignal(): Promise<string> {
  return new Promise<string>((resolve) => {
    const on = (signal: NodeJS.Signals) => {
      process.once(signal, () => {
        resolve(signal);
        process.once(signal, () => process.exit(130));
      });
    };
    on("SIGINT");
    on("SIGTERM");
  });
}
const parsed = parseArgs(argv);
// The entry point picks the runtime's SQLite driver (ADR-0007), lazily, because Node has no
// bun:sqlite and Bun has no node:sqlite.
const sqlite = async () =>
  (process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
  ).open;
if (isPhase4Command(argv)) {
  process.exitCode = await runPhase4OwnerCommand(argv);
} else if (parsed.command === "connect") {
  process.exitCode = await connectCommand(
    parsed.args,
    join(defaultStateDir(process.cwd()), "owner.sock"),
    console.log,
    console.error,
  );
} else if (
  parsed.command === "gate" ||
  parsed.command === "gate-resolve" ||
  parsed.command === "ledger"
) {
  const sqliteDriver = await sqlite();
  const io = {
    openStore: (path: string) => openSqlite(sqliteDriver, path),
    cwd: process.cwd(),
    out: (text: string) => process.stdout.write(text),
    err: (text: string) => process.stderr.write(text),
  };
  if (parsed.command === "gate") {
    const abort = new AbortController();
    process.once("SIGINT", () => abort.abort());
    process.once("SIGTERM", () => abort.abort());
    process.exitCode = await gateRun(parsed.args, {
      ...io,
      env: process.env,
      credentials: () => platformCredentialStore(),
      signal: abort.signal,
    });
  } else if (parsed.command === "gate-resolve") {
    process.exitCode = await gateResolve(parsed.args, { ...io, env: process.env });
  } else process.exitCode = await ledgerImport(parsed.args, io);
} else if (parsed.command === "baseline") {
  // Gates can run for minutes: stream the result as it is printed, and stop on a signal
  const abort = new AbortController();
  process.once("SIGINT", () => abort.abort());
  process.once("SIGTERM", () => abort.abort());
  process.exitCode = await baselineCommand(parsed.args, {
    cwd: process.cwd(),
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    signal: abort.signal,
  });
} else if (parsed.command === "plan") {
  const abort = new AbortController();
  process.once("SIGINT", () => abort.abort());
  process.once("SIGTERM", () => abort.abort());
  process.exitCode = await plan(parsed.args, {
    cwd: process.cwd(),
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    env: process.env,
    signal: abort.signal,
  });
} else if (parsed.command === "explain") {
  process.exitCode = await explain(parsed.args, {
    // Only a run id needs the store, so the driver loads when it is asked for.
    openStore: async (path, options) => openSqlite(await sqlite(), path, options),
    cwd: process.cwd(),
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
} else if (parsed.command === "change-group") {
  process.exitCode = await changeGroupCommand(parsed.args, {
    cwd: process.cwd(),
    env: process.env,
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
} else if (parsed.command === "run") {
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    process.exitCode = await runCommand(parsed.args, {
      env: process.env,
      out: (text) => process.stdout.write(text),
      err: (text) => process.stderr.write(text),
      signal: abort.signal,
    });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
} else if (parsed.command === "daemon") {
  process.exitCode = await daemon(parsed.args, {
    cwd: process.cwd(),
    version: VERSION,
    stdin: process.stdin,
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    stop: stopSignal(),
  });
  // Stopped while still waiting for a token, the open stream would keep the process alive.
  if (parsed.args.tokenStdin) process.stdin.destroy();
} else if (parsed.command === "relay") {
  process.exitCode = await relay(parsed.args, {
    cwd: process.cwd(),
    env: process.env,
    serve: process.versions.bun ? serveBun : serveNode,
    sqlite,
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    stop: stopSignal(),
  });
} else if (parsed.command === "runner") {
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    process.exitCode = await runner(parsed.args, {
      cwd: process.cwd(),
      env: process.env,
      version: VERSION,
      out: (text) => process.stdout.write(text),
      err: (text) => process.stderr.write(text),
      signal: abort.signal,
    });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
} else if (parsed.command === "runner-service") {
  process.exitCode = await runnerService(parsed.args, {
    execPath: isCompiled ? process.execPath : null,
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
} else if (parsed.command === "upgrade") {
  process.exitCode = await upgrade(parsed.args, {
    currentVersion: VERSION,
    executablePath: process.execPath,
    compiled: isCompiled,
    env: process.env,
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
} else if (parsed.command === "worker") {
  process.exitCode = await worker(parsed.args, {
    cwd: process.cwd(),
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    stop: stopSignal(),
    // Docker agent sandboxes go through the egress gateway (ADR-0011).
    gateway: dockerGatewaySandboxes({
      onWarning: (message) => process.stderr.write(`factory worker: ${message}\n`),
    }),
  });
} else if (parsed.command === "replica") {
  // The replica's owner-only server: the owner socket and factory login sessions, read-only.
  const owner = parsed.args.owner ?? process.env.USER ?? process.env.USERNAME ?? "owner";
  process.exitCode = await replica(parsed.args, {
    cwd: process.cwd(),
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    stop: stopSignal(),
    sqlite: await sqlite(),
    serve: replicaServer({
      serve: process.versions.bun ? serveBun : serveNode,
      owner: { kind: "user", id: owner, displayName: owner },
      port: parsed.args.port,
      webDir: parsed.args.webDir ?? checkoutWebDir(),
    }),
  });
} else if (parsed.command === "up") {
  // The entry point picks the runtime's socket server too. Both socket modules load on either
  // runtime; only the chosen one runs.
  const sqliteDriver = await sqlite();
  const stop = stopSignal();
  process.exitCode = await up(parsed.args, {
    serve: process.versions.bun ? serveBun : serveNode,
    openStore: (path) => openSqlite(sqliteDriver, path),
    cwd: process.cwd(),
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    stop,
    defaultWebDir: checkoutWebDir(),
    tty: Boolean(process.stdout.isTTY),
    ...(process.stdout.columns ? { columns: process.stdout.columns } : {}),
    // Docker agent sandboxes go through the egress gateway (ADR-0011).
    agents: {
      gateway: dockerGatewaySandboxes({
        onWarning: (message) => process.stderr.write(`factory up: ${message}\n`),
      }),
    },
  });
} else if (
  parsed.command === "coordinator" ||
  parsed.command === "import" ||
  parsed.command === "export" ||
  parsed.command === "backup" ||
  parsed.command === "node" ||
  parsed.command === "pack" ||
  parsed.command === "apply" ||
  parsed.command === "validate" ||
  parsed.command === "doctor" ||
  parsed.command === "init" ||
  parsed.command === "import-symphony" ||
  parsed.command === "bench" ||
  parsed.command === "simulate" ||
  parsed.command === "replay" ||
  parsed.command === "findings" ||
  parsed.command === "team" ||
  parsed.command === "team-policy" ||
  parsed.command === "login" ||
  parsed.command === "mcp-session"
) {
  const outcome = await runAsync(argv, {
    cwd: process.cwd(),
    // Only replay and findings read a store, so the driver loads when it is asked for.
    openStore: async (path, options) => openSqlite(await sqlite(), path, options),
  });
  if (outcome.stdout) {
    const out =
      parsed.command === "validate" && !parsed.json && process.stdout.isTTY
        ? styleValidateOutput(outcome.stdout, outcome.code === 0, { isTTY: true })
        : outcome.stdout;
    process.stdout.write(out);
  }
  if (outcome.stderr) process.stderr.write(outcome.stderr);
  process.exitCode = outcome.code;
} else if (parsed.command === "github-app") {
  process.exitCode = await githubApp(parsed.argv, { out: console.log, err: console.error });
} else {
  const isTTY = Boolean(process.stdout.isTTY);
  const columns = process.stdout.columns;
  if (parsed.command === "help" && argv.length === 0 && isTTY) {
    process.stdout.write(renderWelcome(VERSION, { isTTY, ...(columns ? { columns } : {}) }));
    process.exitCode = 0;
  } else {
    const outcome = run(argv, { cwd: process.cwd() });
    if (outcome.stdout) {
      const prefix =
        parsed.command === "help" && isTTY
          ? renderHelpHeader(VERSION, { isTTY, ...(columns ? { columns } : {}) })
          : "";
      process.stdout.write(`${prefix}${outcome.stdout}`);
    }
    if (outcome.stderr) process.stderr.write(outcome.stderr);
    process.exitCode = outcome.code;
  }
}
