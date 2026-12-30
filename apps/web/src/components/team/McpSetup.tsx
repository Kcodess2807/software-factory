/**
 * The Connections screen's MCP setup: the Add MCP server form, each server's per-profile tool
 * allowlists, and the live Test connection panel.
 *
 * The form writes `integrations.mcp.servers.<id>` in factory.yaml and each profile's `spec.mcp`
 * through `saveMcpServer`; the gateway takes the change at the next `factory up`, which the saved
 * message says. The test lists the tools a run-like identity scoped to one profile (or every
 * profile) sees through the running gateway, with the latency and a pass/fail line per check.
 */
import { useState } from "react";
import { useFactory } from "../../data/react.tsx";
import {
  draftOf,
  emptyDraft,
  type McpServerDraft,
  type McpServerSetup,
  type McpSetup,
  type McpTestResult,
  parseDraft,
  profilesFor,
  savedText,
  toolsFor,
} from "../../model/mcp-setup.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Select } from "../ui/select.tsx";
import { TextField } from "../ui/text-field.tsx";

const ALL = "__all__";

/* ------------------------------------------------------------------ the form */

export function McpServerForm({
  setup,
  server,
  onSaved,
  onCancel,
}: {
  setup: McpSetup;
  /** Editing this server; absent adds a new one */
  server?: McpServerSetup;
  onSaved(message: string): void;
  onCancel(): void;
}) {
  const { client } = useFactory();
  const [initial] = useState<McpServerDraft>(() =>
    server ? draftOf(server, setup.profiles) : emptyDraft(),
  );
  const [draft, setDraft] = useState<McpServerDraft>(initial);
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof McpServerDraft>(key: K, value: McpServerDraft[K]) =>
    setDraft((d) => ({ ...d, [key]: value }));

  async function save() {
    setError(undefined);
    const parsed = parseDraft(draft, initial.allow);
    if (!parsed.ok) {
      setProblems(parsed.problems);
      return;
    }
    setProblems({});
    if (!client.saveMcpServer) {
      setError("This factory can't save MCP servers from here.");
      return;
    }
    setBusy(true);
    const r = await client.saveMcpServer(parsed.server, parsed.body);
    setBusy(false);
    if (r.ok) return onSaved(savedText(r.value));
    setError(r.error);
    if (r.problems) setProblems(Object.fromEntries(r.problems.map((p) => [p.field, p.message])));
  }

  const field = (
    key: "resource" | "endpoint" | "issuer" | "tokenEndpoint" | "revocationEndpoint" | "clientId",
    label: string,
    hint: string,
    optional = false,
  ) => (
    <TextField
      label={label}
      hint={hint}
      optional={optional}
      value={draft[key]}
      error={problems[key]}
      spellCheck={false}
      autoComplete="off"
      onChange={(e) => set(key, e.currentTarget.value)}
      data-mcp-field={key}
    />
  );

  return (
    <form
      className="sf-mcp-form"
      data-mcp-form
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <TextField
        label="Server ID"
        hint="How task profiles name it: lowercase letters, digits and -"
        value={draft.id}
        error={problems.id ?? problems.server}
        readOnly={Boolean(server)}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => set("id", e.currentTarget.value)}
        data-mcp-field="id"
      />
      {field(
        "resource",
        "MCP server URL",
        "Its https:// resource URI; agents reach it only through the gateway",
      )}
      {field(
        "endpoint",
        "Endpoint",
        "Only if the MCP endpoint differs from the resource URL",
        true,
      )}
      {field("issuer", "Authorization server", "The OAuth issuer the broker gets its tokens from")}
      {field("tokenEndpoint", "Token endpoint", "The authorization server's token URL")}
      {field("revocationEndpoint", "Revocation endpoint", "If the server revokes tokens", true)}
      {field(
        "clientId",
        "Client ID",
        "The factory's client id there: its metadata document URL, or a registered id",
      )}
      <TextField
        label="Scopes"
        hint="The OAuth scopes runs use, separated by spaces"
        value={draft.scopes}
        error={problems.scopes}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => set("scopes", e.currentTarget.value)}
        data-mcp-field="scopes"
      />
      <Select
        label="Whose grant runs use"
        value={draft.grant}
        options={[
          { value: "team", label: "The team's connection" },
          {
            value: "requester",
            label: "Each requester's own",
            description: "The team's only for a requester who isn't in the directory",
          },
        ]}
        onChange={(v) => set("grant", v === "requester" ? "requester" : "team")}
      />
      {draft.revocationEndpoint.trim() ? (
        <Select
          label="When a run's access token is revoked"
          value={draft.revocationCascades ? "ends" : "stays"}
          options={[
            {
              value: "ends",
              label: "The connection may end too",
              description: "The safe choice if you don't know: run tokens expire on their own",
            },
            {
              value: "stays",
              label: "The connection stays",
              description: "Run tokens are revoked when the run ends",
            },
          ]}
          onChange={(v) => set("revocationCascades", v !== "stays")}
        />
      ) : null}
      <fieldset className="sf-mcp-form__allow">
        <legend>Allowed tools, per task profile</legend>
        <p className="sf-muted">
          List each tool by name; there is no wildcard. A profile left empty gets no tools on this
          server.
        </p>
        {setup.profiles.length === 0 ? (
          <p className="sf-muted">This factory has no task profiles in .factory/profiles/ yet.</p>
        ) : (
          setup.profiles.map((p) => (
            <TextField
              key={p.profile}
              label={<code>{p.profile}</code>}
              hint={
                p.workflows.length ? `Used by ${p.workflows.join(", ")}` : "No workflow lists it"
              }
              optional
              value={draft.allow[p.profile] ?? ""}
              error={problems[`allow.${p.profile}`]}
              spellCheck={false}
              autoComplete="off"
              placeholder="list_issues, get_issue"
              onChange={(e) => {
                const value = e.currentTarget.value;
                setDraft((d) => ({ ...d, allow: { ...d.allow, [p.profile]: value } }));
              }}
              data-mcp-allow={p.profile}
            />
          ))
        )}
      </fieldset>
      {error ? (
        <p className="sf-connect__error" role="alert" data-mcp-error>
          {error}
        </p>
      ) : null}
      <div className="sf-mcp-form__actions">
        <Button type="submit" size="sm" disabled={busy}>
          {busy ? "Saving…" : server ? "Save server" : "Add server"}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/* ------------------------------------------------------------------ allowlists */

