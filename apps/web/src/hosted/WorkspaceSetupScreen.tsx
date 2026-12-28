import { Link, useNavigate } from "@tanstack/react-router";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { type CliCommandTab, SetupChecklist } from "@/components/SetupChecklist";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { TextField } from "@/components/ui/text-field";
import { toast } from "@/components/ui/toaster";
import { useRuns } from "@/data/react";
import { computeSetupProgress, type SetupSectionId } from "@/model/setup";
import { NotAvailableYet } from "@/screens/Gated";
import {
  canStartHostedWork,
  type HostedClient,
  type ModelKeyInput,
  REPO_FULL_NAME_PATTERN,
  type RepoInput,
  type WorkspaceRole,
} from "./client.ts";
import {
  modelProviders,
  readModelKeys,
  readRepos,
  useHosted,
  useHostedAction,
  useHostedWorkspace,
  useWorkspaceQuery,
} from "./context.tsx";
import { LocalRunnerSetup } from "./LocalRunnerSetup.tsx";

const CLI_TABS: readonly CliCommandTab[] = [
  { id: "claude", label: "Claude Code", command: "claude auth login && claude setup-token" },
  { id: "codex", label: "Codex", command: "codex login" },
];

export default function WorkspaceSetupScreen() {
  const hosted = useHosted();
  if (!hosted)
    return (
      <NotAvailableYet
        title="Workspace setup"
        text="Workspace setup is available on a hosted factory."
      />
    );
  return <HostedSetupContent />;
}

function HostedSetupContent() {
  const { workspace } = useHostedWorkspace();
  const runs = useRuns();
  const navigate = useNavigate();
  const progress = computeSetupProgress(workspace, {
    hasRuns: (runs.data?.length ?? 0) > 0,
  });
  const canStart = canStartHostedWork(workspace.role);

  const [section, setSection] = useState<SetupSectionId>(() => {
    if (typeof window !== "undefined" && window.location.hash === "#local-runner") {
      return "runner";
    }
    return progress.nextSection;
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onHash = () => {
      if (window.location.hash === "#local-runner") setSection("runner");
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const hasCredentials = workspace.modelKeyCount > 0 || (workspace.onlineRunnerCount ?? 0) > 0;
  const hasRepos = workspace.repoCount > 0;
  const hasRunner = (workspace.onlineRunnerCount ?? 0) > 0;

  const tabs: Array<{
    id: SetupSectionId;
    label: string;
    state: "done" | "required" | "optional";
  }> = [
    { id: "credentials", label: "Model access", state: hasCredentials ? "done" : "required" },
    { id: "repository", label: "Repositories", state: hasRepos ? "done" : "required" },
    { id: "runner", label: "Local runner", state: hasRunner ? "done" : "optional" },
    { id: "team", label: "Team & workspace", state: "optional" },
  ];

  return (
    <div className="sf-page sf-page--setup sf-hosted-setup">
      <header className="sf-page__head">
        <div>
          <h1>Workspace setup</h1>
          <p className="sf-muted">{workspace.name}</p>
        </div>
        {canStart && progress.ready && (
          <Link className="sf-linkbutton" to="/work-items/new">
            New work item →
          </Link>
        )}
      </header>

      {progress.ready ? (
        <section className="sf-ready-hero" aria-label="Workspace ready">
          <div className="sf-ready-hero__body">
            <div className="sf-ready-hero__eyebrow">
              <span className="sf-ready-hero__check" aria-hidden="true">
                ✓
              </span>
              <h2>Workspace is ready</h2>
            </div>
            <p className="sf-ready-hero__desc sf-muted">
              Model access and repository are connected. Start a work item to watch an agent plan,
              implement, and verify a pull request.
            </p>
          </div>
          {canStart && (
            <div className="sf-ready-hero__actions">
              <Link className="sf-linkbutton" to="/work-items/new">
                Run your first task →
              </Link>
            </div>
          )}
        </section>
      ) : (
        <SetupChecklist
          progress={progress}
          onSelectSection={(next) => setSection(next)}
          onStartTask={() => navigate({ to: "/work-items/new" })}
          cliTabs={CLI_TABS}
          canStartWork={canStart}
        />
      )}

      <nav className="sf-setup-tabs" aria-label="Setup sections">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            className="sf-setup-tabs__btn"
            aria-current={section === tab.id ? "page" : undefined}
            onClick={() => setSection(tab.id)}
          >
            <span className="sf-setup-tabs__dot" data-state={tab.state} aria-hidden="true">
              {tab.state === "done" ? "✓" : ""}
            </span>
            <span>{tab.label}</span>
          </button>
        ))}
      </nav>

      <div className="sf-setup-stage">
        {section === "credentials" && (
          <ModelKeys
            onSwitchToRunner={() => setSection("runner")}
            onContinue={!hasRepos ? () => setSection("repository") : undefined}
          />
        )}
        {section === "repository" && (
          <ConnectedRepos
            onContinue={
              !hasCredentials
                ? () => setSection("credentials")
                : canStart
                  ? () => navigate({ to: "/work-items/new" })
                  : undefined
            }
            continueLabel={!hasCredentials ? "Next: Add model access →" : "Start your first task →"}
          />
        )}
        {section === "runner" && <LocalRunnerSetup key={workspace.id} />}
        {section === "team" && <Members />}
      </div>
    </div>
  );
}

