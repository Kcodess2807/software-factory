import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPushIntake, openPushAdmissionStore } from "@agentrail/intake";
import type { DirectoryView, EffectRequest, WorkItemRequest } from "@agentrail/workflow";
import { afterEach, describe, expect, it } from "vitest";
import {
  createLinearClient,
  createLinearEffectors,
  createLinearSessionAdapter,
  LINEAR_SESSION_CREATED,
  LINEAR_SESSION_PROMPTED,
  pollLinearSessions,
  pollLinearSinceCursor,
} from "../src/index.ts";
import {
  appUserId,
  created,
  graphqlPrompt,
  graphqlSession,
  organizationId,
  page,
  person,
  prompted,
  prompter,
  rateError,
  sourceId,
} from "./fixtures/linear.ts";

const installation = { organizationId, appUserId };
const appActor = { viewer: { id: appUserId, app: true }, organization: { id: organizationId } };
const secret = "test-token-linear-webhook";
const start = Date.parse(created.createdAt);
const signal = new AbortController().signal;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fakeGraphql(
  handle: (
    operation: string,
    variables: Record<string, unknown>,
    response: ServerResponse,
  ) => unknown,
) {
  const operations: string[] = [];
  const server = createServer(async (message, response) => {
    try {
      expect(message.headers.authorization).toBe("Bearer test-token-linear-app");
      const chunks: Buffer[] = [];
      for await (const chunk of message) chunks.push(chunk);
      const { query, variables } = JSON.parse(Buffer.concat(chunks).toString());
      const operation = /^(?:query|mutation) (\w+)/.exec(query)?.[1];
      if (!operation) throw Error("Expected a named operation");
      operations.push(operation);
      const result = handle(operation, variables, response);
      if (result !== undefined) response.end(JSON.stringify(result));
    } catch (error) {
      response.statusCode = 500;
      response.end();
      failures.push(error);
    }
  });
  const failures: unknown[] = [];
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(failures).toEqual([]);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing GraphQL address");
  let now = start;
  const options = {
    endpoint: `http://127.0.0.1:${address.port}/graphql`,
    loopbackTest: true,
    token: async () => "test-token-linear-app",
    now: () => now,
  };
  return {
    operations,
    options,
    client: createLinearClient(options),
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function signed(payload: unknown, timestamp = start) {
  const body = Buffer.from(JSON.stringify(payload));
  return {
    sourceId,
    transport: "webhook" as const,
    receivedAt: timestamp,
    body,
    headers: { "linear-signature": createHmac("sha256", secret).update(body).digest("hex") },
  };
}

function observation(delivery: ReturnType<typeof signed>, now = start) {
  const adapter = createLinearSessionAdapter(installation);
  const verified = adapter.verify(delivery, { sourceId, secrets: [secret] }, now);
  if (!verified.ok) throw Error(verified.message);
  const parsed = adapter.parse(verified.delivery);
  if (!parsed.ok || !parsed.observations[0]) throw Error("Expected session observation");
  return parsed.observations[0];
}

function effect(
  name = "linear.comment",
  params: Record<string, unknown> = { body: "Work complete" },
): EffectRequest {
  return {
    effect: name,
    idempotencyKey: "run-example:progress:1",
    runId: "run-example",
    stage: { id: "progress", attempt: 1 },
    workItem: {
      id: "work-example",
      source: { type: "linear.agent_session_created", externalId: graphqlSession.id },
      title: "Fix the keyboard shortcut",
      requester: { kind: "user", id: "test.user" },
      domain: "software",
      createdAt: created.createdAt,
    },
    params,
  };
}

describe("Linear GraphQL client", () => {
  it("accepts plain HTTP only for a loopback test endpoint, and only when asked", () => {
    const token = async () => "test-token-linear-app";
    for (const endpoint of ["http://127.0.0.1:9/graphql", "http://localhost:9/graphql"])
      expect(() => createLinearClient({ endpoint, token })).toThrow(/loopbackTest/);
    expect(() =>
      createLinearClient({ endpoint: "http://example.invalid/graphql", token, loopbackTest: true }),
    ).toThrow(/HTTPS/);
    expect(() =>
      createLinearClient({ endpoint: "http://127.0.0.1:9/graphql", token, loopbackTest: true }),
    ).not.toThrow();
  });

  it("cancels a stalled mid-body read and reports linear_cancelled on abort", async () => {
    const controller = new AbortController();
    const client = createLinearClient({
      token: async () => "test-token-linear-app",
      fetch: (async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull() {
                controller.abort();
                return new Promise(() => {});
              },
            },
            { highWaterMark: 0 },
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch,
    });

    const result = await client.graphql("query Ping { viewer { id } }", {}, controller.signal);
    expect(result).toMatchObject({
      ok: false,
      error: { code: "linear_cancelled", retryable: true },
    });
  });

  it("reports linear_unavailable when a response stream errors mid-body", async () => {
    const client = createLinearClient({
      token: async () => "test-token-linear-app",
      fetch: (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              stream.error(new Error("connection reset"));
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch,
    });

    const result = await client.graphql("query Ping { viewer { id } }", {}, signal);
    expect(result).toMatchObject({
      ok: false,
      error: { code: "linear_unavailable", retryable: true },
    });
  });
  it("preserves 429 cooldown and Retry-After when the response body stream fails", async () => {
    let calls = 0;
    const now = start;
    const client = createLinearClient({
      token: async () => "test-token-linear-app",
      now: () => now,
      fetch: (async () => {
        calls++;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              stream.error(new Error("connection reset"));
            },
          }),
          { status: 429, headers: { "retry-after": "30" } },
        );
      }) as unknown as typeof fetch,
    });

    const first = await client.graphql("query Ping { viewer { id } }", {}, signal);
    expect(first).toEqual({
      ok: false,
      error: {
        code: "linear_rate_limited",
        message: "Linear GraphQL rate limit reached",
        retryable: true,
        retryAt: now + 30_000,
      },
    });
    const second = await client.graphql("query Ping { viewer { id } }", {}, signal);
    expect(second).toMatchObject({ ok: false, error: { code: "linear_rate_limited" } });
    expect(calls).toBe(1);
  });

  it("preserves linear_refused on HTTP 403 when the response body stream fails", async () => {
    const client = createLinearClient({
      token: async () => "test-token-linear-app",
      fetch: (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              stream.error(new Error("connection reset"));
            },
          }),
          { status: 403 },
        )) as unknown as typeof fetch,
    });

    const result = await client.graphql("query Ping { viewer { id } }", {}, signal);
    expect(result).toMatchObject({
      ok: false,
      error: { code: "linear_refused", retryable: false },
    });
  });
  it("stops reading a response larger than the cap, declared or streamed", async () => {
    const filler = "x".repeat(4096);
    const api = await fakeGraphql((operation, _variables, response) => {
      if (operation === "Declared") return { data: { filler } };
      response.setHeader("content-type", "application/json");
      response.write(`{"data":{"filler":"`);
      for (let i = 0; i < 4; i++) response.write(filler);
      response.end(`"}}`);
    });
    const client = createLinearClient({ ...api.options, maxResponseBytes: 2048 });
    for (const operation of ["Declared", "Streamed"])
      expect(await client.graphql(`query ${operation} { viewer { id } }`, {}, signal)).toEqual({
        ok: false,
        error: {
          code: "linear_bad_response",
          message: "Linear GraphQL response exceeded 2048 bytes",
          retryable: true,
        },
      });
    expect(
      await createLinearClient(api.options).graphql("query Declared { viewer { id } }", {}, signal),
    ).toEqual({ ok: true, value: { filler } });
  });
});

