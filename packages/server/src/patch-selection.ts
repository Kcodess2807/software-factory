import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  ArtifactView,
  PatchRevision,
  PatchSelectionRequest,
  PatchSelectionResult,
  Principal,
  RunDetailResponse,
} from "@agentrail/contracts";
import { gitChangeHash, TERMINAL } from "@agentrail/workflow";
import type { ReadModelSource } from "./source.ts";

export type Change = ArtifactView & { git: NonNullable<ArtifactView["git"]> };
export function currentChange(run: RunDetailResponse) {
  const current = run.run.artifact;
  return run.artifacts?.findLast(
    (a): a is Change =>
      a.type === "git/change" &&
      !a.supersededBy &&
      !!a.git &&
      (current?.type !== "git/change" || current.hash === a.hash),
  );
}

export function revision(runId: string, change: Change): PatchRevision {
  return { runId, hash: change.hash, baseSha: change.git.baseSha, headSha: change.git.headSha };
}

/** One coordinator transaction. Recheck the exact current revision and authority, supersede it,
 * invalidate all bindings and gate evidence on that hash, and require a new review before
 * publication. Return false on conflict. Never update the live ref outside that transaction. */
export type ReplaceRevision = (input: {
  reviewed: PatchRevision;
  artifact: Change;
  actor: Principal;
  /** Advisory snapshot only. In the transaction invalidate EVERY approval bound to reviewed.hash,
   * including votes granted between this read and the write. Refuse terminal runs. */
  invalidateApprovalIds: string[];
  invalidateEvidenceFor: string;
  requireHumanApproval: true;
  selection?: Pick<PatchSelectionRequest, "acceptedIds" | "includedIds">;
  signal?: AbortSignal;
}) => Promise<boolean>;

export function replacement(
  run: RunDetailResponse,
  change: Change,
  headSha: string,
  actor: Principal,
) {
  const git = { ...change.git, headSha };
  const artifact: Change = {
    ...change,
    git,
    hash: gitChangeHash(git),
    createdAt: new Date().toISOString(),
  };
  return {
    actor,
    reviewed: revision(run.run.id, change),
    artifact,
    invalidateApprovalIds: (run.approvals ?? [])
      .filter(
        (a) =>
          (a.status === "open" || a.status === "satisfied") &&
          a.bindsTo.some((b) => b.hash === change.hash),
      )
      .map((a) => a.approvalId),
    invalidateEvidenceFor: change.hash,
    requireHumanApproval: true as const,
  };
}

export interface PatchHost {
  /** Resolve a trusted local object database by repository slug, never a client path. */
  repository: (repo: string) => Promise<string | undefined> | string | undefined;
  replaceRevision: ReplaceRevision;
}

const execute = promisify(execFile);
const conflict = { ok: false, error: "reviewed revision changed", code: "stale_binding" } as const;
const gitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** IDs are h1, h2, ... in Git diff order across all files, scoped to the exact reviewed revision.
 * Never accept a patch body from the browser. Preserve bytes including CRLF and no-newline markers. */
function select(diff: Buffer, request: PatchSelectionRequest) {
  const included = new Set(request.includedIds);
  const known = new Set<string>();
  const selected: string[] = [];
  // Git delimits lines with LF alone. A bare CR inside file content is not a boundary,
  // even though JavaScript multiline anchors would treat it as one.
  for (const file of diff.toString("latin1").split(/(?<=\n)(?=diff --git )/)) {
    const [header, ...hunks] = file.split(/(?<=\n)(?=@@ -\d)/);
    // Metadata, binary and submodule changes are indivisible. Refuse rather than silently drop them.
    if (
      !header ||
      !hunks.length ||
      /\n(?:old mode|new mode|rename |copy |index [^\n]* 160000|(?:new|deleted) file mode 160000)/.test(
        header,
      )
    )
      return;
    let started = false;
    let omittedDelta = 0;
    for (const hunk of hunks) {
      const id = `h${known.size + 1}`;
      known.add(id);
      // Git searches near the new line number first. Adjust for earlier omitted edits so
      // repeated context cannot cause this hunk to land in the wrong identical block.
      const range = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(hunk);
      if (!range) return;
      if (!included.has(id)) {
        omittedDelta += Number(range[3] ?? 1) - Number(range[1] ?? 1);
        continue;
      }
      if (!started) selected.push(header);
      started = true;
      selected.push(
        hunk.replace(
          /^(@@ -[\d,]+ \+)\d+/,
          (_, prefix: string) => prefix + String(Number(range[2]) - omittedDelta),
        ),
      );
    }
  }
  if (request.acceptedIds.some((id) => !known.has(id))) return;
  return Buffer.from(selected.join(""), "latin1");
}

