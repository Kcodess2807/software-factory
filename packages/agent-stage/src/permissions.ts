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

// agentgateway prefixes each tool with its server name. A grant cannot contribute a
// wildcard harness rule. The broker independently validates tools and upstream scopes.
function readGatewayTools(grants: readonly McpGrant[]): string[] {
  const names: string[] = [];
  for (const { server, tools } of grants) {
    if (!/^[a-z][a-z0-9-]{0,62}$/.test(server)) continue;
    for (const tool of tools) {
      if (
        !/^(?:read|get|list|search|find|show|describe|fetch|lookup)(?:[._-][a-z0-9_-]+)?$/i.test(
          tool,
        )
      )
        continue;
      if (
        /(?:^|[._-])(?:write|push|admin|delete|edit|update|create|mutate|post|merge|commit|publish)(?:$|[._-])/i.test(
          tool,
        )
      )
        continue;
      names.push(`mcp__gateway__${server}_${tool}`);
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
  // Shell rules with wildcard arguments can run other commands or write files. A
  // read-only profile cannot expand the baseline, even via a wildcard tool name.
  const base =
    permissions === "read_only"
      ? [...READ_ONLY_TOOLS, ...readGatewayTools(grants)].filter(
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
