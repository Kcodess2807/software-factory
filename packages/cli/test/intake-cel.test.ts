/** Runtime `intakeCel` with `when` conditions and `dedupe_key` templates. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { staticToken } from "@agentrail/github";
import { createPushIntake, createWorkIntake, type WorkIntakeOptions } from "@agentrail/intake";
import type { DirectoryView, WorkItemRequest } from "@agentrail/workflow";
import { afterEach, describe, expect, it } from "vitest";
import { intakeCel } from "../src/intake-cel.ts";

const REPO = "acme/app";
const BASE_SHA = "b".repeat(40);
const HEAD_SHA_1 = "a".repeat(40);
const HEAD_SHA_2 = "c".repeat(40);

function prPayload(headSha: string) {
  return {
    number: 1,
    title: "Add a thing",
    body: "Details",
    html_url: `https://github.example/${REPO}/pull/1`,
    draft: false,
    created_at: "2026-11-25T12:00:30.000Z",
    labels: [{ name: "review" }],
    user: { login: "dev", id: 42, type: "User" },
    base: { ref: "main", sha: BASE_SHA },
    head: { ref: "feature", sha: headSha, repo: { full_name: REPO } },
  };
}

describe("intakeCel", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { force: true, recursive: true });
  });

  it("enforces bool for when expressions and allows non-bool values for templates", () => {
    const bindings = {
      work: { repo: REPO },
      pull_request: { is_fork: false, number: 1, head_sha: HEAD_SHA_1 },
    };
    expect(intakeCel("!pull_request.is_fork && work.repo == 'acme/app'", bindings)).toEqual({
      ok: true,
      value: true,
    });
    expect(intakeCel("work.repo", bindings)).toEqual({
      ok: false,
      error: expect.stringMatching(/expected bool/),
    });
    expect(intakeCel("work.repo", bindings, "any")).toEqual({
      ok: true,
      value: REPO,
    });
    expect(intakeCel("pull_request.number", bindings, "any")).toEqual({
      ok: true,
      value: 1,
    });
  });

  it("evaluates PR intake when and dedupe_key templates end to end through createWorkIntake", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-intake-cel-"));
    dirs.push(dir);
    let headSha = HEAD_SHA_1;
    const errors: string[] = [];
    const submitted: WorkItemRequest[] = [];
    const coordinator: WorkIntakeOptions["coordinator"] = {
      recordIntake: async () => ({ ok: true, value: undefined }),
      submitWorkItem: async (request) => {
        submitted.push(request);
        return {
          ok: true,
          value: {
            workItemId: `w_${submitted.length}`,
            runId: `r_${submitted.length}`,
            duplicate: false,
          },
        };
      },
    };
    const fetch = async (url: URL, _init: RequestInit) => {
      const pathname = url.pathname;
      if (pathname === `/repos/${REPO}/collaborators/dev/permission`) {
        return new Response(JSON.stringify({ permission: "write", user: { id: 42 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (pathname === `/repos/${REPO}/pulls/1`) {
        return new Response(JSON.stringify(prPayload(headSha)), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (pathname === `/repos/${REPO}/pulls`) {
        return new Response(JSON.stringify([prPayload(headSha)]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const runOnce = async () => {
      const poller = createWorkIntake({
        baseUrl: "https://api.github.example",
        host: "github.example",
        tokenProvider: staticToken("test-token"),
        fetch,
        cursorPath: join(dir, "work.json"),
        now: () => Date.UTC(2026, 10, 25, 12, 0, 0),
        onError: (message) => errors.push(message),
        coordinator,
        cel: intakeCel,
        sources: [
          {
            id: "pr_opened",
            type: "github.pull_request_opened",
            filter: { repos: [REPO] },
            workflow: "dev.review",
            when: "!pull_request.is_fork && pull_request.base_ref == 'main'",
            admission: {
              dedupe_key: "{{ work.repo }}#{{ pull_request.number }}@{{ pull_request.head_sha }}",
            },
          },
          {
            id: "pr_synced",
            type: "github.pull_request_synchronized",
            filter: { repos: [REPO] },
            workflow: "dev.review",
            when: "!pull_request.is_fork && pull_request.head_sha != ''",
            admission: {
              dedupe_key: "{{ work.repo }}#{{ pull_request.number }}@{{ pull_request.head_sha }}",
            },
          },
        ],
      });
      await poller.poll();
      await poller.close();
    };

    await runOnce();
    headSha = HEAD_SHA_2;
    await runOnce();

    expect(errors).toEqual([]);
    expect(submitted.map((item) => item.dedupeKey)).toEqual([
      `${REPO}#1@${HEAD_SHA_1}`,
      `${REPO}#1@${HEAD_SHA_2}`,
    ]);
  });

  it("evaluates push intake when and dedupe_key templates through createPushIntake", () => {
    const built = createPushIntake({
      sources: [
        {
          id: "checkout_pd",
          type: "pagerduty.incident_triggered",
          filter: { service: "PTEST02", repo: REPO },
          workflow: "dev.incident",
          when: "event.service == 'PTEST02'",
          admission: {
            dedupe_key: "incident:{{ event.service }}:{{ event.externalId }}",
          },
        },
      ],
      sourceSecrets: [{ sourceId: "checkout_pd", secrets: ["test-token-checkout_pd"] }],
      cel: intakeCel,
    });
    if (!built.ok) throw Error(built.error.join(", "));
    const directory: Pick<DirectoryView, "resolve" | "roles"> = {
      resolve: () => ({ kind: "user", id: "unbound" }),
      roles: () => [],
    };
    const matched = built.value.match(
      {
        source: { id: "checkout_pd", provider: "pagerduty", auth: "signature" },
        deliveryId: "checkout_pd:inc_42",
        type: "pagerduty.incident_triggered",
        externalId: "inc_42",
        title: "Checkout latency spike",
        fields: { service: "PTEST02" },
      },
      directory,
    );
    expect(matched).toMatchObject({
      request: {
        dedupeKey: "checkout_pd:_template:incident:PTEST02:inc_42",
      },
    });
  });
});
