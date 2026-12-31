import { API_ROUTES } from "@agentrail/contracts";
import { createApp, demoData, memorySource, toEvents } from "@agentrail/server";
import { describe, expect, it } from "vitest";
import { parseArgs, USAGE } from "../src/args.ts";
import { run } from "../src/main.ts";
import { runCommand } from "../src/run.ts";

const origin = "http://127.0.0.1:7347";
const created = { ok: true, workItemId: "w_demoagent", runId: "r_demoagent", duplicate: false };
const runPath = API_ROUTES.run.replace(":id", created.runId);

function invoke(
  argv: string[],
  fetch: (request: Request) => Promise<Response>,
  options: { env?: Record<string, string>; signal?: AbortSignal } = {},
) {
  const parsed = parseArgs(["run", ...argv]);
  if (parsed.command !== "run") throw new Error(JSON.stringify(parsed));
  const stdout: string[] = [];
  const stderr: string[] = [];
  const requests: Request[] = [];
  const completion = runCommand(parsed.args, {
    env: options.env ?? {},
    ...(options.signal && { signal: options.signal }),
    fetch: async (url, init) => {
      const request = new Request(url, init);
      requests.push(request);
      return fetch(request);
    },
    sleep: async () => {},
    out: (text) => stdout.push(text),
    err: (text) => stderr.push(text),
  });
  return { stdout, stderr, requests, completion };
}

function responses(...queue: Response[]) {
  return async () => {
    const response = queue.shift();
    if (!response) throw new Error("unexpected extra request");
    return response;
  };
}

const submit = (overrides: Partial<typeof created> = {}) =>
  Response.json({ ...created, ...overrides }, { status: 202 });

const detail = (status: string, events: unknown[] = []) =>
  Response.json({ run: { id: created.runId, status }, evidence: [], events });

describe("factory run arguments", () => {
  it("accepts positional and named titles, repeatable labels, and short follow", () => {
    expect(parseArgs(["run", "Fix delivery attempts"])).toMatchObject({
      command: "run",
      args: { title: "Fix delivery attempts", labels: [], follow: false, json: false },
    });
    expect(
      parseArgs([
        "run",
        "--title=Fix delivery attempts",
        "--body",
        "Show the attempt count",
        "--workflow",
        "dev.issue-to-pr",
        "--label=fix",
        "--label",
        "cli",
        "--url",
        origin,
        "--token",
        "test-token-run",
        "--dedupe-key",
        "delivery-attempts",
        "-f",
        "--json",
      ]),
    ).toEqual({
      command: "run",
      args: {
        title: "Fix delivery attempts",
        body: "Show the attempt count",
        workflow: "dev.issue-to-pr",
        labels: ["fix", "cli"],
        url: origin,
        token: "test-token-run",
        dedupeKey: "delivery-attempts",
        follow: true,
        json: true,
      },
    });
    expect(parseArgs(["run", "--", "--help"])).toMatchObject({
      command: "run",
      args: { title: "--help" },
    });
  });

  it("shows command help without a title and lists the command in global help", () => {
    for (const flag of ["-h", "--help"]) {
      const result = run(["run", flag], { cwd: "." });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("factory run");
      expect(result.stdout).toContain("FACTORY_TOKEN");
    }
    expect(USAGE).toContain("factory run");
  });

  it("rejects missing and conflicting titles and invalid options", () => {
    for (const argv of [
      [],
      ["--title", " "],
      ["First", "Second"],
      ["First", "--title", "Second"],
      ["First", "--body"],
      ["First", "--label="],
      ["First", "--dedupe-key="],
      ["First", "--unknown"],
    ]) {
      expect(parseArgs(["run", ...argv]).command).toBe("error");
    }
  });
});

