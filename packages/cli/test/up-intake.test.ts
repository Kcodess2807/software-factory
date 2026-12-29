import { createHmac } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type IntakeEventReceivedPayload,
  validateRef,
  type WorkItemCreatedPayload,
} from "@agentrail/contracts";
import { createLinearClient, LINEAR_POLL_CLOCK_ALLOWANCE_MS } from "@agentrail/linear";
import { createRelayApp, memoryRelayStore, registerEndpoint } from "@agentrail/relay";
import type { Serve, ServeOptions } from "@agentrail/server";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import {
  type Coordinator,
  createCoordinator,
  type DirectoryView,
  memoryBlobStore,
  simpleApprovalPolicies,
  simpleBudgetPolicy,
  type WorkItemRequest,
  workflowEngine,
} from "@agentrail/workflow";
import { afterEach, describe, expect, it } from "vitest";
import { pagerduty } from "../../intake/test/fixtures/pagerduty.ts";
import { sentry } from "../../intake/test/fixtures/sentry.ts";
import { slackCommand, slackMention } from "../../intake/test/fixtures/slack.ts";
import {
  appUserId,
  created,
  graphqlPrompt,
  graphqlSession,
  organizationId,
  page,
  prompted,
  sourceId,
} from "../../linear/test/fixtures/linear.ts";
import { compileWith } from "../../workflow/test/fixture.ts";
import { intakeCel } from "../src/intake-cel.ts";
import { wireIntake } from "../src/up-intake.ts";

const time = Date.parse("2026-11-26T18:00:15Z");
const alertTime = Date.parse("2026-11-25T09:00:00Z");
const workflow = "triage";
const sources = [
  { id: "sentry", type: "sentry.issue_alert", workflow },
  { id: "pagerduty", type: "pagerduty.incident_triggered", workflow },
  { id: sourceId, type: "linear.agent_session_created", workflow },
  { id: sourceId, type: "linear.agent_session_prompted", workflow },
  { id: "slack", type: "slack.command", workflow },
];
const sourceSecrets = ["sentry", "pagerduty", sourceId].map((sourceId) => ({
  sourceId,
  secrets: [`test-token-${sourceId}`],
}));
const directory: Pick<DirectoryView, "resolve" | "roles"> = {
  resolve(identity) {
    if (identity.kind !== "linear") throw Error("Expected Linear identity");
    return { kind: "user", id: identity.user };
  },
  roles: () => ["requester"],
};

function signed(payload: unknown, source: string) {
  const body = ` \n${JSON.stringify(payload, null, 2)}\n`;
  const signature = createHmac("sha256", `test-token-${source}`).update(body).digest("hex");
  const headers =
    source === "pagerduty"
      ? { "x-pagerduty-signature": `v1=${signature}` }
      : { [source === "sentry" ? "sentry-hook-signature" : "linear-signature"]: signature };
  return { method: "POST", body, headers: new Headers(headers as Record<string, string>) };
}

function recorder() {
  const records = new Map<string, IntakeEventReceivedPayload>();
  const work = new Map<string, WorkItemRequest>();
  let rejectRecord = false;
  let rejectSubmission = false;
  const failure = { ok: false, error: { code: "offline", message: "Test outage" } } as const;
  const coordinator: Pick<Coordinator, "recordIntake" | "submitWorkItem"> = {
    async recordIntake(record) {
      if (rejectRecord) return failure;
      expect(validateRef("events.schema.json#/$defs/IntakeEventReceivedPayload", record).ok).toBe(
        true,
      );
      records.set(record.deliveryId, record);
      return { ok: true, value: undefined };
    },
    async submitWorkItem(request) {
      if (rejectSubmission) return failure;
      work.set(request.dedupeKey as string, request);
      return { ok: true, value: { workItemId: "w_test", runId: "r_test", duplicate: false } };
    },
  };
  return {
    coordinator,
    records,
    work,
    failRecord: (fail: boolean) => {
      rejectRecord = fail;
    },
    failSubmission: (fail: boolean) => {
      rejectSubmission = fail;
    },
  };
}

const states: string[] = [];
function stateDir() {
  const dir = mkdtempSync(join(tmpdir(), "sf-p2-34-"));
  states.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of states.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function listener() {
  let fetch: ServeOptions["fetch"];
  const serve: Serve = async (options) => {
    fetch = options.fetch;
    return { hostname: options.hostname, port: options.port, async close() {} };
  };
  return {
    serve,
    send: (source: string, request: RequestInit) =>
      fetch(new Request(`http://localhost/hooks/v1/${source}`, request)),
  };
}

function installation(nodes = () => ({ sessions: [graphqlSession], prompts: [graphqlPrompt] })) {
  const windows: string[] = [];
  const client = createLinearClient({
    token: async () => "test-token-linear-app",
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      const { query, variables } = JSON.parse(String(init?.body));
      const sessions = query.includes("PollSessions");
      if (!sessions) windows.push(variables.since);
      const available = nodes();
      return Response.json({
        data: {
          viewer: { id: appUserId, app: true },
          organization: { id: organizationId },
          ...(sessions
            ? { agentSessions: page(available.sessions) }
            : { agentActivities: page(available.prompts) }),
        },
      });
    }) as typeof fetch,
  });
  return { options: { sourceId, organizationId, appUserId, client }, windows };
}

