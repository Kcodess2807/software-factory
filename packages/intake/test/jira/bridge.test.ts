import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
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
