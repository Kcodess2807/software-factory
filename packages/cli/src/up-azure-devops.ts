/**
 * `factory up --agents --forge azure-devops` (#103): the repository, bot, Git credential and
 * effectors of an Azure Repos repository, beside GitLab's in up-forge.ts. The token, a personal
 * access token, comes from AZURE_DEVOPS_TOKEN.
 *
 * Azure names a repository by organization, project and name, while the factory's repositories are
 * `owner/name` throughout. The organization is fixed for the whole process, so work items, changes
 * and effects say `project/name`, and only the API and clone URLs carry the organization.
 *
 * Merges refuse (`merge_policy`) until the coordinator supplies a durable merge journal and a
 * provider-fenced merge permit; reverts refuse until a revert backend is supplied.
 */
import { createAzureDevOpsEffectors } from "@agentrail/effectors";
import {
  type AzureDevOpsScope,
  azureDevOpsIdentity,
  createAzureDevOpsClient,
  type ForgeBinding,
  type ForgeIdentity,
} from "@agentrail/forges";
import type { GitAuth } from "@agentrail/verify";
import type { Effector, RepoInfo } from "@agentrail/workflow";
import { type ForgeFetch, record, TOKEN_AS_HEADER } from "./up-forgejo.ts";
import type { BotIdentity } from "./up-github.ts";

export const AZURE_DEVOPS_TOKEN_ENV = "AZURE_DEVOPS_TOKEN";
export const AZURE_DEVOPS_URL = "https://dev.azure.com";

export type AzureDevOpsForge = {
  kind: "azure-devops";
  origin: string;
  host: string;
  /** `repo` is `project/name`; the organization is in `scope`. */
  binding: ForgeBinding;
  scope: AzureDevOpsScope;
  identity: Extract<ForgeIdentity, { kind: "azure_devops" }>;
  bot: BotIdentity;
  token: string;
  fetch: ForgeFetch;
};

/** Who Azure DevOps says made a request without a valid token. */
const ANONYMOUS = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
/** What the factory's `owner/name` can carry of Azure's names, which may hold spaces. */
const NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

/** A PAT is the password of Basic authentication; Azure ignores the user name. */
const authorization = (token: string, user = "") => `Basic ${btoa(`${user}:${token}`)}`;

async function get(
  forge: Pick<AzureDevOpsForge, "origin" | "token" | "fetch">,
  what: string,
  path: string,
  signal: AbortSignal,
) {
  if (!TOKEN_AS_HEADER.test(forge.token))
    throw Error(`Azure DevOps ${what}: the token is not a valid header value`);
  const response = await forge.fetch(new URL(path, forge.origin), {
    headers: { authorization: authorization(forge.token), accept: "application/json" },
    redirect: "error",
    signal,
  });
  // Azure can answer a refused token with 203 and its sign-in page.
  if (response.status !== 200) {
    await response.body?.cancel();
    throw Error(
      `Azure DevOps ${what}: HTTP ${response.status}${response.status === 203 ? " (the token was not accepted)" : ""}`,
    );
  }
  try {
    return (await response.json()) as unknown;
  } catch {
    // The parser's message quotes the body, which may embed the token.
    throw Error(`Azure DevOps ${what}: HTTP 200 with a non-JSON body`);
  }
}

function checkName(what: string, name: unknown): void {
  if (typeof name !== "string" || !NAME.test(name))
    throw Error(
      `the ${what} name ${JSON.stringify(name)} is not supported: use letters, digits, ".", "_" and "-", not starting with "."`,
    );
}

/** `project/name` as Azure spells them. */
function pathOf(repo: Record<string, unknown>): string {
  const project = record(repo.project, "an Azure DevOps project").name;
  checkName("project", project);
  checkName("repository", repo.name);
  return `${project}/${repo.name}`;
}

/** The repository and the token's user. Throws when either is unreadable. */
export async function connectAzureDevOps(input: {
  origin: string;
  repo: string;
  token: string;
  fetch: ForgeFetch;
  signal: AbortSignal;
}): Promise<AzureDevOpsForge> {
  // Every check before the first request: it carries the token, and a "." or ".." segment would
  // send it outside the organization.
  const url = new URL(input.origin);
  const origin = url.origin;
  if (url.protocol !== "https:" || url.href !== `${origin}/`)
    throw Error("Azure DevOps needs an https:// origin");
  const [organization = "", project = "", name = "", ...rest] = input.repo.split("/");
  if (rest.length) throw Error("Azure DevOps needs organization/project/repository");
  checkName("organization", organization);
  checkName("project", project);
  checkName("repository", name);
  const base = { origin, token: input.token, fetch: input.fetch };
  const connection = record(
    await get(base, "connection", `/${organization}/_apis/connectionData`, input.signal),
    "Azure DevOps connection data",
  );
  const user = record(connection.authenticatedUser, "an Azure DevOps user");
  const identity = azureDevOpsIdentity(origin, {
    id: user.id,
    displayName: user.customDisplayName || user.providerDisplayName,
  });
  if (!identity || identity.userId === ANONYMOUS)
    throw Error("Azure DevOps did not accept the token as a user's");
  const repo = record(
    await get(
      base,
      "repository",
      `/${organization}/${project}/_apis/git/repositories/${name}?api-version=7.1`,
      input.signal,
    ),
    "an Azure DevOps repository",
  );
  const path = pathOf(repo);
  if (path.toLowerCase() !== `${project}/${name}`.toLowerCase())
    throw Error(`Azure DevOps returned a different repository than ${input.repo}`);
  const forge: AzureDevOpsForge = {
    kind: "azure-devops",
    origin,
    host: new URL(origin).host,
    binding: {
      origin,
      repoId: String(repo.id).toLowerCase(),
      repo: path,
      sourceId: "azure-devops",
      tenantId: "local",
      teamId: "local",
      projectId: "local",
    },
    scope: {
      organization,
      organizationId: String(connection.instanceId),
      projectId: String(record(repo.project, "an Azure DevOps project").id),
    },
    identity,
    bot: {
      // The display name may hold spaces and isn't unique, so the bot is known by its ID.
      login: identity.userId,
      principal: { kind: "bot", id: identity.userId, displayName: identity.login },
      git: {
        name: identity.login,
        // No mailbox: it only tells the bot's commits apart.
        email: `${identity.userId}@users.noreply.${new URL(origin).hostname}`,
      },
    },
    token: input.token,
    fetch: input.fetch,
  };
  // Refuses a malformed ID now rather than at the first effect.
  azureDevOpsClient(forge);
  return forge;
}

