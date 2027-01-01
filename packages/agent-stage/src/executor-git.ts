import type {
  AgentStageRequest,
  GitProxy,
  GitPushRecord,
  GitSession,
  Result,
} from "@agentrail/workflow";
import { fail, messageOf, ok, type Step } from "./errors.ts";
import type { Attempt } from "./executor-attempt.ts";
import { commitAll, push, remoteTip } from "./git.ts";
import { stageAccess } from "./permissions.ts";
import { sessionUrlSecrets } from "./secrets.ts";
import { signOffHistory } from "./sign-off.ts";

export const DEFAULT_BOT_IDENTITY = {
  name: "agentrail-factory[bot]",
  email: "factory-bot@agentrail.invalid",
};

export async function openGitSession(
  this: Attempt,
  reach: "loopback" | "docker",
  ttlMs: number,
): Promise<Step<GitSession>> {
  const { request, deps } = this;
  const credential = async (signal: AbortSignal) => {
    const got = await this.wait("git_proxy_timeout", "resolve git credential", () =>
      deps.gitCredential(request.repo.slug, AbortSignal.any([signal, this.halt.signal])),
    );
    if (got.ok) this.guard.addCredential(got.value.token);
    return got;
  };
  let opened: Result<GitSession>;
  try {
    opened = await this.wait("git_proxy_timeout", "open git session", () =>
      this.provision(
        () =>
          deps.gitProxy.open({
            runId: request.runId,
            stage: request.stage,
            repo: request.repo.slug,
            upstream: request.repo.cloneUrl,
            pushRefs:
              stageAccess(request) === "workspace_write" && request.pushRef
                ? [request.pushRef]
                : [],
            credential,
            expiresAt: this.clock() + ttlMs,
            reach,
          }),
        (result) => result.ok && deps.gitProxy.close(result.value.id),
      ),
    );
  } catch (error) {
    return fail("git_proxy_failed", `can't open a git session: ${messageOf(error)}`, true);
  }
  if (!opened.ok) {
    return fail(
      "git_proxy_failed",
      `can't open a git session: ${opened.error.code}: ${opened.error.message}`,
      true,
    );
  }
  const session = opened.value;
  this.gitSession = session;
  for (const secret of sessionUrlSecrets(session.remoteUrl)) this.guard.addRedaction(secret);
  return ok(session);
}

/** Any push the proxy refused in this session fails the attempt: the agent tried to push elsewhere. */
export async function refusedPushes(this: Attempt, cleaning = false): Promise<Step<void>> {
  const session = this.gitSession;
  if (!session) return ok(undefined);
  let records: Awaited<ReturnType<GitProxy["pushes"]>>;
  try {
    const read = () => this.deps.gitProxy.pushes(session.id);
    if (cleaning) {
      const audited = await this.cleanup("read git proxy push records", read, "git_proxy_timeout");
      if (!audited.ok) return audited;
      records = audited.value;
    } else {
      records = await this.wait("git_proxy_timeout", "read push records", read);
    }
  } catch (error) {
    return fail("git_proxy_failed", `can't read the session's pushes: ${messageOf(error)}`, true);
  }
  if (!records.ok)
    return fail(
      "git_proxy_failed",
      `can't read the session's pushes: ${records.error.message}`,
      true,
    );
  let count = 0;
  const sample: GitPushRecord[] = [];
  let last: GitPushRecord | undefined;
  // Every distinct reason is named (a small, fixed set of codes, each at most 40 characters),
  // so the run's record says every kind of push the agent tried even when examples are capped.
  const reasons = new Set<string>();
  for (const record of records.value) {
    if (record.accepted) continue;
    count++;
    if (record.reason && reasons.size < 16) reasons.add(record.reason.slice(0, 40));
    if (sample.length < 3 && !sample.some((r) => r.reason === record.reason)) sample.push(record);
    else last = record;
  }
  if (count) {
    // factory-net's final record reports how many updates exceeded its evidence budget.
    if (last) sample.push(last);
    const details = sample.map((r) => {
      const reason = r.reason ? ` (${r.reason.slice(0, 120)})` : "";
      return `a push to ${r.ref.slice(0, 180)}${reason}`;
    });
    const more =
      count > sample.length ? `, plus ${count - sample.length} more refusal records` : "";
    const why = reasons.size ? `. Reasons: ${[...reasons].sort().join(", ")}` : "";
    return fail("push_refused", `the git proxy refused ${details.join(", ")}${more}${why}`, false);
  }
  return ok(undefined);
}

