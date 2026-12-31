/** Command-line options of `factory baseline`. */

export interface BaselineArgs {
  help?: boolean;
  /** The repository directory; default the current directory. */
  dir: string | undefined;
  /** The commit to check: a branch, tag or commit; default HEAD. */
  ref: string;
  /** The verify workflow whose gates run; default the pull request intake's workflow. */
  workflow: string | undefined;
  isolation: "docker" | "local";
  /** Keep the gates' logs and reports here, by content hash. */
  evidenceDir: string | undefined;
  json: boolean;
}

export type BaselineParsed =
  | { ok: true; args: BaselineArgs }
  | { ok: false; message: string }
  | "help";

/** Exit codes of `factory baseline`, in the spirit of `factory gate run`'s. */
export const BASELINE_EXIT = {
  /** Every command gate passed on the commit: a failure on a change will be the change's own. */
  ready: 0,
  /** A command gate already fails on the commit: every change would fail it too. */
  failing: 1,
  /** The command line, the repository or `.factory/` is wrong. */
  usage: 2,
  /** A gate couldn't run (the runner image, Docker, a timeout in the sandbox). */
  error: 3,
} as const;

export function parseBaselineArgs(argv: readonly string[]): BaselineParsed {
  const args: BaselineArgs = {
    dir: undefined,
    ref: "HEAD",
    workflow: undefined,
    isolation: "docker",
    evidenceDir: undefined,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? a.split(/=(.*)/s) : [a];
    const value = () => (inline !== undefined ? inline : argv[++i]);
    switch (flag) {
      case "-h":
      case "--help":
        return { ok: true, args: { ...args, help: true } };
      case "--ref": {
        const v = value();
        // A revision for `git rev-parse`, never an option
        if (!v || v.startsWith("-") || /[\s\0]/.test(v))
          return { ok: false, message: "--ref needs a branch, tag or commit" };
        args.ref = v;
        break;
      }
      case "--workflow": {
        const v = value();
        if (!v || !/^[a-z0-9][a-z0-9._-]*(?:@[1-9][0-9]*)?$/.test(v))
          return { ok: false, message: "--workflow needs a workflow name, or name@version" };
        args.workflow = v;
        break;
      }
      case "--isolation": {
        const v = value();
        if (v !== "docker" && v !== "local")
          return { ok: false, message: "--isolation is docker or local" };
        args.isolation = v;
        break;
      }
      case "--evidence-dir": {
        const v = value();
        if (!v) return { ok: false, message: "--evidence-dir needs a directory" };
        args.evidenceDir = v;
        break;
      }
      case "--json":
        if (inline !== undefined) return { ok: false, message: "--json takes no value" };
        args.json = true;
        break;
      default:
        if (a.startsWith("-")) return { ok: false, message: `unknown option: ${a}` };
        if (args.dir !== undefined) return { ok: false, message: `unexpected argument: ${a}` };
        args.dir = a;
    }
  }
  return { ok: true, args };
}

export const BASELINE_USAGE_LINE =
  "factory baseline [dir] [--ref <rev>] [--workflow <name>] [--isolation docker|local] [--evidence-dir <dir>] [--json]";

export const BASELINE_USAGE = `baseline  Run the factory's command gates (tests, lint, type-check, build) once on a commit of
          the default branch, in the verifier sandbox the real gates use, before the first
          change: whether the runner image can run them, and whether they already fail. A gate
          that fails here fails on every change too, so fix it (or the runner) first.
          The commit is checked out fresh: uncommitted changes are not included. The gates come
          from the working tree's .factory/, so it can run before .factory/ is committed. Gates
          that need a change (fail_to_pass, diff limits, protected paths), a forge (required
          checks) or a model (llm_judge) are listed, not run.

baseline options:
  --ref <rev>          The commit to check (default HEAD).
  --workflow <name>    The verify workflow whose gates run (default: the workflow of the
                       github.pull_request intake source, else verify.pull-request).
  --isolation <mode>   docker (default): the verifier's sandbox, with the runner's image and no
                       network. local: on this machine, without isolation; it shows whether the
                       commands work, not whether the sandbox can run them. Not available
                       on Windows.
  --evidence-dir <dir> Keep each gate's logs and reports there, named by content hash.
  --json               Print the result as JSON.

baseline exit codes: 0 every command gate passed, 1 a command gate fails on the commit,
2 usage (or no .factory/, or it doesn't validate), 3 a gate couldn't run.
`;
