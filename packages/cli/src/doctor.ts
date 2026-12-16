/**
 * `factory doctor`: preflight checks for what otherwise fails in the middle of `factory up` or
 * `factory gate run`: the Git repository, `.factory/`, Docker and its runner images, credentials.
 * It reads only; the commands it runs are behind `DoctorProbes`, so tests need no git or Docker.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { defaultSeams } from "./defaults.ts";
import type { DoctorArgs } from "./doctor-args.ts";
import type { Seams } from "./seams.ts";
import { isRec } from "./util.ts";
import { validateAndCompile } from "./validate.ts";
import { entriesOf, findFactoryDir, loadWorkspace } from "./workspace.ts";

export interface ProbeResult {
  ok: boolean;
  stdout: string;
}

export interface DoctorProbes {
  git: (args: string[], cwd: string) => ProbeResult;
  docker: (args: string[]) => ProbeResult;
  env: NodeJS.ProcessEnv;
}

export interface DoctorCheck {
  id: string;
  status: "pass" | "warn" | "fail";
  message: string;
  /** What to do about a warn or a fail. */
  hint: string | null;
}

export interface DoctorReport {
  ok: boolean;
  verifyOnly: boolean;
  checks: DoctorCheck[];
  summary: { pass: number; warn: number; fail: number };
}

function spawnProbe(
  command: string,
  args: string[],
  cwd?: string,
  env?: NodeJS.ProcessEnv,
): ProbeResult {
  const result = spawnSync(command, args, {
    ...(cwd === undefined ? {} : { cwd }),
    ...(env === undefined ? {} : { env }),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 15_000,
    killSignal: "SIGKILL",
  });
  return { ok: result.status === 0, stdout: result.stdout ?? "" };
}

/** Variables that point git at a repository other than the one in `cwd`. */
const GIT_LOCATION_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
];

/**
 * The environment for a git probe: the caller's, without what would aim git at another repository,
 * and with the index refresh of `git status` and any credential prompt turned off, so doctor
 * inspects the directory it was given and writes nothing.
 */
export function gitProbeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
  for (const name of GIT_LOCATION_VARS) delete out[name];
  return out;
}

export function defaultDoctorProbes(): DoctorProbes {
  return {
    git: (args, cwd) => spawnProbe("git", args, cwd, gitProbeEnv(process.env)),
    docker: (args) => spawnProbe("docker", args),
    env: process.env,
  };
}

const MODEL_KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AGENTRAIL_API_KEY"] as const;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The images `.factory/runners/*.yaml` name, each with the first file that names it. */
function runnerImages(factoryDir: string): Map<string, string> {
  const images = new Map<string, string>();
  for (const entry of entriesOf(loadWorkspace(factoryDir), "Runner")) {
    const spec = isRec(entry.data) && isRec(entry.data.spec) ? entry.data.spec : undefined;
    const image = isRec(spec?.environment) ? spec.environment.image : undefined;
    if (typeof image === "string" && !images.has(image)) images.set(image, entry.file);
  }
  return images;
}

