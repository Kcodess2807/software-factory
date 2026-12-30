/**
 * `factory up --agents --forge gitlab|forgejo|bitbucket|azure-devops` (#94, #103): the repository,
 * bot, Git credential and effectors of a GitLab project (here), a Forgejo repository
 * (up-forgejo.ts), a Bitbucket Cloud repository (up-bitbucket.ts) or an Azure Repos repository
 * (up-azure-devops.ts). GitHub stays the default and keeps its own path; with `--forge` there is
 * no GitHub connection at all, so nothing here falls back to GitHub's API.
 *
 * The token comes from GITLAB_TOKEN, never from the command line. Merges and reverts refuse until
 * the coordinator supplies a merge policy and a revert backend (see `gitLabEffectors`).
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createGitLabEffectors } from "@agentrail/effectors";
import {
  createGitLabClient,
  type ForgeBinding,
  type ForgeIdentity,
  type ForgeStatusPublisher,
  gitLabIdentity,
} from "@agentrail/forges";
import type { GitAuth } from "@agentrail/verify";
import type { Effector, RepoInfo } from "@agentrail/workflow";
import {
  AZURE_DEVOPS_EFFECTOR_SHAPES,
  AZURE_DEVOPS_TOKEN_ENV,
  AZURE_DEVOPS_URL,
  type AzureDevOpsForge,
  azureDevOpsClient,
  azureDevOpsCloneUrl,
  azureDevOpsEffectors,
  azureDevOpsGitAuth,
  azureDevOpsRepoResolver,
  connectAzureDevOps,
} from "./up-azure-devops.ts";
import {
  BITBUCKET_EFFECTOR_SHAPES,
  BITBUCKET_TOKEN_ENV,
  BITBUCKET_URL,
  type BitbucketForge,
  bitbucketClient,
  bitbucketEffectors,
  bitbucketGitAuth,
  bitbucketRepoResolver,
  connectBitbucket,
} from "./up-bitbucket.ts";
import {
  connectForgejo,
  FORGEJO_EFFECTOR_SHAPES,
  FORGEJO_TOKEN_ENV,
  type ForgejoForge,
  forgejoEffectors,
  forgejoGitAuth,
  forgejoRepoResolver,
} from "./up-forgejo.ts";
import type { BotIdentity } from "./up-github.ts";

export const DEFAULT_GITLAB_URL = "https://gitlab.com";
export const GITLAB_TOKEN_ENV = "GITLAB_TOKEN";

export type { ForgeFetch } from "./up-forgejo.ts";

type ForgeFetch = (url: URL, init: RequestInit) => Promise<Response>;

/**
 * What a header value may carry: printable latin-1, space and tab. The transport quotes the
 * offending value in its rejection (after trimming trailing whitespace), so a token outside
 * this set would leak into the startup error; it is refused before any request instead (#94).
 */
const TOKEN_AS_HEADER = /^[\t\x20-\x7e\xa0-\xff]*$/;

export type GitLabForge = {
  kind: "gitlab";
  /** The instance's HTTPS origin, e.g. https://gitlab.com. */
  origin: string;
  host: string;
  binding: ForgeBinding;
  identity: ForgeIdentity;
  bot: BotIdentity;
  token: string;
  fetch: ForgeFetch;
};

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function record(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error(`not ${what}`);
  return value as Record<string, unknown>;
}

async function get(
  forge: Pick<GitLabForge, "origin" | "token" | "fetch">,
  path: string,
  signal: AbortSignal,
) {
  if (!TOKEN_AS_HEADER.test(forge.token))
    throw Error(`GitLab ${path.split("/")[0]}: the token is not a valid header value`);
  const response = await forge.fetch(new URL(`/api/v4/${path}`, forge.origin), {
    headers: { "PRIVATE-TOKEN": forge.token, accept: "application/json" },
    signal,
  });
  if (!response.ok) throw Error(`GitLab ${path.split("/")[0]}: HTTP ${response.status}`);
  try {
    return (await response.json()) as unknown;
  } catch {
    // The parser's message quotes the body, and an operator-pointed instance can answer with
    // a non-JSON body that embeds the token; the error names only the endpoint and status (#94).
    throw Error(`GitLab ${path.split("/")[0]}: HTTP ${response.status} with a non-JSON body`);
  }
}

