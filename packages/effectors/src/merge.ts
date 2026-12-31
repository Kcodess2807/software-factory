import {
  applied,
  array,
  boolean,
  type Context,
  fail,
  graphql,
  object,
  string,
  transportError,
} from "./github.ts";
import { branch, graphPull, markReadyPull, mutationInput, readPull } from "./pulls.ts";

function queueEntry(value: unknown) {
  const entry = object(value);
  return {
    id: string(entry.id),
    headSha: entry.headCommit == null ? undefined : string(object(entry.headCommit).oid),
  };
}

const headMoved = () =>
  fail("head_moved", "The pull request head moved. A new version requires a new approval.");

const passingConclusions = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const pendingRunStatuses = new Set(["QUEUED", "IN_PROGRESS", "PENDING", "REQUESTED", "WAITING"]);
// Quoted check names can themselves contain words like "merge conflicts".
const obviousBlocker =
  /\b(?:merge conflicts?|conflicting files?|still a draft|draft pull request|approving reviews? (?:is|are) required|requires? (?:an? |\d+ )?(?:approving |code owner )?reviews?)\b/i;

function checkRollup(after?: string) {
  return `statusCheckRollup {
    contexts(first: 100${after === undefined ? "" : ", after: $after"}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        ... on CheckRun { name isRequired(pullRequestNumber: $number) status conclusion }
        ... on StatusContext { context isRequired(pullRequestNumber: $number) state }
      }
    }
  }`;
}

function checkPage(value: unknown) {
  if (value === null) return { pending: [], failed: [], after: undefined };
  const contexts = object(object(value).contexts);
  const page = object(contexts.pageInfo);
  const pending: string[] = [];
  const failed: string[] = [];
  for (const node of array(contexts.nodes)) {
    const check = object(node);
    if (!boolean(check.isRequired)) continue;
    if (check.state !== undefined) {
      const name = string(check.context);
      switch (check.state) {
        case "SUCCESS":
          break;
        case "PENDING":
        case "EXPECTED":
          pending.push(name);
          break;
        case "ERROR":
        case "FAILURE":
          failed.push(name);
          break;
        default:
          throw Error();
      }
    } else {
      const name = string(check.name);
      const status = string(check.status);
      if (status === "COMPLETED") {
        if (!passingConclusions.has(string(check.conclusion))) failed.push(name);
      } else if (pendingRunStatuses.has(status)) pending.push(name);
      else throw Error();
    }
  }
  return { pending, failed, after: boolean(page.hasNextPage) ? string(page.endCursor) : undefined };
}

function mergeStatus(pr: Record<string, unknown>) {
  return {
    id: string(pr.id),
    pull: graphPull(pr),
    base: string(pr.baseRefName),
    baseSha: string(pr.baseRefOid),
    draft: boolean(pr.isDraft),
    merged: boolean(pr.merged),
    mergeSha: pr.mergeCommit === null ? undefined : string(object(pr.mergeCommit).oid),
  };
}

function mergedResult({
  pull,
  mergeSha,
}: Pick<ReturnType<typeof mergeStatus>, "pull" | "mergeSha">) {
  return mergeSha
    ? applied({ ...pull, status: "merged", mergeSha })
    : fail("merge_commit_pending", "GitHub has not returned the merge commit", true);
}

function reconcileMerge(
  status: ReturnType<typeof mergeStatus>,
  git: NonNullable<Context["request"]["change"]>["git"],
  alreadyQueued = false,
) {
  if (status.pull.headSha !== git.headSha) return headMoved();
  if (status.base !== branch(git.baseRef))
    return fail(
      "base_moved",
      "The pull request base branch changed. A new version requires a new approval.",
    );
  if (status.merged) return mergedResult(status);
  if (!alreadyQueued && status.baseSha !== git.baseSha)
    return fail(
      "base_moved",
      "The pull request base commit changed. A new version requires a new approval.",
    );
}

