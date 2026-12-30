import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createJiraClient } from "../../src/jira/client.ts";
import {
  createJiraBridge,
  type JiraBridgeOptions,
  type JiraWorkItem,
} from "../../src/jira/index.ts";

const binding = { siteId: "test-site", projectId: "10001", origin: "https://jira.example.com" };
const secret = "test-token-webhook";
const issueId = "12500";
const request = {
  issueId,
  runId: "run-test",
  transitionId: "event-test",
  status: "succeeded",
} as const;

function webhook(event: number, options: { trace?: string; deliveryId?: string } = {}) {
  const body = new TextEncoder().encode(
    JSON.stringify({
      webhookEvent: "jira:issue_updated",
      timestamp: event,
      issue: {
        id: issueId,
        self: `${binding.origin}/rest/api/3/issue/${issueId}`,
        key: "FORGED-2",
        fields: {
          project: { id: binding.projectId },
          summary: "Forged title",
          status: { id: "99" },
        },
      },
      approval: { decision: "approve" },
    }),
  );
  const headers = new Headers({
    "x-hub-signature": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    "x-atlassian-webhook-identifier": options.deliveryId ?? String(event),
  });
  if (options.trace) headers.set("x-atlassian-webhook-trace", options.trace);
  return { method: "POST", url: new URL("https://factory.example.com/hooks/jira"), body, headers };
}

