/**
 * `factory up --agents --forge bitbucket` (#103): the repository, bot, Git credential and
 * effectors of a Bitbucket Cloud repository, beside GitLab's in up-forge.ts. The token comes
 * from BITBUCKET_TOKEN.
 *
 * Merges refuse (`merge_policy`) until the coordinator supplies a merge policy that fences the
 * source branch; reverts refuse until a revert backend is supplied.
 */
import { createBitbucketEffectors } from "@agentrail/effectors";
import {
  bitbucketIdentity,
  createBitbucketClient,
  type ForgeBinding,
  type ForgeIdentity,
} from "@agentrail/forges";
import type { GitAuth } from "@agentrail/verify";
import type { Effector, RepoInfo } from "@agentrail/workflow";
import { type ForgeFetch, record, TOKEN_AS_HEADER } from "./up-forgejo.ts";
import type { BotIdentity } from "./up-github.ts";

export const BITBUCKET_TOKEN_ENV = "BITBUCKET_TOKEN";
export const BITBUCKET_BOT_UUID_ENV = "BITBUCKET_BOT_UUID";
/** Bitbucket Cloud only: its API is on another host than its pages and Git. */
export const BITBUCKET_URL = "https://bitbucket.org";
const API = "https://api.bitbucket.org/2.0/";

export type BitbucketForge = {
  kind: "bitbucket";
  origin: string;
  host: string;
  binding: ForgeBinding;
  workspaceId: string;
  identity: Extract<ForgeIdentity, { kind: "bitbucket" }>;
  bot: BotIdentity;
  token: string;
  fetch: ForgeFetch;
};

/** Bitbucket answered that the token may not read this (401, 403 or 404). */
class Refused extends Error {}

async function get(
  forge: Pick<BitbucketForge, "token" | "fetch">,
  path: string,
  signal: AbortSignal,
) {
  const what = `Bitbucket ${path.split("/")[0]}`;
  // The transport quotes a refused header value, so such a token is refused before a request.
  if (!TOKEN_AS_HEADER.test(forge.token))
    throw Error(`${what}: the token is not a valid header value`);
  const response = await forge.fetch(new URL(path, API), {
    headers: { authorization: `Bearer ${forge.token}`, accept: "application/json" },
    redirect: "error",
    signal,
  });
  if ([401, 403, 404].includes(response.status))
    throw new Refused(`${what}: HTTP ${response.status}`);
  if (!response.ok) throw Error(`${what}: HTTP ${response.status}`);
  try {
    return (await response.json()) as unknown;
  } catch {
    // The parser's message quotes the body, which may embed the token.
    throw Error(`${what}: HTTP ${response.status} with a non-JSON body`);
  }
}

function identityOf(value: unknown): BitbucketForge["identity"] {
  const identity = bitbucketIdentity(value);
  if (identity.kind !== "bitbucket") throw Error("not a Bitbucket account");
  return identity;
}

/**
 * The account the factory acts as: the token's own, from `/2.0/user`. A repository or workspace
 * access token may not read it, so BITBUCKET_BOT_UUID (braces optional) names it then. When both
 * are known they must agree: the effectors find their earlier comments and pull requests by this
 * account, so a wrong one would make a retry write them again.
 */
async function botAccount(input: {
  token: string;
  fetch: ForgeFetch;
  botUuid?: string | undefined;
  signal: AbortSignal;
}): Promise<BitbucketForge["identity"]> {
  let configured: BitbucketForge["identity"] | undefined;
  if (input.botUuid) {
    try {
      configured = identityOf({ uuid: `{${input.botUuid.trim().replace(/^\{|\}$/g, "")}}` });
    } catch {
      throw Error(`${BITBUCKET_BOT_UUID_ENV} is not an account UUID`);
    }
  }
  let own: BitbucketForge["identity"];
  try {
    own = identityOf(await get(input, "user", input.signal));
  } catch (error) {
    // Only a refusal says the token can't read its account; an outage leaves it unchecked.
    if (configured && error instanceof Refused) return configured;
    throw Error(
      `${error instanceof Error ? error.message : String(error)}${
        configured
          ? ""
          : `: if the token cannot read its account, set ${BITBUCKET_BOT_UUID_ENV} to the account's UUID`
      }`,
    );
  }
  if (configured && configured.accountUuid !== own.accountUuid)
    throw Error(
      `${BITBUCKET_BOT_UUID_ENV} is ${configured.accountUuid}, but the token's account is ${own.accountUuid}`,
    );
  return own;
}