describe("factory push intake", () => {
  it("admits signed Sentry, PagerDuty and both Linear events through the dedicated listener", async () => {
    let clock = alertTime;
    const serve = process.versions.bun
      ? (await import("@agentrail/server/serve-bun")).serveBun
      : serveNode;
    const { options: linear } = installation();
    const state = stateDir();
    const wiring = wireIntake({
      stateDir: state,
      sources,
      sourceSecrets,
      linear,
      hooks: { serve, port: 0 },
      now: () => clock,
    });
    expect(wiring.effectors.map(({ name, guarantee }) => [name, guarantee])).toEqual([
      ["linear.comment", "lookup"],
      ["linear.agent_activity", "lookup"],
    ]);
    const factory = await compileWith([
      {
        file: "triage.yaml",
        data: {
          apiVersion: "factory/v1beta1",
          kind: "WorkflowTemplate",
          metadata: { name: workflow, version: 1 },
          spec: { stages: [{ id: "note", kind: "effect", effector: "linear.comment" }] },
        },
      },
    ]);
    const { open } = process.versions.bun
      ? await import("@agentrail/store/sqlite-bun")
      : await import("@agentrail/store/sqlite-node");
    const store = await openSqlite(open, join(state, "engine.sqlite"));
    const owner = { kind: "user", id: "owner" } as const;
    const engine = workflowEngine({
      store,
      node: "test",
      clock: () => clock,
      blobs: memoryBlobStore(),
      approvals: simpleApprovalPolicies(),
      budget: simpleBudgetPolicy(),
      effectors: wiring.effectors,
      identity: { owner, agent: { kind: "bot", id: "test" }, overrideActors: [owner] },
    });
    const coordinator = createCoordinator({
      engine,
      factory,
      estimator: {
        estimate() {
          throw Error("Unexpected estimate");
        },
      },
    });
    const runtime = await wiring.start({ coordinator, directory: () => directory });
    const send = (source: string, request: RequestInit) =>
      fetch(`http://127.0.0.1:${runtime.hooks?.port}/hooks/v1/${source}`, request);
    try {
      const sentryOk = await send("sentry", signed(sentry, "sentry"));
      expect(sentryOk.status).toBe(200);
      expect(await sentryOk.text()).toBe("");
      expect((await send("pagerduty", signed(pagerduty, "pagerduty"))).status).toBe(200);
      expect((await send("slack", signed(sentry, "sentry"))).status).toBe(404);
      expect((await send("sentry", signed(sentry, "pagerduty"))).status).toBe(401);
      clock = time;
      expect((await send(sourceId, signed(created, sourceId))).status).toBe(200);
      expect((await send(sourceId, signed(prompted, sourceId))).status).toBe(200);
      clock += 100_000;
      // A completed signed retry reuses its saved admission, even beyond the freshness window.
      expect((await send(sourceId, signed(created, sourceId))).status).toBe(200);
      const history = await store.transaction((tx) => tx.history());
      const items = history
        .filter((event) => event.type === "work_item.created")
        .map((event) => (event.payload as WorkItemCreatedPayload).workItem);
      expect(items.map(({ source }) => source.type)).toEqual(
        sources.slice(0, 4).map(({ type }) => type),
      );
      expect(items.slice(2).map(({ source }) => source.externalId)).toEqual([
        graphqlSession.id,
        graphqlSession.id,
      ]);
      const records = history
        .filter((event) => event.type === "intake.event_received")
        .map((event) => event.payload as IntakeEventReceivedPayload);
      expect(records.map(({ reason }) => reason)).toEqual([
        "source_matched",
        "source_matched",
        "source_matched",
        "source_matched",
      ]);
    } finally {
      await runtime.close();
      await store.close();
    }
  });

  it("answers 401 for 1,000 unauthenticated deliveries without touching the log", async () => {
    const { serve, send } = listener();
    const db = recorder();
    const warnings: string[] = [];
    const runtime = await wireIntake({
      stateDir: stateDir(),
      sources: sources.slice(0, 1),
      sourceSecrets: sourceSecrets.slice(0, 1),
      hooks: { serve, port: 0 },
      now: () => time,
      onWarning: (message) => warnings.push(message),
    }).start({ coordinator: db.coordinator, directory: () => directory });
    try {
      for (let i = 0; i < 1_000; i++) {
        const response = await send("sentry", {
          method: "POST",
          body: JSON.stringify({ fixture: i }),
          ...(i % 2 === 0 && { headers: { "sentry-hook-signature": "0".repeat(64) } }),
        });
        expect(response.status).toBe(401);
      }
      expect(db.records.size).toBe(0);
      expect(db.work.size).toBe(0);
      await runtime.poll();
      await runtime.poll();
      expect(warnings).toEqual(["Intake source sentry: 1000 unauthenticated deliveries refused"]);
      expect(runtime.diagnostics()).toEqual([
        { sourceId: "sentry", unauthenticatedRefusals: 1_000 },
      ]);
    } finally {
      await runtime.close();
    }
  });

  it("answers 401 during a store outage and still records signed refusals", async () => {
    const { serve, send } = listener();
    const db = recorder();
    let directoryReads = 0;
    const runtime = await wireIntake({
      stateDir: stateDir(),
      sources: sources.slice(0, 1),
      sourceSecrets: sourceSecrets.slice(0, 1),
      hooks: { serve, port: 0 },
      now: () => time,
    }).start({
      coordinator: db.coordinator,
      directory: () => {
        directoryReads++;
        return directory;
      },
    });
    try {
      const invalid = signed(sentry, "sentry");
      invalid.headers.set("sentry-hook-signature", "0".repeat(64));
      db.failRecord(true);
      const rejected = await send("sentry", invalid);
      expect(rejected.status).toBe(401);
      expect(await rejected.text()).toBe("");
      expect((await send("sentry", signed(sentry, "sentry"))).status).toBe(503);
      db.failRecord(false);
      expect((await send("sentry", signed(sentry, "sentry"))).status).toBe(400);
      expect((await send("sentry", signed({}, "sentry"))).status).toBe(400);
      const malformed = { action: "triggered", data: { event: { event_id: "test-event" } } };
      expect((await send("sentry", signed(malformed, "sentry"))).status).toBe(400);
      expect([...db.records.values()].map(({ outcome, reason }) => [outcome, reason])).toEqual([
        ["rejected", "stale"],
        ["rejected", "unsupported"],
        ["rejected", "malformed"],
      ]);
      expect(db.work.size).toBe(0);
      expect(directoryReads).toBe(0);
    } finally {
      await runtime.close();
    }
  });

  it("admits a session created between polls when Linear's clock is two minutes behind", async () => {
    const db = recorder();
    let clock = time;
    const { options } = installation(() => ({
      sessions:
        clock === time
          ? []
          : [{ ...graphqlSession, createdAt: new Date(time + 1_000 - 120_000).toISOString() }],
      prompts: [],
    }));
    const runtime = await wireIntake({
      stateDir: stateDir(),
      sources: sources.slice(2, 4),
      linear: { ...options, poll: true },
      now: () => clock,
    }).start({ coordinator: db.coordinator, directory: () => directory });
    try {
      await runtime.poll();
      expect(db.work.size).toBe(0);
      clock += 2_000;
      await runtime.poll();
      expect(db.work.size).toBe(1);
    } finally {
      await runtime.close();
    }
  });

  it("replays pending Linear admission at startup and resumes the saved poll window", async () => {
    const db = recorder();
    const { options, windows } = installation();
    const { serve, send } = listener();
    let clock = time;
    const wiring = () =>
      wireIntake({
        stateDir: state,
        sources: sources.slice(2, 4),
        sourceSecrets: sourceSecrets.slice(2),
        linear: { ...options, poll: true },
        hooks: { serve, port: 0 },
        now: () => clock,
      });
    const state = stateDir();
    const deps = { coordinator: db.coordinator, directory: () => directory };
    let runtime = await wiring().start(deps);
    try {
      db.failSubmission(true);
      expect((await send(sourceId, signed(created, sourceId))).status).toBe(503);
      await runtime.close();
      db.failSubmission(false);
      clock += 100_000;
      runtime = await wiring().start(deps);
      expect(db.work.size).toBe(1);
      db.failSubmission(true);
      await runtime.poll();
      expect(db.work.size).toBe(1);
      db.failSubmission(false);
      ++clock;
      await runtime.poll();
      expect(db.work.size).toBe(2);
      await runtime.close();
      clock += 300_000;
      runtime = await wiring().start(deps);
      await runtime.poll();
      expect(windows).toEqual([
        new Date(time + 100_000 - 300_000 - LINEAR_POLL_CLOCK_ALLOWANCE_MS).toISOString(),
        new Date(time + 100_001 - 300_000 - LINEAR_POLL_CLOCK_ALLOWANCE_MS).toISOString(),
        new Date(Date.parse(graphqlPrompt.createdAt) - 300_000).toISOString(),
      ]);
      expect(db.work.size).toBe(2);
    } finally {
      await runtime.close();
    }
  });

  it("keeps relay deliveries until their intake and any earlier losses commit", async () => {
    const sourceId = "pagerduty";
    const db = recorder();
    const store = memoryRelayStore();
    const origin = "https://relay.example.invalid";
    const accountToken = "test-token-relay-account";
    let clock = alertTime - 8 * 86400000;
    const now = () => clock;
    const { app } = createRelayApp({ store, accountToken, publicOrigin: origin, now });
    let failAck = true;
    const acks: number[] = [];
    const connection = {
      origin,
      now,
      fetch: async (request: Request) => {
        if (request.url.endsWith("/ack")) {
          const { through } = (await request.clone().json()) as { through: number };
          acks.push(through);
          if (through === 2 && failAck) return new Response(null, { status: 503 });
        }
        return app.fetch(request);
      },
    };
    const { endpoint, url } = await registerEndpoint(connection, sourceId, accountToken);
    for (let i = 0; i < 2; i++) {
      expect((await app.fetch(new Request(url, signed(pagerduty, sourceId)))).status).toBe(200);
      clock = alertTime;
    }
    const state = stateDir();
    const wiring = () =>
      wireIntake({
        stateDir: state,
        sources: sources.slice(1, 2),
        sourceSecrets: sourceSecrets.slice(1, 2),
        relays: [{ connection, endpoint }],
        now,
      });
    const deps = { coordinator: db.coordinator, directory: () => directory };
    let runtime = await wiring().start(deps);
    try {
      db.failRecord(true);
      await runtime.poll();
      expect(acks).toEqual([]);
      expect(db.work.size).toBe(0);
      db.failRecord(false);
      db.failSubmission(true);
      await runtime.poll();
      expect(acks).toEqual([]);
      expect(store.pull(endpoint.endpointId, 0, now()).deliveries.map(({ seq }) => seq)).toEqual([
        2,
      ]);
      db.failSubmission(false);
      await runtime.poll();
      expect(acks).toEqual([1, 2]);
      expect([...db.records.keys()][0]).toBe("pagerduty:relay-lost:1-1");
      expect(db.work.size).toBe(1);
      await runtime.close();
      failAck = false;
      runtime = await wiring().start(deps);
      await runtime.poll();
      expect(acks).toEqual([1, 2, 2]);
      expect(store.pull(endpoint.endpointId, 0, now()).deliveries).toEqual([]);
      expect(db.records.size).toBe(2);

      const refused = new Request(url, { method: "POST", body: '{"fixture":"unsigned"}' });
      expect((await app.fetch(refused)).status).toBe(200);
      db.failRecord(true);
      await runtime.poll();
      expect(acks).toEqual([1, 2, 2, 3]);
      expect(store.pull(endpoint.endpointId, 0, now()).deliveries).toEqual([]);
      expect(runtime.diagnostics()).toEqual([{ sourceId, unauthenticatedRefusals: 1 }]);
    } finally {
      await runtime.close();
    }
  });
});

