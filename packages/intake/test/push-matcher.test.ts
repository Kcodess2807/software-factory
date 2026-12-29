import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Principal } from "@agentrail/contracts";
import type { DirectoryView, WorkItemRequest } from "@agentrail/workflow";
import { describe, expect, it, vi } from "vitest";
import { setup } from "../../workflow/test/fixture.ts";
import {
  createPushIntake,
  type InboundDelivery,
  linearAdapter,
  openPushAdmissionStore,
  type PushIntakeOptions,
  type PushMatch,
  type VerifiedDelivery,
  type WorkSourceConfig,
} from "../src/index.ts";
import { actor, linear, linearSession, organizationId } from "./fixtures/linear.ts";
import { pagerduty } from "./fixtures/pagerduty.ts";
import { sentry } from "./fixtures/sentry.ts";
import { slackCommand } from "./fixtures/slack.ts";

const now = Date.parse("2026-11-25T09:00:00Z");
const directoryUser: Principal = { kind: "user", id: "alex.dev", displayName: "Alex" };
const directory: Pick<DirectoryView, "resolve" | "roles"> = {
  resolve(identity) {
    if (
      identity.kind === "linear" &&
      identity.organization === organizationId &&
      identity.user === actor.id
    )
      return directoryUser;
    const id =
      identity.kind === "linear" ? `linear/${identity.organization}/${identity.user}` : "unbound";
    return { kind: "user", id };
  },
  roles: (principal) => (principal.id === directoryUser.id ? ["requester"] : []),
};
const linearSource: WorkSourceConfig = {
  id: "checkout_linear",
  type: "linear.issue_assigned",
  filter: {
    assignee: linear.data.assigneeId,
    team: linear.data.teamId,
    labels: linear.data.labelIds,
    repo: "Acme/Checkout",
  },
  workflow: "dev.fix@2",
};
const pdSource: WorkSourceConfig = {
  id: "checkout_pd",
  type: "pagerduty.incident_triggered",
  filter: { service: "PTEST02" },
  workflow: "dev.incident",
};
const sentrySource: WorkSourceConfig = {
  id: "checkout_sentry",
  type: "sentry.issue_alert",
  workflow: "dev.fix",
};

function matcher(sources: WorkSourceConfig[]) {
  const result = createPushIntake({
    sources,
    sourceSecrets: sources.flatMap(({ id }) =>
      id ? [{ sourceId: id, secrets: [`test-token-${id}`] }] : [],
    ),
    cel: (expression, bindings) => {
      const event = bindings.event as { service?: string };
      if (expression === "event.service") return { ok: true, value: event.service };
      return {
        ok: true,
        value: expression === "event.service == 'PTEST02'" && event.service === "PTEST02",
      };
    },
  });
  if (!result.ok) throw Error(result.error.join(", "));
  return result.value;
}

function inbound(
  sourceId: string,
  payload: unknown,
  provider: "pagerduty" | "linear" | "sentry",
): InboundDelivery {
  const body = new TextEncoder().encode(JSON.stringify(payload));
  const hmac = createHmac("sha256", `test-token-${sourceId}`).update(body).digest("hex");
  const headers =
    provider === "pagerduty"
      ? ({ "x-pagerduty-signature": `v1=${hmac}` } as Record<string, string>)
      : {
          [provider === "linear" ? "linear-signature" : "sentry-hook-signature"]: hmac,
        };
  return { transport: "webhook", receivedAt: now, sourceId, headers, body };
}

function observation(intake: ReturnType<typeof matcher>, delivery: InboundDelivery) {
  const verified = intake.verify(delivery, now);
  if (!verified.ok) throw Error(verified.message);
  const parsed = intake.parse(verified.delivery);
  if (!parsed.ok || !parsed.observations[0]) throw Error("fixture did not produce an observation");
  return parsed.observations[0];
}