export const azureDevOpsClient = (forge: AzureDevOpsForge) =>
  createAzureDevOpsClient({
    binding: forge.binding,
    scope: forge.scope,
    credential: () => forge.token,
    fetch: forge.fetch,
  });

/**
 * The repository's effectors (`azure_devops.open_pull_request`, `azure_devops.comment`, ...).
 * With no merge journal, merge permit or revert backend, `azure_devops.merge_pull_request` refuses
 * with `merge_policy` and `azure_devops.revert` with `revert_unavailable`.
 */
export const azureDevOpsEffectors = (forge: AzureDevOpsForge): Effector[] =>
  createAzureDevOpsEffectors(azureDevOpsClient(forge), { bot: forge.identity });

const NO_ID = "00000000-0000-0000-0000-000000000000";

/** The effectors' names, approval needs and guarantees, for compile (no request is made). */
export const AZURE_DEVOPS_EFFECTOR_SHAPES: readonly Pick<
  Effector,
  "name" | "requiresApproval" | "guarantee"
>[] = azureDevOpsEffectors({
  kind: "azure-devops",
  origin: AZURE_DEVOPS_URL,
  host: "dev.azure.com",
  binding: {
    origin: AZURE_DEVOPS_URL,
    repoId: NO_ID,
    repo: "none/none",
    sourceId: "azure-devops",
    tenantId: "none",
    teamId: "none",
    projectId: "none",
  },
  scope: { organization: "none", organizationId: NO_ID, projectId: NO_ID },
  identity: { kind: "azure_devops", origin: AZURE_DEVOPS_URL, userId: NO_ID, login: "none" },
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

/** Git over HTTPS to the instance only. Git needs a user name, and any will do. */
export function azureDevOpsGitAuth(forge: Pick<AzureDevOpsForge, "origin" | "token">): GitAuth {
  return async (url) =>
    url.origin === forge.origin
      ? { authorization: authorization(forge.token, "x-access-token") }
      : undefined;
}

/** Azure serves Git at `<organization>/<project>/_git/<name>`. */
export function azureDevOpsCloneUrl(
  forge: Pick<AzureDevOpsForge, "origin" | "scope">,
  repo: string,
): string {
  return `${forge.origin}/${forge.scope.organization}/${repo.replace("/", "/_git/")}`;
}

/** The scheduler's repository lookup: the repository's default branch and its tip. */
export function azureDevOpsRepoResolver(forge: AzureDevOpsForge) {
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
    // The effectors compare the repository exactly, so a case variant is refused here.
    if (slug !== forge.binding.repo)
      return unreadable(`only ${forge.binding.repo} is configured for Azure DevOps`);
    try {
      // Read by ID, the identity the effectors act on, so another repository now at the
      // configured path is never adopted. Work items record the startup path, so a rename is
      // refused with the restart that rebinds it.
      const { organization, projectId } = forge.scope;
      const repo = record(
        await get(
          forge,
          "repository",
          `/${organization}/${projectId}/_apis/git/repositories/${forge.binding.repoId}?api-version=7.1`,
          signal,
        ),
        "a repository",
      );
      const path = pathOf(repo);
      if (path !== forge.binding.repo)
        return unreadable(
          `the repository is now ${path}: restart with --repo ${organization}/${path} and a fresh ` +
            `--state-dir (the recorded work names the old path)`,
        );
      // An empty repository has no default branch.
      const branch = repo.defaultBranch;
      if (typeof branch !== "string" || !branch.startsWith("refs/heads/"))
        return unreadable("no default branch");
      const baseRef = branch.slice("refs/heads/".length);
      return {
        ok: true,
        value: {
          cloneUrl: azureDevOpsCloneUrl(forge, slug),
          baseRef,
          baseSha: await azureDevOpsClient(forge).readBranch(baseRef, signal),
        },
      };
    } catch (error) {
      // The client's parser error quotes the body, as in `get`.
      if (error instanceof SyntaxError) return unreadable("Azure DevOps sent a non-JSON body");
      return unreadable(error instanceof Error ? error.message : String(error));
    }
  };
}