describe("factory run submission", () => {
  it("uses the default URL and leaves the optional fields to the coordinator", async () => {
    const result = invoke(["Fix delivery attempts", "--json"], responses(submit()));
    expect(await result.completion).toBe(0);
    expect(result.stderr).toEqual([]);
    expect(result.stdout.map((line) => JSON.parse(line))).toEqual([created]);
    expect(result.requests).toHaveLength(1);
    const [request] = result.requests;
    if (!request) throw new Error("expected submission request");
    expect(request.url).toBe(`${origin}${API_ROUTES.workItems}`);
    expect(request.method).toBe("POST");
    expect(request.headers.get("origin")).toBe(origin);
    expect(request.headers.get("authorization")).toBeNull();
    expect(request.headers.get("idempotency-key")).toBeNull();
    expect(await request.json()).toEqual({ title: "Fix delivery attempts" });
  });

  it("uses environment settings, with flags taking precedence, and prints duplicate IDs", async () => {
    const env = { FACTORY_URL: "https://env.example", FACTORY_TOKEN: "test-token-env" };
    const fromEnv = invoke(["Fix delivery attempts"], responses(submit()), { env });
    expect(await fromEnv.completion).toBe(0);
    expect(fromEnv.requests[0]?.url).toBe(`${env.FACTORY_URL}${API_ROUTES.workItems}`);
    expect(fromEnv.requests[0]?.headers.get("authorization")).toBe("Bearer test-token-env");
    const result = invoke(
      [
        "--title",
        "Fix delivery attempts",
        "--url",
        "https://cli.example/factory/",
        "--token",
        "test-token-flag",
        "--body=",
        "--label=fix",
        "--label=cli",
        "--workflow=dev.issue-to-pr",
        "--dedupe-key=delivery-attempts",
      ],
      responses(submit({ duplicate: true })),
      { env },
    );
    expect(await result.completion).toBe(0);
    expect(result.stdout.join("")).toMatch(/already submitted.*w_demoagent.*r_demoagent/i);
    const [request] = result.requests;
    if (!request) throw new Error("expected submission request");
    expect(request.url).toBe(`https://cli.example/factory${API_ROUTES.workItems}`);
    expect(request.headers.get("origin")).toBe("https://cli.example");
    expect(request.headers.get("authorization")).toBe("Bearer test-token-flag");
    expect(request.headers.get("idempotency-key")).toBe("delivery-attempts");
    expect(await request.json()).toEqual({
      title: "Fix delivery attempts",
      body: "",
      labels: ["fix", "cli"],
      workflow: "dev.issue-to-pr",
    });
  });

  it("reports coordinator errors, network failures, and bad responses without retrying the POST", async () => {
    const fail = async () => {
      throw new TypeError("fetch failed");
    };
    for (const [fetch, message] of [
      [
        responses(Response.json({ error: "no such workflow" }, { status: 400 })),
        /400.*no such workflow/,
      ],
      [responses(new Response("Unavailable", { status: 503 })), /503/],
      [responses(Response.json({ ok: true }, { status: 202 })), /unexpected work item response/i],
      [fail, /fetch failed/],
    ] as const) {
      const result = invoke(["Fix delivery attempts", "--follow", "--json"], fetch);
      expect(await result.completion).toBe(1);
      expect(result.stderr.join("")).toMatch(message);
      expect(result.stdout).toEqual([]);
      expect(result.requests).toHaveLength(1);
    }
  });

  it("reports an invalid URL before making a request", async () => {
    const result = invoke(["Fix delivery attempts", "--url=ftp://example.test"], responses());
    expect(await result.completion).toBe(2);
    expect(result.stderr.join("")).toMatch(/coordinator URL/);
    expect(result.requests).toEqual([]);
  });
});

