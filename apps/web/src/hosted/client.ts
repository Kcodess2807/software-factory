import type { FetchLike } from "../data/http-client.ts";
import { wantsFixtures } from "../data/select.ts";

export type HostedUser = { id: string; email: string; name: string; createdAt: string };
export type WorkspaceRole = "owner" | "admin" | "maintainer" | "reviewer" | "viewer";
export type WorkspaceSummary = {
  id: string;
  tenantId: string;
  teamId: string;
  name: string;
  slug: string;
  role: WorkspaceRole;
  modelKeyCount: number;
  repoCount: number;
  onlineRunnerCount?: number;
  createdAt: string;
};
export type HostedSessionResponse = {
  hosted: true;
  replay?: { token: string; host: string };
  sentry?: { dsn: string; environment: string; release?: string };
  version: string;
  executorMode: "simulated" | "e2b" | "vercel" | "byo_worker";
  storageMode: "postgres" | "sqlite";
  user: HostedUser | null;
  activeWorkspace: WorkspaceSummary | null;
  workspaces: WorkspaceSummary[];
  ssoProviders: Array<{ id: string; label: string; protocol: "oidc" | "saml"; startUrl: string }>;
};

export type ModelKeyInput = {
  provider: "anthropic" | "openai" | "gemini";
  authKind: "api_key" | "subscription";
  label?: string;
  secret: string;
};
export type ModelKeyView = Omit<ModelKeyInput, "secret" | "label"> & {
  id: string;
  label: string;
  maskedKey: string;
  billingOrigin: "byo";
  status: "active" | "verified";
  updatedAt: string;
  verifiedAt?: string;
};

export type RunnerCapabilities = {
  docker: boolean;
  claude: boolean;
  codex: boolean;
  os?: string;
  version?: string;
  arch?: string;
  isolation?: string;
};
export type LocalRunnerView = {
  id: string;
  name: string;
  status: "pending" | "online" | "offline";
  capabilities: RunnerCapabilities;
  createdAt: string;
  lastSeenAt?: string;
};
export type CreatedRunnerResponse = {
  runner: LocalRunnerView;
  token: string;
  setupCommand: string;
  enrollToken: string;
  enrollExpiresAt: string;
  setupCommands: RunnerSetupCommands;
};
export type RunnerDevicePreview = {
  userCode: string;
  name?: string;
  os?: string;
  arch?: string;
  createdAt: string;
  expiresAt: string;
};

export type RunnerSetupCommands = {
  unix: string;
  windows: string;
  docker: string;
  macAppUrl: string;
};

export type RepoInput = {
  forge: "github" | "gitlab" | "bitbucket";
  fullName: string;
  defaultBranch?: string;
  authMode: "pat" | "github_app" | "oauth";
  token?: string;
  installationId?: string;
  webhookSecret?: string;
};
export type ConnectedRepoView = Pick<
  RepoInput,
  "forge" | "fullName" | "authMode" | "installationId"
> & {
  id: string;
  defaultBranch: string;
  maskedToken?: string;
  webhookUrl: string;
  status: "connected" | "verified";
  connectedAt: string;
};

type Login = { email: string; password: string };
type MemberInput = { email: string; name?: string; role: WorkspaceRole };
type MemberView = MemberInput & {
  userId: string;
  name: string;
  joinedAt?: string;
  invitedAt?: string;
  expiresAt?: string;
  pending?: boolean;
};
type AuthResponse = { user: HostedUser; session: unknown };
type WorkspaceResponse = { workspace: WorkspaceSummary };
type Ok = { ok: true };

const base = "/api/hosted";
const workspacePath = (id: string) => `/workspaces/${encodeURIComponent(id)}`;
const jsonRequest = {
  credentials: "same-origin",
  mode: "same-origin",
  redirect: "error",
  cache: "no-store",
} as const;

