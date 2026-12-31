/**
 * builtin.diff_limits: caps the size of the change (`max_files`, `max_lines`).
 *
 * Lines are added plus removed. A binary file counts as a file with no lines. A rename counts
 * once.
 */
import { diffStat, reproduceDiff } from "../change.ts";
import type { GateEvaluator, GateFinding } from "../contract.ts";
import { failureFingerprint } from "../fingerprint.ts";
import { plural } from "../text.ts";
import { testTampering } from "./test-tampering.ts";

/** A limit as written: a positive whole number. YAML readers may hand it over as a bigint. */
function limitOf(value: unknown): number | "invalid" | undefined {
  if (value === undefined) return undefined;
  const number = typeof value === "bigint" ? Number(value) : value;
  return typeof number === "number" && Number.isSafeInteger(number) && number >= 1
    ? number
    : "invalid";
}

export function createDiffLimitsEvaluator(): GateEvaluator {
  return {
    kinds: ["builtin.diff_limits"],
    tier: "static",
    async evaluate(ctx) {
      const spec = ctx.gate.spec as { max_files?: unknown; max_lines?: unknown };
      const maxFiles = limitOf(spec.max_files);
      const maxLines = limitOf(spec.max_lines);
      if (maxFiles === "invalid" || maxLines === "invalid") {
        return {
          result: "error",
          summary: "`max_files` and `max_lines` must be whole numbers ≥ 1",
        };
      }
      if (maxFiles === undefined && maxLines === undefined) {
        return { result: "error", summary: "Neither `max_files` nor `max_lines` is set" };
      }

      const stat = diffStat(ctx.change);
      const metrics = {
        files: stat.files,
        lines: stat.lines,
        added: stat.added,
        removed: stat.removed,
      };
      const size = `+${stat.added} −${stat.removed} in ${plural(stat.files, "file")}`;
      const over: Array<{ limit: string; finding: GateFinding }> = [];
      if (maxFiles !== undefined && stat.files > maxFiles) {
        over.push({
          limit: "max_files",
          finding: {
            severity: "medium",
            message: `${plural(stat.files, "file")} changed; the limit is ${maxFiles}`,
          },
        });
      }
      if (maxLines !== undefined && stat.lines > maxLines) {
        over.push({
          limit: "max_lines",
          finding: {
            severity: "medium",
            message: `${plural(stat.lines, "line")} changed; the limit is ${maxLines}`,
          },
        });
      }
      const warnings = await testTampering(ctx);
      const count = warnings.filter((finding) => finding.severity !== "info").length;
      const summary = count ? `${size}. Possible test tampering (${count})` : size;
      if (over.length === 0)
        return {
          result: "pass",
          summary,
          metrics,
          ...(warnings.length && { findings: warnings }),
        };
      return {
        result: "fail",
        summary: `${summary}: over ${over.map((o) => o.limit).join(" and ")}`,
        detail: over.map((o) => o.finding.message).join("\n"),
        reproduce: reproduceDiff(ctx.change, "--shortstat"),
        findings: [...over.map((o) => o.finding), ...warnings],
        metrics,
        // The limit that was exceeded, not by how much: a second attempt that is still too
        // large is the same failure.
        fingerprint: await failureFingerprint(
          ctx.gate.name,
          over.map((o) => o.limit),
        ),
      };
    },
  };
}