describe("Slack webhook intake", () => {
  const slackTeam = slackCommand.team_id;
  const slackSource = "slack_app";
  const slackSecret = "test-token-slack-sign";
  const slackWebhookCommand = { ...slackCommand, command: "/factory-run" };
  const slackWebhookBody = new URLSearchParams(slackWebhookCommand).toString();
  const slackSources = [
    {
      id: slackSource,
      type: "slack.command",
      workflow,
      filter: { transport: "webhook", command: "/factory-run" },
    },
    {
      id: slackSource,
      type: "slack.app_mention",
      workflow,
      filter: { transport: "webhook" },
    },
  ];
  const slackDirectory: Pick<DirectoryView, "resolve" | "roles"> = {
    resolve(identity) {
      if (identity.kind !== "slack") throw Error("Expected Slack identity");
      return { kind: "user", id: identity.user };
    },
    roles: () => ["requester"],
  };

  function signedSlack(body: string, timestamp = time / 1000, secret = slackSecret) {
    const hmac = createHmac("sha256", secret);
    hmac.update(`v0:${timestamp}:`);
    return {
      method: "POST",
      body,
      headers: new Headers({
        "content-type": body.startsWith("{")
          ? "application/json"
          : "application/x-www-form-urlencoded",
        "x-slack-request-timestamp": String(timestamp),
        "x-slack-signature": `v0=${hmac.update(body).digest("hex")}`,
      }),
    };
  }

  it("admits a command and a mention on one signed route, and answers Slack's challenge", async () => {
    const { serve, send } = listener();
    const db = recorder();
    const runtime = await wireIntake({
      stateDir: stateDir(),
      sources: slackSources,
      sourceSecrets: [{ sourceId: slackSource, secrets: [slackSecret] }],
      slackTeam,
      hooks: { serve, port: 0 },
      now: () => time,
    }).start({ coordinator: db.coordinator, directory: () => slackDirectory });
    try {
      const unknownRoute = await send("sentry", signed(sentry, "sentry"));
      expect(unknownRoute.status).toBe(404);

      const command = await send(slackSource, signedSlack(slackWebhookBody));
      expect(command.status).toBe(200);
      expect(await command.text()).toBe("");

      const mentionBody = JSON.stringify(slackMention);
      const mention = await send(slackSource, signedSlack(mentionBody));
      expect(mention.status).toBe(200);
      expect(await mention.text()).toBe("");

      const challenge = await send(
        slackSource,
        signedSlack(JSON.stringify({ type: "url_verification", challenge: "test-challenge" })),
      );
      expect(challenge.status).toBe(200);
      expect(challenge.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await challenge.text()).toBe("test-challenge");

      expect([...db.work.values()].map(({ source }) => source.type)).toEqual([
        "slack.command",
        "slack.app_mention",
      ]);
    } finally {
      await runtime.close();
    }
  });

  it("returns the URL challenge only after the signature and timestamp pass", async () => {
    const { serve, send } = listener();
    const db = recorder();
    const runtime = await wireIntake({
      stateDir: stateDir(),
      sources: slackSources,
      sourceSecrets: [{ sourceId: slackSource, secrets: [slackSecret] }],
      slackTeam,
      hooks: { serve, port: 0 },
      now: () => time,
    }).start({ coordinator: db.coordinator, directory: () => slackDirectory });
    try {
      const body = JSON.stringify({ type: "url_verification", challenge: "test-challenge" });
      const bad = signedSlack(body);
      bad.headers.set("x-slack-signature", `v0=${"0".repeat(64)}`);
      const unsigned = await send(slackSource, bad);
      expect(unsigned.status).toBe(401);
      expect(await unsigned.text()).toBe("");

      const stale = await send(slackSource, signedSlack(body, time / 1000 - 301));
      expect(stale.status).toBe(400);
      expect(await stale.text()).toBe("");
      expect(db.work.size).toBe(0);
    } finally {
      await runtime.close();
    }
  });

  it("does not start work for an event from another Slack team", async () => {
    const { serve, send } = listener();
    const db = recorder();
    const runtime = await wireIntake({
      stateDir: stateDir(),
      sources: slackSources,
      sourceSecrets: [{ sourceId: slackSource, secrets: [slackSecret] }],
      slackTeam,
      hooks: { serve, port: 0 },
      now: () => time,
    }).start({ coordinator: db.coordinator, directory: () => slackDirectory });
    try {
      const other = new URLSearchParams({ ...slackWebhookCommand, team_id: "TOTHER1" }).toString();
      const response = await send(slackSource, signedSlack(other));
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("");
      expect(db.work.size).toBe(0);
      expect([...db.records.values()].map(({ outcome, reason }) => [outcome, reason])).toEqual([
        ["ignored", "filter_mismatch"],
      ]);
    } finally {
      await runtime.close();
    }
  });

  it("refuses webhook Slack without the configured team, a matching filter.team, or one shared id", () => {
    const secrets = [{ sourceId: slackSource, secrets: [slackSecret] }];
    expect(() =>
      wireIntake({
        stateDir: stateDir(),
        sources: slackSources,
        sourceSecrets: secrets,
      }),
    ).toThrow(/need integrations\.slack/);
    expect(() =>
      wireIntake({
        stateDir: stateDir(),
        sources: [
          {
            id: slackSource,
            type: "slack.command",
            workflow,
            filter: { transport: "webhook", team: "TOTHER1" },
          },
        ],
        sourceSecrets: secrets,
        slackTeam,
      }),
    ).toThrow(/filter\.team is TOTHER1/);
    expect(() =>
      wireIntake({
        stateDir: stateDir(),
        sources: [
          { id: "slack_cmd", type: "slack.command", workflow, filter: { transport: "webhook" } },
          {
            id: "slack_mention",
            type: "slack.app_mention",
            workflow,
            filter: { transport: "webhook" },
          },
        ],
        sourceSecrets: [
          { sourceId: "slack_cmd", secrets: ["test-token-cmd"] },
          { sourceId: "slack_mention", secrets: ["test-token-mention"] },
        ],
        slackTeam,
      }),
    ).toThrow(/share one id/);
  });
});