export async function probeHostedSession(
  search: string,
  fetch: FetchLike,
): Promise<HostedSessionResponse | null> {
  if (wantsFixtures(search)) return null;
  try {
    const response = await fetch(`${base}/session`, {
      ...jsonRequest,
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(1500),
    });
    if (response.status !== 200) return null;
    const session: HostedSessionResponse | null = await response.json();
    return session?.hosted === true &&
      Array.isArray(session.workspaces) &&
      Array.isArray(session.ssoProviders)
      ? session
      : null;
  } catch {
    return null;
  }
}

function isOriginRefusal(body: unknown) {
  if (typeof body !== "object" || body === null) return false;
  return (
    ("code" in body && body.code === "csrf") ||
    ("error" in body && body.error === "Origin not allowed") ||
    ("message" in body && body.message === "Origin not allowed")
  );
}

function failureMessage(status: number, body: unknown, path: string) {
  // Server errors can refer to submitted fields. Show controlled messages without reflecting input.
  if (status === 403 && isOriginRefusal(body)) {
    return "The server refused this request. Reload the page and try again.";
  }
  // Both device routes answer 400 for a malformed code and 404 for an unknown or expired one.
  const route = path.split("?")[0] ?? path;
  if (route.endsWith("/runners/device/approve") || route.endsWith("/runners/device/preview")) {
    if (status === 400) return "Enter the device code shown in your terminal.";
    if (
      status === 404 &&
      typeof body === "object" &&
      body !== null &&
      "error" in body &&
      body.error === "Unknown or expired code"
    ) {
      return "This device code is invalid or expired. Start a new runner login in your terminal.";
    }
  }
  if (route === "/invitations/accept") {
    if (status === 403)
      return "This invitation is for a different email address. Sign in with the invited one.";
    if (status === 400 || status === 404)
      return "This invitation link is invalid, expired or already used. Ask for a new one.";
    if (status === 409) return "You're already a member of this workspace.";
  }
  if (status === 409 && route.endsWith("/members")) {
    return "This person is already a member of this workspace.";
  }
  switch (status) {
    case 400:
    case 422:
      if (path.endsWith("/verify"))
        return "Verification failed. Check the saved credential and try again.";
      return "Check the values you entered and try again.";
    case 401:
      return path === "/auth/login"
        ? "The email or password is incorrect."
        : "Your session ended. Reload the page to sign in again.";
    case 403:
      return "You don't have permission to do this in this workspace.";
    case 404:
      return "This workspace or resource is no longer available.";
    case 409:
      return "That value is already in use. Check your entry and try again.";
    case 429:
      return "Too many requests. Wait a moment and try again.";
    default:
      return `The hosted server returned HTTP ${status}. Try again.`;
  }
}