function jira() {
  const calls: string[] = [];
  let marker: string | undefined;
  let project = binding.projectId;
  let status = "1";
  let revision = 1;
  let labels: string[] = [];
  let posts = 0;
  let mode: "ok" | "rate_limit" | "lost" | "unknown" = "ok";
  let to = "2";
  const transport: JiraBridgeOptions["transport"] = {
    kind: "byo_worker_relay",
    async send({ path, binding: bound, method, headers, body }) {
      expect(bound).toEqual(binding);
      expect(path).toMatch(/^\/rest\/api\/3\/issue\/12500(?:\?|\/transitions)/);
      calls.push(`${method} ${path.split("?")[0]}`);
      if (method === "POST") {
        posts++;
        if (mode === "rate_limit") return new Response(null, { status: 429 });
        if (mode === "unknown") throw Error("Lost before known outcome");
        expect(body?.transition.id).toBe("31");
        marker = body?.properties[0]?.value;
        expect(headers["x-atlassian-webhook-trace"]).toBe(marker);
        status = "2";
        revision++;
        if (mode === "lost") throw Error("Dropped successful HTTP reply");
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/transitions"))
        return Response.json({
          transitions: [{ id: "31", to: { id: to }, isAvailable: true, isGlobal: false }],
        });
      return Response.json({
        id: issueId,
        key: "FACTORY-1",
        fields: {
          project: { id: project },
          summary: "Canonical title",
          status: { id: status },
          updated: `2026-01-01T00:00:0${revision}.000+0000`,
          labels,
        },
        properties: { "agentrail.transition": marker },
      });
    },
  };
  return {
    transport,
    calls,
    get marker() {
      return marker;
    },
    get posts() {
      return posts;
    },
    setMode(value: typeof mode) {
      mode = value;
    },
    setTarget(value: string) {
      to = value;
    },
    setProject(value: string) {
      project = value;
    },
    update(value: string, version: number) {
      status = value;
      revision = version;
    },
    setLabels(value: string[], version: number) {
      labels = value;
      revision = version;
    },
  };
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const provider = jira();
  const directory = mkdtempSync(join(tmpdir(), "sf-jira-"));
  dirs.push(directory);
  const submissions: JiraWorkItem[] = [];
  const options: JiraBridgeOptions = {
    binding,
    directory,
    auth: { hmacSecret: secret },
    transport: provider.transport,
    transitions: { succeeded: { jiraTransitionId: "31", fromStatusId: "1", targetStatusId: "2" } },
    async submit(item) {
      submissions.push(item);
    },
  };
  return { provider, options, submissions, open: () => createJiraBridge(options) };
}

describe("Jira intake", () => {
  it("converges from duplicate, reordered and concurrent hints across restart", async () => {
    const { open, provider, submissions } = fixture();
    provider.update("2", 3);
    const bridge = open();
    const first = webhook(3);
    const results = await Promise.all([bridge.receive(first), open().receive(first)]);
    expect(results).toEqual([
      { ok: true, outcome: "submitted" },
      { ok: true, outcome: "duplicate" },
    ]);
    expect(await open().receive(webhook(2))).toMatchObject({ ok: true, outcome: "stale" });
    provider.update("1", 1);
    expect(await open().receive(webhook(1))).toMatchObject({ ok: true, outcome: "stale" });
    expect(provider.calls).toHaveLength(3);
    expect(submissions).toEqual([
      expect.objectContaining({
        title: "Canonical title",
        issue: { ...binding, issueId },
        approvalAuthority: "none",
      }),
    ]);
    expect(submissions[0]?.source.url).toBe("https://jira.example.com/browse/FACTORY-1");
  });

  it("uses the durable submission intent after a callback loses its acknowledgement", async () => {
    const { open, options, submissions } = fixture();
    const submit = options.submit;
    options.submit = async (item) => {
      await submit(item);
      throw Error("Coordinator reply lost");
    };
    expect(await open().receive(webhook(1))).toMatchObject({ ok: false, code: "unavailable" });
    options.submit = submit;
    await open().resumeIntake();
    expect(submissions).toHaveLength(2);
    expect(submissions[0]).toEqual(submissions[1]);
    expect(await open().receive(webhook(1))).toMatchObject({ ok: true, outcome: "duplicate" });
  });

  it("requires canonical project membership and never passes Jira approvals to admission", async () => {
    const { open, provider, submissions } = fixture();
    provider.setProject("10002");
    expect(await open().receive(webhook(1))).toMatchObject({ ok: false, code: "scope_mismatch" });
    provider.setProject(binding.projectId);
    provider.update("99", 3);
    await open().receive(webhook(3));
    expect(submissions).toHaveLength(1);
    expect(submissions[0]?.approvalAuthority).toBe("none");
    expect(submissions[0]).not.toHaveProperty("approval");
    expect(submissions[0]).not.toHaveProperty("status");
    expect(provider.posts).toBe(0);
  });

  it("blocks private literals and private DNS in direct mode while allowing a pinned relay", async () => {
    const transport = {
      kind: "direct",
      authorization: () => "Bearer test-token-outbound",
    } as const;
    for (const origin of ["https://127.0.0.1", "https://10.0.0.1", "https://[::1]"]) {
      expect(() => createJiraClient({ ...binding, origin }, transport)).toThrow(
        "destination refused",
      );
    }
    const client = createJiraClient(binding, {
      ...transport,
      lookup: async () => [{ address: "192.168.1.12" }],
    });
    await expect(client.readIssue(issueId)).rejects.toThrow("destination refused");
    const { transport: relay } = jira();
    const pinned = createJiraClient(
      { ...binding, origin: "https://10.0.0.1" },
      {
        kind: "byo_worker_relay",
        send: (message, signal) => {
          expect(message.binding.origin).toBe("https://10.0.0.1");
          expect(message.redirect).toBe("error");
          if (relay.kind !== "byo_worker_relay") throw Error("Expected test relay");
          return relay.send({ ...message, binding }, signal);
        },
      },
    );
    expect(await pinned.readIssue(issueId)).toMatchObject({ issueId });
  });

  it("does not admit an unlabeled issue, and admits it once the label is added", async () => {
    const { open, provider, options, submissions } = fixture();
    options.labels = ["Factory"];
    const bridge = open();
    expect(await bridge.receive(webhook(1))).toMatchObject({ ok: true, outcome: "ignored" });
    expect(submissions).toHaveLength(0);
    await open().resumeIntake();
    expect(submissions).toHaveLength(0);
    expect(await open().receive(webhook(1))).toMatchObject({ ok: true, outcome: "duplicate" });
    provider.setLabels(["factory"], 2);
    expect(await open().receive(webhook(2))).toMatchObject({ ok: true, outcome: "submitted" });
    expect(submissions).toHaveLength(1);
    expect(submissions[0]?.labels).toEqual(["factory"]);
    expect(submissions[0]?.bodyDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(await open().receive(webhook(2))).toMatchObject({ ok: true, outcome: "duplicate" });
    expect(submissions).toHaveLength(1);
  });

  it("persists and replays the saved submission intent even when prepare changes", async () => {
    const { open, options } = fixture();
    const replayed: unknown[] = [];
    let workflow = "triage";
    let repo = "acme/app";
    let fail = true;
    options.prepare = (item) => ({
      record: {
        deliveryId: `jira-audit:${item.bodyDigest}`,
        sourceId: "jira_issues",
        sourceType: "jira.issue",
        externalId: item.source.externalId,
        outcome: "matched",
        reason: "label_matched",
        workflow,
        workItemId: "w_test",
      },
      request: {
        source: item.source,
        title: item.title,
        requester: { kind: "system", id: "jira" },
        repo,
        workflow,
        dedupeKey: item.dedupeKey,
      },
    });
    options.submit = async (_item, intent) => {
      if (fail) throw Error("temporary outage");
      replayed.push(intent);
    };
    expect(await open().receive(webhook(1))).toMatchObject({ ok: false, code: "unavailable" });
    workflow = "other";
    repo = "acme/other";
    fail = false;
    await open().resumeIntake();
    expect(replayed).toEqual([
      expect.objectContaining({
        record: expect.objectContaining({ workflow: "triage", sourceId: "jira_issues" }),
        request: expect.objectContaining({ workflow: "triage", repo: "acme/app" }),
      }),
    ]);
  });

  it("refuses to replay a pending legacy admission without saved intent", async () => {
    const { open, options } = fixture();
    const submit = options.submit;
    options.submit = async () => {
      throw Error("temporary outage");
    };
    expect(await open().receive(webhook(1))).toMatchObject({ ok: false, code: "unavailable" });
    let prepared = 0;
    let submitted = 0;
    options.prepare = () => {
      prepared++;
      throw Error("must not rebuild legacy intent");
    };
    options.submit = async (item) => {
      submitted++;
      await submit(item);
    };
    await expect(open().resumeIntake()).rejects.toThrow(/missing a valid saved submission intent/);
    expect(await open().receive(webhook(2))).toMatchObject({ ok: false, code: "unavailable" });
    expect(prepared).toBe(0);
    expect(submitted).toBe(0);
  });

  it("rejects malformed persisted submission intents without falling back to current config", async () => {
    let fail = true;
    const validPrepare: NonNullable<JiraBridgeOptions["prepare"]> = (item) => ({
      record: {
        deliveryId: `jira-audit:${item.bodyDigest}`,
        sourceId: "jira_issues",
        sourceType: "jira.issue",
        externalId: item.source.externalId,
        outcome: "matched",
        reason: "label_matched",
        workflow: "triage",
        workItemId: "w_test",
      },
      request: {
        source: item.source,
        title: item.title,
        requester: { kind: "system", id: "jira" },
        repo: "acme/app",
        workflow: "triage",
        dedupeKey: item.dedupeKey,
      },
    });
    type MutableIntent = {
      record: Record<string, unknown>;
      request: Record<string, unknown>;
    };
    const mutateCases: ((intent: MutableIntent) => void)[] = [
      (intent) => {
        intent.record.workflow = "";
      },
      (intent) => {
        intent.request.requester = { kind: "system", id: "" };
      },
      (intent) => {
        intent.request.repo = "not-a-repo";
      },
      (intent) => {
        (intent.request.source as Record<string, unknown>).type = "github.issue";
      },
      (intent) => {
        (intent.request.source as Record<string, unknown>).deliveryId = "";
      },
    ];
    for (const mutate of mutateCases) {
      const dir = mkdtempSync(join(tmpdir(), "sf-jira-intent-"));
      dirs.push(dir);
      const localProvider = jira();
      const base: JiraBridgeOptions = {
        binding,
        directory: dir,
        auth: { hmacSecret: secret },
        transport: localProvider.transport,
        transitions: {},
        prepare: validPrepare,
        submit: async () => {
          if (fail) throw Error("temporary outage");
        },
      };
      fail = true;
      expect(await createJiraBridge(base).receive(webhook(1))).toMatchObject({
        ok: false,
        code: "unavailable",
      });
      const siteDir = join(dir, readdirSync(dir)[0] as string);
      const journalPath = join(siteDir, `${issueId}.json`);
      const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
        admission: { intent: MutableIntent };
      };
      mutate(journal.admission.intent);
      writeFileSync(journalPath, JSON.stringify(journal));
      fail = false;
      let prepared = 0;
      let submitted = 0;
      await expect(
        createJiraBridge({
          ...base,
          prepare: (item) => {
            prepared++;
            return validPrepare(item);
          },
          submit: async () => {
            submitted++;
          },
        }).resumeIntake(),
      ).rejects.toThrow(/missing a valid saved submission intent/);
      expect(prepared).toBe(0);
      expect(submitted).toBe(0);
    }
  });

  it("does not consume a delivery or advance updatedAt when condition errors", async () => {
    const { open, provider, options, submissions } = fixture();
    let mode: "error" | "throw" | "admit" = "error";
    options.condition = () => {
      if (mode === "throw") throw Error("boom");
      return mode;
    };
    expect(await open().receive(webhook(1))).toEqual({ ok: false, code: "when_error" });
    expect(submissions).toHaveLength(0);
    mode = "throw";
    expect(await open().receive(webhook(1))).toEqual({ ok: false, code: "when_error" });
    expect(submissions).toHaveLength(0);
    mode = "admit";
    // Same webhook digest and same Jira updatedAt must still evaluate and admit.
    expect(await open().receive(webhook(1))).toMatchObject({ ok: true, outcome: "submitted" });
    expect(submissions).toHaveLength(1);
    provider.update("2", 2);
    expect(await open().receive(webhook(2))).toMatchObject({ ok: true, outcome: "observed" });
  });

  it("continues replaying independent issues when one fails in resumeIntake", async () => {
    const { options } = fixture();
    const firstWebhook = webhook(1);
    const secondIssueId = "12501";
    const secondBody = new TextEncoder().encode(
      JSON.stringify({
        webhookEvent: "jira:issue_updated",
        timestamp: 1,
        issue: {
          id: secondIssueId,
          self: `${binding.origin}/rest/api/3/issue/${secondIssueId}`,
          fields: { project: { id: binding.projectId } },
        },
      }),
    );
    const secondWebhook = {
      method: "POST",
      url: firstWebhook.url,
      body: secondBody,
      headers: new Headers({
        "x-hub-signature": `sha256=${createHmac("sha256", secret).update(secondBody).digest("hex")}`,
      }),
    };
    const transport: JiraBridgeOptions["transport"] = {
      kind: "byo_worker_relay",
      async send({ path }) {
        const id = path.includes(secondIssueId) ? secondIssueId : issueId;
        return Response.json({
          id,
          key: `FACTORY-${id}`,
          fields: {
            project: { id: binding.projectId },
            summary: `Issue ${id}`,
            status: { id: "1" },
            updated: "2026-01-01T00:00:01.000+0000",
            labels: ["factory"],
          },
        });
      },
    };
    const prepare: NonNullable<JiraBridgeOptions["prepare"]> = (item) => ({
      record: {
        deliveryId: `jira-audit:${item.bodyDigest}`,
        sourceId: "jira_issues",
        sourceType: "jira.issue",
        externalId: item.source.externalId,
        outcome: "matched",
        reason: "label_matched",
        workflow: "triage",
        workItemId: "w_test",
      },
      request: {
        source: item.source,
        title: item.title,
        requester: { kind: "system", id: "jira" },
        repo: "acme/app",
        workflow: "triage",
        dedupeKey: item.dedupeKey,
      },
    });
    const base: JiraBridgeOptions = {
      ...options,
      transport,
      prepare,
      submit: async () => {
        throw Error("outage");
      },
    };
    expect(await createJiraBridge(base).receive(firstWebhook)).toMatchObject({
      ok: false,
      code: "unavailable",
    });
    expect(await createJiraBridge(base).receive(secondWebhook)).toMatchObject({
      ok: false,
      code: "unavailable",
    });
    // Strip saved intent from issue 12500 only.
    const siteDir = join(options.directory, readdirSync(options.directory)[0] as string);
    const firstJournalPath = join(siteDir, `${issueId}.json`);
    const firstJournal = JSON.parse(readFileSync(firstJournalPath, "utf8")) as {
      admission?: { intent?: unknown };
    };
    delete firstJournal.admission?.intent;
    writeFileSync(firstJournalPath, JSON.stringify(firstJournal));

    const replayed: string[] = [];
    const error = await createJiraBridge({
      ...base,
      submit: async (item) => {
        replayed.push(item.issue.issueId);
      },
    })
      .resumeIntake()
      .catch((err: unknown) => err);
    expect(replayed).toEqual([secondIssueId]);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as Error).message).toContain(issueId);
    expect((error as Error).message).toMatch(/missing a valid saved submission intent/);
  });

  it("preserves multiple failures per issue and distinguishes mixed failure types across issues", async () => {
    const { options } = fixture();
    const firstWebhook = webhook(1);
    const secondIssueId = "12501";
    const secondBody = new TextEncoder().encode(
      JSON.stringify({
        webhookEvent: "jira:issue_updated",
        timestamp: 1,
        issue: {
          id: secondIssueId,
          self: `${binding.origin}/rest/api/3/issue/${secondIssueId}`,
          fields: { project: { id: binding.projectId } },
        },
      }),
    );
    const secondWebhook = {
      method: "POST",
      url: firstWebhook.url,
      body: secondBody,
      headers: new Headers({
        "x-hub-signature": `sha256=${createHmac("sha256", secret).update(secondBody).digest("hex")}`,
      }),
    };
    const transport: JiraBridgeOptions["transport"] = {
      kind: "byo_worker_relay",
      async send({ path }) {
        const id = path.includes(secondIssueId) ? secondIssueId : issueId;
        return Response.json({
          id,
          key: `FACTORY-${id}`,
          fields: {
            project: { id: binding.projectId },
            summary: `Issue ${id}`,
            status: { id: "1" },
            updated: "2026-01-01T00:00:01.000+0000",
            labels: ["factory"],
          },
        });
      },
    };
    const prepare: NonNullable<JiraBridgeOptions["prepare"]> = (item) => ({
      record: {
        deliveryId: `jira-audit:${item.bodyDigest}`,
        sourceId: "jira_issues",
        sourceType: "jira.issue",
        externalId: item.source.externalId,
        outcome: "matched",
        reason: "label_matched",
        workflow: "triage",
        workItemId: "w_test",
      },
      request: {
        source: item.source,
        title: item.title,
        requester: { kind: "system", id: "jira" },
        repo: "acme/app",
        workflow: "triage",
        dedupeKey: item.dedupeKey,
      },
    });
    const base: JiraBridgeOptions = {
      ...options,
      transport,
      prepare,
      makeAudit: ({ bodyDigest, outcome, reason }) => ({
        deliveryId: `jira-audit:${bodyDigest}`,
        sourceId: "jira_issues",
        sourceType: "jira.issue",
        outcome: outcome === "rejected" ? "rejected" : "ignored",
        reason,
      }),
      recordAudit: async () => {
        throw Error("audit outage");
      },
      submit: async () => {
        throw Error("submission outage");
      },
    };
    expect(await createJiraBridge(base).receive(firstWebhook)).toMatchObject({
      ok: false,
      code: "unavailable",
    });
    expect(await createJiraBridge(base).receive(secondWebhook)).toMatchObject({
      ok: false,
      code: "unavailable",
    });
    // Make issue 12500 missing saved intent AND also give it a pending audit failure.
    const siteDir = join(options.directory, readdirSync(options.directory)[0] as string);
    const firstJournalPath = join(siteDir, `${issueId}.json`);
    const firstJournal = JSON.parse(readFileSync(firstJournalPath, "utf8")) as {
      admission?: { intent?: unknown };
      deliveries: Record<string, { pendingAudit?: unknown }>;
    };
    delete firstJournal.admission?.intent;
    firstJournal.deliveries["sha256:pending-audit"] = {
      pendingAudit: {
        deliveryId: "jira-audit:pending",
        sourceId: "jira_issues",
        sourceType: "jira.issue",
        outcome: "ignored",
        reason: "label_missing",
      },
    };
    writeFileSync(firstJournalPath, JSON.stringify(firstJournal));

    const error = await createJiraBridge(base)
      .resumeIntake()
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(AggregateError);
    const agg = error as AggregateError;
    expect(agg.message).toContain(
      `missing a valid saved submission intent for issue(s): ${issueId}`,
    );
    expect(agg.message).toContain("replay failed for ");
    expect(agg.message).toContain(`issue ${issueId} (audit)`);
    expect(agg.message).toContain(`issue ${secondIssueId} (admission)`);
    expect(agg.message).not.toMatch(
      new RegExp(`missing a valid saved submission intent for issue\\(s\\): [^;]*${secondIssueId}`),
    );
    const messages = agg.errors.map((e) => (e instanceof Error ? e.message : String(e)));
    expect(messages).toHaveLength(3);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringContaining(`issue ${issueId} (admission: missing saved submission intent)`),
        expect.stringContaining(`issue ${issueId} (audit)`),
        expect.stringContaining(`issue ${secondIssueId} (admission)`),
      ]),
    );
  });

  it("evaluates condition before admitting and preserves failed audit records for retry", async () => {
    const { open, provider, options, submissions } = fixture();
    const audits: string[] = [];
    let failAudit = true;
    options.condition = (issue) => (issue.labels.includes("ready") ? "admit" : "ignore");
    options.makeAudit = ({ bodyDigest, outcome, reason }) => ({
      deliveryId: `jira-audit:${bodyDigest}`,
      sourceId: "jira_issues",
      sourceType: "jira.issue",
      outcome: outcome === "rejected" ? "rejected" : "ignored",
      reason,
    });
    options.recordAudit = async (record) => {
      if (failAudit) throw Error("audit outage");
      audits.push(`${record.outcome}:${record.reason}`);
    };
    expect(await open().receive(webhook(1))).toMatchObject({ ok: false, code: "unavailable" });
    expect(submissions).toHaveLength(0);
    expect(audits).toEqual([]);
    failAudit = false;
    expect(await open().receive(webhook(1))).toMatchObject({
      ok: true,
      outcome: "ignored",
      reason: "when_false",
      audited: true,
    });
    expect(await open().receive(webhook(1))).toMatchObject({
      ok: true,
      outcome: "duplicate",
      reason: "when_false",
      audited: true,
    });
    expect(submissions).toHaveLength(0);
    expect(audits).toEqual(["ignored:when_false"]);
    provider.setLabels(["ready"], 2);
    expect(await open().receive(webhook(2))).toMatchObject({ ok: true, outcome: "submitted" });
    expect(submissions).toHaveLength(1);
  });

  it("retries pending audits on subsequent deliveries without altering the current result", async () => {
    const { open, provider, options, submissions } = fixture();
    const recorded: string[] = [];
    const attempts: string[] = [];
    const failingIds = new Set<string>();
    options.condition = (issue) => (issue.labels.includes("ready") ? "admit" : "ignore");
    options.makeAudit = ({ bodyDigest, outcome, reason }) => ({
      deliveryId: `jira-audit:${bodyDigest}`,
      sourceId: "jira_issues",
      sourceType: "jira.issue",
      outcome: outcome === "rejected" ? "rejected" : "ignored",
      reason,
    });
    options.recordAudit = async (record) => {
      attempts.push(record.deliveryId);
      if (failingIds.has(record.deliveryId)) throw Error("audit outage");
      recorded.push(record.deliveryId);
    };

    // First delivery fails while writing its pending audit.
    failingIds.add("jira-audit:placeholder");
    const first = webhook(1);
    const firstDigest = createHash("sha256").update(first.body).digest("hex");
    const firstAuditId = `jira-audit:${firstDigest}`;
    failingIds.add(firstAuditId);
    expect(await open().receive(first)).toMatchObject({ ok: false, code: "unavailable" });
    expect(submissions).toHaveLength(0);
    expect(recorded).toEqual([]);

    // Inject a second pending audit that will keep failing while the first succeeds on retry.
    const siteDir = join(options.directory, readdirSync(options.directory)[0] as string);
    const journalPath = join(siteDir, `${issueId}.json`);
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      deliveries: Record<string, { pendingAudit?: unknown; audit?: unknown }>;
    };
    const stickyAuditId = "jira-audit:sticky-failure";
    const stickyPayload = {
      deliveryId: stickyAuditId,
      sourceId: "jira_issues",
      sourceType: "jira.issue",
      outcome: "ignored",
      reason: "stale",
    };
    journal.deliveries["sha256:sticky-failure"] = { pendingAudit: stickyPayload };
    writeFileSync(journalPath, JSON.stringify(journal));
    failingIds.delete(firstAuditId);
    failingIds.add(stickyAuditId);

    // Subsequent delivery is admitted; it retries both pending audits independently.
    // The first succeeds and is cleared; the sticky one fails without altering "submitted".
    provider.setLabels(["ready"], 2);
    expect(await open().receive(webhook(2))).toMatchObject({ ok: true, outcome: "submitted" });
    expect(submissions).toHaveLength(1);
    expect(recorded).toEqual([firstAuditId]);
    expect(attempts.filter((id) => id === firstAuditId)).toHaveLength(2);
    expect(attempts.filter((id) => id === stickyAuditId)).toHaveLength(1);

    const after = JSON.parse(readFileSync(journalPath, "utf8")) as {
      deliveries: Record<string, { pendingAudit?: unknown; audit?: unknown }>;
    };
    const firstEntry = after.deliveries[`sha256:${firstDigest}`];
    expect(firstEntry?.pendingAudit).toBeUndefined();
    expect(firstEntry?.audit).toEqual({ outcome: "ignored", reason: "when_false" });
    expect(after.deliveries["sha256:sticky-failure"]?.pendingAudit).toEqual(stickyPayload);
    expect(after.deliveries["sha256:sticky-failure"]?.audit).toBeUndefined();

    // A third delivery (observed) does not re-record the already-settled first audit,
    // retries the sticky one, and still returns its own audited result.
    provider.update("2", 3);
    const third = webhook(3);
    const thirdDigest = createHash("sha256").update(third.body).digest("hex");
    const thirdAuditId = `jira-audit:${thirdDigest}`;
    expect(await open().receive(third)).toMatchObject({
      ok: true,
      outcome: "observed",
      audited: true,
    });
    expect(recorded).toEqual([firstAuditId, thirdAuditId]);
    expect(attempts.filter((id) => id === firstAuditId)).toHaveLength(2);
    expect(attempts.filter((id) => id === stickyAuditId)).toHaveLength(2);
    expect(attempts.filter((id) => id === thirdAuditId)).toHaveLength(1);
  });

  it("retries other pending audits when a duplicate delivery's own pending audit fails", async () => {
    const { open, options, submissions } = fixture();
    const recorded: string[] = [];
    const attempts: string[] = [];
    const failingIds = new Set<string>();
    options.condition = () => "ignore";
    options.makeAudit = ({ bodyDigest, outcome, reason }) => ({
      deliveryId: `jira-audit:${bodyDigest}`,
      sourceId: "jira_issues",
      sourceType: "jira.issue",
      outcome: outcome === "rejected" ? "rejected" : "ignored",
      reason,
    });
    options.recordAudit = async (record) => {
      attempts.push(record.deliveryId);
      if (failingIds.has(record.deliveryId)) throw Error("audit outage");
      recorded.push(record.deliveryId);
    };

    const first = webhook(1);
    const firstDigest = createHash("sha256").update(first.body).digest("hex");
    const firstAuditId = `jira-audit:${firstDigest}`;
    failingIds.add(firstAuditId);
    expect(await open().receive(first)).toMatchObject({ ok: false, code: "unavailable" });
    expect(submissions).toHaveLength(0);

    // Add a second pending audit that will succeed when retried by the duplicate delivery.
    const siteDir = join(options.directory, readdirSync(options.directory)[0] as string);
    const journalPath = join(siteDir, `${issueId}.json`);
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      deliveries: Record<string, { pendingAudit?: unknown; audit?: unknown }>;
    };
    const otherAuditId = "jira-audit:other-pending";
    journal.deliveries["sha256:other-pending"] = {
      pendingAudit: {
        deliveryId: otherAuditId,
        sourceId: "jira_issues",
        sourceType: "jira.issue",
        outcome: "ignored",
        reason: "stale",
      },
    };
    writeFileSync(journalPath, JSON.stringify(journal));

    // Replaying the first delivery (duplicate) fails its own pending audit retry once,
    // still retries and clears the other pending audit, and preserves its duplicate result
    // without falsely claiming audited: true.
    const dupResult = await open().receive(first);
    expect(dupResult).toEqual({
      ok: true,
      outcome: "ignored",
      reason: "when_false",
    });
    expect("audited" in dupResult && dupResult.audited).toBe(false);
    expect(attempts.filter((id) => id === firstAuditId)).toHaveLength(2);
    expect(attempts.filter((id) => id === otherAuditId)).toHaveLength(1);
    expect(recorded).toEqual([otherAuditId]);

    const after = JSON.parse(readFileSync(journalPath, "utf8")) as {
      deliveries: Record<string, { pendingAudit?: unknown; audit?: unknown }>;
    };
    expect(after.deliveries[`sha256:${firstDigest}`]?.pendingAudit).toBeDefined();
    expect(after.deliveries[`sha256:${firstDigest}`]?.audit).toBeUndefined();
    expect(after.deliveries["sha256:other-pending"]?.pendingAudit).toBeUndefined();
    expect(after.deliveries["sha256:other-pending"]?.audit).toEqual({
      outcome: "ignored",
      reason: "stale",
    });
  });

  it("does not persist pendingAudit when makeAudit is set without recordAudit", async () => {
    const { open, options, submissions } = fixture();
    options.condition = () => "ignore";
    options.makeAudit = ({ bodyDigest, outcome, reason }) => ({
      deliveryId: `jira-audit:${bodyDigest}`,
      sourceId: "jira_issues",
      sourceType: "jira.issue",
      outcome: outcome === "rejected" ? "rejected" : "ignored",
      reason,
    });
    delete options.recordAudit;

    const first = webhook(1);
    const firstDigest = createHash("sha256").update(first.body).digest("hex");
    expect(await open().receive(first)).toEqual({
      ok: true,
      outcome: "ignored",
      reason: "when_false",
    });
    expect(submissions).toHaveLength(0);

    const siteDir = join(options.directory, readdirSync(options.directory)[0] as string);
    const journalPath = join(siteDir, `${issueId}.json`);
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      deliveries: Record<string, { pendingAudit?: unknown; audit?: unknown }>;
    };
    expect(journal.deliveries[`sha256:${firstDigest}`]?.pendingAudit).toBeUndefined();
    expect(journal.deliveries[`sha256:${firstDigest}`]?.audit).toBeUndefined();

    expect(await open().receive(first)).toEqual({
      ok: true,
      outcome: "duplicate",
      reason: "already_processed",
    });
  });
});

