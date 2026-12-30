import type {
  ChangeKey,
  ForgeChange,
  ForgeClient,
  ForgeComment,
  ForgeFile,
  ForgeIdentity,
  ForgeReviewEvent,
  ForgeStatus,
  OpenChange,
  SourceFence,
} from "./contract.ts";
import {
  array,
  bind,
  digest,
  type ForgeConnection,
  ForgeHttpError,
  http,
  identityKey,
  type JsonObject,
  normalizedTime,
  object,
  positiveId,
  sha,
  statusKey,
  str,
  text,
  uuid,
} from "./http.ts";

export function bitbucketIdentity(value: unknown): ForgeIdentity {
  const user = object(value);
  const accountUuid = uuid(user.uuid);
  return {
    kind: "bitbucket",
    accountUuid,
    login: text(user.nickname ?? user.username ?? user.display_name) || accountUuid,
  };
}
/** Whether a branch-restriction glob covers `branch`: `*` within a segment, `**` across them. */
export function globCovers(pattern: string, branch: string, loose = false) {
  if (!pattern) return false;
  // Track which branch offsets the pattern so far can end at, so the work stays bounded by
  // pattern length times branch length whatever the wildcards (a regex would backtrack).
  let reach = new Array<boolean>(branch.length + 1).fill(false);
  reach[0] = true;
  for (let p = 0; p < pattern.length; p++) {
    const next = new Array<boolean>(branch.length + 1).fill(false);
    if (pattern[p] === "*") {
      const any = loose || pattern[p + 1] === "*";
      if (pattern[p + 1] === "*") p++;
      for (let i = 0, open = false; i <= branch.length; i++) {
        if (reach[i]) open = true;
        next[i] = open;
        if (!any && branch[i] === "/") open = false;
      }
    } else {
      for (let i = 0; i < branch.length; i++)
        next[i + 1] = reach[i] === true && branch[i] === pattern[p];
    }
    reach = next;
  }
  return reach[branch.length] === true;
}
function html(item: JsonObject) {
  return str(object(object(item.links).html).href);
}
function count(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw Error("Invalid Bitbucket diff count");
  return value;
}
function file(item: JsonObject): ForgeFile {
  const status = item.status;
  const normalized =
    status === "removed"
      ? "removed"
      : status === "renamed"
        ? "renamed"
        : status === "added" || status === "copied"
          ? "added"
          : status === "modified"
            ? "modified"
            : undefined;
  if (!normalized) throw Error("Unknown Bitbucket diff status");
  return {
    path: str(object(item.new ?? item.old).path),
    status: normalized,
    ...(normalized === "renamed" && { previousPath: str(object(item.old).path) }),
    added: count(item.lines_added),
    removed: count(item.lines_removed),
  };
}