function Section({
  title,
  step,
  status,
  children,
}: {
  title: string;
  step: number;
  status: "Done ✓" | "Required" | "Optional";
  children: ReactNode;
}) {
  return (
    <Card as="section" className="sf-card">
      <CardHeader
        title={`Step ${step} · ${title}`}
        titleAs="h2"
        action={
          <Badge
            tone={status === "Done ✓" ? "success" : status === "Required" ? "warning" : "neutral"}
          >
            {status}
          </Badge>
        }
      />
      <CardContent>{children}</CardContent>
    </Card>
  );
}

function ErrorText({ message }: { message: string }) {
  return message ? (
    <p className="sf-hosted-error" role="alert">
      {message}
    </p>
  ) : null;
}

function LoadStatus({ error, retry }: { error: string; retry: () => void }) {
  return error ? (
    <div className="sf-hosted-actions">
      <ErrorText message={error} />
      <Button size="sm" variant="secondary" onClick={retry}>
        Retry
      </Button>
    </div>
  ) : (
    <p className="sf-muted" role="status">
      Loading…
    </p>
  );
}

function upsert<T>(rows: T[], row: T, id: (row: T) => string): T[] {
  return rows.some((item) => id(item) === id(row))
    ? rows.map((item) => (id(item) === id(row) ? row : item))
    : [...rows, row];
}
const byId = (row: { id: string }) => row.id;

const credentialTypes = [
  { value: "subscription", label: "Claude / Codex Subscription" },
  { value: "api_key", label: "API key" },
] satisfies { value: ModelKeyInput["authKind"]; label: string }[];

const apiKeyDetails = {
  anthropic: {
    href: "https://console.anthropic.com/settings/keys",
    consoleName: "Anthropic Console",
    prefix: "sk-ant-…",
  },
  openai: {
    href: "https://platform.openai.com/api-keys",
    consoleName: "OpenAI API Keys",
    prefix: "sk-…",
  },
  gemini: {
    href: "https://aistudio.google.com/apikey",
    consoleName: "Google AI Studio",
    prefix: "AIza…",
  },
};

const subscriptionPlaceholders = {
  anthropic: "sk-ant-oat01-…",
  openai: "Codex / OpenAI token",
  gemini: "Gemini token",
};