describe("Jira status return", () => {
  it("retries a rate-limited write across restart, after a fresh issue read", async () => {
    const { open, provider } = fixture();
    provider.setMode("rate_limit");
    expect(await open().transition(request)).toMatchObject({ ok: false, code: "retryable" });
    provider.setMode("ok");
    const from = provider.calls.length;
    expect(await open().transition(request)).toMatchObject({ ok: true, outcome: "applied" });
    expect(provider.calls[from]).toBe(`GET /rest/api/3/issue/${issueId}`);
    expect(await open().transition(request)).toMatchObject({ ok: true, outcome: "applied" });
    expect(provider.posts).toBe(2);
  });

  it("reconciles a lost successful reply using its marker even after a concurrent status change", async () => {
    const { open, provider } = fixture();
    provider.setMode("lost");
    expect(await open().transition(request)).toMatchObject({ ok: false, code: "unknown" });
    provider.update("5", 3);
    expect(await open().transition(request)).toMatchObject({ ok: true, outcome: "applied" });
    expect(provider.posts).toBe(1);
  });

  it("never resends an ambiguous write based on target status alone", async () => {
    const { open, provider } = fixture();
    provider.setMode("unknown");
    expect(await open().transition(request)).toMatchObject({ ok: false, code: "unknown" });
    provider.update("2", 3);
    expect(await open().transition(request)).toMatchObject({ ok: false, code: "unknown" });
    expect(provider.posts).toBe(1);
  });

  it("suppresses its own webhook across restart with and without a trace header", async () => {
    const { open, submissions, provider } = fixture();
    await open().transition(request);
    expect(provider.marker).toBeDefined();
    expect(await open().receive(webhook(1))).toMatchObject({ ok: true, outcome: "self_update" });
    provider.update("3", 4);
    expect(await open().receive(webhook(2, { trace: provider.marker ?? "" }))).toMatchObject({
      ok: true,
      outcome: "self_update",
    });
    expect(await open().receive(webhook(3))).toMatchObject({ ok: true, outcome: "observed" });
    expect(submissions).toEqual([]);
    expect(provider.posts).toBe(1);
  });

  it("refuses unconfigured transitions, a changed Jira target and concurrent edits before retry", async () => {
    const { open, provider } = fixture();
    expect(await open().transition({ ...request, status: "approved" })).toMatchObject({
      ok: false,
      code: "unpermitted",
    });
    provider.setTarget("3");
    expect(await open().transition(request)).toMatchObject({ ok: false, code: "unpermitted" });
    expect(provider.posts).toBe(0);
    provider.setTarget("2");
    provider.setMode("rate_limit");
    await open().transition(request);
    provider.update("5", 3);
    expect(await open().transition(request)).toMatchObject({ ok: false, code: "conflict" });
    expect(provider.posts).toBe(1);
  });
});