async function gitIn(cwd: string, args: string[], indexFile?: string) {
  const result = await execute(
    "git",
    ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", ...args],
    {
      cwd,
      encoding: "buffer",
      maxBuffer: 256 * 1024 * 1024,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_NO_LAZY_FETCH: "1",
        ...(indexFile ? { GIT_INDEX_FILE: indexFile } : {}),
        GIT_AUTHOR_NAME: "Factory review",
        GIT_AUTHOR_EMAIL: "review@example.com",
        GIT_COMMITTER_NAME: "Factory review",
        GIT_COMMITTER_EMAIL: "review@example.com",
      },
    },
  );
  return result.stdout;
}

async function readGitDiff(cwd: string, baseSha: string, headSha: string, indexFile?: string) {
  for (const sha of [baseSha, headSha]) {
    if (
      (await gitIn(cwd, ["rev-parse", "--verify", `${sha}^{commit}`], indexFile))
        .toString()
        .trim() !== sha
    )
      return;
  }
  return gitIn(
    cwd,
    [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--find-renames",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--unified=3",
      "--diff-algorithm=myers",
      baseSha,
      headSha,
      "--",
    ],
    indexFile,
  );
}

/** Read the exact unified diff for the run's current Git change so hunk IDs match selectPatch(). */
export async function readPatchDiff(
  host: PatchHost,
  run: RunDetailResponse,
): Promise<{ ok: true; revision: PatchRevision; diff: string } | { ok: false; error: string }> {
  const change = currentChange(run);
  if (!change) return { ok: false, error: "change unavailable" };
  const cwd = await host.repository(change.git.repo);
  if (!cwd) return { ok: false, error: "repository unavailable" };
  const diff = await readGitDiff(cwd, change.git.baseSha, change.git.headSha).catch(
    () => undefined,
  );
  if (!diff) return { ok: false, error: "diff unavailable" };
  return { ok: true, revision: revision(run.run.id, change), diff: diff.toString("utf8") };
}

async function reconstruct(cwd: string, request: PatchSelectionRequest) {
  const dir = await mkdtemp(join(tmpdir(), "sf-selection-"));
  const { baseSha, headSha } = request.reviewed;
  const indexFile = join(dir, "index");
  const git = (args: string[]) => gitIn(cwd, args, indexFile);
  try {
    const diff = await readGitDiff(cwd, baseSha, headSha, indexFile);
    if (!diff) return;
    const selected = select(diff, request);
    if (!selected) return;
    await git(["read-tree", baseSha]);
    if (selected.length) {
      const patch = join(dir, "selection.patch");
      await writeFile(patch, selected);
      await git(["apply", "--cached", "--whitespace=nowarn", patch]);
    }
    const tree = (await git(["write-tree"])).toString().trim();
    if (!gitId.test(tree)) return;
    for (const sha of [headSha, baseSha]) {
      if ((await git(["rev-parse", `${sha}^{tree}`])).toString().trim() === tree) return sha;
    }
    // Unreferenced object only. Publication and branch updates belong to the coordinator.
    const commit = (
      await git(["commit-tree", tree, "-p", baseSha, "-m", "Select reviewed changes"])
    )
      .toString()
      .trim();
    return gitId.test(commit) ? commit : undefined;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Check the current snapshot after slow Git/repair work. The host fences the final write. */
export function matchesRevision(run: RunDetailResponse, reviewed: PatchRevision, change: Change) {
  return (
    !TERMINAL.has(run.run.status) &&
    reviewed.runId === run.run.id &&
    reviewed.hash === change.hash &&
    reviewed.baseSha === change.git.baseSha &&
    reviewed.headSha === change.git.headSha &&
    gitChangeHash(change.git) === change.hash
  );
}

export async function selectPatch(
  source: Pick<ReadModelSource, "getRun">,
  host: PatchHost,
  run: RunDetailResponse,
  actor: Principal,
  request: PatchSelectionRequest,
): Promise<PatchSelectionResult> {
  const change = currentChange(run);
  const { reviewed, acceptedIds, includedIds } = request;
  if (!change || !matchesRevision(run, reviewed, change)) return conflict;
  const cwd = await host.repository(change.git.repo);
  if (!cwd) return { ok: false, error: "repository unavailable" };
  const head = await reconstruct(cwd, request).catch(() => undefined);
  if (!head) return { ok: false, error: "invalid or inapplicable hunk selection" };
  const latest = await source.getRun(reviewed.runId, actor);
  const current = latest && currentChange(latest);
  if (!latest || !current || !matchesRevision(latest, reviewed, current)) return conflict;
  if (head === current.git.headSha) return { ok: true, artifact: current, revision: reviewed };
  const update = replacement(latest, current, head, actor);
  if (!(await host.replaceRevision({ ...update, selection: { acceptedIds, includedIds } })))
    return conflict;
  return { ok: true, artifact: update.artifact, revision: revision(run.run.id, update.artifact) };
}