export function createHostedClient(fetch: FetchLike) {
  async function request<T>(method: string, path: string, body?: object): Promise<T> {
    let response: Response;
    try {
      // Same-origin browser writes carry the Origin header used by the server's CSRF check.
      response = await fetch(`${base}${path}`, {
        ...jsonRequest,
        method,
        headers: {
          accept: "application/json",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw Error("Couldn't reach the hosted server. Check your connection and try again.");
    }
    if (!response.ok)
      throw Error(failureMessage(response.status, await response.json().catch(() => null), path));

    try {
      return (await response.json()) as T;
    } catch {
      throw Error("The hosted server sent an invalid response. Try again.");
    }
  }
  return {
    register: (body: Login & { name: string }) =>
      request<AuthResponse>("POST", "/auth/register", body),
    login: (body: Login) => request<AuthResponse>("POST", "/auth/login", body),
    logout: () => request<Ok>("POST", "/auth/logout", {}),
    workspaces: () =>
      request<{ workspaces: WorkspaceSummary[]; activeWorkspaceId: string | null }>(
        "GET",
        "/workspaces",
      ),
    createWorkspace: (body: { name: string; slug?: string }) =>
      request<WorkspaceResponse>("POST", "/workspaces", body),
    selectWorkspace: (id: string) =>
      request<WorkspaceResponse>("POST", `${workspacePath(id)}/select`, {}),
    members: (id: string) =>
      request<{ members: MemberView[] }>("GET", `${workspacePath(id)}/members`),
    invite: (id: string, body: MemberInput) =>
      request<{ member: MemberView; inviteUrl: string }>(
        "POST",
        `${workspacePath(id)}/members`,
        body,
      ),
    acceptInvitation: (token: string) =>
      request<WorkspaceResponse>("POST", "/invitations/accept", { token }),
    modelKeys: (id: string) =>
      request<{ keys: ModelKeyView[] }>("GET", `${workspacePath(id)}/model-keys`),
    putModelKey: (id: string, body: ModelKeyInput) =>
      request<{ key: ModelKeyView }>("PUT", `${workspacePath(id)}/model-keys`, body),
    verifyModelKey: (id: string, keyId: string) =>
      request<Ok & { key: ModelKeyView }>(
        "POST",
        `${workspacePath(id)}/model-keys/${encodeURIComponent(keyId)}/verify`,
        {},
      ),
    removeModelKey: (id: string, keyId: string) =>
      request<Ok>("DELETE", `${workspacePath(id)}/model-keys/${encodeURIComponent(keyId)}`),
    repos: (id: string) =>
      request<{ repos: ConnectedRepoView[] }>("GET", `${workspacePath(id)}/repos`),
    connectRepo: (id: string, body: RepoInput) =>
      request<{ repo: ConnectedRepoView }>("POST", `${workspacePath(id)}/repos`, body),
    verifyRepo: (id: string, repoId: string) =>
      request<Ok & { repo: ConnectedRepoView }>(
        "POST",
        `${workspacePath(id)}/repos/${encodeURIComponent(repoId)}/verify`,
        {},
      ),
    disconnectRepo: (id: string, repoId: string) =>
      request<Ok>("DELETE", `${workspacePath(id)}/repos/${encodeURIComponent(repoId)}`),
    runners: (id: string) =>
      request<{ runners: LocalRunnerView[] }>("GET", `${workspacePath(id)}/runners`),
    createRunner: (id: string, body: { name: string }) =>
      request<CreatedRunnerResponse>("POST", `${workspacePath(id)}/runners`, body),
    previewRunnerDevice: (id: string, userCode: string) =>
      request<RunnerDevicePreview>(
        "GET",
        `${workspacePath(id)}/runners/device/preview?userCode=${encodeURIComponent(userCode)}`,
      ),
    approveRunnerDevice: (id: string, body: { userCode: string; name?: string }) =>
      request<{ runner: LocalRunnerView; workspaceName: string }>(
        "POST",
        `${workspacePath(id)}/runners/device/approve`,
        body,
      ),
    revokeRunner: (id: string, runnerId: string) =>
      request<Ok>("DELETE", `${workspacePath(id)}/runners/${encodeURIComponent(runnerId)}`),
  };
}

export type HostedClient = ReturnType<typeof createHostedClient>;

export function missingSetupSteps({
  modelKeyCount,
  repoCount,
  onlineRunnerCount = 0,
}: Pick<WorkspaceSummary, "modelKeyCount" | "repoCount" | "onlineRunnerCount">) {
  const missing = [];
  if (modelKeyCount <= 0 && onlineRunnerCount <= 0) missing.push("model key");
  if (!repoCount) missing.push("repository");
  return missing;
}

export const canStartHostedWork = (role: WorkspaceRole) =>
  role === "owner" || role === "admin" || role === "maintainer";

/** HTML5 `/v`-compatible pattern for a lowercase hyphenated workspace slug. */
export const WORKSPACE_SLUG_PATTERN = "[a-z0-9]+(?:-[a-z0-9]+)*";

/** HTML5 `/v`-compatible pattern for `owner/repo` (single backslash before `-` in character class). */
export const REPO_FULL_NAME_PATTERN = "[a-zA-Z0-9_.\\-]+/[a-zA-Z0-9_.\\-]+";

export const workspaceSlug = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-/, "")
    .slice(0, 63)
    .replace(/-$/, "");