describe("factory Jira intake", () => {
  const jiraSecret = "test-token-jira-sign";
  const jiraBinding = {
    siteId: "acme",
    projectId: "10001",
    origin: "https://jira.example.com",
  };
  const jiraIssueId = "12500";

  function jiraTransport(state: { labels: string[]; revision: number; project?: string }) {
    return {
      kind: "byo_worker_relay" as const,
      async send({ path }: { path: string }) {
        if (path.endsWith("/transitions")) return Response.json({ transitions: [] });
        return Response.json({
          id: jiraIssueId,
          key: "FACTORY-1",
          fields: {
            project: { id: state.project ?? jiraBinding.projectId },
            summary: "Canonical title",
            status: { id: "1" },
            updated: `2026-01-01T00:00:0${state.revision}.000+0000`,
            labels: state.labels,
          },
        });
      },
    };
  }

  function jiraSettings(
    transport: ReturnType<typeof jiraTransport>,
    overrides: Partial<{
      id: string;
      workflow: string;
      workflowName: string;
      repo: string;
      when: string;
    }> = {},
  ): {
    source: {
      id: string;
      workflow: string;
      workflowName: string;
      labels: string[];
      repo: string;
      when?: string;
    };
    origin: string;
    siteId: string;
    projectId: string;
    hmacSecret: string;
    email: string;
    apiToken: string;
    transport: ReturnType<typeof jiraTransport>;
  } {
    const workflow = overrides.workflow ?? "triage";
    const workflowName = overrides.workflowName ?? workflow.split("@")[0] ?? workflow;
    return {
      source: {
        id: overrides.id ?? "jira_issues",
        workflow,
        workflowName,
        labels: ["factory"],
        repo: overrides.repo ?? "acme/app",
        ...(overrides.when !== undefined ? { when: overrides.when } : {}),
      },
      origin: jiraBinding.origin,
      siteId: jiraBinding.siteId,
      projectId: jiraBinding.projectId,
      hmacSecret: jiraSecret,
      email: "jira@example.test",
      apiToken: "test-token-jira-api",
      transport,
    };
  }

  function signedJira(revision: number, secret = jiraSecret) {
    const body = JSON.stringify({
      webhookEvent: "jira:issue_updated",
      timestamp: revision,
      issue: {
        id: jiraIssueId,
        self: `${jiraBinding.origin}/rest/api/3/issue/${jiraIssueId}`,
        fields: { project: { id: jiraBinding.projectId } },
      },
    });
    return {
      method: "POST",
      body,
      headers: {
        "x-hub-signature": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
      },
    };
  }

  it("submits a labeled issue as system:jira and records matched, ignored, duplicate and rejected", async () => {
    const { serve, send } = listener();
    const db = recorder();
    const issue: { labels: string[]; revision: number; project?: string } = {
      labels: ["factory"],
      revision: 1,
    };
    const runtime = await wireIntake({
      stateDir: stateDir(),
      sources: [],
      hooks: { serve, port: 0 },
      jira: jiraSettings(jiraTransport(issue)),
    }).start({ coordinator: db.coordinator, directory: () => directory });
    try {
      expect((await send("jira_issues", signedJira(1))).status).toBe(200);
      expect([...db.work.values()][0]).toMatchObject({
        title: "Canonical title",
        requester: { kind: "system", id: "jira" },
        repo: "acme/app",
        labels: ["factory"],
        workflow: "triage",
      });
      expect([...db.work.values()][0]).not.toHaveProperty("body");
      expect((await send("jira_issues", signedJira(1))).status).toBe(200);
      expect(db.work.size).toBe(1);
      expect((await send("jira_issues", signedJira(1, "test-token-wrong"))).status).toBe(401);
      issue.project = "10002";
      issue.revision = 2;
      expect((await send("jira_issues", signedJira(2))).status).toBe(400);
      expect([...db.records.values()].map(({ outcome, reason }) => [outcome, reason])).toEqual([
        ["matched", "label_matched"],
        ["duplicate", "already_submitted"],
        ["rejected", "scope_mismatch"],
      ]);
    } finally {
      await runtime.close();
    }
  });

  it("records label_missing without submitting, then admits the issue after it is labeled", async () => {
    const { serve, send } = listener();
    const db = recorder();
    const issue = { labels: [] as string[], revision: 1 };
    const runtime = await wireIntake({
      stateDir: stateDir(),
      sources: [],
      hooks: { serve, port: 0 },
      jira: jiraSettings(jiraTransport(issue)),
    }).start({ coordinator: db.coordinator, directory: () => directory });
    try {
      expect((await send("jira_issues", signedJira(1))).status).toBe(200);
      expect(db.work.size).toBe(0);
      expect([...db.records.values()].map(({ outcome, reason }) => [outcome, reason])).toEqual([
        ["ignored", "label_missing"],
      ]);
      issue.labels = ["factory"];
      issue.revision = 2;
      expect((await send("jira_issues", signedJira(2))).status).toBe(200);
      expect(db.work.size).toBe(1);
    } finally {
      await runtime.close();
    }
  });

  it("returns 200 twice for the same signed body with real recordIntake key-conflict behaviour", async () => {
    const serve = process.versions.bun
      ? (await import("@agentrail/server/serve-bun")).serveBun
      : serveNode;
    const state = stateDir();
    const issue = { labels: ["factory"], revision: 1 };
    const wiring = wireIntake({
      stateDir: state,
      sources: [],
      hooks: { serve, port: 0 },
      jira: jiraSettings(jiraTransport(issue), { workflow: "dev.issue-to-pr" }),
    });
    const factory = await compileWith();
    const { open } = process.versions.bun
      ? await import("@agentrail/store/sqlite-bun")
      : await import("@agentrail/store/sqlite-node");
    const store = await openSqlite(open, join(state, "engine.sqlite"));
    const owner = { kind: "user", id: "owner" } as const;
    const engine = workflowEngine({
      store,
      node: "test",
      clock: () => time,
      blobs: memoryBlobStore(),
      approvals: simpleApprovalPolicies(),
      budget: simpleBudgetPolicy(),
      effectors: wiring.effectors,
      identity: { owner, agent: { kind: "bot", id: "test" }, overrideActors: [owner] },
    });
    const coordinator = createCoordinator({
      engine,
      factory,
      estimator: {
        estimate() {
          throw Error("Unexpected estimate");
        },
      },
    });
    const runtime = await wiring.start({ coordinator, directory: () => directory });
    const send = (request: RequestInit) =>
      fetch(`http://127.0.0.1:${runtime.hooks?.port}/hooks/v1/jira_issues`, request);
    try {
      expect((await send(signedJira(1))).status).toBe(200);
      expect((await send(signedJira(1))).status).toBe(200);
      const history = await store.transaction((tx) => tx.history());
      const records = history
        .filter((event) => event.type === "intake.event_received")
        .map((event) => event.payload as IntakeEventReceivedPayload);
      expect(records.map(({ outcome, reason }) => [outcome, reason])).toEqual([
        ["matched", "label_matched"],
        ["duplicate", "already_submitted"],
      ]);
      const items = history.filter((event) => event.type === "work_item.created");
      expect(items).toHaveLength(1);
      expect((items[0]?.payload as WorkItemCreatedPayload | undefined)?.workItem.requester).toEqual(
        {
          kind: "system",
          id: "jira",
        },
      );
    } finally {
      await runtime.close();
      await store.close();
    }
  });

  it("replays a pending admission through replay, then sends live deliveries to the coordinator", async () => {
    const { serve, send } = listener();
    const state = stateDir();
    const issue = { labels: ["factory"], revision: 1 };
    const first = recorder();
    first.failSubmission(true);
    const started = await wireIntake({
      stateDir: state,
      sources: [],
      hooks: { serve, port: 0 },
      jira: jiraSettings(jiraTransport(issue)),
    }).start({ coordinator: first.coordinator, directory: () => directory });
    expect((await send("jira_issues", signedJira(1))).status).toBe(503);
    await started.close();

    const live = recorder();
    const replay = recorder();
    const gated = {
      ...live.coordinator,
      async submitWorkItem() {
        return { ok: false, error: { code: "gated", message: "startup gate closed" } } as const;
      },
    };
    const runtime = await wireIntake({
      stateDir: state,
      sources: [],
      hooks: { serve, port: 0 },
      jira: jiraSettings(jiraTransport(issue)),
    }).start({
      coordinator: gated,
      replay: replay.coordinator,
      directory: () => directory,
    });
    try {
      expect(replay.work.size).toBe(1);
      expect(live.work.size).toBe(0);
      issue.revision = 2;
      expect((await send("jira_issues", signedJira(2))).status).toBe(200);
      expect(live.work.size).toBe(0);
    } finally {
      await runtime.close();
    }

    const after = recorder();
    const replayAfter = recorder();
    const liveRuntime = await wireIntake({
      stateDir: stateDir(),
      sources: [],
      hooks: { serve, port: 0 },
      jira: jiraSettings(jiraTransport({ labels: ["factory"], revision: 1 })),
    }).start({
      coordinator: after.coordinator,
      replay: replayAfter.coordinator,
      directory: () => directory,
    });
    try {
      expect((await send("jira_issues", signedJira(1))).status).toBe(200);
      expect(after.work.size).toBe(1);
      expect(replayAfter.work.size).toBe(0);
    } finally {
      await liveRuntime.close();
    }
  });

  it("enforces source.when with the CEL evaluator and refuses wiring without one", async () => {
    const issue = { labels: ["factory"], revision: 1 };
    expect(() =>
      wireIntake({
        stateDir: stateDir(),
        sources: [],
        jira: jiraSettings(jiraTransport(issue), { when: "'urgent' in work.labels" }),
      }),
    ).toThrow(/when needs a CEL evaluator/);

    const { serve, send } = listener();
    const db = recorder();
    const runtime = await wireIntake({
      stateDir: stateDir(),
      sources: [],
      cel: intakeCel,
      hooks: { serve, port: 0 },
      jira: jiraSettings(jiraTransport(issue), { when: "'urgent' in work.labels" }),
    }).start({ coordinator: db.coordinator, directory: () => directory });
    try {
      expect((await send("jira_issues", signedJira(1))).status).toBe(200);
      expect(db.work.size).toBe(0);
      expect([...db.records.values()].map(({ outcome, reason }) => [outcome, reason])).toEqual([
        ["ignored", "when_false"],
      ]);
      issue.labels = ["factory", "urgent"];
      issue.revision = 2;
      expect((await send("jira_issues", signedJira(2))).status).toBe(200);
      expect(db.work.size).toBe(1);
    } finally {
      await runtime.close();
    }

    const broken = listener();
    const brokenDb = recorder();
    let celMode: "error" | "ok" = "error";
    const brokenRuntime = await wireIntake({
      stateDir: stateDir(),
      sources: [],
      cel: (expression, bindings) =>
        celMode === "error"
          ? { ok: false, error: "transient evaluator error" }
          : intakeCel(expression, bindings),
      hooks: { serve: broken.serve, port: 0 },
      jira: jiraSettings(jiraTransport({ labels: ["factory"], revision: 1 }), {
        when: "'factory' in work.labels",
      }),
    }).start({ coordinator: brokenDb.coordinator, directory: () => directory });
    try {
      expect((await broken.send("jira_issues", signedJira(1))).status).toBe(400);
      expect(brokenDb.work.size).toBe(0);
      expect(
        [...brokenDb.records.values()].map(({ outcome, reason }) => [outcome, reason]),
      ).toEqual([["rejected", "when_error"]]);
      // Once the condition evaluation succeeds, retrying the same delivery evaluates and admits.
      celMode = "ok";
      expect((await broken.send("jira_issues", signedJira(1))).status).toBe(200);
      expect(brokenDb.work.size).toBe(1);
    } finally {
      await brokenRuntime.close();
    }
  });

  it("replays a failed Jira admission against the original workflow and repo after config changes", async () => {
    const { serve, send } = listener();
    const state = stateDir();
    const issue = { labels: ["factory"], revision: 1 };
    const first = recorder();
    first.failSubmission(true);
    const started = await wireIntake({
      stateDir: state,
      sources: [],
      hooks: { serve, port: 0 },
      jira: jiraSettings(jiraTransport(issue), {
        id: "jira_issues",
        workflow: "triage",
        repo: "acme/app",
      }),
    }).start({ coordinator: first.coordinator, directory: () => directory });
    expect((await send("jira_issues", signedJira(1))).status).toBe(503);
    await started.close();

    const replay = recorder();
    const live = recorder();
    const restarted = await wireIntake({
      stateDir: state,
      sources: [],
      hooks: { serve, port: 0 },
      jira: jiraSettings(jiraTransport(issue), {
        id: "jira_other",
        workflow: "other",
        repo: "acme/other",
      }),
    }).start({
      coordinator: live.coordinator,
      replay: replay.coordinator,
      directory: () => directory,
    });
    try {
      expect([...replay.work.values()]).toEqual([
        expect.objectContaining({ workflow: "triage", repo: "acme/app" }),
      ]);
      expect(
        [...replay.records.values()].map(({ sourceId, workflow }) => [sourceId, workflow]),
      ).toEqual([["jira_issues", "triage"]]);
      expect(live.work.size).toBe(0);
    } finally {
      await restarted.close();
    }
  });

  it("refuses startup replay of a legacy pending Jira admission without saved intent", async () => {
    const { serve, send } = listener();
    const state = stateDir();
    const issue = { labels: ["factory"], revision: 1 };
    const first = recorder();
    first.failSubmission(true);
    const started = await wireIntake({
      stateDir: state,
      sources: [],
      hooks: { serve, port: 0 },
      jira: jiraSettings(jiraTransport(issue), { workflow: "triage", repo: "acme/app" }),
    }).start({ coordinator: first.coordinator, directory: () => directory });
    expect((await send("jira_issues", signedJira(1))).status).toBe(503);
    await started.close();

    // Strip the saved intent to simulate a pending admission written before intent persistence.
    const jiraDir = join(state, "jira");
    const siteDir = join(jiraDir, readdirSync(jiraDir)[0] as string);
    const journalPath = join(siteDir, `${jiraIssueId}.json`);
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      admission?: { intent?: unknown };
    };
    delete journal.admission?.intent;
    writeFileSync(journalPath, JSON.stringify(journal));

    const replay = recorder();
    const live = recorder();
    await expect(
      wireIntake({
        stateDir: state,
        sources: [],
        hooks: { serve, port: 0 },
        jira: jiraSettings(jiraTransport(issue), { workflow: "other", repo: "acme/other" }),
      }).start({
        coordinator: live.coordinator,
        replay: replay.coordinator,
        directory: () => directory,
      }),
    ).rejects.toThrow(/missing a valid saved submission intent/);
    expect(replay.work.size).toBe(0);
    expect(live.work.size).toBe(0);
  });

  it("preserves label_missing across audit failure and crash-after-commit using real recordIntake", async () => {
    const serve = process.versions.bun
      ? (await import("@agentrail/server/serve-bun")).serveBun
      : serveNode;
    const { open } = process.versions.bun
      ? await import("@agentrail/store/sqlite-bun")
      : await import("@agentrail/store/sqlite-node");
    const factory = await compileWith();

    async function withRealCoordinator(failMode: "before_write" | "after_write") {
      const state = stateDir();
      const issue = { labels: [] as string[], revision: 1 };
      const wiring = wireIntake({
        stateDir: state,
        sources: [],
        hooks: { serve, port: 0 },
        jira: jiraSettings(jiraTransport(issue), { workflow: "dev.issue-to-pr" }),
      });
      const store = await openSqlite(open, join(state, "engine.sqlite"));
      const owner = { kind: "user", id: "owner" } as const;
      const engine = workflowEngine({
        store,
        node: "test",
        clock: () => time,
        blobs: memoryBlobStore(),
        approvals: simpleApprovalPolicies(),
        budget: simpleBudgetPolicy(),
        effectors: wiring.effectors,
        identity: { owner, agent: { kind: "bot", id: "test" }, overrideActors: [owner] },
      });
      const real = createCoordinator({
        engine,
        factory,
        estimator: {
          estimate() {
            throw Error("Unexpected estimate");
          },
        },
      });
      let failOnce = true;
      const coordinator: Pick<Coordinator, "recordIntake" | "submitWorkItem"> = {
        async recordIntake(payload) {
          if (failOnce) {
            failOnce = false;
            if (failMode === "before_write") {
              return { ok: false, error: { code: "offline", message: "Transient store outage" } };
            }
            const committed = await real.recordIntake(payload);
            expect(committed.ok).toBe(true);
            throw Error("Simulated crash after commit");
          }
          return real.recordIntake(payload);
        },
        submitWorkItem: (request) => real.submitWorkItem(request),
      };
      const runtime = await wiring.start({ coordinator, directory: () => directory });
      const send = (request: RequestInit) =>
        fetch(`http://127.0.0.1:${runtime.hooks?.port}/hooks/v1/jira_issues`, request);
      try {
        expect((await send(signedJira(1))).status).toBe(503);
        const midHistory = await store.transaction((tx) => tx.history());
        const midRecords = midHistory
          .filter((event) => event.type === "intake.event_received")
          .map((event) => event.payload as IntakeEventReceivedPayload);
        expect(midRecords).toHaveLength(failMode === "before_write" ? 0 : 1);

        expect((await send(signedJira(1))).status).toBe(200);
        // Redelivering the same already-audited unlabeled delivery must not emit already_submitted.
        expect((await send(signedJira(1))).status).toBe(200);
        const history = await store.transaction((tx) => tx.history());
        const records = history
          .filter((event) => event.type === "intake.event_received")
          .map((event) => event.payload as IntakeEventReceivedPayload);
        expect(records.map(({ outcome, reason }) => [outcome, reason])).toEqual([
          ["ignored", "label_missing"],
        ]);
        expect(history.filter((event) => event.type === "work_item.created")).toHaveLength(0);
      } finally {
        await runtime.close();
        await store.close();
      }
    }

    await withRealCoordinator("before_write");
    await withRealCoordinator("after_write");
  });
});