/**
 * Commits what the agent left, makes every commit pass the DCO rule (`signOffHistory`), pushes
 * to `pushRef` and confirms the push with the proxy.
 */
export async function pushChange(
  this: Attempt,
  message: string,
): Promise<Step<{ headSha: string } | undefined>> {
  this.setStep("push");

  const { request } = this;
  const git = this.git;
  const session = this.gitSession;
  if (!git || !session || !request.pushRef) return ok(undefined);
  if (stageAccess(request) !== "workspace_write")
    return fail("push_refused", "a read-only stage cannot push", false);
  const identity = this.deps.botIdentity ?? DEFAULT_BOT_IDENTITY;
  const committed = await commitAll(git, {
    base: this.checkedOut?.start ?? request.repo.baseSha,
    message,
    identity,
    ...(this.setupDirectories ? { setup: this.setupDirectories } : {}),
  });
  if (!committed.ok) return committed;
  if (committed.value === request.repo.baseSha) return ok(undefined);
  const expected = this.checkedOut?.continued;
  // The DCO rule CI enforces on the pull request, on exactly what is about to be pushed.
  const signed = await signOffHistory(git, {
    base: request.repo.baseSha,
    head: committed.value,
    identity,
    ...(expected ? { pushed: expected } : {}),
  });
  if (!signed.ok) return signed;
  if (signed.value.added > 0) {
    const count = signed.value.added;
    this.notes.push(
      `Added the factory's Signed-off-by to ${count} commit${count === 1 ? "" : "s"} the agent made without one.`,
    );
  }
  const headSha = signed.value.head;
  if (headSha === expected) {
    // An up-to-date push creates no receive-pack record in this new session.
    const current = await remoteTip(git, session.remoteUrl, request.pushRef);
    if (!current.ok) return current;
    if (current.value !== expected)
      return fail("push_unconfirmed", "the previous push moved", true);
    const refused = await this.refusedPushes();
    return refused.ok ? ok({ headSha }) : refused;
  }
  const pushed = await push(git, {
    remoteUrl: session.remoteUrl,
    ref: request.pushRef,
    expected,
  });
  const refused = await this.refusedPushes();
  if (!refused.ok) return refused;
  if (pushed.code !== 0) {
    return fail(
      "push_failed",
      `git push failed: ${pushed.error ?? (pushed.stderr.trim() || `exit ${pushed.code}`)}`,
      true,
    );
  }
  const records = await this.wait("git_proxy_timeout", "confirm push", () =>
    this.deps.gitProxy.pushes(session.id),
  );
  if (!records.ok)
    return fail(
      "git_proxy_failed",
      `can't read the session's pushes: ${records.error.message}`,
      true,
    );
  const last = [...records.value].reverse().find((r) => r.ref === request.pushRef);
  if (!last?.accepted || last.newSha !== headSha) {
    return fail(
      "push_unconfirmed",
      `the git proxy has no accepted push of ${headSha} to ${request.pushRef}${last ? ` (last: ${last.newSha})` : ""}`,
      true,
    );
  }
  return ok({ headSha });
}

/** Before the box goes away mid-work (a question, a budget stop): push what the agent has. */
export async function saveWork(this: Attempt): Promise<Step<void>> {
  if (
    stageAccess(this.request) !== "workspace_write" ||
    !this.request.pushRef ||
    this.halt.signal.aborted
  ) {
    return ok(undefined);
  }
  // Stopped during runner setup: the agent has done nothing yet, and what setup left is not
  // excluded from git, so committing now would push setup's files.
  if (this.setupPending) return ok(undefined);
  const saved = await this.pushChange(
    `factory: work in progress\n\nFactory-Run: ${this.request.runId}\nFactory-Stage: ${this.request.stage.id} (attempt ${this.request.stage.attempt})\n`,
  );
  return saved.ok ? ok(undefined) : saved;
}

export function branchName(request: AgentStageRequest): string {
  return request.pushRef
    ? request.pushRef.replace(/^refs\/heads\//, "")
    : `factory/${request.runId}/${request.stage.id}`;
}
