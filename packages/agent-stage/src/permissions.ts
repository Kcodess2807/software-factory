/**
 * The tool policy for one attempt, from the agent's `tools` and the stage's
 * resolved permissions. The harness enforces it natively and never prompts
 * (packages/harness/src/permission.ts).
 */
import type { Agent, McpGrant, Permissions, StageAccessMode } from "@agentrail/contracts";
import type { PermissionPolicy } from "@agentrail/harness";
import { OUTPUT_DIR } from "./git.ts";

/** Both the resolved permission and the output contract must authorize a change. */
export function stageAccess(request: {
  readonly permissions?: Permissions;
  readonly outputs?: readonly { readonly type: string }[];
}): StageAccessMode {
  return request.permissions === "workspace_write" &&
    request.outputs?.some((o) => o.type === "git/change")
    ? "workspace_write"
    : "read_only";
}

/** The factory's question tool, as the harness sees it. */
export const ASK_TOOL = "mcp__factory__ask";

/** What a read-only agent may use when it lists no tools. */
export const READ_ONLY_TOOLS: readonly string[] = ["Read", "Glob", "Grep"];

// Kept in sync with broker.readTool by the cross-package privilege tests.
// The stage and broker have no runtime dependency on one another.
function readTool(tool: string): boolean {
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(tool)) return false;
  const words = tool
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[._-]/);
  if (
    words.some(
      (word) =>
        !word ||
        /^(write|push|admin|delete|edit|update|create|mutate|post|merge|publish|remove|set|add|comment)$/.test(
          word,
        ),
    )
  )
    return false;
  return (
    /^(read|get|list|search|query|find|show|describe|fetch|lookup)$/.test(words[0] ?? "") ||
    words.at(-1) === "read" ||
    /^[a-z0-9]+-search$/i.test(tool)
  );
}

// agentgateway prefixes each tool with its server name. A grant cannot contribute a wildcard rule.
function readGatewayTools(grants: readonly McpGrant[]): string[] {
  const names: string[] = [];
  for (const { server, tools } of grants) {
    if (!/^[a-z][a-z0-9-]{0,62}$/.test(server)) continue;
    for (const tool of tools) {
      if (readTool(tool)) names.push(`mcp__gateway__${server}_${tool}`);
    }
  }
  return names;
}

/** Rules that let any agent write its outputs and ask its question, and nothing more. */
export function outputRules(): string[] {
  return [`Write(./${OUTPUT_DIR}/**)`, `Edit(./${OUTPUT_DIR}/**)`, ASK_TOOL];
}

/**
 * - `read_only`: an allowlist, only read tools, narrowed by the agent's `tools.allow`, plus the output rules.
 * - `workspace_write` with `tools.allow`: the same allowlist.
 * - `workspace_write` without: every tool but `tools.deny`; the sandbox is the boundary (no
 *   credentials, egress only to the proxies, a throwaway file system).
 *
 * `tools.deny` always applies, and deny rules win.
 */
export function permissionPolicy(
  agent: Agent,
  permissions: Permissions,
  grants: readonly McpGrant[] = [],
): PermissionPolicy {
  const deny = [...(agent.tools?.deny ?? [])];
  const allow = agent.tools?.allow;
  if (permissions === "workspace_write" && allow === undefined) {
    return { mode: "sandbox-boundary", allowTools: [], denyTools: deny, onDenied: "continue" };
  }
  // Only explicit inspection rules from the agent file, never bare Bash or a wildcard.
  const inspection =
    allow?.filter((rule) => /^Bash\(git (?:diff|log|show|grep) \*\)$/.test(rule)) ?? [];
  if (permissions === "read_only" && inspection.length) {
    // The harness matches shell arguments as globs. Exclude command composition,
    // redirection, external helpers and Git flags that can write to disk.
    for (const part of [
      ";",
      "&",
      "|",
      ">",
      "<",
      "\n",
      '"',
      "'",
      "\\",
      "`",
      "$",
      // Git accepts abbreviated long options and grouped short options.
      "--ou",
      "--op",
      " -*O",
      "\t-*O",
      "--ext-diff",
      "--textconv",
    ]) {
      deny.push(`Bash(git *${part}*)`);
    }
  }
  const base =
    permissions === "read_only"
      ? [...READ_ONLY_TOOLS, ...inspection, ...readGatewayTools(grants)].filter(
          (tool) => !allow || allow.includes(tool),
        )
      : (allow ?? []);
  return {
    mode: "allowlist",
    allowTools: [...new Set([...base, ...outputRules()])],
    denyTools: deny,
    onDenied: "continue",
  };
}
