/**
 * Permission policy for factory runs.
 *
 * The rule: a factory run never blocks on a permission prompt. There is no
 * human watching the agent's terminal, and approvals in this system attach to
 * artifacts (§2.3), not to individual tool calls. So every tool call is
 * decided ahead of time:
 *
 * 1. At spawn, the driver turns the policy into the harness's own flags
 *    (Claude Code `--permission-mode dontAsk` plus `--allowedTools`; Codex
 *    `approval_policy="never"` plus a `--sandbox` mode). The harness then
 *    enforces it natively and denies anything that would have prompted.
 * 2. A driver with a live callback (a future Rivet driver; Claude Code's
 *    `--permission-prompt-tool`) answers each request with `decidePermission`
 *    at once. It never waits.
 * 3. Every denial the stream reveals becomes a `permission.requested` event
 *    with its resolution, so the run's evidence shows what the agent tried.
 *
 * What a denial means for the turn is `onDenied`: `continue` lets the agent
 * see the denial and carry on; `fail-turn` ends the turn as failed with
 * `permission_denied` (for stages where trying anything outside the profile
 * is itself a finding).
 */

export interface PermissionPolicy {
  /**
   * `allowlist`: only tools matching `allowTools` run; the harness denies the
   * rest. `sandbox-boundary`: every tool runs except `denyTools`; the sandbox
   * (egress proxy, no credentials, throwaway filesystem) is the boundary.
   */
  readonly mode: "allowlist" | "sandbox-boundary";
  /**
   * Tool patterns in Claude Code's permission-rule syntax, e.g. `Read`,
   * `Bash(git diff *)`, `mcp__factory__*`. A bare name matches any input.
   */
  readonly allowTools: readonly string[];
  readonly denyTools: readonly string[];
  /** Live approval for Bash inspection commands. Native drivers only get allowTools. */
  readonly allowInspection?: (command: string) => boolean;
  readonly onDenied: "continue" | "fail-turn";
}

export const DEFAULT_PERMISSION_POLICY: PermissionPolicy = Object.freeze({
  mode: "allowlist" as const,
  allowTools: Object.freeze(["Read", "Glob", "Grep", "mcp__factory__*"]),
  denyTools: Object.freeze([]),
  onDenied: "continue" as const,
});

export interface PermissionRequest {
  readonly tool: string;
  readonly input: unknown;
}

export interface PermissionDecision {
  readonly decision: "allow" | "deny";
  readonly reason: string;
}

/**
 * Decides one request. Pure and synchronous, so a live callback can answer
 * before the harness times out. Deny rules win over allow rules.
 */
export function decidePermission(
  policy: PermissionPolicy,
  request: PermissionRequest,
): PermissionDecision {
  const denied = policy.denyTools.find((rule) => ruleMatches(rule, request));
  if (denied) return { decision: "deny", reason: `matches deny rule ${denied}` };
  if (policy.mode === "sandbox-boundary") {
    return { decision: "allow", reason: "sandbox-boundary mode allows all but denied tools" };
  }
  if (policy.allowInspection && request.tool === "Bash") {
    const command =
      request.input && typeof request.input === "object" && "command" in request.input
        ? request.input.command
        : undefined;
    if (typeof command !== "string" || !policy.allowInspection(command))
      return { decision: "deny", reason: "not an allowed inspection command" };
    // An inspection parser may accept repeated whitespace. Apply explicit denials
    // to that equivalent command as well as the original input.
    const normalized = command.trim().split(/\s+/).join(" ");
    if (
      normalized !== command &&
      policy.denyTools.some((rule) =>
        ruleMatches(rule, { tool: request.tool, input: { command: normalized } }),
      )
    )
      return { decision: "deny", reason: "inspection matches a deny rule" };
    return { decision: "allow", reason: "validated inspection command" };
  }
  const allowed = policy.allowTools.find((rule) => ruleMatches(rule, request));
  if (allowed) return { decision: "allow", reason: `matches allow rule ${allowed}` };
  return { decision: "deny", reason: "not in the allowlist" };
}

/**
 * Matches a rule of the form `Name`, `Name(spec)`, or with a trailing `*` on
 * the name (`mcp__factory__*`). `spec` is matched against the command for
 * shell tools and the path for file tools, with `*` as a wildcard.
 */
export function ruleMatches(rule: string, request: PermissionRequest): boolean {
  const open = rule.indexOf("(");
  const name = open === -1 ? rule : rule.slice(0, open);
  const spec = open === -1 ? undefined : rule.slice(open + 1, rule.endsWith(")") ? -1 : undefined);
  if (!globMatches(name, request.tool)) return false;
  if (spec === undefined) return true;
  const subject = subjectOf(request.input);
  return subject !== undefined && globMatches(spec, subject);
}

function subjectOf(input: unknown): string | undefined {
  if (input === null || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  for (const key of ["command", "file_path", "path", "url", "pattern"]) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function globMatches(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "s").test(value);
}