describe("factory run --follow", () => {
  it("prints the full stage error code and message in text and JSON", async () => {
    const error = { code: "command_failed", message: `${"x".repeat(800)} final diagnostic` };
    const event = {
      id: "e1",
      type: "stage.completed",
      payload: { stage: { id: "implement", attempt: 1 }, outcome: "failed", error },
    };
    for (const flags of [[], ["--json"]]) {
      const run = invoke(
        ["-f", "Fix delivery attempts", ...flags],
        responses(submit(), detail("failed", [event])),
      );
      expect(await run.completion).toBe(1);
      if (flags.length) expect(JSON.parse(run.stdout[1] ?? "")).toMatchObject({ error });
      else expect(run.stdout.join("")).toContain(`(${error.code}): ${error.message}`);
    }
  });

  it("prints each stage event once, including stages completed between polls, and stops at approval", async () => {
    const triage = { id: "triage", attempt: 1 };
    const started = { id: "e1", type: "stage.started", payload: { stage: triage } };
    const completed = {
      id: "e2",
      type: "stage.completed",
      payload: { stage: triage, outcome: "succeeded" },
    };
    const skipped = {
      id: "e3",
      type: "stage.skipped",
      payload: { stage: { id: "plan", attempt: 1 } },
    };
    const result = invoke(
      ["-f", "Fix delivery attempts"],
      responses(
        submit(),
        detail("running", [started]),
        detail("running", [started]),
        detail("awaiting_approval", [started, completed, skipped]),
      ),
      { env: { FACTORY_TOKEN: "test-token-follow" } },
    );
    expect(await result.completion).toBe(0);
    expect(result.stdout.slice(1)).toEqual([
      "Stage triage#1 started\n",
      "Run status: running\n",
      "Stage triage#1 succeeded\n",
      "Stage plan#1 skipped\n",
      "Run status: awaiting_approval\n",
      `${origin}/runs/${created.runId}?tab=decision\n`,
    ]);
    expect(result.requests.slice(1).map((request) => [request.method, request.url])).toEqual(
      Array.from({ length: 3 }, () => ["GET", `${origin}${runPath}`]),
    );
    expect(result.requests[3]?.headers.get("authorization")).toBe("Bearer test-token-follow");
  });

  it("emits JSON Lines for submission and approval", async () => {
    const stage = { id: "review", attempt: 2, iteration: 1, branch: "b1" };
    const result = invoke(
      ["-f", "--json", "Fix delivery attempts"],
      responses(
        submit(),
        detail("awaiting_approval", [{ id: "e1", type: "stage.started", payload: { stage } }]),
      ),
    );
    expect(await result.completion).toBe(0);
    expect(result.stdout.map((line) => JSON.parse(line))).toEqual([
      { type: "submitted", ...created },
      { type: "stage", runId: created.runId, stage, status: "started" },
      {
        type: "status",
        runId: created.runId,
        status: "awaiting_approval",
        approvalUrl: `${origin}/runs/${created.runId}?tab=decision`,
      },
    ]);
  });

  it("stops on every terminal coordinator status and returns the outcome as an exit code", async () => {
    for (const [status, code] of [
      ["succeeded", 0],
      ["no_op", 0],
      ["failed", 1],
      ["canceled", 1],
      ["rejected", 1],
      ["expired", 1],
      ["rolled_back", 1],
    ] as const) {
      const result = invoke(["-f", "Fix delivery attempts"], responses(submit(), detail(status)));
      expect(await result.completion).toBe(code);
      expect(result.requests).toHaveLength(2);
      expect(result.stdout.join("")).toContain(`Run status: ${status}`);
      expect(result.stderr).toEqual([]);
    }
  });

  it("retains the submitted IDs if following fails", async () => {
    const result = invoke(
      ["-f", "Fix delivery attempts"],
      responses(submit(), Response.json({ error: "unknown run" }, { status: 404 })),
    );
    expect(await result.completion).toBe(1);
    expect(result.stdout.join("")).toContain(created.runId);
    expect(result.stderr.join("")).toMatch(/404.*unknown run/);
  });

  it("interrupts following without sending a cancellation request", async () => {
    const controller = new AbortController();
    const result = invoke(
      ["-f", "Fix delivery attempts"],
      async (request) => {
        if (request.method === "POST") return submit();
        controller.abort();
        request.signal.throwIfAborted();
        return detail("running");
      },
      { signal: controller.signal },
    );
    expect(await result.completion).toBe(130);
    expect(result.requests.map(({ method }) => method)).toEqual(["POST", "GET"]);
    expect(result.stdout.join("")).toContain(created.runId);
  });
});

it("submits and follows through the coordinator HTTP handler with explicit and default deduplication", async () => {
  const owner = { kind: "user", id: "owner" } as const;
  const now = Date.parse("2026-11-24T12:00:00.000Z");
  const events = toEvents(demoData(now, owner).seed);
  const approval = events.findIndex(
    (event) =>
      event.type === "run.status_changed" &&
      event.payload.runId === created.runId &&
      event.payload.to === "awaiting_approval",
  );
  if (approval < 0) throw new Error("expected an approval in the demo run");
  const source = memorySource(events.slice(0, approval + 1), { owner, now: () => now });
  const keys = new Set<string>();
  const app = createApp({
    source,
    version: "0.0.0-test",
    me: owner,
    port: () => 7347,
    coordinator: {
      async submitWorkItem(request) {
        const duplicate = keys.has(request.dedupeKey);
        keys.add(request.dedupeKey);
        return { ok: true, value: { ...created, duplicate } };
      },
      async estimate() {
        throw new Error("unexpected estimate");
      },
      async act() {
        throw new Error("unexpected action");
      },
    },
  });
  let statusRequests = 0;
  const fetch = async (request: Request) => {
    if (request.method === "GET" && ++statusRequests > 1) {
      throw new Error("expected follow to stop at the first status response");
    }
    const headers = new Headers(request.headers);
    headers.set("host", new URL(request.url).host);
    return app.fetch(new Request(request, { headers }));
  };
  for (const [title, flags, duplicate] of [
    ["Fix delivery attempts", [], false],
    ["FIX DELIVERY ATTEMPTS", [], true],
    ["Fix delivery attempts", ["--dedupe-key=delivery-attempts"], false],
    ["Fix delivery counts", ["--dedupe-key=delivery-attempts"], true],
  ] as const) {
    const result = invoke([title, "--json", ...flags], fetch);
    expect(await result.completion).toBe(0);
    expect(JSON.parse(result.stdout.join(""))).toEqual({ ...created, duplicate });
  }
  const follow = invoke(["Fix delivery attempts", "--follow"], fetch);
  expect(await follow.completion).toBe(0);
  expect(follow.stdout.join("")).toContain(`\n${origin}/runs/${created.runId}?tab=decision\n`);
  expect(keys.size).toBe(2);
});