async function classifyRefusal(
  context: Context,
  number: number,
  git: NonNullable<Context["request"]["change"]>["git"],
  refusal: string,
) {
  const read = (kind?: "head" | "merge", after?: string) =>
    readPull(
      context,
      `baseRefName baseRefOid isDraft state mergeStateStatus reviewDecision merged mergeCommit { oid }
        ${kind === "merge" ? "" : checkRollup(after)}
        potentialMergeCommit { oid ${kind === "head" ? "" : checkRollup(after)} }`,
      (pr) => {
        const commit =
          pr.potentialMergeCommit === null ? undefined : object(pr.potentialMergeCommit);
        return {
          ...mergeStatus(pr),
          state: string(pr.state),
          mergeState: string(pr.mergeStateStatus),
          review: pr.reviewDecision === null ? null : string(pr.reviewDecision),
          mergeOid: commit && string(commit.oid),
          headPage: kind === "merge" ? undefined : checkPage(pr.statusCheckRollup),
          mergePage: kind === "head" || !commit ? undefined : checkPage(commit.statusCheckRollup),
        };
      },
      number,
      after,
    );
  const indeterminate = () =>
    fail(
      "merge_state_pending",
      `GitHub has not confirmed why the direct merge was refused. ${refusal}`,
      true,
    );
  const failure = (names: string[]) =>
    fail("not_mergeable", `Required checks failed (${names.join(", ")}).`);

  const initial = await read();
  if (!initial.ok) return { ...initial, retryable: true };
  const status = initial.value;
  const resolved = reconcileMerge(status, git);
  if (resolved) return resolved;
  if (/\bbase branch was modified\b/i.test(refusal)) return fail("not_mergeable", refusal, true);
  if (
    status.state !== "OPEN" ||
    status.draft ||
    (status.review !== null && status.review !== "APPROVED") ||
    ["DIRTY", "BEHIND", "DRAFT"].includes(status.mergeState)
  )
    return fail("not_mergeable", refusal);

  const pending = new Set<string>();
  for (const kind of ["head", "merge"] as const) {
    let page = kind === "head" ? status.headPage : status.mergePage;
    const cursors = new Set<string>();
    while (page) {
      if (page.failed.length) return failure(page.failed);
      for (const name of page.pending) pending.add(name);
      if (!page.after) break;
      if (cursors.has(page.after)) return indeterminate();
      cursors.add(page.after);
      const next = await read(kind, page.after);
      if (!next.ok) return { ...next, retryable: true };
      const resolved = reconcileMerge(next.value, git);
      if (resolved) return resolved;
      if (
        next.value.mergeState !== status.mergeState ||
        next.value.state !== status.state ||
        next.value.draft !== status.draft ||
        next.value.review !== status.review ||
        next.value.mergeOid !== status.mergeOid
      )
        return indeterminate();
      page = kind === "head" ? next.value.headPage : next.value.mergePage;
    }
  }
  if (status.mergeState !== "BLOCKED") return indeterminate();
  return fail(
    "checks_pending",
    pending.size ? `Required checks still pending (${[...pending].join(", ")}).` : refusal,
    true,
  );
}