function CredentialHelp({
  provider,
  authKind,
  onSwitchToRunner,
}: Pick<ModelKeyInput, "provider" | "authKind"> & { onSwitchToRunner: () => void }) {
  const { href, consoleName, prefix } = apiKeyDetails[provider];
  const consoleLink = (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {consoleName}
    </a>
  );
  const runnerLink = (
    <button type="button" className="sf-linkish" onClick={onSwitchToRunner}>
      Local runner in Step 3
    </button>
  );
  if (authKind === "api_key") {
    return (
      <p>
        Create an API key in {consoleLink}. It starts with <code>{prefix}</code>.
      </p>
    );
  }
  if (provider === "anthropic") {
    return (
      <>
        <TextField label="Claude setup command" value="claude setup-token" readOnly copyable />
        <ol>
          <li>
            Run <code>claude auth login</code> on your machine and sign in with Claude Pro or Max.
          </li>
          <li>
            Run <code>claude setup-token</code> in your terminal to generate a long-lived OAuth
            token (<code>sk-ant-oat01-…</code>).
          </li>
          <li>
            Paste the token below and click <strong>Save subscription token</strong>.
          </li>
        </ol>
        <p>Or connect a {runnerLink} to use the signed-in Claude CLI on your machine directly.</p>
      </>
    );
  }
  if (provider === "openai") {
    return (
      <p>
        Run <code>codex login</code> on your {runnerLink} to use your ChatGPT Plus or Pro
        subscription directly, or paste a Codex / OpenAI token below.
      </p>
    );
  }
  return (
    <p>
      Use the signed-in Gemini CLI on your {runnerLink}, or switch to API key and create a key in{" "}
      {consoleLink}.
    </p>
  );
}

