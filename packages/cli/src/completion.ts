/**
 * `factory completion <bash|zsh|fish>`: shell completion scripts for the top-level commands and
 * the common flags. The lists below are the single source of truth for the scripts, and the
 * tests check them against `USAGE` so completions don't drift from the CLI help.
 *
 * Descriptions are shown by zsh and fish (bash ignores them). Keep each one short, and never use
 * `:` or `'` in a description: zsh separates name and description with `:`, and the generated
 * scripts quote descriptions with single quotes.
 *
 * The owner-only Phase 4 commands (`autonomy`, `audit`, `calibration`, `evidence`, `opaque`)
 * are listed because `USAGE` lists them, though `bin.ts` dispatches them before `parseArgs`.
 */

export interface CompletionCommand {
  readonly name: string;
  readonly description: string;
}

export const COMPLETION_COMMANDS: readonly CompletionCommand[] = [
  // Configure a repository
  { name: "init", description: "Write .factory/ for a repository" },
  { name: "import-symphony", description: "Write .factory/ from a Symphony WORKFLOW.md" },
  { name: "validate", description: "Check .factory/ offline" },
  { name: "doctor", description: "Check this repository before factory up" },
  { name: "schemas", description: "Write the JSON Schemas into .factory/" },
  { name: "plan", description: "Show what a .factory/ change changes" },
  { name: "explain", description: "Print the effective values of a workflow or run" },
  { name: "simulate", description: "Walk a workflow without running anything" },
  { name: "apply", description: "Validate and apply a .factory/ tree" },
  { name: "pack", description: "Install, list or verify config packs" },

  // Verify changes
  { name: "bench", description: "Compare benchmark variants" },
  { name: "baseline", description: "Run the command gates once on a commit" },
  { name: "gate", description: "Verify a pull request or a local diff" },
  { name: "ledger", description: "Import ledger entries" },
  { name: "findings", description: "Print the weekly findings report" },
  { name: "replay", description: "Rebuild runs from the event log and compare" },

  // Run the factory
  { name: "up", description: "Start the local factory and web app" },
  { name: "run", description: "Submit a work item to a running coordinator" },
  { name: "change-group", description: "Approve and apply changes across repositories" },
  { name: "worker", description: "Run agent attempts for a team coordinator" },
  { name: "runner", description: "Run a local runner for a hosted workspace" },
  { name: "relay", description: "Receive provider webhooks for the coordinator" },
  { name: "replica", description: "Keep a read-only copy of a coordinator log" },
  { name: "github-app", description: "Create, list or delete the GitHub App" },
  { name: "mcp", description: "Manage MCP sessions for a run" },
  { name: "daemon", description: "Run factoryd, the workspace daemon" },

  // Team and operations
  { name: "team", description: "Manage the team directory and policy" },
  { name: "login", description: "Open the web UI as the host owner" },
  { name: "connect", description: "Connect to a factory server" },
  { name: "node", description: "Join, retire or issue tokens for team nodes" },
  { name: "coordinator", description: "Promote, hand off or recover a coordinator" },
  { name: "import", description: "Import a migrated state directory" },
  { name: "export", description: "Export a state directory for migration" },
  { name: "backup", description: "Back up or restore a state directory" },
  { name: "upgrade", description: "Update a standalone factory install" },
  { name: "autonomy", description: "Show, promote, demote or kill earned autonomy" },
  { name: "audit", description: "Review sampled autonomous runs" },
  { name: "calibration", description: "Show the calibration report for a workflow" },
  { name: "evidence", description: "Show the evidence for a run" },
  { name: "opaque", description: "Resolve an opaque reference" },
  { name: "completion", description: "Print a shell completion script" },
];

/** Flags offered right after `factory`, alongside the commands. `--version` works only here. */
export const TOP_LEVEL_FLAGS: readonly CompletionCommand[] = [
  { name: "--help", description: "Show help" },
  { name: "--version", description: "Print the factory version" },
];

/**
 * Flags offered after any command. Every command accepts `--help`. `--json` and `--state-dir`
 * are the most-used command flags, so they may be offered for a command that doesn't take them:
 * completing per-command flags would need per-command metadata.
 */
export const COMMON_FLAGS: readonly CompletionCommand[] = [
  { name: "--help", description: "Show help" },
  { name: "--json", description: "Print machine-readable JSON" },
  { name: "--state-dir", description: "Use this factory state directory" },
];

/** What is offered as the first word after `factory`. */
const FIRST_WORDS: readonly CompletionCommand[] = [...COMPLETION_COMMANDS, ...TOP_LEVEL_FLAGS];

/** `init validate --help`: names only, for bash's `compgen -W`. */
function names(entries: readonly CompletionCommand[]): string {
  return entries.map((entry) => entry.name).join(" ");
}

/** `'init:Write .factory/' 'validate:Check .factory/'`: zsh's `_describe` pairs. */
function zshPairs(entries: readonly CompletionCommand[]): string {
  return entries.map((entry) => `'${entry.name}:${entry.description}'`).join(" ");
}

/*
 * Every shell completes the same way:
 * - the first word after `factory`: a command or a top-level flag;
 * - after the command, a word starting with `-`: a common flag;
 * - after the command, any other word: a file or directory name, since many commands take a
 *   path (`validate [dir]`, `apply <file-or-dir>`, `--state-dir <dir>`, ...).
 */

