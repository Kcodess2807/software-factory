// SPDX-License-Identifier: Apache-2.0
import {
  type CognitiveTourStop,
  type CognitiveTourView,
  type EvalBehaviorResult,
  type EvalScorecardView,
  isGitSha,
  isSha256,
} from "./api.ts";
import { isClosedArray, isPlainClosedRecord } from "./mobile.ts";

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && !value.includes("\0");
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
}

// URL alone normalizes missing slashes, backslashes and embedded control characters.
// Destination-specific origin and access checks still belong to the consumer.
function httpsUrl(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^https:\/\/(?:\[[a-fA-F0-9:.]+\]|[^:/?#@]+)(?::[0-9]+)?(?:[/?]|$)/.test(value) ||
    /[\s\p{Cc}\\#]|%(?![a-fA-F0-9]{2})/u.test(value)
  )
    return false;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return false;
    return (
      url.hostname.startsWith("[") ||
      url.hostname
        .replace(/\.$/, "")
        .split(".")
        .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    );
  } catch {
    return false;
  }
}

function score(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 100;
}

function behavior(value: unknown): value is EvalBehaviorResult {
  return (
    isPlainClosedRecord(value, ["id", "label", "status"]) &&
    identifier(value.id) &&
    (value.label === null || text(value.label)) &&
    (value.status === "pass" || value.status === "fail" || value.status === "inconclusive")
  );
}

function scorecard(value: unknown): value is EvalScorecardView {
  if (
    !isPlainClosedRecord(
      value,
      [
        "target",
        "provider",
        "holdout",
        "score",
        "unit",
        "baseline",
        "baselineRef",
        "comparable",
        "delta",
        "behaviors",
      ],
      ["traceUrl", "previewUrl", "headSha"],
    )
  )
    return false;
  const { target, provider, holdout, unit, baseline, baselineRef, comparable, delta, behaviors } =
    value;
  if (
    (target !== "candidate" && target !== "deployed" && target !== "local_replay") ||
    provider !== (target === "local_replay" ? "local_evals" : "agentrail_cloud") ||
    typeof holdout !== "boolean" ||
    (unit !== "/100" && unit !== "%") ||
    !score(value.score) ||
    (baseline !== null && !score(baseline)) ||
    (baselineRef !== null && !text(baselineRef)) ||
    typeof comparable !== "boolean" ||
    (comparable && (baseline === null || baselineRef === null)) ||
    !isClosedArray(behaviors, Number.MAX_SAFE_INTEGER, behavior) ||
    new Set(behaviors.map((row) => row.id)).size !== behaviors.length ||
    (holdout && behaviors.some((row) => row.label !== null))
  )
    return false;
  if (
    delta !== null &&
    (!comparable ||
      baseline === null ||
      typeof delta !== "number" ||
      !Number.isFinite(delta) ||
      Math.round(delta * 100) !== Math.round((value.score - baseline) * 100))
  )
    return false;
  return (
    (!Object.hasOwn(value, "traceUrl") ||
      (!holdout && target !== "local_replay" && httpsUrl(value.traceUrl))) &&
    (!Object.hasOwn(value, "previewUrl") ||
      (target === "candidate" && httpsUrl(value.previewUrl))) &&
    (!Object.hasOwn(value, "headSha") || isGitSha(value.headSha))
  );
}

export function parseEvalScorecard(input: unknown): EvalScorecardView | undefined {
  return scorecard(input) ? input : undefined;
}

function stop(value: unknown): value is CognitiveTourStop {
  if (!isPlainClosedRecord(value, ["id", "kind", "title", "summary", "source"], ["target", "gate"]))
    return false;
  const { id, kind, title, summary, source, target } = value;
  if (
    !identifier(id) ||
    !text(title) ||
    !text(summary) ||
    (source !== "verifier" && source !== "policy" && source !== "agent") ||
    (kind !== "intent" && kind !== "hunk" && kind !== "proof" && kind !== "risk") ||
    (Object.hasOwn(value, "gate") &&
      (kind !== "proof" ||
        typeof value.gate !== "string" ||
        !/^[a-z][a-z0-9_]{0,62}$/.test(value.gate)))
  )
    return false;
  if (!Object.hasOwn(value, "target")) return true;
  if (!isPlainClosedRecord(target, ["path", "artifactHash"], ["hunkId"])) return false;
  const { path, hunkId, artifactHash } = target;
  return (
    isSha256(artifactHash) &&
    text(path) &&
    !/[\\\p{Cc}]|^[A-Za-z]+:/u.test(path) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..") &&
    (!Object.hasOwn(target, "hunkId") ||
      (typeof hunkId === "string" && /^h[1-9][0-9]*$/.test(hunkId)))
  );
}

export function parseCognitiveTour(input: unknown): CognitiveTourView | undefined {
  if (!isPlainClosedRecord(input, ["hash", "artifactHash", "evidenceHash", "stops"])) return;
  const { hash, artifactHash, evidenceHash, stops } = input;
  if (
    !isSha256(hash) ||
    !isSha256(artifactHash) ||
    !isSha256(evidenceHash) ||
    !isClosedArray(stops, Number.MAX_SAFE_INTEGER, stop) ||
    stops[0]?.kind !== "intent" ||
    stops.at(-1)?.kind !== "risk" ||
    new Set(stops.map((row) => row.id)).size !== stops.length
  )
    return;

  // Missing hunks or proofs are allowed. Never reorder an incomplete tour or mix patches.
  let sawProof = false;
  for (const [index, row] of stops.entries()) {
    if (row.target && row.target.artifactHash !== artifactHash) return;
    if (row.kind === "intent" && index !== 0) return;
    if (row.kind === "risk" && index !== stops.length - 1) return;
    if (row.kind === "proof") sawProof = true;
    if (row.kind === "hunk" && sawProof) return;
  }
  return { hash, artifactHash, evidenceHash, stops };
}
