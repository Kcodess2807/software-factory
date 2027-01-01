import { describe, expect, it } from "vitest";
import {
  DEFAULT_PERMISSION_POLICY,
  decidePermission,
  type PermissionPolicy,
  ruleMatches,
} from "../src/index.ts";

describe("permission policy", () => {
  const policy: PermissionPolicy = {
    mode: "allowlist",
    allowTools: ["Read", "Bash(git diff *)", "mcp__factory__*"],
    denyTools: ["Bash(git push *)"],
    onDenied: "continue",
  };

  it("allows listed tools and denies the rest, never asks", () => {
    expect(decidePermission(policy, { tool: "Read", input: { file_path: "/a" } }).decision).toBe(
      "allow",
    );
    expect(decidePermission(policy, { tool: "mcp__factory__ask", input: {} }).decision).toBe(
      "allow",
    );
    expect(
      decidePermission(policy, { tool: "Bash", input: { command: "git diff HEAD" } }).decision,
    ).toBe("allow");
    expect(
      decidePermission(policy, { tool: "Bash", input: { command: "rm -rf /" } }).decision,
    ).toBe("deny");
    expect(decidePermission(policy, { tool: "Write", input: { file_path: "/a" } })).toEqual({
      decision: "deny",
      reason: "not in the allowlist",
    });
  });

  it("deny rules win, also in sandbox-boundary mode", () => {
    const open: PermissionPolicy = { ...policy, mode: "sandbox-boundary" };
    expect(decidePermission(open, { tool: "Write", input: {} }).decision).toBe("allow");
    expect(
      decidePermission(open, { tool: "Bash", input: { command: "git push origin main" } }).decision,
    ).toBe("deny");
  });

  it("matches rule syntax", () => {
    expect(ruleMatches("Bash", { tool: "Bash", input: {} })).toBe(true);
    expect(ruleMatches("Bash(npm *)", { tool: "Bash", input: { command: "npm test" } })).toBe(true);
    expect(ruleMatches("Bash(npm *)", { tool: "Bash", input: {} })).toBe(false);
    expect(ruleMatches("Edit(/repo/*)", { tool: "Edit", input: { file_path: "/repo/a.ts" } })).toBe(
      true,
    );
    expect(ruleMatches("mcp__*", { tool: "Read", input: {} })).toBe(false);
    expect(ruleMatches("a.b", { tool: "aXb", input: {} })).toBe(false);
  });

  it("uses the live inspection check only for Bash and keeps explicit denials authoritative", () => {
    let checked = 0;
    const guarded: PermissionPolicy = {
      ...policy,
      denyTools: ["Bash(git diff private)"],
      allowInspection(command) {
        checked++;
        return command.trim().split(/\s+/).join(" ") !== "git diff hidden";
      },
    };
    const decision = (input: unknown) =>
      decidePermission(guarded, { tool: "Bash", input }).decision;
    expect(decision({ command: "git diff private" })).toBe("deny");
    expect(decision({ path: "git diff HEAD" })).toBe("deny");
    expect(checked).toBe(0);
    expect(decision({ command: "git   diff private" })).toBe("deny");
    expect(decision({ command: "git diff hidden" })).toBe("deny");
    expect(decision({ command: "git show HEAD" })).toBe("allow");
    expect(decidePermission(guarded, { tool: "Write", input: {} }).decision).toBe("deny");
    expect(checked).toBe(3);
  });

  it("the default policy is a read-only allowlist plus the factory tools", () => {
    expect(DEFAULT_PERMISSION_POLICY.mode).toBe("allowlist");
    expect(
      decidePermission(DEFAULT_PERMISSION_POLICY, { tool: "Bash", input: { command: "ls" } })
        .decision,
    ).toBe("deny");
  });
});