export async function merge(context: Context) {
  const {
    request,
    options: { client },
    path,
    signal,
  } = context;
  const { change, approval } = request;
  if (!approval?.approvalId)
    return fail("approval_required", "Merging requires a satisfied approval");
  if (!change) return fail("change_required", "Merging requires a git change");
  if (!approval.bindsTo.some(({ name, hash }) => name === change.name && hash === change.hash))
    return fail("stale_approval", "The approval does not bind this change");

  const method = request.params.method ?? "merge";
  if (method !== "merge" && method !== "squash" && method !== "rebase")
    return fail("invalid_params", "The merge method must be merge, squash, or rebase");

  const read = (number?: number) =>
    readPull(
      context,
      "baseRefName baseRefOid isDraft merged mergeCommit { oid } mergeQueue { id } mergeQueueEntry { id headCommit { oid } } autoMergeRequest { enabledAt }",
      (pr) => ({
        ...mergeStatus(pr),
        needsQueue: pr.mergeQueue !== null && !!string(object(pr.mergeQueue).id),
        entry: pr.mergeQueueEntry === null ? undefined : queueEntry(pr.mergeQueueEntry),
        autoMerge: pr.autoMergeRequest !== null,
      }),
      number,
    );
  let status = await read();
  if (!status.ok) return status;
  if (status.value.autoMerge && !status.value.merged) {
    const disabled = await graphql(
      context,
      `mutation EffectDisableAutoMerge($input: DisablePullRequestAutoMergeInput!) {
        disablePullRequestAutoMerge(input: $input) {
          pullRequest { autoMergeRequest { enabledAt } }
        }
      }`,
      { input: mutationInput(context, status.value.id) },
      (data) =>
        object(object(data.disablePullRequestAutoMerge).pullRequest).autoMergeRequest === null,
    );
    // A concurrent disable or merge can make the mutation fail. Reconcile with the PR.
    status = await read(status.value.pull.number);
    if (!status.ok) return status;
    if (status.value.autoMerge && !status.value.merged)
      return disabled.ok
        ? fail("auto_merge_active", "GitHub still reports auto-merge enabled.", true)
        : disabled;
  }
  const { headSha } = change.git;
  if (status.value.draft && !status.value.entry && !status.value.merged) {
    const stale = reconcileMerge(status.value, change.git);
    if (stale) return stale;
    const number = status.value.pull.number;
    const ready = await markReadyPull(context, status.value.id, number);
    if (!ready.ok) return ready;
    if (ready.value.headSha !== headSha) return headMoved();
    // The draft transition can trigger automation. Re-read the base and queue before dispatch.
    status = await read(number);
    if (!status.ok) return status;
    if (!status.value.merged && (status.value.draft || status.value.autoMerge))
      return fail("merge_state_changed", "The pull request changed while marking it ready.", true);
  }
  const { pull, needsQueue, entry } = status.value;
  // A queue entry is already pinned to its head; its base may move while queued.
  const resolved = reconcileMerge(status.value, change.git, entry !== undefined);
  if (resolved) return resolved;
  if (entry) {
    if (!entry.headSha)
      return fail("queue_head_pending", "GitHub has not returned the queued head", true);
    if (entry.headSha !== headSha) return headMoved();
    return applied({ ...pull, status: "queued", queueEntryId: entry.id });
  }

  // Reconcile previous deliveries first. Only a new write needs live review authority.
  const refusal = await context.options.verifyMergeApproval?.(request, pull.number, signal);
  if (refusal) return refusal;
  if (needsQueue) {
    const queued = await graphql(
      context,
      `mutation EffectEnqueue($input: EnqueuePullRequestInput!) {
        enqueuePullRequest(input: $input) { mergeQueueEntry { id } }
      }`,
      { input: { ...mutationInput(context, status.value.id), expectedHeadOid: headSha } },
      (data) => string(object(object(data.enqueuePullRequest).mergeQueueEntry).id),
    );
    if (!queued.ok) {
      if (
        queued.error.code === "github_graphql" &&
        /\bhead\b.*(?:changed|moved|match|stale)/i.test(queued.error.message)
      )
        return headMoved();
      return queued;
    }
    return applied({ ...pull, status: "queued", queueEntryId: queued.value });
  }

  const result = await client.request(
    `${path}/pulls/${pull.number}/merge`,
    (value) => {
      const result = object(value);
      return boolean(result.merged)
        ? { merged: true as const, sha: string(result.sha) }
        : { merged: false as const, message: string(result.message) };
    },
    { method: "PUT", body: { sha: headSha, merge_method: method }, signal },
  );
  if (!result.ok) {
    if (result.error.status === 405) {
      const message = result.error.message;
      if (obviousBlocker.test(message.replace(/"[^"\r\n]*"/g, "")))
        return fail("not_mergeable", message);
      return classifyRefusal(context, pull.number, change.git, message);
    }
    if (result.error.status === 409) return headMoved();
    return transportError(result.error);
  }
  return result.value.merged
    ? applied({ ...pull, status: "merged", mergeSha: result.value.sha })
    : fail("not_mergeable", result.value.message);
}
