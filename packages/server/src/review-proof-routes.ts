import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  API_ROUTES,
  type FindingFeedbackRecord,
  type FindingFeedbackRequest,
  type FindingFeedbackResponse,
  isPlainClosedRecord,
  isRunId,
  isSha256,
  parseCognitiveTour,
  type RunDetailResponse,
  type SaveRepoRuleRequest,
  type SaveRepoRuleResponse,
} from "@agentrail/contracts";
import { firstMatch, parseGlobs, parsePathsFile } from "@agentrail/gates";
import { buildReviewProof, type ReviewProof, reviewHunks } from "@agentrail/verify";
import { digestOf, gitChangeHash, hashBytes } from "@agentrail/workflow";
import type { Context, Hono } from "hono";
import type { AppOptions, jsonBody as bodyFn, error as errorFn } from "./app.ts";
import { mayWriteConfig } from "./config-routes.ts";
import { currentChange, readPatchDiff } from "./patch-selection.ts";
import { denied, type ServerEnv } from "./team.ts";
import { type WorkspaceState, workspaceState } from "./workspace-state.ts";

type Ctx = Context<ServerEnv>;
const id = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(v);
function feedback(v: unknown): v is FindingFeedbackRequest {
  return (
    isPlainClosedRecord(
      v,
      ["findingId", "artifactHash", "value", "reason", "idempotencyKey"],
      ["note"],
    ) &&
    id(v.findingId) &&
    isSha256(v.artifactHash) &&
    id(v.idempotencyKey) &&
    (v.value === "useful" || v.value === "not_useful") &&
    (v.reason === "false_positive" ||
      v.reason === "duplicate" ||
      v.reason === "not_actionable" ||
      v.reason === "wrong_scope" ||
      v.reason === "other") &&
    (v.note === undefined
      ? v.reason !== "other"
      : typeof v.note === "string" && !!v.note.trim() && !v.note.includes("\0"))
  );
}

