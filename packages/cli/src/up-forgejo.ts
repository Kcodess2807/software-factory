/**
 * `factory up --agents --forge forgejo` (#94): the repository, bot, Git credential and effectors
 * of a Forgejo repository, beside GitLab's in up-forge.ts. The token comes from FORGEJO_TOKEN.
 *
 * Merges refuse (`merge_policy`) until the coordinator supplies Forgejo's durable merge journal
 * and a provider-fenced merge permit; reverts refuse until a revert backend is supplied.
 */
import { createForgejoEffectors } from "@agentrail/effectors";
import { createForgejoAdapter, type ForgeBinding, type ForgeIdentity } from "@agentrail/forges";
import type { GitAuth } from "@agentrail/verify";
import type { Effector, RepoInfo } from "@agentrail/workflow";
import type { BotIdentity } from "./up-github.ts";

export const FORGEJO_TOKEN_ENV = "FORGEJO_TOKEN";

export type ForgeFetch = (url: URL, init: RequestInit) => Promise<Response>;

/**
 * What a header value may carry: printable latin-1, space and tab. The transport quotes the
 * offending value in its rejection (after trimming trailing whitespace), so a token outside
 * this set would leak into the startup error; it is refused before any request instead (#94).
 */
export const TOKEN_AS_HEADER = /^[\t\x20-\x7e\xa0-\xff]*$/;

export type ForgejoForge = {
  kind: "forgejo";
  origin: string;
  host: string;
  binding: ForgeBinding;
  identity: Extract<ForgeIdentity, { kind: "forgejo" }>;
  bot: BotIdentity;
  token: string;
  fetch: ForgeFetch;
};

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function record(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error(`not ${what}`);
  return value as Record<string, unknown>;
}

const positive = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

async function get(
  forge: Pick<ForgejoForge, "origin" | "token" | "fetch">,
  path: string,
  signal: AbortSignal,
) {
  if (!TOKEN_AS_HEADER.test(forge.token))
    throw Error(`Forgejo ${path.split("/")[0]}: the token is not a valid header value`);
  const response = await forge.fetch(new URL(`/api/v1/${path}`, forge.origin), {
    headers: { authorization: `token ${forge.token}`, accept: "application/json" },
    redirect: "error",
    signal,
  });
  if (!response.ok) throw Error(`Forgejo ${path.split("/")[0]}: HTTP ${response.status}`);
  try {
    return (await response.json()) as unknown;
  } catch {
    // The parser's message quotes the body, and an operator-pointed instance can answer with
    // a non-JSON body that embeds the token; the error names only the endpoint and status (#94).
    throw Error(`Forgejo ${path.split("/")[0]}: HTTP ${response.status} with a non-JSON body`);
  }
}

/** The repository and the token's user: who the factory acts as on Forgejo. Throws when unreadable. */
export async function connectForgejo(input: {
  origin: string;
  repo: string;
  token: string;
  fetch: ForgeFetch;
  signal: AbortSignal;
}): Promise<ForgejoForge> {
  const origin = new URL(input.origin).origin;
  const base = { origin, token: input.token, fetch: input.fetch };
  const user = record(await get(base, "user", input.signal), "a Forgejo user");
  if (!positive(user.id) || typeof user.login !== "string" || !user.login)
    throw Error("not a Forgejo user");
  const repo = record(
    await get(
      base,
      `repos/${input.repo.split("/").map(encodeURIComponent).join("/")}`,
      input.signal,
    ),
    "a Forgejo repository",
  );
  const name = repo.full_name;
  if (typeof name !== "string" || name.toLowerCase() !== input.repo.toLowerCase())
    throw Error(`Forgejo returned a different repository than ${input.repo}`);
  if (!positive(repo.id)) throw Error("Forgejo repository has no id");
  const host = new URL(origin).host;
  // The commit email's domain is the instance's hostname, without any HTTPS port (#94).
  const emailHost = new URL(origin).hostname;
  const login = user.login;
  return {
    kind: "forgejo",
    origin,
    host,
    binding: {
      origin,
      repoId: String(repo.id),
      repo: name,
      sourceId: "forgejo",
      tenantId: "local",
      teamId: "local",
      projectId: "local",
    },
    identity: { kind: "forgejo", origin, userId: String(user.id), login },
    bot: {
      login,
      principal: { kind: "bot", id: login, displayName: login },
      // Forgejo's default no-reply address; an instance may configure another domain.
      git: { name: login, email: `${login}@noreply.${emailHost}` },
    },
    token: input.token,
    fetch: input.fetch,
  };
}

/**
 * The repository's effectors (`forgejo.open_pull_request`, `forgejo.comment`, ...). With no
 * merge journal, permit or revert backend, `forgejo.merge_pull_request` refuses with
 * `merge_policy` and `forgejo.revert` with `revert_unavailable` rather than act unchecked.
 */