describe("Linear app session intake", () => {
  it("checks the signed installation and uses the prompt author", () => {
    const adapter = createLinearSessionAdapter(installation);
    const secrets = { sourceId, secrets: [secret] };
    expect(
      adapter.verify(signed({ ...created, appUserId: person.id }), secrets, start),
    ).toMatchObject({ ok: false });
    const tampered = signed(created);
    tampered.body = Buffer.from(JSON.stringify(prompted));
    expect(adapter.verify(tampered, secrets, start)).toMatchObject({
      ok: false,
      code: "bad_signature",
    });
    expect(adapter.verify(signed(created), secrets, start + 60_001)).toMatchObject({
      ok: false,
      code: "stale",
    });
    expect(observation(signed(prompted))).toMatchObject({
      type: "linear.agent_session_prompted",
      body: "Please add a regression test.",
      actor: { identity: { kind: "linear", user: prompter.id, organization: organizationId } },
    });
  });

  it("paginates and deduplicates webhook and poll observations through shared admission", async () => {
    const api = await fakeGraphql((operation, variables) => {
      if (operation === "PollSessions")
        return {
          data: {
            ...appActor,
            agentSessions: variables.after ? page([graphqlSession]) : page([], "next"),
          },
        };
      if (operation === "PollPrompts")
        return { data: { ...appActor, agentActivities: page([graphqlPrompt]) } };
      throw Error("Unexpected operation");
    });
    api.advance(10_000);
    const webhook = observation(signed(created));
    const followup = observation(signed(prompted));
    const polling = pollLinearSessions(
      api.client,
      { ...installation, sourceId, since: start, through: api.options.now() },
      signal,
    );
    const compiled = createPushIntake({
      sources: [{ id: sourceId, type: webhook.type, workflow: "dev.fix" }],
    });
    if (!compiled.ok) throw Error(compiled.error.join(", "));
    const directory: Pick<DirectoryView, "resolve" | "roles"> = {
      resolve: (identity) => ({
        kind: "user",
        id:
          identity.kind === "linear" && identity.user === person.id ? "test.user" : "unknown.user",
      }),
      roles: (principal) => (principal.id === "test.user" ? ["requester"] : []),
    };
    const requests: WorkItemRequest[] = [];
    const coordinator = {
      recordIntake: async () => ({ ok: true as const, value: undefined }),
      submitWorkItem: async (request: WorkItemRequest) => {
        requests.push(request);
        return { ok: true as const, value: { workItemId: "item", runId: "run", duplicate: false } };
      },
    };
    const root = mkdtempSync(join(tmpdir(), "sf-p2-27-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, "admissions");
    const store = openPushAdmissionStore(path);
    expect(
      await compiled.value.recordAndSubmit(webhook, directory, coordinator, store),
    ).toMatchObject({ ok: true });
    const polled = await polling;
    if (!polled.ok) throw Error(polled.error.message);
    expect(polled.value.map((event) => event.deliveryId)).toEqual([
      webhook.deliveryId,
      followup.deliveryId,
    ]);
    expect(polled.value[1]?.actor?.identity).toEqual(followup.actor?.identity);
    const first = polled.value[0];
    if (!first) throw Error("Missing session");
    expect(
      await compiled.value.recordAndSubmit(
        first,
        directory,
        coordinator,
        openPushAdmissionStore(path),
      ),
    ).toMatchObject({ ok: true });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      body: created.promptContext,
      requester: { id: "test.user" },
    });
  });
});