/** The project and the token's user: who the factory acts as on GitLab. Throws when unreadable. */
export async function connectGitLab(input: {
  origin: string;
  repo: string;
  token: string;
  fetch: ForgeFetch;
  signal: AbortSignal;
}): Promise<GitLabForge> {
  const origin = new URL(input.origin).origin;
  const base = { origin, token: input.token, fetch: input.fetch };
  const user = record(await get(base, "user", input.signal), "a GitLab user");
  const identity = gitLabIdentity(origin, user);
  if (identity.kind !== "gitlab") throw Error("not a GitLab user");
  const project = record(
    await get(base, `projects/${encodeURIComponent(input.repo)}`, input.signal),
    "a GitLab project",
  );
  const path = project.path_with_namespace;
  if (typeof path !== "string" || path.toLowerCase() !== input.repo.toLowerCase())
    throw Error(`GitLab returned a different project than ${input.repo}`);
  if (typeof project.id !== "number" || !Number.isSafeInteger(project.id) || project.id <= 0)
    throw Error("GitLab project has no id");
  const host = new URL(origin).host;
  // The commit email's domain is the instance's hostname, without any HTTPS port (#94).
  const emailHost = new URL(origin).hostname;
  return {
    kind: "gitlab",
    origin,
    host,
    binding: {
      origin,
      repoId: String(project.id),
      repo: path,
      sourceId: "gitlab",
      tenantId: "local",
      teamId: "local",
      projectId: "local",
    },
    identity,
    bot: {
      login: identity.login,
      principal: { kind: "bot", id: identity.login, displayName: identity.login },
      // GitLab's private commit email: <id>-<username>@users.noreply.<host>.
      git: {
        name: identity.login,
        email: `${identity.userId}-${identity.login}@users.noreply.${emailHost}`,
      },
    },
    token: input.token,
    fetch: input.fetch,
  };
}

/**
 * The project's effectors (`gitlab.open_merge_request`, `gitlab.comment`, ...). No merge permit
 * and no revert backend are given yet, so `gitlab.merge_merge_request` refuses with
 * `merge_policy` and `gitlab.revert` with `revert_unavailable` rather than act unchecked.
 */
export function gitLabEffectors(forge: GitLabForge): Effector[] {
  const client = createGitLabClient({
    binding: forge.binding,
    credential: () => forge.token,
    fetch: forge.fetch,
  });
  return createGitLabEffectors(client, { bot: forge.identity });
}

/** The effectors' names, approval needs and guarantees, for compile (no request is made). */
export const GITLAB_EFFECTOR_SHAPES: readonly Pick<
  Effector,
  "name" | "requiresApproval" | "guarantee"