export function ProfileAllowlists({ setup, server }: { setup: McpSetup; server: string }) {
  const profiles = profilesFor(setup, server);
  if (!profiles.length)
    return (
      <p className="sf-muted" data-mcp-allowlist="none">
        No task profile allows any tool on {server} yet, so no agent sees it.
      </p>
    );
  return (
    <dl className="sf-mcp-allow" data-mcp-allowlist={server}>
      {profiles.map((p) => (
        <div key={p.profile} className="sf-mcp-allow__row">
          <dt>
            <code>{p.profile}</code>
          </dt>
          <dd>{toolsFor(p, server).join(", ")}</dd>
        </div>
      ))}
    </dl>
  );
}

/* ------------------------------------------------------------------ the test */

const STATUS_TONE = {
  pass: "success",
  fail: "danger",
  warn: "warning",
  skip: "neutral",
} as const;

const CHECK_LABEL: Record<string, string> = {
  configured: "Configured",
  deployed: "Deployed",
  allowlist: "Allowlist",
  handshake: "Handshake",
  scoped: "Scoped",
  coverage: "Coverage",
};

export function TestResult({ result }: { result: McpTestResult }) {
  return (
    <div className="sf-mcp-test__result" data-mcp-test-result={result.ok ? "pass" : "fail"}>
      <p>
        <Badge tone={result.ok ? "success" : "danger"} dot>
          {result.ok ? "passed" : "failed"}
        </Badge>{" "}
        {result.latencyMs !== undefined ? (
          <span className="sf-muted">{result.latencyMs} ms · </span>
        ) : null}
        <span className="sf-muted">
          as <code>{result.identity.subject ?? "the team's bot"}</code>, profile{" "}
          <code>{result.identity.profile}</code>
          {result.identity.ttlSeconds ? `, a ${result.identity.ttlSeconds}-second run token` : ""}
        </span>
      </p>
      <ul className="sf-mcp-test__checks">
        {result.checks.map((c) => (
          <li key={c.check} data-check={c.check} data-status={c.status}>
            <Badge tone={STATUS_TONE[c.status]} size="sm">
              {CHECK_LABEL[c.check] ?? c.check}
            </Badge>{" "}
            <span>{c.message}</span>
          </li>
        ))}
      </ul>
      {result.tools.length ? (
        <>
          <p className="sf-muted">
            {result.tools.length} tool{result.tools.length === 1 ? "" : "s"} this identity can call:
          </p>
          <ul className="sf-mcp-test__tools" data-mcp-tools>
            {result.tools.map((t) => (
              <li key={t.name}>
                <code>{t.name}</code>
                {t.description ? <span className="sf-muted"> — {t.description}</span> : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}

export function McpTestPanel({ setup, server }: { setup: McpSetup; server: string }) {
  const { client } = useFactory();
  const profiles = profilesFor(setup, server);
  const [profile, setProfile] = useState<string>(profiles[0]?.profile ?? ALL);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<McpTestResult | undefined>();
  const [error, setError] = useState<string | undefined>();
  if (!setup.testable || !client.testMcpConnection) return null;

  async function run() {
    if (!client.testMcpConnection) return;
    setBusy(true);
    setError(undefined);
    const r = await client.testMcpConnection(server, profile === ALL ? {} : { profile });
    setBusy(false);
    if (r.ok) setResult(r.value);
    else {
      setResult(undefined);
      setError(r.error);
    }
  }

  return (
    <div className="sf-mcp-test" data-mcp-test={server}>
      <div className="sf-mcp-test__bar">
        <Select
          size="sm"
          aria-label={`Profile to test ${server} as`}
          value={profile}
          options={[
            ...profiles.map((p) => ({
              value: p.profile,
              label: p.profile,
              description: `${toolsFor(p, server).length} tools${p.workflows.length ? ` · ${p.workflows.join(", ")}` : ""}`,
            })),
            { value: ALL, label: "Every profile", description: "The union of their tools" },
          ]}
          onChange={setProfile}
        />
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run()}>
          {busy ? "Testing…" : "Test connection"}
        </Button>
      </div>
      {error ? (
        <p className="sf-connect__error" role="alert">
          {error}
        </p>
      ) : null}
      {result ? <TestResult result={result} /> : null}
    </div>
  );
}