/**
 * Bash: a function that fills COMPREPLY. Bash shows names only, without descriptions.
 * `-o default` makes bash fall back to file names when COMPREPLY is left empty, and
 * `compopt +o default` turns that off where a file name makes no sense.
 *
 * Known limitation: bash 3.2 (macOS's built-in bash) has no `compopt`, so an unmatched command
 * or flag can still offer file names there. Don't replace the fallback with `compgen -f` and
 * `-o filenames` to avoid that: on 3.2 it breaks `--state-dir=<path>`, and completes the `backup`
 * command as `backup/` when a directory has that name.
 */
export function bashCompletion(): string {
  // `\${` keeps bash's own `${...}` out of the template literal's interpolation.
  return `_factory() {
  local cur="\${COMP_WORDS[COMP_CWORD]}"
  COMPREPLY=()
  if [ "$COMP_CWORD" -eq 1 ]; then
    COMPREPLY=( $(compgen -W "${names(FIRST_WORDS)}" -- "$cur") )
    compopt +o default 2>/dev/null
  elif [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "${names(COMMON_FLAGS)}" -- "$cur") )
    compopt +o default 2>/dev/null
  fi
}
complete -o default -F _factory factory
`;
}

/** Zsh: a function that lists name:description pairs with `_describe`, or files with `_files`. */
export function zshCompletion(): string {
  return `#compdef factory
_factory() {
  local -a commands flags
  commands=(${zshPairs(FIRST_WORDS)})
  flags=(${zshPairs(COMMON_FLAGS)})
  if (( CURRENT == 2 )); then
    _describe 'command' commands
  elif [[ $PREFIX == -* ]]; then
    _describe 'flag' flags
  else
    _files
  fi
}
compdef _factory factory
`;
}

/**
 * Fish: one `complete` line per entry. A condition (`-n`) says where an entry is offered:
 * before a command, after one, or (for a flag in both lists, such as --help) everywhere.
 * Fish names a long flag without its dashes (`-l json`), offers flags only once a word starts
 * with `-`, and offers file names unless told not to (`-f`), which we do only before a command.
 */
export function fishCompletion(): string {
  const beforeCommand = "-n __fish_use_subcommand ";
  const afterCommand = "-n 'not __fish_use_subcommand' ";
  const isCommon = (flag: CompletionCommand) => COMMON_FLAGS.some((f) => f.name === flag.name);
  const isTopLevel = (flag: CompletionCommand) => TOP_LEVEL_FLAGS.some((f) => f.name === flag.name);
  const flag = (f: CompletionCommand, condition: string) =>
    `complete -c factory ${condition}-l ${f.name.slice(2)} -d '${f.description}'`;
  const lines = [
    // No file names in place of the command; after it, files are offered as usual.
    `complete -c factory ${beforeCommand}-f`,
    ...COMPLETION_COMMANDS.map(
      (c) => `complete -c factory ${beforeCommand}-a ${c.name} -d '${c.description}'`,
    ),
    ...TOP_LEVEL_FLAGS.map((f) => flag(f, isCommon(f) ? "" : beforeCommand)),
    ...COMMON_FLAGS.filter((f) => !isTopLevel(f)).map((f) => flag(f, afterCommand)),
  ];
  return `${lines.join("\n")}\n`;
}

/** The shells `factory completion` writes a script for. */
export const SHELLS = ["bash", "zsh", "fish"] as const;
export type Shell = (typeof SHELLS)[number];

function isShell(value: string): value is Shell {
  return (SHELLS as readonly string[]).includes(value);
}

const GENERATORS: Record<Shell, () => string> = {
  bash: bashCompletion,
  zsh: zshCompletion,
  fish: fishCompletion,
};

/** The completion script for one shell. */
export function completionScript(shell: Shell): string {
  return GENERATORS[shell]();
}

export const COMPLETION_USAGE_LINE = `factory completion <${SHELLS.join("|")}>`;
export const COMPLETION_USAGE = `completion  Print a shell completion script. It completes the top-level commands; after a
          command, the common flags for a word starting with -, and file names otherwise.
          Load it from your shell's startup file:

  bash  eval "$(factory completion bash)"                               in ~/.bashrc
  zsh   source <(factory completion zsh)                                in ~/.zshrc, after compinit
  fish  mkdir -p $__fish_config_dir/completions
        factory completion fish > $__fish_config_dir/completions/factory.fish`;

/** `factory completion <shell>`: exactly one supported shell, or --help. */
export function parseCompletionArgs(
  args: readonly string[],
):
  | { command: "completion"; shell: Shell }
  | { command: "help" }
  | { command: "error"; message: string } {
  if (args.includes("--help") || args.includes("-h")) return { command: "help" };
  const [shell, extra] = args;
  const expected = `expected one of: ${SHELLS.join(", ")}`;
  if (shell === undefined)
    return { command: "error", message: `completion needs a shell, ${expected}` };
  if (shell.startsWith("-")) return { command: "error", message: `unknown option: ${shell}` };
  if (!isShell(shell))
    return { command: "error", message: `unsupported shell: ${shell}, ${expected}` };
  if (extra !== undefined) return { command: "error", message: `unexpected argument: ${extra}` };
  return { command: "completion", shell };
}