export function forgejoEffectors(forge: ForgejoForge): Effector[] {
  // The effectors ride the same fetch the connection was made with — an explicitly configured
  // instance keeps its trusted transport, the default origin the strict outbound one — rather
  // than the adapter's own transport, which would refuse a trusted private instance. The
  // relay seam keeps the adapter's repository scoping and redirect refusal; TLS stays on.
  const client = createForgejoAdapter({
    binding: forge.binding,
    transport: {
      kind: "byo_worker_relay",
      send: (request, signal) =>
        forge.fetch(new URL(request.path, forge.origin), {
          method: request.method,
          headers: {
            accept: "application/json",
            authorization: `token ${forge.token}`,
            ...(request.body && { "content-type": "application/json" }),
          },
          ...(request.body && { body: JSON.stringify(request.body) }),
          ...(signal && { signal }),
          redirect: "error",
        }),
    },
  });
  return createForgejoEffectors(client, { bot: forge.identity });
}

/** The effectors' names, approval needs and guarantees, for compile (no request is made). */
export const FORGEJO_EFFECTOR_SHAPES: readonly Pick<
  Effector,
  "name" | "requiresApproval" | "guarantee"
>[] = forgejoEffectors({
  kind: "forgejo",
  origin: "https://forgejo.example",
  host: "forgejo.example",
  binding: {
    origin: "https://forgejo.example",
    repoId: "1",
    repo: "none/none",
    sourceId: "forgejo",
    tenantId: "none",
    teamId: "none",
    projectId: "none",
  },
  identity: { kind: "forgejo", origin: "https://forgejo.example", userId: "1", login: "none" },
  bot: {
    login: "none",
    principal: { kind: "bot", id: "none" },
    git: { name: "none", email: "none" },
  },
  token: "",
  fetch: () => Promise.reject(Error("no requests at compile")),
}).map(({ name, requiresApproval, guarantee }) => ({
  name,
  requiresApproval,
  ...(guarantee === undefined ? {} : { guarantee }),
}));

/** Git over HTTPS to the Forgejo instance only, as the token's user. */
export function forgejoGitAuth(
  forge: Pick<ForgejoForge, "origin" | "token" | "identity">,
): GitAuth {
  return async (url) => {
    if (url.origin !== forge.origin) return undefined;
    return { authorization: `Basic ${btoa(`${forge.identity.login}:${forge.token}`)}` };
  };
}

/** The scheduler's repository lookup: the repository's default branch and its tip. */
export function forgejoRepoResolver(forge: ForgejoForge) {
  return async (
    slug: string,
    signal: AbortSignal,
  ): Promise<
    { ok: true; value: RepoInfo } | { ok: false; error: { code: string; message: string } }
  > => {
    const unreadable = (message: string) => ({
      ok: false as const,
      error: { code: "repo_unreadable", message: `${slug}: ${message}` },
    });
    // The git proxy and the effectors compare the repository exactly, so a case variant is
    // refused here — it would resolve and then fail at the git session or the effect (#94).
    if (slug !== forge.binding.repo)
      return unreadable(`only ${forge.binding.repo} is configured for Forgejo`);
    try {
      const path = `repos/${forge.binding.repo.split("/").map(encodeURIComponent).join("/")}`;
      const repo = record(await get(forge, path, signal), "a repository");
      // The startup binding verified this repository's instance: the git handoff keeps that
      // identity, so a replacement at the configured path is refused, not adopted (#94).
      if (String(repo.id) !== forge.binding.repoId)
        return unreadable(
          `the repository at ${forge.binding.repo} is no longer id ${forge.binding.repoId}`,
        );
      const name = repo.full_name;
      if (typeof name !== "string" || !name) return unreadable("no path");
      // The path must also still be the one startup bound: the git proxy checks the clone URL
      // against the work item's recorded slug, and work items record the startup path, so a
      // rename is refused here, with the restart that rebinds it, instead of a URL the proxy
      // would refuse (#94).
      if (name !== forge.binding.repo)
        return unreadable(
          `the repository is now ${name}: restart with --repo ${name} and a fresh --state-dir ` +
            `(the recorded work names the old path)`,
        );
      const branch = repo.default_branch;
      if (typeof branch !== "string" || !branch) return unreadable("no default branch");
      const tip = record(
        await get(forge, `${path}/branches/${encodeURIComponent(branch)}`, signal),
        "a branch",
      );
      const sha = record(tip.commit, "a commit").id;
      if (typeof sha !== "string" || !SHA.test(sha)) return unreadable("no branch tip");
      return {
        ok: true,
        value: {
          cloneUrl: `${forge.origin}/${forge.binding.repo}.git`,
          baseRef: branch,
          baseSha: sha,
        },
      };
    } catch (error) {
      return unreadable(error instanceof Error ? error.message : String(error));
    }
  };
}