function rule(v: unknown): v is SaveRepoRuleRequest {
  return (
    isPlainClosedRecord(
      v,
      ["expectedDigest", "targetFile", "mode", "ruleText", "idempotencyKey"],
      ["sourceFindingId"],
    ) &&
    (v.expectedDigest === null || isSha256(v.expectedDigest)) &&
    id(v.idempotencyKey) &&
    (v.sourceFindingId === undefined || id(v.sourceFindingId)) &&
    (v.mode === "direct" || v.mode === "pr") &&
    (v.targetFile === "AGENTS.md" ||
      (typeof v.targetFile === "string" &&
        /^\.factory\/policy\/[A-Za-z0-9][A-Za-z0-9_.-]*\.txt$/.test(v.targetFile) &&
        !v.targetFile.includes(".."))) &&
    typeof v.ruleText === "string" &&
    !!v.ruleText.trim() &&
    v.ruleText.length <= 500 &&
    !/(?:^|[\s/\\])\.\.(?:[/\\]|$)/.test(v.ruleText) &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v.ruleText)
  );
}

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
function safeParents(repo: string) {
  return [repo, join(repo, ".factory"), join(repo, ".factory", "policy")].every(
    (path) => stat(path)?.isDirectory() ?? true,
  );
}
function readRule(path: string) {
  const info = stat(path);
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1) throw new Error("Unsafe rule file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (opened.ino !== info.ino || opened.dev !== info.dev) throw new Error("Rule changed");
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
const protectedFile = ".factory/policy/protected-paths.txt";
type Receipt = { intent: string; response: SaveRepoRuleResponse };

/** Serialize with Config Studio's writer. The private lock is published with its owner
 * marker already present so a concurrent writer cannot claim an empty directory. */
function saveRule(
  repo: string,
  req: SaveRepoRuleRequest,
  proposalOnly: boolean,
  store: WorkspaceState,
  key: string,
): { status: 200 | 400 | 409; body: SaveRepoRuleResponse } {
  const intent = digestOf(req);
  const prior = store.read<Receipt>(key);
  const conflict = {
    status: 409,
    body: { ok: false, error: "Rule or request changed. Reload before saving." },
  } as const;
  if (prior) return prior.intent === intent ? { status: 200, body: prior.response } : conflict;
  const unsafe = { status: 400, body: { ok: false, error: "Unsafe rule path" } } as const;
  if (!safeParents(repo)) return unsafe;
  const guard = join(repo, ".factory-write-lock");
  const scratch = mkdtempSync(join(repo, ".factory-rule-"));
  let held = false;
  try {
    writeFileSync(join(scratch, `owner-${process.pid}-${randomUUID()}`), "");
    if (stat(guard)) return conflict;
    try {
      renameSync(scratch, guard);
      held = true;
    } catch {
      return conflict;
    }
    const { targetFile } = req;
    const path = join(repo, targetFile);
    if (!safeParents(repo)) return unsafe;
    const current = readRule(path);
    if ((current === null ? null : hashBytes(current)) !== req.expectedDigest) return conflict;
    const ruleText = req.ruleText.trim();
    const protectedPaths = readRule(join(repo, protectedFile));
    const { globs, invalid } = parseGlobs(parsePathsFile(protectedPaths?.toString("utf8") ?? ""));
    let response: SaveRepoRuleResponse;
    if (
      proposalOnly ||
      req.mode === "pr" ||
      targetFile.toLowerCase() === protectedFile ||
      invalid.length ||
      firstMatch(globs, targetFile)
    ) {
      response = { ok: true, mode: "pr", proposal: { targetFile, ruleText } };
    } else {
      const separator = current?.length && current.at(-1) !== 10 ? "\n" : "";
      const next = Buffer.concat([
        current ?? Buffer.alloc(0),
        Buffer.from(`${separator}${ruleText}\n`),
      ]);
      const staged = join(guard, "rule");
      writeFileSync(staged, next, { flag: "wx", mode: stat(path)?.mode ?? 0o644 });
      if (!safeParents(repo)) return unsafe;
      mkdirSync(dirname(path), { recursive: true });
      if (!safeParents(repo)) return unsafe;
      const latest = readRule(path);
      if ((latest === null ? null : hashBytes(latest)) !== req.expectedDigest) return conflict;
      renameSync(staged, path);
      response = { ok: true, mode: "direct", digest: hashBytes(next) };
    }
    store.write(key, { intent, response } satisfies Receipt);
    return { status: 200, body: response };
  } catch (e) {
    if (e instanceof Error && e.message === "Unsafe rule file") return unsafe;
    throw e;
  } finally {
    rmSync(held ? guard : scratch, { recursive: true, force: true });
  }
}

type Entry = { key: string; record: FindingFeedbackRecord };
export function reviewProofRoutes(
  app: Hono<ServerEnv>,
  options: AppOptions,
  {
    error,
    jsonBody,
    replica,
    readRights,
    blobs,
    stillMay,
  }: {
    error: typeof errorFn;
    jsonBody: typeof bodyFn;
    replica: boolean;
    readRights: (c: Ctx) => Promise<{ restricted: boolean } | null>;
    blobs: AppOptions["blobs"];
    stillMay: (
      c: Ctx,
      action: "approvals.decide" | "team_policy.manage" | "nodes.manage",
    ) => Promise<boolean>;
  },
) {
  const { source, workspace, configStudio } = options;
  const store =
    workspace?.stateDir && !replica && !options.demo
      ? workspaceState(workspace.stateDir)
      : undefined;
  const actor = (c: Ctx) => c.get("caller")?.actor ?? options.me;
  async function authorized(c: Ctx, hash: string) {
    const grant = await readRights(c);
    if (!grant || !(await source.referencesBlob(hash))) return false;
    const live = await source.blobAvailability?.(hash, grant.restricted);
    if (live?.state !== "live" || !("reviewRunId" in live) || typeof live.reviewRunId !== "string")
      return false;
    return (
      grant.restricted ||
      ((await source.restrictedRun?.(live.reviewRunId)) === false &&
        (await source.restrictedBlob?.(hash)) === false)
    );
  }
  app.get(API_ROUTES.blobRaw, async (c) => {
    const hash = c.req.param("hash");
    if (!isSha256(hash) || !(await authorized(c, hash)))
      return error(c, 403, "Evidence unavailable");
    if (!blobs) return error(c, 501, "Blob storage unavailable");
    const blob = await blobs.get(hash);
    if (!blob || !(await authorized(c, hash))) return error(c, 404, "Evidence unavailable");
    const bytes = new Uint8Array(blob.content);
    if (
      blob.mediaType !== "image/png" ||
      ![137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => bytes[i] === b)
    )
      return error(c, 415, "PNG evidence required");
    if (hashBytes(bytes) !== hash) return error(c, 409, "Evidence digest mismatch");
    return new Response(bytes, {
      headers: {
        "Content-Type": "image/png",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
        "Content-Security-Policy": "sandbox",
      },
    });
  });
  app.on(["GET", "POST"], API_ROUTES.findingFeedback, async (c) => {
    if (replica) return denied(c, "read_only_replica");
    if (!store) return error(c, 501, "Feedback storage unavailable");
    const runId = c.req.param("id");
    const who = actor(c);
    let req: FindingFeedbackRequest | undefined;
    if (c.req.method === "POST") {
      const parsed = await jsonBody(c);
      if (!parsed.ok) return parsed.response;
      if (!feedback(parsed.value)) return error(c, 400, "Invalid finding feedback");
      if (!(await stillMay(c, "approvals.decide")))
        return denied(c, "role_required", "approvals.decide");
      req = parsed.value;
    }
    const detail = isRunId(runId) ? await source.getRun(runId, who) : undefined;
    const grant = await readRights(c);
    if (!grant) return denied(c, "unauthenticated");
    if (
      !detail ||
      (!grant.restricted &&
        (detail.run.workflow.name.startsWith("sre.") ||
          (await source.restrictedRun?.(runId)) !== false))
    )
      return error(c, 404, "Run unavailable");
    // Notes are private to the reviewer. A single coordinator executes this read/modify/write
    // without yielding, and neither storage cost nor lookup depends on unrelated runs.
    const scope = JSON.stringify(["feedback", who.kind, who.id, runId]);
    const entries = store.read<Entry[]>(scope) ?? [];
    if (req) {
      const { idempotencyKey, ...fields } = req;
      const { findingId, artifactHash } = req;
      const recordId = digestOf([scope, findingId, artifactHash]);
      const old = entries.find((e) => e.key === idempotencyKey || e.record.id === recordId);
      if (old) {
        const { actor: _, id: oldId, runId: _run, at: _at, ...original } = old.record;
        if (oldId !== recordId || digestOf(original) !== digestOf(fields))
          return error(c, 409, "Conflicting feedback");
      } else {
        // Only new feedback must match the current card. A retry may outlive its finding.
        const current = detail.run.artifact;
        const card = detail.evidence.find(
          (card) =>
            card.runId === runId &&
            card.approving.some((a) => a.hash === artifactHash && a.name === current?.name),
        );
        if (
          current?.hash !== artifactHash ||
          !card?.gates.some(
            (g) =>
              g.artifactHash === artifactHash && g.findings?.some((f) => f.findingId === findingId),
          )
        )
          return error(c, 409, "Finding or artifact changed");
        entries.push({
          key: idempotencyKey,
          record: {
            ...fields,
            actor: who,
            runId,
            id: recordId,
            at: new Date(workspace?.now?.() ?? Date.now()).toISOString(),
          },
        });
        store.write(scope, entries);
      }
    }
    const counts = { useful: 0, not_useful: 0 };
    const records = entries.map(({ record }) => {
      counts[record.value]++;
      return record;
    });
    return c.json({ ok: true, records, counts } satisfies FindingFeedbackResponse);
  });
  app.post(API_ROUTES.configRules, async (c) => {
    const refusal = mayWriteConfig(c, replica);
    if (refusal) return refusal;
    if (!configStudio?.factoryDir || options.demo || configStudio.writable === false)
      return error(c, 403, "Configuration is read-only");
    if (!store) return error(c, 501, "Rule storage unavailable");
    const body = await jsonBody(c);
    if (!body.ok) return body.response;
    if (!rule(body.value)) return error(c, 400, "Invalid rule request");
    if (
      !(await readRights(c)) ||
      (!(await stillMay(c, "team_policy.manage")) && !(await stillMay(c, "nodes.manage")))
    )
      return denied(c, "role_required", "team_policy.manage");
    const root = resolve(configStudio.factoryDir);
    const repo = basename(root) === ".factory" ? dirname(root) : root;
    const who = actor(c);
    const key = JSON.stringify(["rule", repo, who.kind, who.id, body.value.idempotencyKey]);
    const result = saveRule(repo, body.value, configStudio.defaultMode === "pr", store, key);
    return c.json(result.body, result.status);
  });

  // Materialize the current proof separately from the closed EvidenceCard and approval bindings.
  async function materialize(detail: RunDetailResponse): Promise<{ reviewProof?: ReviewProof }> {
    const change = detail.run.artifact;
    if (!change?.type.startsWith("git/")) return {};
    const card = detail.evidence.find(
      (card) =>
        card.verifiedAt &&
        card.approving.some((a) => a.hash === change.hash && a.name === change.name),
    );
    if (!card) return {};
    const key = digestOf([
      "review-proof-v1",
      Boolean(workspace?.patch),
      detail.run.id,
      change,
      card.evidenceHash,
      card.readiness,
      card.riskTier,
      card.workItem.title,
      card.files,
    ]);
    const cached = store?.read<ReviewProof>(key);
    const saved = parseCognitiveTour(cached?.tour);
    if (
      cached &&
      saved &&
      saved.evidenceHash === card.evidenceHash &&
      saved.artifactHash === change.hash &&
      cached.pyramid?.evidenceHash === saved.evidenceHash
    ) {
      const { hash, ...body } = saved;
      if (hash === digestOf({ runId: detail.run.id, pyramid: cached.pyramid, ...body }))
        return { reviewProof: cached };
    }
    const artifact = currentChange(detail);
    const patch =
      workspace?.patch &&
      change.type === "git/change" &&
      artifact &&
      artifact.name === change.name &&
      artifact.hash === change.hash &&
      gitChangeHash(artifact.git) === change.hash &&
      change.git?.commit === artifact.git.headSha &&
      change.git.baseCommit === artifact.git.baseSha &&
      change.git.repo === artifact.git.repo
        ? await readPatchDiff(workspace.patch, detail)
        : undefined;
    const hunks = patch?.ok && patch.revision.hash === change.hash ? reviewHunks(patch.diff) : [];
    const reviewProof = buildReviewProof({ run: detail.run, change, card, hunks });
    if (!patch || patch.ok) store?.write(key, reviewProof);
    return { reviewProof };
  }

  return async (detail: RunDetailResponse) => {
    try {
      return await materialize(detail);
    } catch (cause) {
      // Proof generation and its private cache are optional enrichments to run detail.
      options.onError?.(cause);
      return {};
    }
  };
}