>[] = gitLabEffectors({
  kind: "gitlab",
  origin: "https://gitlab.invalid",
  host: "gitlab.invalid",
  binding: {
    origin: "https://gitlab.invalid",
    repoId: "1",
    repo: "none/none",
    sourceId: "gitlab",
    tenantId: "none",
    teamId: "none",
    projectId: "none",
  },
  identity: { kind: "gitlab", origin: "https://gitlab.invalid", userId: "1", login: "none" },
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

/** Git over HTTPS to the GitLab instance only, with the token as an OAuth2 password. */
export function gitLabGitAuth(forge: Pick<GitLabForge, "origin" | "token">): GitAuth {
  return async (url) => {
    if (url.origin !== forge.origin) return undefined;
    return { authorization: `Basic ${btoa(`oauth2:${forge.token}`)}` };
  };
}

/** The scheduler's repository lookup: the project's default branch and its tip. */
export function gitLabRepoResolver(forge: GitLabForge) {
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
      return unreadable(`only ${forge.binding.repo} is configured for GitLab`);
    try {
      // The project is read by its id (the same identity the effectors act on), so a different
      // project sitting at the configured path is never adopted. Its path must still be the
      // one startup bound: the git proxy checks the clone URL against the work item's slug,
      // and work items record the startup path, so a rename is refused here, with the restart
      // that rebinds it, instead of handing the proxy a URL it would refuse (#94).
      const project = record(
        await get(forge, `projects/${forge.binding.repoId}`, signal),
        "a project",
      );
      const path = project.path_with_namespace;
      if (typeof path !== "string" || !path) return unreadable("no path");
      if (path !== forge.binding.repo)
        return unreadable(
          `the project is now ${path}: restart with --repo ${path} and a fresh --state-dir ` +
            `(the recorded work names the old path)`,
        );
      const branch = project.default_branch;
      if (typeof branch !== "string" || !branch) return unreadable("no default branch");
      const tip = record(
        await get(
          forge,
          `projects/${forge.binding.repoId}/repository/branches/${encodeURIComponent(branch)}`,
          signal,
        ),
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

/**
 * The fetch for an explicitly configured instance (`--forge-url`): the operator has named this
 * origin, so it may sit on a private network the default transport refuses. Only that origin is
 * reachable; TLS verification stays on and redirects are refused.
 */
export function trustedInstanceFetch(
  input: string,
  fetcher: (input: string | URL, init?: RequestInit) => Promise<Response> = fetch,
): ForgeFetch {
  const origin = new URL(input).origin;
  return async (url, init) => {
    if (url.origin !== origin) throw Error(`only the configured ${origin} is reachable`);
    return fetcher(url, { ...init, redirect: "error" });
  };
}

/**
 * A state directory keeps the forge it was started with: its runs, work items and recorded
 * approvals belong to that forge and project, so a startup with a different binding is refused
 * instead of resuming that work against another forge (#94). The binding is recorded in
 * `forge.json` next to the event store. A first binding is written only on a store without
 * history: a directory that already ran another mode keeps that work for itself.
 */
export async function bindForgeDirectory(input: {
  stateDir: string;
  kind: string;
  origin: string;
  repo: string;
  repoId: string;
  io?: Pick<typeof fileIo, "read" | "write">;
  /** Whether the store already holds events; a first binding refuses a non-empty store. */
  hasHistory?: () => Promise<boolean>;
}): Promise<void> {
  const io = input.io ?? fileIo;
  const file = join(input.stateDir, FORGE_BINDING_FILE);
  const bound = { kind: input.kind, origin: input.origin, repo: input.repo, repoId: input.repoId };
  const saved = await io.read(file);
  if (saved === undefined) {
    if (input.hasHistory && (await input.hasHistory()))
      throw Error(
        `this state directory already has work from another mode: use a fresh --state-dir for --forge ${input.kind}`,
      );
    await io.write(file, bound);
    return;
  }
  // The same project under a new path: the recorded work names the old path (work items,
  // change records and the git proxy's clone-URL check all do), so the rename needs a fresh
  // state directory rather than a silent rebinding.
  const sameForge = (a: ForgeBindingRecord, b: ForgeBindingRecord) =>
    a.kind === b.kind && a.origin === b.origin && a.repoId === b.repoId;
  if (sameForge(saved, bound) && saved.repo.toLowerCase() !== bound.repo.toLowerCase())
    throw Error(
      `the ${saved.kind} project ${saved.repoId} was renamed since this state directory last ran: ` +
        `it was ${saved.repo}, now ${bound.repo}, and its recorded work names the old path. ` +
        `Use a fresh --state-dir`,
    );
  if (
    saved.kind !== bound.kind ||
    saved.origin !== bound.origin ||
    saved.repoId !== bound.repoId ||
    saved.repo !== bound.repo
  )
    throw Error(
      `this state directory is bound to ${saved.kind} ${saved.repo} on ${saved.origin} (${saved.repoId}): ` +
        `resumed work belongs to that forge. Use a fresh --state-dir`,
    );
}

/** The forge binding a state directory was last started with, when it ran a forge. */
export async function readForgeDirectoryBinding(
  stateDir: string,
  io: Pick<typeof fileIo, "read"> = fileIo,
): Promise<ForgeBindingRecord | undefined> {
  return io.read(join(stateDir, FORGE_BINDING_FILE));
}

export type ForgeBindingRecord = { kind: string; origin: string; repo: string; repoId: string };
export const FORGE_BINDING_FILE = "forge.json";

/** The binding file's own io, injectable for tests. */
export const fileIo = {
  async read(file: string): Promise<ForgeBindingRecord | undefined> {
    const bytes = await readFile(file, "utf8").catch((error: unknown) => {
      if ((error as { code?: string }).code === "ENOENT") return undefined;
      throw error;
    });
    if (bytes === undefined) return undefined;
    const value: unknown = JSON.parse(bytes);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("not a binding");
    const record = value as Record<string, unknown>;
    for (const key of ["kind", "origin", "repo", "repoId"] as const)
      if (typeof record[key] !== "string") throw Error(`the forge binding has no ${key}`);
    return record as ForgeBindingRecord;
  },
  async write(file: string, value: ForgeBindingRecord): Promise<void> {
    await mkdir(dirname(file), { recursive: true });
    // A crash mid-write must not leave a half-written binding behind, so the record lands in a
    // temporary file first and renames over the target atomically.
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`);
    await rename(temp, file);
  },
};

/** The forge `--forge` names (#94, #103): its project, bot and credential. */
export type Forge = GitLabForge | ForgejoForge | BitbucketForge | AzureDevOpsForge;

/** Where each forge's token is read from: never the command line. */
export const FORGE_TOKEN_ENV = {
  gitlab: GITLAB_TOKEN_ENV,
  forgejo: FORGEJO_TOKEN_ENV,
  bitbucket: BITBUCKET_TOKEN_ENV,
  "azure-devops": AZURE_DEVOPS_TOKEN_ENV,
} as const;

/** The instance without `--forge-url`. Forgejo has none, so its flag is required. */
export const DEFAULT_FORGE_URL = {
  gitlab: DEFAULT_GITLAB_URL,
  forgejo: "",
  bitbucket: BITBUCKET_URL,
  "azure-devops": AZURE_DEVOPS_URL,
} as const;

export function connectForge(
  kind: Forge["kind"],
  input: Parameters<typeof connectGitLab>[0] & { botUuid?: string | undefined },
): Promise<Forge> {
  if (kind === "bitbucket") return connectBitbucket(input);
  if (kind === "azure-devops") return connectAzureDevOps(input);
  return kind === "gitlab" ? connectGitLab(input) : connectForgejo(input);
}

const SHAPES = {
  gitlab: GITLAB_EFFECTOR_SHAPES,
  forgejo: FORGEJO_EFFECTOR_SHAPES,
  bitbucket: BITBUCKET_EFFECTOR_SHAPES,
  "azure-devops": AZURE_DEVOPS_EFFECTOR_SHAPES,
};
export const forgeEffectorShapes = (kind: Forge["kind"]) => SHAPES[kind];

export const forgeEffectors = (forge: Forge): Effector[] =>
  forge.kind === "gitlab"
    ? gitLabEffectors(forge)
    : forge.kind === "forgejo"
      ? forgejoEffectors(forge)
      : forge.kind === "bitbucket"
        ? bitbucketEffectors(forge)
        : azureDevOpsEffectors(forge);

/**
 * Writes gate results as commit statuses (#103). GitLab and Forgejo publish none yet: GitLab's
 * statuses also need a pipeline ID.
 */
export const forgeStatusClient = (forge: Forge): ForgeStatusPublisher | undefined =>
  forge.kind === "bitbucket"
    ? bitbucketClient(forge)
    : forge.kind === "azure-devops"
      ? azureDevOpsClient(forge)
      : undefined;

export const forgeGitAuth = (forge: Forge): GitAuth =>
  forge.kind === "gitlab"
    ? gitLabGitAuth(forge)
    : forge.kind === "forgejo"
      ? forgejoGitAuth(forge)
      : forge.kind === "bitbucket"
        ? bitbucketGitAuth(forge)
        : azureDevOpsGitAuth(forge);

/** Where Git reads and writes `slug`, the bound repository. */
export const forgeCloneUrl = (forge: Forge, slug: string): string =>
  forge.kind === "azure-devops" ? azureDevOpsCloneUrl(forge, slug) : `${forge.origin}/${slug}.git`;

export const forgeRepoResolver = (forge: Forge) =>
  forge.kind === "gitlab"
    ? gitLabRepoResolver(forge)
    : forge.kind === "forgejo"
      ? forgejoRepoResolver(forge)
      : forge.kind === "bitbucket"
        ? bitbucketRepoResolver(forge)
        : azureDevOpsRepoResolver(forge);