export function createBitbucketClient(options: ForgeConnection & { workspaceId: string }) {
  const binding = bind({ ...options.binding, repoId: uuid(options.binding.repoId) });
  if (binding.origin !== "https://bitbucket.org") throw Error("Unexpected Bitbucket Cloud origin");
  const repoId = binding.repoId;
  const workspace = uuid(options.workspaceId);
  const api = http(
    options,
    `https://api.bitbucket.org/2.0/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repoId)}/`,
    "Authorization",
  );
  const collection = "pullrequests";
  function path(key: ChangeKey) {
    if (key.repoId !== repoId) throw Error("Unexpected Bitbucket repository");
    return `${collection}/${positiveId(key.number)}`;
  }
  function assertRepo(pr: JsonObject) {
    if (uuid(object(object(pr.destination).repository).uuid) !== repoId)
      throw Error("Unexpected Bitbucket destination");
    return pr;
  }
  async function rawChange(key: ChangeKey, signal?: AbortSignal) {
    const pr = assertRepo(await api.data(path(key), { signal }));
    if (pr.id !== key.number) throw Error("Unexpected Bitbucket pull request");
    return pr;
  }
  function participants(pr: JsonObject) {
    return pr.participants == null ? [] : array(pr.participants).map(object);
  }
  async function resolveCommit(value: unknown, signal?: AbortSignal): Promise<string> {
    const hash = str(value);
    if (!/^[a-f0-9]{7,39}$/.test(hash)) return sha(hash);
    const full = sha((await api.data(`commit/${hash}`, { signal })).hash);
    if (!full.startsWith(hash)) throw Error("Bitbucket commit hash does not match its prefix");
    return full;
  }
  async function normalize(pr: JsonObject, signal?: AbortSignal): Promise<ForgeChange> {
    assertRepo(pr);
    const source = object(pr.source),
      destination = object(pr.destination);
    const raw = pr.state;
    if (raw !== "OPEN" && raw !== "MERGED" && raw !== "DECLINED" && raw !== "SUPERSEDED")
      throw Error("Unexpected Bitbucket PR state");
    const revision = normalizedTime(pr.updated_on);
    const [head, base, landed] = await Promise.all([
      resolveCommit(object(source.commit).hash, signal),
      resolveCommit(object(destination.commit).hash, signal),
      pr.merge_commit == null ? undefined : resolveCommit(object(pr.merge_commit).hash, signal),
    ]);
    return {
      repoId,
      number: positiveId(pr.id),
      head,
      base,
      headRef: str(object(source.branch).name),
      baseRef: str(object(destination.branch).name),
      sourceRepoId: source.repository == null ? null : uuid(object(source.repository).uuid),
      state: raw === "OPEN" ? "open" : raw === "MERGED" ? "merged" : "closed",
      title: str(pr.title),
      body: text(pr.description),
      url: html(pr),
      draft: pr.draft === true,
      autoMerge: pr.queued !== false,
      checks: "unknown",
      approvals: participants(pr)
        .filter((p) => p.approved === true)
        .map((p) => identityKey(bitbucketIdentity(p.user))),
      ...(pr.author != null && { author: bitbucketIdentity(pr.author) }),
      ...(landed && { landed }),
      ...(revision && { revision }),
    };
  }
  async function readChangeState(key: ChangeKey, signal?: AbortSignal) {
    return normalize(await rawChange(key, signal), signal);
  }
  async function sameSnapshot(before: ForgeChange, signal?: AbortSignal) {
    const after = await readChangeState(before, signal);
    if (
      before.head !== after.head ||
      before.base !== after.base ||
      before.revision !== after.revision ||
      before.baseRef !== after.baseRef
    )
      throw Error("Bitbucket pull request changed during the read");
  }
  async function readBranch(ref: string, signal?: AbortSignal) {
    const branch = await api.data(`refs/branches/${encodeURIComponent(str(ref))}`, { signal });
    if (branch.name !== ref) throw Error("Unexpected Bitbucket branch");
    return resolveCommit(object(branch.target).hash, signal);
  }
  async function readBranchForMerge(change: ForgeChange, signal?: AbortSignal) {
    const branch = await api.data(`refs/branches/${encodeURIComponent(change.baseRef)}`, {
      signal,
    });
    if (branch.name !== change.baseRef || !array(branch.merge_strategies).includes("fast_forward"))
      throw Error("Bitbucket destination must support fast-forward");
    const base = await resolveCommit(object(branch.target).hash, signal);
    return { base, head: await readBranch(change.headRef, signal) };
  }
  /**
   * Who may change the source branch, from the repository's branch restrictions. Bitbucket Cloud
   * cannot pin the merged commit, so a merge is only safe when nobody but the factory can move
   * the source between the last read and the merge, by a push or by merging a pull request into it.
   * Evidence and grants are read in opposite directions, so an unclear rule always fails closed:
   * a restriction counts as evidence only when its glob certainly covers the branch (`*` stays
   * within one path segment, `**` crosses them), while every rule that might cover it, including
   * branching-model rules, adds its users to the possible writers. Any group or pipeline exemption
   * on such a rule leaves the writers unknown.
   */
  async function readSourceFence(ref: string, signal?: AbortSignal): Promise<SourceFence> {
    const name = str(ref);
    const rules = await api.pages("branch-restrictions?pagelen=100", signal);
    const certain = (kind: string) =>
      rules.some(
        (rule) =>
          rule.kind === kind &&
          rule.branch_match_kind === "glob" &&
          globCovers(text(rule.pattern), name),
      );
    const grants = rules.filter(
      (rule) =>
        (rule.kind === "push" || rule.kind === "restrict_merges") &&
        (rule.branch_match_kind !== "glob" || globCovers(text(rule.pattern), name, true)),
    );
    const listed = (value: unknown) => (value == null ? [] : array(value));
    const known =
      certain("push") &&
      certain("restrict_merges") &&
      grants.every(
        (rule) =>
          listed(rule.groups).length === 0 && listed(rule.pipelines_source_branches).length === 0,
      );
    return {
      writers: known
        ? grants.flatMap((rule) => listed(rule.users).map((user) => bitbucketIdentity(user)))
        : undefined,
      forcePushBlocked: certain("force"),
      deleteBlocked: certain("delete"),
    };
  }
  function decodeComment(comment: JsonObject): ForgeComment {
    const revision = normalizedTime(comment.updated_on ?? comment.created_on);
    return {
      id: positiveId(comment.id),
      body: text(object(comment.content ?? {}).raw),
      ...(comment.user != null && { author: bitbucketIdentity(comment.user) }),
      ...(revision && { revision }),
    };
  }
  async function listComments(key: ChangeKey, signal?: AbortSignal) {
    return (await api.pages(`${path(key)}/comments?pagelen=100`, signal))
      .filter((comment) => !comment.deleted)
      .map(decodeComment);
  }
  async function openChange(change: OpenChange, signal?: AbortSignal) {
    return normalize(
      await api.data(collection, {
        method: "POST",
        signal,
        body: {
          title: change.title,
          description: change.body,
          source: { branch: { name: change.headRef } },
          destination: { branch: { name: change.baseRef } },
          close_source_branch: false,
        },
      }),
      signal,
    );
  }
  async function publishStatus(status: ForgeStatus, signal?: AbortSignal) {
    const key = statusKey(status.runId, status.stageId);
    const state = { pending: "INPROGRESS", passed: "SUCCESSFUL", failed: "FAILED" }[status.state];
    const path = `commit/${sha(status.sha)}/statuses/build`;
    // A delayed initial status must not replace a terminal result.
    if (state === "INPROGRESS") {
      try {
        const previous = await api.data(`${path}/${key}`, { signal });
        if (previous.key !== key) throw Error("Unexpected Bitbucket status receipt");
        if (["SUCCESSFUL", "FAILED", "STOPPED"].includes(text(previous.state))) return key;
      } catch (error) {
        if (!(error instanceof ForgeHttpError) || error.status !== 404) throw error;
      }
    }
    const item = await api.data(path, {
      method: "POST",
      signal,
      body: {
        key,
        state,
        name: [...status.name].slice(0, 255).join(""),
        url: status.url,
        description: [...(status.description ?? "")].slice(0, 255).join(""),
        // Bitbucket ties a status to a pull request by its source branch.
        ...(status.ref && { refname: status.ref.replace(/^refs\/heads\//, "") }),
      },
    });
    if (item.key !== key || item.state !== state)
      throw Error("Unexpected Bitbucket status receipt");
    return key;
  }
  return {
    kind: "bitbucket",
    binding,
    guarantees: { openChange: "lookup", comment: "lookup", merge: "idempotent", revert: "lookup" },
    statusGuarantee: "idempotent",
    async readChange(key: ChangeKey, signal?: AbortSignal) {
      const change = await readChangeState(key, signal);
      const states = (await api.pages(`commit/${change.head}/statuses?pagelen=100`, signal)).map(
        (item) => item.state,
      );
      await sameSnapshot(change, signal);
      const checks = states.some((s) => s === "FAILED" || s === "STOPPED")
        ? "failed"
        : !states.length
          ? "unknown"
          : states.every((s) => s === "SUCCESSFUL")
            ? "passed"
            : "pending";
      return { ...change, checks };
    },
    readChangeState,
    async listCommits(key: ChangeKey, signal?: AbortSignal) {
      const before = await readChangeState(key, signal);
      // author.user links an account to email metadata. It doesn't authenticate the committer.
      const commits = (await api.pages(`${path(key)}/commits?pagelen=100`, signal)).map((item) => ({
        sha: sha(item.hash),
      }));
      await sameSnapshot(before, signal);
      return commits;
    },
    async listFiles(key: ChangeKey, signal?: AbortSignal) {
      const before = await readChangeState(key, signal);
      const files = (await api.pages(`${path(key)}/diffstat?pagelen=100`, signal)).map(file);
      await sameSnapshot(before, signal);
      return files;
    },
    async findByHead(ref: string, signal?: AbortSignal) {
      const params = new URLSearchParams({
        pagelen: "50",
        q: `source.branch.name = ${JSON.stringify(ref)}`,
      });
      for (const state of ["OPEN", "MERGED", "DECLINED", "SUPERSEDED"])
        params.append("state", state);
      const changes = (await api.pages(`${collection}?${params}`, signal)).filter((pr) => {
        assertRepo(pr);
        const source = object(pr.source);
        return (
          source.repository != null &&
          uuid(object(source.repository).uuid) === repoId &&
          object(source.branch).name === ref
        );
      });
      return Promise.all(changes.map((pr) => normalize(pr, signal)));
    },
    async reviews(key: ChangeKey, signal?: AbortSignal) {
      const pr = await rawChange(key, signal);
      const before = await normalize(pr, signal);
      const comments = await listComments(key, signal);
      await sameSnapshot(before, signal);
      const event = (
        kind: ForgeReviewEvent["kind"],
        actor: ForgeIdentity,
        id: string,
        body?: string,
        occurredAt?: string,
      ): ForgeReviewEvent => ({
        id: digest(repoId, String(key.number), before.head, kind, id),
        kind,
        actor,
        change: key,
        head: before.head,
        ...(body !== undefined && { body }),
        ...(occurredAt && { occurredAt }),
      });
      return [
        ...participants(pr).flatMap((p) => {
          const kind =
            p.state === "changes_requested"
              ? "changes_requested"
              : p.approved === true
                ? "approved"
                : undefined;
          if (!kind) return [];
          const user = bitbucketIdentity(p.user);
          return [
            event(kind, user, identityKey(user), undefined, normalizedTime(p.participated_on)),
          ];
        }),
        ...comments.map((comment) => {
          if (!comment.author) throw Error("Missing Bitbucket comment author");
          return event(
            "comment",
            comment.author,
            String(comment.id),
            comment.body,
            comment.revision,
          );
        }),
      ];
    },
    publishStatus,
    readBranch,
    readBranchForMerge,
    readSourceFence,
    openChange,
    listComments,
    async comment(key: ChangeKey, body: string, signal?: AbortSignal) {
      return decodeComment(
        await api.data(`${path(key)}/comments`, {
          method: "POST",
          signal,
          body: { content: { raw: body } },
        }),
      );
    },
    async merge(change: ForgeChange, signal?: AbortSignal) {
      return normalize(
        await api.data(`${path(change)}/merge`, {
          method: "POST",
          signal,
          body: { merge_strategy: "fast_forward", close_source_branch: false },
        }),
        signal,
      );
    },
    revert: openChange,
    readRawChange: rawChange,
    resolveCommit,
    async pollPage(
      resource: "pullrequests" | "issues",
      next?: string,
      etag?: string,
      signal?: AbortSignal,
    ) {
      const params = new URLSearchParams({ pagelen: "50", sort: "-updated_on" });
      if (resource === "pullrequests")
        for (const state of ["OPEN", "MERGED", "DECLINED", "SUPERSEDED"])
          params.append("state", state);
      const first = `${resource}?${params}`;
      const page = await api.page(next ?? first, { etag, signal }, api.pathname(first));
      for (const item of page.items) if (resource === "pullrequests") assertRepo(item);
      return page;
    },
  } satisfies ForgeClient & {
    readChangeState: typeof readChangeState;
    readBranchForMerge: typeof readBranchForMerge;
    readSourceFence: typeof readSourceFence;
    readRawChange: typeof rawChange;
    resolveCommit: typeof resolveCommit;
    pollPage: unknown;
  };
}