describe("Linear session polling", () => {
  const otherApp = "20000000-0000-4000-8000-000000000002";
  const session = (id: string, createdAt: string, appUser: unknown) => ({
    ...graphqlSession,
    id: `50000000-0000-4000-8000-${id.padStart(12, "0")}`,
    createdAt,
    appUser,
  });
  const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();

  async function poll(sessions: unknown[], prompts: unknown[] = []) {
    const api = await fakeGraphql((operation) => {
      if (operation === "PollSessions")
        return { data: { ...appActor, agentSessions: page(sessions) } };
      if (operation === "PollPrompts")
        return { data: { ...appActor, agentActivities: page(prompts) } };
      throw Error("Unexpected operation");
    });
    return pollLinearSessions(
      api.client,
      { ...installation, sourceId, since: start, through: start + 60_000 },
      signal,
    );
  }

  it("skips sessions of another app or with no app user instead of failing the poll", async () => {
    const result = await poll(
      [
        session("3", at(3), { id: otherApp }),
        session("2", at(2), null),
        session("1", at(1), { id: appUserId }),
      ],
      [{ ...graphqlPrompt, agentSession: session("4", at(0), { id: otherApp }) }],
    );
    if (!result.ok) throw Error(result.error.message);
    expect(result.value.map((event) => event.externalId)).toEqual([session("1", "", null).id]);
  });

  it("refuses a page that is not newest first, which would end paging early", async () => {
    const ascending: [unknown[], unknown[]][] = [
      [[session("1", at(1), { id: appUserId }), session("2", at(2), { id: appUserId })], []],
      [
        [],
        [
          { ...graphqlPrompt, createdAt: at(1) },
          { ...graphqlPrompt, createdAt: at(2) },
        ],
      ],
    ];
    for (const [sessions, prompts] of ascending)
      expect(await poll(sessions, prompts)).toEqual({
        ok: false,
        error: {
          code: "linear_bad_response",
          message: "Linear poll results are not newest first",
          retryable: true,
        },
      });
    expect(
      await poll([session("2", at(2), { id: appUserId }), session("1", at(2), { id: appUserId })]),
    ).toMatchObject({ ok: true, value: [{}, {}] });
  });
});