describe("push source matcher", () => {
  it("rejects two Sentry sources sharing a verification credential during rotation", () => {
    expect(
      createPushIntake({
        sources: [sentrySource, { ...sentrySource, id: "search_sentry" }],
        sourceSecrets: [
          { sourceId: "checkout_sentry", secrets: ["test-token-checkout", "test-token-overlap"] },
          { sourceId: "search_sentry", secrets: ["test-token-overlap", "test-token-search"] },
        ],
      }),
    ).toMatchObject({ ok: false, error: [expect.stringContaining("checkout_sentry")] });
  });

  it("rejects a signing credential reused across providers at configuration load", () => {
    expect(
      createPushIntake({
        sources: [sentrySource, pdSource],
        sourceSecrets: [
          { sourceId: "checkout_sentry", secrets: ["test-token-shared"] },
          { sourceId: "checkout_pd", secrets: ["test-token-new", "test-token-shared"] },
        ],
      }),
    ).toEqual({
      ok: false,
      error: [expect.stringMatching(/checkout_sentry.*checkout_pd.*signing secret/)],
    });
  });

  it("does not fall through to another configured workflow of the same type", () => {
    const intake = matcher([
      { ...pdSource, filter: { service: "POTHER" } },
      { ...pdSource, id: "search_pd", workflow: "dev.search" },
    ]);
    const delivery = inbound("checkout_pd", pagerduty, "pagerduty");
    const event = observation(intake, delivery);
    expect(intake.match(event, directory)).toMatchObject({
      record: { outcome: "ignored", reason: "filter_mismatch" },
    });
    expect(
      intake.match({ ...event, source: { ...event.source, id: "search_pd" } }, directory),
    ).toMatchObject({ record: { outcome: "rejected" } });
    expect(intake.verify({ ...delivery, sourceId: "search_pd" }, now)).toMatchObject({
      ok: false,
      code: "bad_signature",
    });
  });

  it("resolves bound people and checks the directory's requester role", () => {
    const intake = matcher([linearSource, pdSource, sentrySource]);
    const linearEvent = observation(intake, inbound("checkout_linear", linear, "linear"));
    expect(intake.match(linearEvent, directory)).toMatchObject({
      request: {
        requester: directoryUser,
        repo: "acme/checkout",
        workflow: "dev.fix@2",
        dedupeKey: linearEvent.deliveryId,
      },
    });
    const unbound = observation(
      intake,
      inbound("checkout_linear", { ...linear, actor: { ...actor, id: linear.data.id } }, "linear"),
    );
    expect(intake.match(unbound, directory)).toMatchObject({
      record: { outcome: "rejected", reason: "requester_not_admitted" },
    });
    expect(intake.match(linearEvent, { ...directory, roles: () => ["viewer"] })).toMatchObject({
      record: { outcome: "rejected", reason: "requester_not_admitted" },
    });
    for (const [id, payload, provider] of [
      ["checkout_pd", pagerduty, "pagerduty"],
      ["checkout_sentry", sentry, "sentry"],
    ] as const) {
      expect(
        intake.match(observation(intake, inbound(id, payload, provider)), directory),
      ).toMatchObject({ request: { requester: { kind: "system", id: provider } } });
    }
  });

  it("rejects unknown filters and enforces the configured source maximum age", () => {
    expect(
      createPushIntake({ sources: [{ ...pdSource, filter: { servcie: "PTEST02" } }] }),
    ).toMatchObject({
      ok: false,
      error: [expect.stringContaining("unknown filter")],
    });
    const intake = matcher([{ ...pdSource, filter: { maxAge: "10s" } }]);
    expect(intake.verify(inbound("checkout_pd", pagerduty, "pagerduty"), now)).toMatchObject({
      ok: false,
      code: "stale",
    });
  });

  it("rejects a Slack proof for the other transport", () => {
    for (const [transport, auth] of [
      ["webhook", "connection"],
      ["socket_mode", "signature"],
    ] as const) {
      const intake = matcher([
        { id: "checkout_slack", type: "slack.command", workflow: "dev.fix", filter: { transport } },
      ]);
      expect(
        intake.match(
          {
            source: { id: "checkout_slack", provider: "slack", auth },
            deliveryId: "checkout_slack:event",
            type: "slack.command",
            externalId: "test",
            title: slackCommand.text,
            fields: {},
          },
          directory,
        ),
      ).toMatchObject({ record: { outcome: "rejected", reason: "transport_mismatch" } });
    }
  });

  it("scopes CEL dedupe keys and still applies when", () => {
    const source = {
      ...pdSource,
      when: "event.service == 'PTEST02'",
      admission: { dedupe_key: "incident:{{ event.service }}" },
    };
    const intake = matcher([source, { ...source, id: "search_pd" }]);
    const ids = ["checkout_pd", "search_pd"].map(
      (id) =>
        intake.match(observation(intake, inbound(id, pagerduty, "pagerduty")), directory).request
          ?.dedupeKey,
    );
    expect(ids[0]).toContain("incident:PTEST02");
    expect(ids[0]).not.toBe(ids[1]);
    const ignored = matcher([{ ...source, when: "false" }]);
    expect(
      ignored.match(
        observation(ignored, inbound("checkout_pd", pagerduty, "pagerduty")),
        directory,
      ),
    ).toMatchObject({ record: { outcome: "ignored", reason: "when_false" } });
  });

  it("records a schema-valid delivery and submits once when a crash interrupts the first submit", async () => {
    const id = "s".repeat(63);
    const intake = matcher([{ ...linearSource, id, workflow: "dev.issue-to-pr" }]);
    const delivery = inbound(id, linear, "linear");
    const workflow = await setup();
    const root = mkdtempSync(join(tmpdir(), "sf-p2-04-"));
    try {
      let crash = true;
      const coordinator = {
        recordIntake: vi.fn(workflow.coordinator.recordIntake),
        submitWorkItem: vi.fn(async (request: WorkItemRequest) => {
          if (crash) throw Error("coordinator stopped");
          return workflow.coordinator.submitWorkItem(request);
        }),
      };
      const count = async (type: string) =>
        (await workflow.events()).filter((e) => e.type === type).length;
      const path = join(root, "intake");
      const first = openPushAdmissionStore(path);
      await expect(
        intake.processDelivery(delivery, now, directory, coordinator, first),
      ).rejects.toThrow("coordinator stopped");
      expect(await count("intake.event_received")).toBe(1);
      expect(await count("work_item.created")).toBe(0);
      crash = false;

      const reopened = openPushAdmissionStore(path);
      const late = now + 120_000;
      expect(intake.verify(delivery, late)).toMatchObject({ ok: false, code: "stale" });
      const newDelivery = inbound(
        id,
        { ...linear, data: { ...linear.data, updatedAt: "2026-11-25T08:59:31Z" } },
        "linear",
      );
      expect(
        await intake.processDelivery(newDelivery, late, directory, coordinator, reopened),
      ).toMatchObject({ ok: false, error: { code: "stale" } });
      const unbound = { ...directory, roles: () => [] };
      expect(
        await intake.processDelivery(delivery, late, unbound, coordinator, reopened),
      ).toMatchObject({ ok: true });
      expect(
        await intake.processDelivery(delivery, late, unbound, coordinator, reopened),
      ).toMatchObject({ ok: true });
      expect(await count("intake.event_received")).toBe(1);
      expect(await count("work_item.created")).toBe(1);
      expect(coordinator.recordIntake).toHaveBeenCalledTimes(2);
      expect(coordinator.submitWorkItem).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("drains persisted work at startup without a vendor retry or signing credentials", async () => {
    const root = mkdtempSync(join(tmpdir(), "sf-p2-04-"));
    try {
      const intake = matcher([{ ...linearSource, workflow: "dev.issue-to-pr" }]);
      const event = observation(intake, inbound("checkout_linear", linear, "linear"));
      const match = intake.match(event, directory);
      expect(match.request).toBeDefined();
      const path = join(root, "intake");
      openPushAdmissionStore(path).commit(match);

      const { coordinator, events } = await setup();
      const restarted = createPushIntake({ sources: [] });
      if (!restarted.ok) throw Error(restarted.error.join(", "));
      const store = openPushAdmissionStore(path);
      expect(await restarted.value.resumePending(coordinator, store)).toEqual({
        ok: true,
        value: undefined,
      });
      expect(await restarted.value.resumePending(coordinator, store)).toEqual({
        ok: true,
        value: undefined,
      });
      expect([...store.pending()]).toEqual([]);
      expect((await events()).filter((event) => event.type === "work_item.created")).toHaveLength(
        1,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it("prunes completed admissions past the configured age and retains pending work", async () => {
  const intake = matcher([
    { ...pdSource, workflow: "dev.issue-to-pr", filter: { ...pdSource.filter, maxAge: "2m" } },
  ]);
  const delivery = inbound("checkout_pd", pagerduty, "pagerduty");
  const event = observation(intake, delivery);
  const root = mkdtempSync(join(tmpdir(), "intake-age-"));
  try {
    const store = openPushAdmissionStore(root);
    const { coordinator } = await setup();
    const pending = intake.match(
      { ...event, deliveryId: `${event.deliveryId}-pending` },
      directory,
    );
    store.commit(pending);
    expect((await intake.processDelivery(delivery, now, directory, coordinator, store)).ok).toBe(
      true,
    );
    expect(store.get(event.deliveryId)?.completed).toBe(true);
    const result = await intake.processDelivery(
      delivery,
      now + 120001,
      directory,
      coordinator,
      store,
    );
    expect(result).toMatchObject({ ok: false, error: { code: "stale" } });
    expect(store.get(event.deliveryId)).toBeUndefined();
    expect([...store.pending()]).toEqual([pending]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps a source's admissions without a maximum age for twice its signed window and two days (#483)", async () => {
  const intake = matcher([{ ...linearSource, workflow: "dev.issue-to-pr" }]);
  const delivery = inbound("checkout_linear", linear, "linear");
  const event = observation(intake, delivery);
  const root = mkdtempSync(join(tmpdir(), "intake-window-"));
  try {
    const store = openPushAdmissionStore(root);
    const { coordinator } = await setup();
    expect((await intake.processDelivery(delivery, now, directory, coordinator, store)).ok).toBe(
      true,
    );
    // Linear signs a 60 s window; the row is aged from its admission at `now`.
    const expires = now + 2 * 60_000 + 2 * 86_400_000;
    await intake.processDelivery(delivery, expires, directory, coordinator, store);
    expect(store.get(event.deliveryId)?.completed).toBe(true);
    await intake.processDelivery(delivery, expires + 1, directory, coordinator, store);
    expect(store.get(event.deliveryId)).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps completed admissions saved without an event time, such as run actions", () => {
  const root = mkdtempSync(join(tmpdir(), "intake-action-"));
  try {
    const store = openPushAdmissionStore(root);
    const record = { deliveryId: "src:action", sourceId: "src" } as PushMatch["record"];
    const action = { deliveryId: "src:action" } as NonNullable<PushMatch["action"]>;
    store.commit({ record, action });
    store.complete("src:action");
    store.commit({ record: { ...record, deliveryId: "src:untimed" } });
    store.complete("src:untimed");
    store.commit({ record: { ...record, deliveryId: "src:timed" } }, now);
    store.complete("src:timed");
    store.prune(now + 10 * 365 * 86_400_000, () => 1);
    expect(store.get("src:action")?.completed).toBe(true);
    expect(store.get("src:untimed")?.completed).toBe(true);
    expect(store.get("src:timed")).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("injected push adapters", () => {
  const sessionId = linearSession.agentSession.id;
  const types = ["linear.agent_session_created", "linear.agent_session_prompted"] as const;
  // Stands in for @agentrail/linear's session adapter, which this package can't import: one
  // delivery id and the session as external id, whichever event or transport carries it.
  const sessionAdapter: NonNullable<PushIntakeOptions["adapters"]>[string] = {
    provider: "linear",
    types,
    authenticate: linearAdapter.authenticate,
    freshness: linearAdapter.freshness,
    verify: linearAdapter.verify,
    parse(delivery: VerifiedDelivery) {
      const body = JSON.parse(new TextDecoder().decode(delivery.body));
      const prompted = body.action === "prompted";
      return {
        ok: true,
        observations: [
          {
            source: { id: delivery.sourceId, provider: "linear", auth: delivery.auth },
            deliveryId: `${delivery.sourceId}:${prompted ? "prompt" : "session"}:${sessionId}`,
            type: prompted ? types[1] : types[0],
            externalId: sessionId,
            title: "Fix checkout",
            actor: {
              externalId: actor.id,
              bot: false,
              identity: { kind: "linear", organization: organizationId, user: actor.id },
            },
            fields: {},
          },
        ],
      };
    },
  };
  const createdSource: WorkSourceConfig = { id: "linear_app", type: types[0], workflow: "dev.fix" };
  const promptedSource: WorkSourceConfig = {
    id: "linear_app",
    type: types[1],
    workflow: "dev.followup",
  };
  const sources = [createdSource, promptedSource];
  const sourceSecrets = [{ sourceId: "linear_app", secrets: ["test-token-linear_app"] }];

  it("keeps the built-in adapter, and refuses shared ids, for sources without one", () => {
    expect(createPushIntake({ sources, sourceSecrets })).toMatchObject({
      ok: false,
      error: ["source linear_app: duplicate id"],
    });
    expect(createPushIntake({ sources: [promptedSource] })).toMatchObject({
      ok: false,
      error: [expect.stringContaining("unsupported push source type")],
    });
  });

  it("routes each event type of one signed route to its own workflow", async () => {
    const compiled = createPushIntake({
      sources,
      sourceSecrets,
      adapters: { linear_app: sessionAdapter },
    });
    if (!compiled.ok) throw Error(compiled.error.join(", "));
    const requests: WorkItemRequest[] = [];
    const coordinator = {
      recordIntake: async () => ({ ok: true as const, value: undefined }),
      submitWorkItem: async (request: WorkItemRequest) => {
        requests.push(request);
        return { ok: true as const, value: { workItemId: "i", runId: "r", duplicate: false } };
      },
    };
    const root = mkdtempSync(join(tmpdir(), "sf-p2-f33-"));
    try {
      const store = openPushAdmissionStore(join(root, "admissions"));
      for (const payload of [linearSession, { ...linearSession, action: "prompted" }]) {
        const result = await compiled.value.processDelivery(
          inbound("linear_app", payload, "linear"),
          now,
          directory,
          coordinator,
          store,
        );
        expect(result).toMatchObject({ ok: true });
      }
      const polled = observation(compiled.value, inbound("linear_app", linearSession, "linear"));
      expect(
        await compiled.value.recordAndSubmit(
          { ...polled, source: { ...polled.source, auth: "poll" } },
          directory,
          coordinator,
          store,
        ),
      ).toMatchObject({ ok: true });
      expect(requests.map(({ workflow, source }) => [workflow, source.externalId])).toEqual([
        ["dev.fix", sessionId],
        ["dev.followup", sessionId],
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses an adapter for an unknown source, a type it lacks, or mixed maximum ages", () => {
    expect(
      createPushIntake({
        sources: [createdSource],
        adapters: { other_app: sessionAdapter },
      }),
    ).toMatchObject({ ok: false, error: [expect.stringContaining("other_app")] });
    expect(
      createPushIntake({ sources: [linearSource], adapters: { checkout_linear: sessionAdapter } }),
    ).toMatchObject({ ok: false, error: [expect.stringContaining("unsupported push source")] });
    expect(
      createPushIntake({
        sources: [createdSource, { ...promptedSource, filter: { maxAge: "1h" } }],
        adapters: { linear_app: sessionAdapter },
      }),
    ).toMatchObject({ ok: false, error: [expect.stringContaining("same maxAge")] });
    expect(
      createPushIntake({
        sources: [createdSource, createdSource],
        adapters: { linear_app: sessionAdapter },
      }),
    ).toMatchObject({ ok: false, error: ["source linear_app: duplicate id"] });
  });
});
