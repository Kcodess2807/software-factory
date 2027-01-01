/**
 * The tool policy for one attempt, from the agent's `tools` and the stage's
 * resolved permissions. The harness enforces it natively and never prompts
 * (packages/harness/src/permission.ts).
 */
import type { Agent, McpGrant, Permissions, StageAccessMode } from "@agentrail/contracts";
import { type PermissionPolicy, ruleMatches } from "@agentrail/harness";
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

function readRules(allow: readonly string[] | undefined, grants: readonly McpGrant[]): string[] {
  const gateway = readGatewayTools(grants);
  if (!allow) return [...READ_ONLY_TOOLS, ...gateway];
  // Keep the original path restriction. Only concrete, validated MCP names
  // reach the driver, even when an agent asks for the whole gateway.
  const files = allow.filter((rule) => /^(?:Read|Glob|Grep|LS)(?:\([^()\r\n]+\))?$/.test(rule));
  const mcp = allow.filter((rule) => /^mcp__gateway__[\w.-]*\*?$/.test(rule));
  return [
    ...files,
    ...gateway.filter((tool) => mcp.some((rule) => ruleMatches(rule, { tool, input: {} }))),
  ];
}

const PATCH_FLAGS = ["-p", "--patch", "--stat", "--name-only", "--name-status", "-w"];
const INSPECTION_FLAGS = new Map([
  ["diff", new Set(PATCH_FLAGS)],
  ["log", new Set([...PATCH_FLAGS, "--oneline"])],
  ["show", new Set([...PATCH_FLAGS, "--oneline"])],
  ["grep", new Set(["-n", "-i", "-w", "-l", "-c", "--line-number", "--ignore-case", "--count"])],
]);

/** Parse only the plain argv subset. No quoting, expansion, redirection or shell evaluation. */
function gitInspection(command: string): string | undefined {
  if (/["'\\$`{}();|&<>\n\r]/.test(command)) return undefined;
  const [program, verb, ...args] = command.trim().split(/[ \t]+/);
  if (program !== "git" || !verb) return undefined;
  const flags = INSPECTION_FLAGS.get(verb);
  if (!flags) return undefined;
  let paths = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (paths || !arg.startsWith("-")) {
      if (!/^[a-zA-Z0-9_./@:+-][a-zA-Z0-9_./@:+~-]*$/.test(arg)) return undefined;
      continue;
    }
    if (arg === "--") {
      paths = true;
      continue;
    }
    if (flags.has(arg) || arg === "--no-color" || arg === "--no-pager") continue;
    if (verb !== "grep" && /^(?:--unified=|-U)\d+$/.test(arg)) continue;
    if (verb === "log") {
      if (/^(?:-|-n|--max-count=)\d+$/.test(arg)) continue;
      if (arg === "-n" && /^\d+$/.test(args[i + 1] ?? "")) {
        i++;
        continue;
      }
    }
    return undefined;
  }
  return verb;
}

// Drivers with no live permission callback can only express literal inspections.
// Never translate the agent's Git wildcard directly into a native shell grant.
const NATIVE_INSPECTIONS = [
  "git diff",
  "git diff --stat",
  "git diff --name-only",
  "git diff main...HEAD --stat",
  "git log -1",
  "git log --oneline",
  "git log -p -- OWNERS",
  "git show HEAD",
  "git show HEAD --name-only",
  "git grep -n TODO",
  "git grep -n FIXME",
];

function inspectionPolicy(allow: readonly string[], baseSha?: string) {
  const verbs = new Set<string>();
  const exact = new Set<string>();
  for (const rule of allow) {
    const verb = /^Bash\(git (diff|log|show|grep) \*\)$/.exec(rule)?.[1];
    if (verb) verbs.add(verb);
    else if (rule.startsWith("Bash(") && rule.endsWith(")")) {
      const command = rule.slice(5, -1);
      if (gitInspection(command)) exact.add(command);
    }
  }
  if (!verbs.size && !exact.size) return undefined;
  const allowInspection = (command: string) => {
    const verb = gitInspection(command);
    return !!verb && (verbs.has(verb) || exact.has(command));
  };
  // The review prompt names the pinned base even when its branch has moved.
  const native = [...NATIVE_INSPECTIONS];
  if (baseSha && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseSha)) {
    const range = `${baseSha}...HEAD`;
    native.push(`git diff ${range}`, `git diff --name-only ${range}`, `git log ${baseSha}..HEAD`);
  }
  const rules = [...native.filter(allowInspection), ...exact].map((command) => `Bash(${command})`);
  return { rules, allowInspection };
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
  baseSha?: string,
): PermissionPolicy {
  const deny = [...(agent.tools?.deny ?? [])];
  const allow = agent.tools?.allow;
  if (permissions === "workspace_write" && allow === undefined) {
    return { mode: "sandbox-boundary", allowTools: [], denyTools: deny, onDenied: "continue" };
  }
  const inspection =
    permissions === "read_only" && allow ? inspectionPolicy(allow, baseSha) : undefined;
  const base = permissions === "read_only" ? readRules(allow, grants) : (allow ?? []);
  return {
    mode: "allowlist",
    allowTools: [...new Set([...base, ...(inspection?.rules ?? []), ...outputRules()])],
    ...(inspection && { allowInspection: inspection.allowInspection }),
    denyTools: deny,
    onDenied: "continue",
  };
}