describe("Linear app sessions through the push intake", () => {
  it("submits a session once, keyed by the session, whether a webhook or a poll sees it first", async () => {
    const api = await fakeGraphql((operation) => {
      if (operation === "PollSessions")
        return { data: { ...appActor, agentSessions: page([graphqlSession]) } };
      if (operation === "PollPrompts")
        return { data: { ...appActor, agentActivities: page([graphqlPrompt]) } };
      throw Error("Unexpected operation");
    });
    const compiled = createPushIntake({
      sources: [
        { id: sourceId, type: LINEAR_SESSION_CREATED, workflow: "dev.fix" },
        { id: sourceId, type: LINEAR_SESSION_PROMPTED, workflow: "dev.followup" },
      ],
      sourceSecrets: [{ sourceId, secrets: [secret] }],
      adapters: { [sourceId]: createLinearSessionAdapter(installation) },
    });
    if (!compiled.ok) throw Error(compiled.error.join(", "));
    const directory: Pick<DirectoryView, "resolve" | "roles"> = {
      resolve: (identity) => ({
        kind: "user",
        id: identity.kind === "linear" ? `linear.${identity.user}` : "unknown.user",
      }),
      roles: () => ["requester"],
    };
    const requests: WorkItemRequest[] = [];
    const coordinator = {
      recordIntake: async () => ({ ok: true as const, value: undefined }),
      submitWorkItem: async (request: WorkItemRequest) => {
        requests.push(request);
        return { ok: true as const, value: { workItemId: "item", runId: "run", duplicate: false } };
      },
    };
    const root = mkdtempSync(join(tmpdir(), "sf-p2-f33-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const store = openPushAdmissionStore(join(root, "admissions"));

    // The creation arrives by webhook first; the prompt is seen by polling first.
    expect(
      await compiled.value.processDelivery(
        signed(created),
        start + 1_000,
        directory,
        coordinator,
        store,
      ),
    ).toMatchObject({ ok: true });
    api.advance(10_000);
    const polled = await pollLinearSessions(
      api.client,
      { ...installation, sourceId, since: start, through: api.options.now() },
      signal,
    );
    if (!polled.ok) throw Error(polled.error.message);
    expect(polled.value).toHaveLength(2);
    for (const event of polled.value)
      expect(
        await compiled.value.recordAndSubmit(event, directory, coordinator, store),
      ).toMatchObject({ ok: true });
    const promptedAt = Date.parse(prompted.createdAt);
    expect(
      await compiled.value.processDelivery(
        signed(prompted, promptedAt),
        promptedAt + 1_000,
        directory,
        coordinator,
        store,
      ),
    ).toMatchObject({ ok: true, value: { matches: [{ record: { outcome: "matched" } }] } });

    expect(
      requests.map(({ workflow, source }) => [workflow, source.type, source.externalId]),
    ).toEqual([
      ["dev.fix", LINEAR_SESSION_CREATED, graphqlSession.id],
      ["dev.followup", LINEAR_SESSION_PROMPTED, graphqlSession.id],
    ]);
    expect(requests[0]).toMatchObject({ body: created.promptContext });
  });

  it("keeps a session admission without a maximum age for twice the signed window and two days (#490)", async () => {
    const compiled = createPushIntake({
      sources: [{ id: sourceId, type: LINEAR_SESSION_CREATED, workflow: "dev.fix" }],
      sourceSecrets: [{ sourceId, secrets: [secret] }],
      adapters: { [sourceId]: createLinearSessionAdapter(installation) },
    });
    if (!compiled.ok) throw Error(compiled.error.join(", "));
    const directory: Pick<DirectoryView, "resolve" | "roles"> = {
      resolve: () => ({ kind: "user", id: "test.user" }),
      roles: () => ["requester"],
    };
    const coordinator = {
      recordIntake: async () => ({ ok: true as const, value: undefined }),
      submitWorkItem: async () => ({
        ok: true as const,
        value: { workItemId: "item", runId: "run", duplicate: false },
      }),
    };
    const root = mkdtempSync(join(tmpdir(), "sf-490-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const store = openPushAdmissionStore(join(root, "admissions"));
    const delivery = signed(created);
    const { deliveryId } = observation(delivery);
    expect(
      await compiled.value.processDelivery(delivery, start, directory, coordinator, store),
    ).toMatchObject({ ok: true });
    // Linear signs a 60 s window; the row is aged from its admission at `start`.
    const expires = start + 2 * 60_000 + 2 * 86_400_000;
    await compiled.value.processDelivery(delivery, expires, directory, coordinator, store);
    expect(store.get(deliveryId)?.completed).toBe(true);
    await compiled.value.processDelivery(delivery, expires + 1, directory, coordinator, store);
    expect(store.get(deliveryId)).toBeUndefined();
  });
});

describe("Linear app progress effects", () => {
  for (const delay of [0, 90_000]) {
    it(`finds a comment after a lost response and a ${delay} ms commit delay`, async () => {
      let saved: { id: unknown; issue: { id: string }; url: string } | undefined;
      let visibleAt = Infinity;
      const api = await fakeGraphql((operation, variables, response) => {
        if (operation === "ProgressSession")
          return { data: { ...appActor, agentSession: graphqlSession } };
        if (operation === "FindComment")
          return {
            data: {
              comments: page(saved && visibleAt <= api.options.now() ? [saved] : []),
            },
          };
        if (operation === "CreateComment") {
          const input = variables.input as Record<string, unknown>;
          saved = {
            id: input.id,
            issue: graphqlSession.issue,
            url: "https://linear.app/example/comment",
          };
          visibleAt = api.options.now() + delay;
          response.destroy();
          return;
        }
        throw Error("Unexpected operation");
      });
      const comment = createLinearEffectors(api.client, installation).find(
        (entry) => entry.name === "linear.comment",
      );
      if (!comment) throw Error("Missing comment effector");
      expect(comment.guarantee).toBe("lookup");
      expect(await comment.apply(effect(), signal)).toMatchObject({
        ok: false,
        error: { code: "linear_unavailable" },
        retryable: true,
      });
      api.advance(120_000);
      const restarted = createLinearEffectors(createLinearClient(api.options), installation).find(
        (entry) => entry.name === "linear.comment",
      );
      expect(await restarted?.apply(effect(), signal)).toMatchObject({
        ok: true,
        result: { commentId: saved?.id },
      });
      expect(api.operations.filter((name) => name === "CreateComment")).toHaveLength(1);
    });
  }

  it("honors Retry-After across attempts without sending a write after a failed lookup", async () => {
    let limited = true;
    const api = await fakeGraphql((operation, variables, response) => {
      if (operation === "FindComment" && limited) {
        limited = false;
        response.statusCode = 429;
        response.setHeader("Retry-After", "20");
        return rateError;
      }
      if (operation === "ProgressSession")
        return { data: { ...appActor, agentSession: graphqlSession } };
      if (operation === "FindComment") return { data: { comments: page([]) } };
      const input = variables.input as Record<string, unknown>;
      return {
        data: {
          commentCreate: {
            success: true,
            comment: { id: input.id, url: "https://linear.app/example/comment" },
          },
        },
      };
    });
    const comment = createLinearEffectors(api.client, installation)[0];
    expect(await comment?.apply(effect(), signal)).toMatchObject({
      ok: false,
      error: { code: "linear_rate_limited" },
    });
    api.advance(19_999);
    expect(await comment?.apply(effect(), signal)).toMatchObject({
      ok: false,
      error: { code: "linear_rate_limited" },
    });
    expect(api.operations).toEqual(["ProgressSession", "FindComment"]);
    api.advance(1);
    expect(await comment?.apply(effect(), signal)).toMatchObject({ ok: true });
    expect(api.operations.at(-1)).toBe("CreateComment");
  });

  it("reports a read refused before any write as the refusal, not outcome_unknown", async () => {
    const refuse = new Set<string>();
    const api = await fakeGraphql((operation, _variables, response) => {
      if (refuse.has(operation)) {
        response.statusCode = operation === "ProgressSession" ? 401 : 403;
        return {};
      }
      if (operation === "ProgressSession")
        return { data: { ...appActor, agentSession: graphqlSession } };
      throw Error("A refused read must prevent writes");
    });
    const tokenless = createLinearEffectors(
      createLinearClient({ ...api.options, token: async () => "" }),
      installation,
    );
    const refused = {
      ok: false,
      error: { code: "linear_refused" },
      retryable: false,
    };
    for (const effector of tokenless)
      expect(
        await effector.apply(
          effect(effector.name, { type: "thought", body: "Working on it." }),
          signal,
        ),
      ).toMatchObject(refused);
    expect(api.operations).toEqual([]);

    for (const operations of [["ProgressSession"], ["FindComment", "FindActivity"]]) {
      refuse.clear();
      for (const operation of operations) refuse.add(operation);
      for (const effector of createLinearEffectors(api.client, installation))
        expect(
          await effector.apply(
            effect(effector.name, { type: "thought", body: "Working on it." }),
            signal,
          ),
        ).toMatchObject(refused);
    }
    expect(api.operations).not.toContain("CreateComment");
    expect(api.operations).not.toContain("CreateActivity");
  });

  it("keeps a refused write unsettled, since Linear may refuse an ID it already created", async () => {
    const api = await fakeGraphql((operation, _variables, response) => {
      if (operation === "ProgressSession")
        return { data: { ...appActor, agentSession: graphqlSession } };
      if (operation === "FindComment") return { data: { comments: page([]) } };
      response.statusCode = 400;
      return { errors: [{ message: "Entity already exists" }] };
    });
    expect(
      await createLinearEffectors(api.client, installation)[0]?.apply(effect(), signal),
    ).toMatchObject({ ok: false, error: { code: "outcome_unknown" }, retryable: false });
    expect(api.operations).toEqual(["ProgressSession", "FindComment", "CreateComment"]);
  });

  it("keeps a partial GraphQL lookup retryable when it cannot prove absence", async () => {
    const api = await fakeGraphql((operation) => {
      if (operation === "ProgressSession")
        return { data: { ...appActor, agentSession: graphqlSession } };
      if (operation === "FindComment")
        return { data: { comments: page([]) }, errors: [{ message: "Lookup failed" }] };
      throw Error("Lookup failure must prevent writes");
    });
    const comment = createLinearEffectors(api.client, installation)[0];
    expect(await comment?.apply(effect(), signal)).toMatchObject({
      ok: false,
      error: { code: "linear_bad_response" },
      retryable: true,
    });
    expect(api.operations).toEqual(["ProgressSession", "FindComment"]);
  });

  it("emits one thought activity and returns the same result on replay", async () => {
    let activity: { id: unknown; agentSession: { id: string } } | undefined;
    const api = await fakeGraphql((operation, variables) => {
      if (operation === "ProgressSession")
        return { data: { ...appActor, agentSession: graphqlSession } };
      if (operation === "FindActivity")
        return { data: { agentActivities: page(activity ? [activity] : []) } };
      if (operation !== "CreateActivity") throw Error("Unexpected operation");
      const input = variables.input as Record<string, unknown>;
      expect(input).toMatchObject({
        agentSessionId: graphqlSession.id,
        content: { type: "thought", body: "Factory accepted the request." },
      });
      activity = { id: input.id, agentSession: { id: graphqlSession.id } };
      return { data: { agentActivityCreate: { success: true, agentActivity: activity } } };
    });
    const effector = createLinearEffectors(api.client, installation)[1];
    const request = effect("linear.agent_activity", {
      type: "thought",
      body: "Factory accepted the request.",
    });
    const first = await effector?.apply(request, signal);
    expect(first).toMatchObject({ ok: true, result: { activityId: activity?.id } });
    expect(await effector?.apply(request, signal)).toEqual(first);
    expect(api.operations.filter((name) => name === "CreateActivity")).toHaveLength(1);
  });
});

for (const skewMs of [-600_000, 600_000]) {
  it(`polls in Linear server time with a local clock offset of ${skewMs}ms`, async () => {
    const api = await fakeGraphql((operation, variables) => {
      const sessions = operation === "PollSessions";
      if (!sessions) {
        expect(Date.parse(String(variables.since))).toBe(start - 60_000);
        expect(Date.parse(String(variables.through))).toBeGreaterThan(start);
      }
      return {
        data: {
          ...appActor,
          ...(sessions ? { agentSessions: page([graphqlSession]) } : { agentActivities: page([]) }),
        },
      };
    });
    expect(
      await pollLinearSinceCursor(
        api.client,
        {
          ...installation,
          sourceId,
          now: start + skewMs,
          serverCursor: start,
          overlapMs: 60_000,
          initialLookbackMs: 60_000,
        },
        signal,
      ),
    ).toMatchObject({
      ok: true,
      value: { serverCursor: start, observations: [{ externalId: graphqlSession.id }] },
    });
  });

  it(`diagnoses authenticated webhook skew of ${skewMs}ms and keeps the replay window`, () => {
    const diagnostics: unknown[] = [];
    const adapter = createLinearSessionAdapter({
      ...installation,
      onClockSkew: (diagnostic) => diagnostics.push(diagnostic),
    });
    const delivery = signed(created, start + skewMs);
    expect(
      adapter.verify(delivery, { sourceId, secrets: ["test-token-invalid"] }, start + skewMs).ok,
    ).toBe(false);
    expect(diagnostics).toEqual([]);
    expect(adapter.verify(delivery, { sourceId, secrets: [secret] }, start + skewMs)).toMatchObject(
      {
        ok: false,
        code: "stale",
        message: expect.stringContaining("clock skew"),
      },
    );
    expect(diagnostics).toEqual([
      { code: "linear_clock_skew", sourceId, skewMs: -skewMs, toleranceMs: 60_000 },
    ]);
  });
}
