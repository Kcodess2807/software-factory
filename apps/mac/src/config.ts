import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { normalizeHostedOrigin } from "./hosted.ts";
import { repositoryRoot } from "./repositories.ts";

export type Mode = "solo" | "coordinator" | "replica" | "remote" | "hosted";

function privateHttpHost(host: string) {
  if (["127.0.0.1", "[::1]", "localhost"].includes(host) || host.endsWith(".ts.net")) return true;
  const cgnat = /^100\.(\d+)\.\d+\.\d+$/.exec(host);
  return cgnat !== null && Number(cgnat[1]) >= 64 && Number(cgnat[1]) <= 127;
}

export function connectionConfig(argv: string[], defaultState: string, cwd = process.cwd()) {
  const { values } = parseArgs({
    args: argv.filter((arg) => arg !== "--"),
    options: {
      mode: { type: "string" },
      replica: { type: "boolean" },
      demo: { type: "boolean" },
      "state-dir": { type: "string" },
      "owner-socket": { type: "string" },
      "coordinator-url": { type: "string" },
      "hosted-url": { type: "string" },
      workspace: { type: "string" },
      "replica-url": { type: "string" },
      "tailnet-socket": { type: "string" },
      repo: { type: "string", multiple: true },
      "project-dir": { type: "string" },
    },
  });
  const stateDir = resolve(cwd, values["state-dir"] ?? defaultState);
  function defaultMode(): Mode {
    if (values["hosted-url"]) return "hosted";
    if (values.replica || values["replica-url"]) return "replica";
    if (values["coordinator-url"]) return "remote";
    if (existsSync(join(stateDir, "replica.json"))) return "replica";
    if (existsSync(join(stateDir, "coordinator.json"))) return "coordinator";
    return "solo";
  }
  const mode = values.mode ?? defaultMode();
  if (
    mode !== "solo" &&
    mode !== "coordinator" &&
    mode !== "replica" &&
    mode !== "remote" &&
    mode !== "hosted"
  )
    throw new Error("Unknown connection mode");
  if ((values.replica && mode !== "replica") || (values.demo && mode !== "solo"))
    throw new Error("Conflicting connection options");
  if (
    (values["coordinator-url"] && mode !== "remote") ||
    (values["hosted-url"] && mode !== "hosted") ||
    (values.workspace && mode !== "hosted") ||
    (values["replica-url"] && mode !== "replica")
  )
    throw new Error("The connection URL does not match the selected mode");
  let origin: string | undefined;
  if (mode === "hosted") {
    if (!values["hosted-url"]) throw new Error("A valid hosted URL is required");
    origin = normalizeHostedOrigin(values["hosted-url"]);
  } else if (mode === "replica" || mode === "remote") {
    const raw =
      mode === "replica"
        ? (values["replica-url"] ?? "http://127.0.0.1:7348")
        : values["coordinator-url"];
    if (!raw || !URL.canParse(raw))
      throw new Error("A valid coordinator or replica URL is required");
    const url = new URL(raw);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.href !== `${url.origin}/` ||
      (mode === "replica" && (url.protocol !== "http:" || url.hostname !== "127.0.0.1"))
    )
      throw new Error("Expected an HTTP origin, on loopback for a replica");
    if (mode === "remote" && url.protocol === "http:" && !privateHttpHost(url.hostname))
      throw new Error(
        "Remote HTTP requires a loopback or Tailscale host. Use HTTPS for public hosts.",
      );
    origin = url.origin;
  }
  const workspaceId = values.workspace?.trim();
  if (workspaceId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(workspaceId))
    throw new Error("Invalid workspace id");
  const coordinatorArgs = ["--agents", "--serve-workers"];
  if (values["tailnet-socket"])
    coordinatorArgs.push("--tailnet-socket", resolve(cwd, values["tailnet-socket"]));
  for (const repo of values.repo ?? []) coordinatorArgs.push("--repo", repo);
  return {
    mode: mode as Mode,
    stateDir,
    explicitState: values["state-dir"] !== undefined,
    origin,
    workspaceId,
    demo: values.demo === true,
    coordinatorArgs,
    projectDir: values["project-dir"] && resolve(cwd, values["project-dir"]),
    ownerSocket:
      mode === "replica" || mode === "coordinator"
        ? resolve(cwd, values["owner-socket"] ?? join(stateDir, "owner.sock"))
        : undefined,
  };
}

/** Explicit projects take precedence. Never pick up an enclosing checkout's configuration. */
export function soloProject(projectDir: string | undefined, repos: readonly { root: string }[]) {
  for (const path of projectDir ? [projectDir] : repos.map((repo) => repo.root)) {
    const root = repositoryRoot(path);
    if (root.ok && existsSync(join(root.value, ".factory", "factory.yaml"))) return root.value;
  }
  return undefined;
}

export function engineLaunch(
  config: ReturnType<typeof connectionConfig>,
  demo: boolean,
  support: string,
  project: string | undefined,
) {
  if (config.origin) return { args: [], attachUrl: config.origin, cwd: support };
  if (demo) return { args: ["--demo"], cwd: support };
  if (config.mode === "coordinator")
    return {
      args: ["--state-dir", config.stateDir, ...config.coordinatorArgs],
      cwd: config.projectDir ?? dirname(config.stateDir),
    };
  if (!project) return undefined;
  // --local binds a store to one checkout. Never replay another project's pending work.
  const key = createHash("sha256").update(project).digest("hex");
  const state = config.explicitState ? config.stateDir : join(config.stateDir, "projects", key);
  return { args: ["--agents", "--local", "--state-dir", state], cwd: project };
}
