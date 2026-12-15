/** Command-line options of `factory doctor`. */

export interface DoctorArgs {
  /** A project directory or a `.factory` directory, or undefined to search upward. */
  dir: string | undefined;
  json: boolean;
  /** Only what `factory gate run` needs: the forge and model credential checks are left out. */
  verifyOnly: boolean;
}

export type DoctorParsed = { ok: true; args: DoctorArgs } | { ok: false; message: string } | "help";

export function parseDoctorArgs(argv: readonly string[]): DoctorParsed {
  const args: DoctorArgs = { dir: undefined, json: false, verifyOnly: false };
  for (const a of argv) {
    if (a === "-h" || a === "--help" || a === "help") return "help";
    if (a === "--json") args.json = true;
    else if (a === "--verify-only") args.verifyOnly = true;
    else if (a.startsWith("-")) return { ok: false, message: `unknown option: ${a}` };
    else if (args.dir !== undefined) return { ok: false, message: `unexpected argument: ${a}` };
    else args.dir = a;
  }
  return { ok: true, args };
}

export const DOCTOR_USAGE_LINE = "factory doctor [dir] [--json] [--verify-only]";

export const DOCTOR_USAGE = `doctor    Check that this machine and repository are ready before \`factory up\` or
          \`factory gate run\`: the Git repository, .factory/ (as \`factory validate\` checks it),
          the Docker daemon and the runner images .factory/runners/ name, and credentials.
          Each check is pass, warn or fail, with what to do about it. Nothing is changed and
          no network request is made; credentials are checked for presence only, never printed.

doctor options:
  --json         Print { ok, verifyOnly, checks[], summary }. Every check has id, status
                 (pass, warn or fail), message and hint (null when there is nothing to do).
  --verify-only  Check only what verify-only mode (\`factory gate run\`) needs: skip the forge
                 and model credential checks.

doctor exit codes: 0 no check failed (warnings never fail the run), 1 a check failed, 2 usage.
`;