function ModelKeys({
  onSwitchToRunner,
  onContinue,
}: {
  onSwitchToRunner: () => void;
  onContinue?: () => void;
}) {
  const { client, workspace, updateCount } = useHostedWorkspace();
  const { id } = workspace;
  const query = useWorkspaceQuery(client, id, readModelKeys);
  const action = useHostedAction();
  const keys = query.data;
  const canManage = workspace.role === "owner" || workspace.role === "admin";
  const [modelAttempt, setModelAttempt] = useState(0);
  const [authKind, setAuthKind] = useState<ModelKeyInput["authKind"]>("subscription");
  const [provider, setProvider] = useState<ModelKeyInput["provider"]>("anthropic");
  const isSubscription = authKind === "subscription";
  const isDone = Boolean(keys?.length || (workspace.onlineRunnerCount ?? 0) > 0);

  const add = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!keys || action.busy) return;
    const form = e.currentTarget;
    const data = new FormData(form);
    const label = String(data.get("label")).trim();
    const secret = String(data.get("secret")).trim();
    setModelAttempt((count) => count + 1);
    void action.run(async () => {
      if (!secret) throw Error("Enter your credential.");
      const { key } = await client.putModelKey(id, {
        provider,
        authKind,
        ...(label ? { label } : {}),
        secret,
      });
      form.reset();
      const saved = upsert(keys, key, byId);
      query.setData(saved);
      updateCount("modelKeyCount", saved.length);
      toast.success("Model credential saved");
    });
  };

  return (
    <Section title="Model keys & subscriptions" step={1} status={isDone ? "Done ✓" : "Required"}>
      {keys ? (
        <>
          {keys.length === 0 && (
            <p className="sf-muted">
              {(workspace.onlineRunnerCount ?? 0) > 0
                ? "Your online local runner satisfies this step."
                : "No model credentials added yet."}
            </p>
          )}
          {keys.length > 0 && (
            <ul className="sf-hosted-list">
              {keys.map((key) => (
                <li key={key.id}>
                  <div className="sf-hosted-actions">
                    <strong>{key.label || modelProviders[key.provider]}</strong>
                    <Badge tone={key.status === "verified" ? "success" : "neutral"}>
                      {key.status}
                    </Badge>
                    <Badge tone="info">$0 markup · BYO</Badge>
                  </div>
                  <span className="sf-muted">
                    {modelProviders[key.provider]} ·{" "}
                    {key.authKind === "api_key" ? "API key" : "Subscription"} ·{" "}
                    <code>{key.maskedKey}</code>
                  </span>
                  {canManage && (
                    <div className="sf-hosted-actions">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={action.busy}
                        aria-label={`Verify ${key.label || key.maskedKey}`}
                        onClick={() =>
                          void action.run(async () => {
                            const result = await client.verifyModelKey(id, key.id);
                            query.setData(upsert(keys, result.key, byId));
                            toast.success("Model credential verified");
                          })
                        }
                      >
                        Verify
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={action.busy}
                        aria-label={`Remove ${key.label || key.maskedKey}`}
                        onClick={() =>
                          void action.run(async () => {
                            await client.removeModelKey(id, key.id);
                            const remaining = keys.filter((item) => item.id !== key.id);
                            query.setData(remaining);
                            updateCount("modelKeyCount", remaining.length);
                            toast.success("Model credential removed");
                          })
                        }
                      >
                        Remove
                      </Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {isDone && onContinue && (
            <div className="sf-setup-next">
              <Button variant="primary" size="sm" onClick={onContinue}>
                Next: Connect a repository →
              </Button>
            </div>
          )}
          {canManage && (
            <form className="sf-form" onSubmit={add}>
              <SegmentedControl
                aria-label="Credential type"
                options={credentialTypes}
                value={authKind}
                onChange={setAuthKind}
                disabled={action.busy}
                fullWidth
                size="lg"
              />
              <label className="sf-form__select">
                <span>Provider</span>
                <select
                  value={provider}
                  onChange={(event) => setProvider(event.target.value as ModelKeyInput["provider"])}
                  disabled={action.busy}
                >
                  {Object.entries(modelProviders).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <div className="sf-hosted-setup-help sf-muted">
                <CredentialHelp
                  provider={provider}
                  authKind={authKind}
                  onSwitchToRunner={onSwitchToRunner}
                />
                <p>Credentials are KMS-sealed at rest. Platform markup is $0.</p>
              </div>
              <TextField name="label" label="Label" disabled={action.busy} optional />
              <TextField
                key={`${provider}-${authKind}-${modelAttempt}`}
                name="secret"
                minLength={8}
                label={isSubscription ? "Subscription token" : "API key"}
                placeholder={
                  isSubscription
                    ? subscriptionPlaceholders[provider]
                    : apiKeyDetails[provider].prefix
                }
                type="password"
                autoComplete="new-password"
                disabled={action.busy}
                required
              />
              <div className="sf-hosted-actions">
                <Button type="submit" disabled={action.busy}>
                  {isSubscription ? "Save subscription token" : "Save API key"}
                </Button>
              </div>
            </form>
          )}
          <ErrorText message={action.error} />
        </>
      ) : (
        <LoadStatus {...query} />
      )}
    </Section>
  );
}

const forges = { github: "GitHub", gitlab: "GitLab", bitbucket: "Bitbucket" };
const authModes = { pat: "Personal access token (PAT)", github_app: "GitHub App", oauth: "OAuth" };

function ConnectedRepos({
  onContinue,
  continueLabel,
}: {
  onContinue?: () => void;
  continueLabel?: string;
}) {
  const { client, workspace, updateCount } = useHostedWorkspace();
  const { id } = workspace;
  const query = useWorkspaceQuery(client, id, readRepos);
  const action = useHostedAction();
  const repos = query.data;
  const canManage = canStartHostedWork(workspace.role);
  const [repoAttempt, setRepoAttempt] = useState(0);
  const [forge, setForge] = useState<RepoInput["forge"]>("github");
  const [authMode, setAuthMode] = useState<RepoInput["authMode"]>("pat");

  const connect = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!repos || action.busy) return;
    const form = e.currentTarget;
    const data = new FormData(form);
    const read = (field: string) => String(data.get(field) ?? "").trim();
    const body = {
      forge,
      authMode,
      fullName: read("fullName"),
      defaultBranch: read("defaultBranch") || "main",
      ...(read("token") ? { token: read("token") } : {}),
      ...(read("installationId") ? { installationId: read("installationId") } : {}),
      ...(read("webhookSecret") ? { webhookSecret: read("webhookSecret") } : {}),
    };
    setRepoAttempt((count) => count + 1);
    void action.run(async () => {
      const { repo } = await client.connectRepo(id, body);
      const saved = upsert(repos, repo, byId);
      query.setData(saved);
      updateCount("repoCount", saved.length);
      form.reset();
      toast.success("Repository connected");
    });
  };

  return (
    <Section title="Connected repos" step={2} status={repos?.length ? "Done ✓" : "Required"}>
      <div className="sf-hosted-setup-help sf-muted">
        <p>
          For GitHub, use a classic PAT with <code>repo</code> scope or a fine-grained PAT with read
          and write access to Contents, Pull requests, and Checks. For GitLab, use <code>api</code>{" "}
          scope. For Bitbucket, grant repository and pull request write access.
        </p>
        <p>Paste the generated Webhook URL in your repository under Settings → Webhooks.</p>
      </div>
      {repos ? (
        <>
          {repos.length === 0 && <p className="sf-muted">No repositories connected yet.</p>}
          {repos.length > 0 && (
            <ul className="sf-hosted-list">
              {repos.map((repo) => (
                <li key={repo.id}>
                  <div className="sf-hosted-actions">
                    <strong>{repo.fullName}</strong>
                    <Badge tone={repo.status === "verified" ? "success" : "neutral"}>
                      {repo.status}
                    </Badge>
                  </div>
                  <span className="sf-muted">
                    {forges[repo.forge]} · {repo.defaultBranch} · {authModes[repo.authMode]}
                  </span>
                  <TextField
                    label={`Webhook URL for ${repo.fullName}`}
                    value={repo.webhookUrl}
                    readOnly
                    copyable
                  />
                  {canManage && (
                    <div className="sf-hosted-actions">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={action.busy}
                        aria-label={`Verify ${repo.fullName}`}
                        onClick={() =>
                          void action.run(async () => {
                            const result = await client.verifyRepo(id, repo.id);
                            query.setData(upsert(repos, result.repo, byId));
                            toast.success("Repository verified");
                          })
                        }
                      >
                        Verify
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={action.busy}
                        aria-label={`Disconnect ${repo.fullName}`}
                        onClick={() =>
                          void action.run(async () => {
                            await client.disconnectRepo(id, repo.id);
                            const remaining = repos.filter((item) => item.id !== repo.id);
                            query.setData(remaining);
                            updateCount("repoCount", remaining.length);
                            toast.success("Repository disconnected");
                          })
                        }
                      >
                        Disconnect
                      </Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {repos.length > 0 && onContinue && (
            <div className="sf-setup-next">
              <Button variant="primary" size="sm" onClick={onContinue}>
                {continueLabel ?? "Continue →"}
              </Button>
            </div>
          )}
          {canManage && (
            <form className="sf-form" onSubmit={connect}>
              <div className="sf-form__row">
                <label className="sf-form__select">
                  <span>Forge</span>
                  <select
                    value={forge}
                    disabled={action.busy}
                    onChange={(e) => {
                      const next = e.target.value as RepoInput["forge"];
                      setForge(next);
                      if (next !== "github" && authMode === "github_app") setAuthMode("pat");
                    }}
                  >
                    {Object.entries(forges).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="sf-form__select">
                  <span>Auth mode</span>
                  <select
                    value={authMode}
                    disabled={action.busy}
                    onChange={(e) => setAuthMode(e.target.value as RepoInput["authMode"])}
                  >
                    {Object.entries(authModes)
                      .filter(([value]) => forge === "github" || value !== "github_app")
                      .map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                  </select>
                </label>
              </div>
              <div className="sf-form__row">
                <TextField
                  name="fullName"
                  label="Repository"
                  placeholder="owner/repo"
                  pattern={REPO_FULL_NAME_PATTERN}
                  required
                  disabled={action.busy}
                />
                <TextField
                  name="defaultBranch"
                  label="Default branch"
                  defaultValue="main"
                  optional
                  disabled={action.busy}
                />
              </div>
              {authMode === "github_app" ? (
                <TextField
                  name="installationId"
                  label="Installation ID"
                  required
                  disabled={action.busy}
                />
              ) : (
                <TextField
                  key={`${authMode}-${repoAttempt}`}
                  name="token"
                  label={authMode === "pat" ? "Personal access token" : "OAuth token"}
                  type="password"
                  autoComplete="new-password"
                  required
                  disabled={action.busy}
                />
              )}
              <TextField
                key={repoAttempt}
                name="webhookSecret"
                label="Webhook secret"
                type="password"
                autoComplete="new-password"
                optional
                disabled={action.busy}
              />
              <div className="sf-hosted-actions">
                <Button type="submit" disabled={action.busy}>
                  Connect repository
                </Button>
              </div>
            </form>
          )}
          <ErrorText message={action.error} />
        </>
      ) : (
        <LoadStatus {...query} />
      )}
    </Section>
  );
}

const readMembers = async (client: HostedClient, id: string) => (await client.members(id)).members;
const roles = ["admin", "maintainer", "reviewer", "viewer"] as const;

function Members() {
  const { client, workspace, executorMode } = useHostedWorkspace();
  const query = useWorkspaceQuery(client, workspace.id, readMembers);
  const action = useHostedAction();
  const [invited, setInvited] = useState<{ email: string; url: string }>();
  const members = query.data;
  const canInvite = workspace.role === "owner" || workspace.role === "admin";

  return (
    <Section title="Workspace & members" step={4} status="Optional">
      {executorMode === "simulated" && (workspace.onlineRunnerCount ?? 0) === 0 && (
        <p className="sf-hosted-simulated">
          Runs use a simulated preview of diffs, gates, and approvals while no local runner is
          online.
        </p>
      )}
      <dl className="sf-hosted-scope">
        <dt>Tenant ID</dt>
        <dd>
          <code>{workspace.tenantId}</code>
        </dd>
        <dt>Team ID</dt>
        <dd>
          <code>{workspace.teamId}</code>
        </dd>
        <dt>Executor</dt>
        <dd>
          <Badge>{executorMode}</Badge>
        </dd>
      </dl>
      {members ? (
        <>
          <ul className="sf-hosted-list">
            {members.map((member) => (
              <li key={member.userId}>
                <div className="sf-hosted-actions">
                  <strong>{member.name}</strong>
                  <Badge>{member.role}</Badge>
                  {member.pending && <Badge>Pending</Badge>}
                </div>
                <span className="sf-muted">{member.email}</span>
                {member.pending && (
                  <p className="sf-muted">
                    Waiting for them to accept. Invite this email again to replace the link.
                  </p>
                )}
              </li>
            ))}
          </ul>
          {canInvite && (
            <form
              className="sf-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (action.busy) return;
                const form = e.currentTarget;
                const data = new FormData(form);
                void action.run(async () => {
                  const { member, inviteUrl } = await client.invite(workspace.id, {
                    email: String(data.get("email")).trim(),
                    role: data.get("role") as WorkspaceRole,
                  });
                  query.setData(upsert(members, member, (row) => row.email));
                  setInvited({ email: member.email, url: inviteUrl });
                  form.reset();
                  toast.success("Invitation link created");
                });
              }}
            >
              <div className="sf-form__row">
                <TextField
                  name="email"
                  label="Invite by email"
                  type="email"
                  required
                  disabled={action.busy}
                />
                <label className="sf-form__select">
                  <span>Workspace role</span>
                  <select name="role" defaultValue="viewer" disabled={action.busy}>
                    {roles.map((role) => (
                      <option key={role}>{role}</option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="sf-hosted-actions">
                <Button type="submit" disabled={action.busy}>
                  Invite member
                </Button>
              </div>
            </form>
          )}
          {invited && (
            <div className="sf-hosted-runner-setup">
              <TextField
                label={`Invitation link for ${invited.email}`}
                value={invited.url}
                readOnly
                copyable
              />
              <p className="sf-muted">
                Send this link to {invited.email} yourself. It's shown once, works once and expires
                in 7 days. They sign in or sign up with that address, then accept.
              </p>
            </div>
          )}
          <ErrorText message={action.error} />
        </>
      ) : (
        <LoadStatus {...query} />
      )}
    </Section>
  );
}