/** The repository and the bot account. Throws when either is unreadable. */
export async function connectBitbucket(input: {
  repo: string;
  token: string;
  botUuid?: string | undefined;
  fetch: ForgeFetch;
  signal: AbortSignal;
}): Promise<BitbucketForge> {
  const identity = await botAccount(input);
  const repo = record(
    await get(
      input,
      `repositories/${input.repo.split("/").map(encodeURIComponent).join("/")}`,
      input.signal,
    ),
    "a Bitbucket repository",
  );
  const name = repo.full_name;
  if (typeof name !== "string" || name.toLowerCase() !== input.repo.toLowerCase())
    throw Error(`Bitbucket returned a different repository than ${input.repo}`);
  const workspaceId = record(repo.workspace, "a Bitbucket workspace").uuid;
  if (typeof repo.uuid !== "string" || typeof workspaceId !== "string")
    throw Error("Bitbucket repository has no UUID");
  // An account known only by its UUID has no name to sign commits with.
  const named = identity.login !== identity.accountUuid;
  const forge: BitbucketForge = {
    kind: "bitbucket",
    origin: BITBUCKET_URL,
    host: new URL(BITBUCKET_URL).host,
    binding: {
      origin: BITBUCKET_URL,
      repoId: repo.uuid.toLowerCase(),
      repo: name,
      sourceId: "bitbucket",
      tenantId: "local",
      teamId: "local",
      projectId: "local",
    },
    workspaceId,
    identity,
    bot: {
      login: identity.login,
      principal: { kind: "bot", id: identity.login, displayName: identity.login },
      git: {
        name: named ? identity.login : "Software Factory",
        // No mailbox: it only tells the bot's commits apart.
        email: `${identity.accountUuid.slice(1, -1)}@users.noreply.bitbucket.org`,
      },
    },
    token: input.token,
    fetch: input.fetch,
  };
  // Refuses a malformed repository or workspace UUID now rather than at the first effect.
  bitbucketClient(forge);
  return forge;
}

export const bitbucketClient = (forge: BitbucketForge) =>
  createBitbucketClient({
    binding: forge.binding,
    workspaceId: forge.workspaceId,
    credential: () => forge.token,
    fetch: forge.fetch,
  });

/**
 * The repository's effectors (`bitbucket.open_pull_request`, `bitbucket.comment`, ...). With no
 * merge permit or revert backend, `bitbucket.merge_pull_request` refuses with `merge_policy` and
 * `bitbucket.revert` with `revert_unavailable` rather than act unchecked.
 */
export const bitbucketEffectors = (forge: BitbucketForge): Effector[] =>
  createBitbucketEffectors(bitbucketClient(forge), { bot: forge.identity });

const NO_ID = "{00000000-0000-0000-0000-000000000000}";

/** The effectors' names, approval needs and guarantees, for compile (no request is made). */
export const BITBUCKET_EFFECTOR_SHAPES: readonly Pick<
  Effector,
  "name" | "requiresApproval" | "guarantee"
>[] = bitbucketEffectors({
  kind: "bitbucket",
  origin: BITBUCKET_URL,
  host: "bitbucket.org",
  binding: {
    origin: BITBUCKET_URL,
    repoId: NO_ID,
    repo: "none/none",
    sourceId: "bitbucket",
    tenantId: "none",
    teamId: "none",
    projectId: "none",
  },
  workspaceId: NO_ID,
  identity: { kind: "bitbucket", accountUuid: NO_ID, login: "none" },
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

/** Git over HTTPS to Bitbucket only, with the access token as `x-token-auth`'s password. */
export function bitbucketGitAuth(forge: Pick<BitbucketForge, "origin" | "token">): GitAuth {
  return async (url) => {
    if (url.origin !== forge.origin) return undefined;
    return { authorization: `Basic ${btoa(`x-token-auth:${forge.token}`)}` };
  };
}

/** The scheduler's repository lookup: the repository's main branch and its tip. */
export function bitbucketRepoResolver(forge: BitbucketForge) {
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
    // refused here rather than at the git session or the effect.
    if (slug !== forge.binding.repo)
      return unreadable(`only ${forge.binding.repo} is configured for Bitbucket`);
    try {
      // Read by UUID, the identity the effectors act on, so another repository now at the
      // configured path is never adopted. Work items record the startup path, so a rename is
      // refused with the restart that rebinds it.
      const repo = record(
        await get(
          forge,
          `repositories/${encodeURIComponent(forge.workspaceId)}/${encodeURIComponent(forge.binding.repoId)}`,
          signal,
        ),
        "a repository",
      );
      const name = repo.full_name;
      if (typeof name !== "string" || !name) return unreadable("no path");
      if (name !== forge.binding.repo)
        return unreadable(
          `the repository is now ${name}: restart with --repo ${name} and a fresh --state-dir ` +
            `(the recorded work names the old path)`,
        );
      // An empty repository has no main branch.
      const branch = repo.mainbranch == null ? "" : record(repo.mainbranch, "a branch").name;
      if (typeof branch !== "string" || !branch) return unreadable("no default branch");
      return {
        ok: true,
        value: {
          cloneUrl: `${forge.origin}/${forge.binding.repo}.git`,
          baseRef: branch,
          baseSha: await bitbucketClient(forge).readBranch(branch, signal),
        },
      };
    } catch (error) {
      // The client's parser error quotes the body, as in `get`.
      if (error instanceof SyntaxError) return unreadable("Bitbucket sent a non-JSON body");
      return unreadable(error instanceof Error ? error.message : String(error));
    }
  };
}