export async function doctor(
  args: DoctorArgs,
  rt: { cwd: string; seams?: Seams; probes?: Partial<DoctorProbes> },
): Promise<DoctorReport> {
  const probes = { ...defaultDoctorProbes(), ...rt.probes };
  const checks: DoctorCheck[] = [];
  const add = (id: string, status: DoctorCheck["status"], message: string, hint?: string) =>
    checks.push({ id, status, message, hint: hint ?? null });

  // 1. Git.
  const repo = resolve(rt.cwd, args.dir ?? ".");
  if (!probes.git(["rev-parse", "--is-inside-work-tree"], repo).ok) {
    add(
      "git",
      "fail",
      "not inside a Git repository (or git isn't installed)",
      "Run factory doctor from your repository, or create one with `git init`.",
    );
  } else {
    const status = probes.git(["status", "--porcelain"], repo);
    const dirty = status.stdout.split("\n").filter((line) => line.trim() !== "").length;
    if (!status.ok) add("git", "warn", "`git status` failed", "Run `git status` to see why.");
    else if (dirty > 0)
      add(
        "git",
        "warn",
        `the working tree has ${plural(dirty, "uncommitted change")}`,
        "Commit or stash them, so a run starts from a revision you can name.",
      );
    else add("git", "pass", "Git repository, clean working tree");
    const remotes = probes.git(["remote"], repo).stdout.trim();
    if (remotes === "")
      add(
        "git-remote",
        "warn",
        "no Git remote is configured",
        "Add one with `git remote add origin <url>`. `factory up --agents --local` works without a remote.",
      );
    else add("git-remote", "pass", `Git remote: ${remotes.split(/\s+/).join(", ")}`);
  }

  // 2. `.factory/`, as `factory validate` checks it, the workflow compile included.
  const report = await validateAndCompile({
    dir: args.dir,
    cwd: rt.cwd,
    seams: rt.seams ?? defaultSeams(),
  });
  const { errors, warnings, files } = report.summary;
  const first = report.problems.find((p) => p.severity === "error");
  if (first?.code === "no-factory-dir")
    add("config", "fail", first.message, "Run `factory init` to create .factory/.");
  else if (!report.ok)
    add(
      "config",
      "fail",
      `${report.root} has ${plural(errors, "error")}; the first: ${first?.message ?? ""}`,
      "Run `factory validate` for the full report, with a hint for each problem.",
    );
  else if (warnings > 0)
    add(
      "config",
      "warn",
      `${report.root} is valid, with ${plural(warnings, "warning")}`,
      "Run `factory validate` to see them.",
    );
  else add("config", "pass", `${report.root} is valid (${plural(files, "file")})`);

  // 3. Docker, then the runner images of a configuration that validates.
  if (!probes.docker(["info", "--format", "{{.ServerVersion}}"]).ok) {
    add(
      "docker",
      "fail",
      "the Docker daemon isn't reachable (`docker info` failed)",
      "Start Docker, or install it; gates and agent sandboxes run in containers.",
    );
  } else {
    add("docker", "pass", "the Docker daemon is reachable");
    const found = findFactoryDir(args.dir, rt.cwd);
    if (report.ok && found.ok)
      for (const [image, file] of runnerImages(found.root)) {
        if (probes.docker(["image", "inspect", "--format", "{{.Id}}", image]).ok)
          add("runner-image", "pass", `runner image ${image} is present`);
        else
          add(
            "runner-image",
            "warn",
            `runner image ${image} (${file}) isn't present locally`,
            `Build it, or pull it with \`docker pull ${image}\`.`,
          );
      }
  }

  // 4. Credentials: whether they are set, never their values. Verify-only mode needs neither.
  // ponytail: environment only. A stored GitHub App (`factory github-app`) or an agent CLI's own
  // login isn't seen, hence warn and not fail; read the credential store if that proves noisy.
  if (!args.verifyOnly) {
    if (probes.env.GITHUB_TOKEN) add("forge-credentials", "pass", "GITHUB_TOKEN is set");
    else
      add(
        "forge-credentials",
        "warn",
        "GITHUB_TOKEN is not set",
        "Set GITHUB_TOKEN, or connect a GitHub App with `factory github-app`. Not needed for `factory up --agents --local`.",
      );
    const key = MODEL_KEYS.find((name) => probes.env[name]);
    if (key) add("model-credentials", "pass", `${key} is set`);
    else
      add(
        "model-credentials",
        "warn",
        `no model API key is set (${MODEL_KEYS.join(", ")})`,
        "Set the key your agents' provider needs, unless the agent CLI is signed in on its own.",
      );
  }

  const count = (status: DoctorCheck["status"]) => checks.filter((c) => c.status === status).length;
  const summary = { pass: count("pass"), warn: count("warn"), fail: count("fail") };
  return { ok: summary.fail === 0, verifyOnly: args.verifyOnly, checks, summary };
}

export function formatDoctor(report: DoctorReport): string {
  const lines: string[] = [];
  for (const c of report.checks) {
    lines.push(`${c.status}  ${c.id}: ${c.message}`);
    if (c.hint !== null) lines.push(`      hint: ${c.hint}`);
  }
  const { pass, warn, fail } = report.summary;
  lines.push(
    "",
    `factory doctor: ${report.ok ? "ok" : "failed"}. ${pass} passed, ${plural(warn, "warning")}, ${fail} failed.`,
  );
  return `${lines.join("\n")}\n`;
}
