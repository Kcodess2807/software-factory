/**
 * The V5 pages' own logic: which page belongs where, what is read from the server and sent back,
 * and what is worked out from a run, its pull request and the configuration.
 */
import { readFileSync } from "node:fs";
import type {
  DaemonPtySessionView,
  GateRow,
  RunActionRequest,
  RunDetailResponse,
  RunSummary,
} from "@agentrail/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { DESTINATIONS } from "../src/components/factory/FactoryShell.tsx";
import type { FactoryClient } from "../src/data/client.ts";
import { FULL_CAPABILITIES } from "../src/data/client.ts";
import type * as Shared from "../src/data/config-rehearse.ts";
import { createDemoBackend } from "../src/data/demo/backend.ts";
import { OWNER } from "../src/data/demo/scenarios.ts";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import { createHttpClient } from "../src/data/http-client.ts";
import { CoordinatorDagView, trustBadges } from "../src/fleet/CoordinatorDagView.tsx";
import { router } from "../src/router.tsx";
import { choicesOf, createTask, sectionsOf } from "../src/screens/factory/FactoryLayout.tsx";
import { approvalFor } from "../src/screens/factory/NeedsScreen.tsx";
import { presetFiles, templateFile } from "../src/screens/factory/presets.ts";
import { collisionsOf, pullOf, pullRuns, queueOf } from "../src/screens/factory/pulls.ts";
import { readsOf, sendAction } from "../src/screens/factory/reads.ts";
import {
  changeOf,
  hunksOf,
  hunksOfFiles,
  lanesOf,
  missingScannerIn,
  placeOf,
  reviewedOf,
  shownChange,
  shownText,
  stepsOf,
} from "../src/screens/factory/run.ts";
import { readFactoryFile, reposOf, scopesOf, surfaceOf } from "../src/screens/factory/scopes.ts";
import { askGit } from "../src/workspace/desktop.ts";
import { demoHost } from "../src/workspace/host.ts";
import { launchMode, sessionTrust } from "../src/workspace/model.ts";
import { FakeEventSource } from "./fake-server.ts";
import { manualScheduler, NOW } from "./helpers.ts";

const backend = createDemoBackend({ now: () => NOW });
const detailOf = (id: string) => backend.detail(id, OWNER) as RunDetailResponse;

describe("routes", () => {
  it("serves the six destinations, their aliases and every older page", () => {
    const paths = Object.keys(router.routesByPath);
    for (const path of [
      "/",
      "/threads",
      "/runs/$runId",
      "/workspace",
      "/inbox",
      "/prs",
      "/pulls",
      "/fleet",
      "/schedules",
      "/guardrails",
      "/benchmarks",
      "/insights",
      "/policy",
      "/setup",
      "/config",
      "/settings",
      "/connections",
      "/team",
      "/runs",
      "/runs/$runId/plan",
      "/work-items",
      "/work-items/new",
      "/workflows",
      "/review",
      "/runners",
      "/nodes",
      "/notifications",
      "/context",
      "/budgets",
      "/operator",
      "/org/audit",
    ])
      expect(paths).toContain(path);
    for (const d of DESTINATIONS) {
      expect(paths).toContain(d.href);
      expect(surfaceOf(d.href, true)).toBe(d.id);
    }
  });

  it("uses one router and the theme there already is", () => {
    const layout = readFileSync(
      new URL("../src/screens/factory/FactoryLayout.tsx", import.meta.url),
      "utf8",
    );
    expect(layout).toContain("usePrefs");
    expect(layout).not.toMatch(/createRouter|localStorage|dataset\.theme/);
  });

  it("knows which destination a page belongs to", () => {
    const at: Record<string, string> = {
      "/": "threads",
      "/threads": "threads",
      "/runs/r_1": "threads",
      "/workspace": "threads",
      "/inbox": "needs",
      "/prs": "pulls",
      "/fleet": "fleet",
      "/runs": "fleet",
      "/schedules": "fleet",
      "/benchmarks": "guardrails",
      "/insights": "guardrails",
      "/policy": "guardrails",
      "/setup": "setup",
      "/config": "setup",
      "/connections": "setup",
    };
    for (const [path, surface] of Object.entries(at)) expect(surfaceOf(path, true)).toBe(surface);
    // The shell replaces an empty Threads page, and the workspace has to open before the first run
    expect(surfaceOf("/workspace", false)).toBe("fleet");
  });

  it("links only to pages this viewer and server have", () => {
    const solo = { mode: "solo" as const, id: "me", roles: [] };
    const labels = (surface: "fleet" | "setup", caps = FULL_CAPABILITIES) =>
      sectionsOf(surface, caps, solo, false).map((s) => s.label);
    expect(labels("setup")).not.toContain("Team");
    expect(labels("fleet", { ...FULL_CAPABILITIES, agents: false })).not.toContain("Workspace");
  });
});

describe("reading the server", () => {
  const client = (fetch: (url: string, init?: RequestInit) => Promise<Response>) =>
    createHttpClient({ fetch, EventSource: FakeEventSource, me: { kind: "user", id: "me" } });
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  it("takes runs as they were sent and names this tab's workspace", async () => {
    const seen: { url: string; headers: Headers }[] = [];
    const fetch = async (url: string, init?: RequestInit) => {
      seen.push({ url, headers: new Headers(init?.headers) });
      return json(200, backend.runs());
    };
    const runs = await readsOf(client(fetch), fetch, "ws_1").runs();
    expect(runs).toEqual(JSON.parse(JSON.stringify(backend.runs())));
    expect(seen[0]?.url).toBe("/api/v0/runs");
    expect(seen[0]?.headers.get("x-factory-workspace")).toBe("ws_1");
  });

  it("has no run for a 404, and lets the client see a lost session", async () => {
    let status = 404;
    const urls: string[] = [];
    const fetch = async (url: string) => {
      urls.push(url);
      return json(status, { ok: false, error: "no session", code: "unauthenticated" });
    };
    const http = client(fetch);
    const reads = readsOf(http, fetch);
    expect(await reads.run("r_x")).toBeNull();
    status = 401;
    await expect(reads.runs()).rejects.toThrow("no session");
    await new Promise((r) => setTimeout(r, 0));
    expect(http.refusal()?.code).toBe("unauthenticated");
  });

  it("refuses an answer about another run or of another shape", async () => {
    const other = async () => json(200, detailOf("r_a05"));
    await expect(readsOf(client(other), other).run("r_a02")).rejects.toThrow("another run");
    const odd = async () => json(200, { runs: [] });
    await expect(readsOf(client(odd), odd).runs()).rejects.toThrow("unexpected");
  });

  it("gives the demo's runs the same facts the server would", async () => {
    const demo = createFixtureClient({ now: NOW, scheduler: manualScheduler() });
    const reads = readsOf(demo, () => Promise.reject(new Error("no network in the demo")));
    const run = await reads.run("r_a05");
    const real = detailOf("r_a05");
    expect(run?.run.artifact?.hash).toBe(real.run.artifact?.hash);
    expect(run?.run.artifact?.git?.pullRequest?.number).toBe(
      real.run.artifact?.git?.pullRequest?.number,
    );
    expect(run?.run.gates).toMatchObject({ pending: 0, failed: 0 });
    expect(run?.approvals?.map((a) => a.approvalId)).toEqual(
      real.approvals?.map((a) => a.approvalId),
    );
    const rows = await reads.inbox();
    expect(rows.length).toBeGreaterThan(5);
    expect(rows.every((r) => "kind" in r && r.actions.length > 0)).toBe(true);
  });
});

describe("sending", () => {
  const recorder = () => {
    const sent: unknown[] = [];
    const client = {
      capabilities: FULL_CAPABILITIES,
      decide: async (input: unknown) => {
        sent.push(input);
        return { ok: true as const, value: undefined };
      },
      act: async (_: string, action: unknown) => {
        sent.push(action);
        return { ok: true as const, value: undefined };
      },
    };
    return { sent, client: client as unknown as FactoryClient };
  };
  const bindsTo = [{ name: "change", hash: `sha256:${"a".repeat(64)}` }];

  it("sends a decision with its approval and every binding", async () => {
    const { sent, client } = recorder();
    await sendAction(client, "r_1", {
      kind: "decide",
      approvalId: "ap",
      decision: "approve",
      bindsTo,
    });
    expect(sent).toEqual([
      {
        runId: "r_1",
        decision: "approve",
        approvalId: "ap",
        bindsTo,
        artifactHash: bindsTo[0]?.hash,
        channel: "web",
      },
    ]);
  });

  it("carries a guide's words, timing and comments, and never drops an attachment silently", async () => {
    const { sent, client } = recorder();
    const guide: RunActionRequest = { kind: "guide", message: "Go on", live: "next_turn" };
    await sendAction(client, "r_1", guide);
    expect(sent).toEqual([{ kind: "guide", text: "Go on", live: "next_turn" }]);
    const refused = await sendAction(client, "r_1", {
      ...guide,
      attachments: [{ mediaType: "image/png", dataBase64: "" }],
    });
    expect(refused).toMatchObject({ ok: false, code: "not_applicable" });
    expect(sent).toHaveLength(1);
  });

  it("starts a task only the way that was shown", async () => {
    const made: unknown[] = [];
    const client = {
      createWorkItem: async (request: unknown) => {
        made.push(request);
        return { ok: true as const, value: { workItemId: "w", runId: "r", duplicate: false } };
      },
    };
    const offered = choicesOf(["acme/web", "local-only"], "local-isolated", null);
    const [choice, local] = offered;
    if (!choice || !local) throw new Error("no choice");
    const launch = {
      item: { title: "T", repo: "acme/web" },
      scope: { repo: "acme/web", worktree: null, runId: null },
      choice,
      sources: [],
    };
    expect(await createTask(client, launch, offered)).toMatchObject({ ok: true, runId: "r" });
    // The API takes owner/name only. The factory's one repository is what it means without it.
    await createTask(client, { ...launch, item: { title: "T", repo: "local-only" } }, offered);
    expect(made).toEqual([{ title: "T", repo: "acme/web" }, { title: "T" }]);
    const worktree = { path: "/w" } as NonNullable<typeof launch.scope.worktree>;
    for (const other of [
      { ...launch, choice: { ...choice, mode: "direct-local" as const } },
      { ...launch, scope: { ...launch.scope, worktree } },
    ])
      expect(await createTask(client, other, offered)).toMatchObject({
        ok: false,
        code: "not_applicable",
      });
    expect(made).toHaveLength(2);
  });
});

describe("repositories", () => {
  it("reads repositories and where work runs from factory.yaml", () => {
    const file = (pool: string) =>
      readFactoryFile(
        `metadata: { name: shop }\nspec:\n  intake: { sources: [{ filter: { repos: [acme/web, "../x"] } }] }\n  routing: [{ default: main }]\n  pools: { main: { providers: [${pool}] } }\n`,
      );
    expect(file("{ type: docker, isolation: container }")).toEqual({
      name: "shop",
      repos: ["acme/web"],
      mode: "local-isolated",
    });
    expect(file("{ type: local, isolation: direct }").mode).toBe("direct-local");
    expect(file("{ type: e2b, isolation: microvm }").mode).toBe("cloud-microvm");
    expect(readFactoryFile("a: [")).toEqual({ name: null, repos: [], mode: null });
  });

  it("never places a worktree by its path", () => {
    const run = { id: "r_1", artifact: { git: { repo: "acme/b" } } } as RunSummary;
    const tree = (path: string, activeRunId?: string) =>
      ({ path, ...(activeRunId ? { activeRunId } : {}) }) as Parameters<typeof scopesOf>[1][number];
    const repos = reposOf([run], ["acme/a"]);
    expect(repos).toEqual(["acme/b", "acme/a"]);
    const scopes = scopesOf(repos, [tree("/src/acme/a"), tree("/x", "r_1")], [run]);
    expect(scopes.flatMap((s) => (s.worktree ? [[s.repo, s.worktree.path]] : []))).toEqual([
      ["acme/b", "/x"],
    ]);
  });
});

describe("one run", () => {
  it("binds the change to its commits and freezes what was reviewed", () => {
    const detail = detailOf("r_a05");
    const change = changeOf(detail);
    expect(change?.revision).toMatchObject({
      runId: "r_a05",
      hash: detail.run.artifact?.hash,
      headSha: change?.artifact.git?.headSha,
    });
    const approval = detail.approvals?.at(-1);
    if (!approval) throw new Error("no approval");
    const reviewed = reviewedOf(detail, approval);
    expect(reviewed.bindsTo).toEqual(approval.bindsTo);
    expect(reviewed.bindsTo).not.toBe(approval.bindsTo);
  });

  it("counts a change as read only while its lines are on screen", () => {
    const change = changeOf(detailOf("r_a05"));
    const hunks = hunksOfFiles([
      { path: "a.ts", added: 1, removed: 0, diff: "@@ -1 +1,2 @@\n x\n+y\n" },
    ]);
    const shown = { data: hunks, error: null };
    expect(shownChange(true, change, shown)).toBe(change?.revision.hash);
    expect(shownChange(true, change, shown, "a.ts")).toBe(change?.revision.hash);
    expect(shownChange(true, change, shown, "old.ts")).toBeNull();
    // Closed, still loading, failed, failed on a refresh, and a server that sends no lines
    expect(shownChange(false, change, shown)).toBeNull();
    expect(shownChange(true, change, { data: undefined, error: null })).toBeNull();
    expect(shownChange(true, change, { data: undefined, error: "HTTP 500" })).toBeNull();
    expect(shownChange(true, change, { data: hunks, error: "HTTP 500" })).toBeNull();
    expect(shownChange(true, change, { data: [], error: null })).toBeNull();
  });

  it("counts a stored text as read only once that text itself has loaded", () => {
    const ready = (hash: string, text = "# Plan") => ({
      status: "ready" as const,
      blob: { hash, mediaType: "text/markdown", text },
    });
    expect(shownText(true, "h2", ready("h2"))).toBe("h2");
    expect(shownText(true, "h2", { status: "loading" })).toBeNull();
    expect(shownText(true, "h2", { status: "failed", error: "gone" })).toBeNull();
    // The new version's hash is there a moment before its text
    expect(shownText(true, "h2", ready("h1"))).toBeNull();
    expect(shownText(true, "h2", ready("h2", " "))).toBeNull();
    expect(shownText(false, "h2", ready("h2"))).toBeNull();
  });

  it("opens an artifact without recording that it was read", () => {
    const artifact = changeOf(detailOf("r_a05"))?.artifact;
    if (!artifact) throw new Error("no change");
    const { git: _, ...bare } = artifact;
    expect(placeOf(artifact)).toBe("diff");
    expect(placeOf({ ...bare, type: "text/spec" })).toBe("plan");
    expect(placeOf({ ...bare, type: "sre/handoff" })).toBe("text");
    const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
    const review = source("../src/screens/factory/review.tsx");
    const click = review.slice(review.indexOf("onViewArtifact: ("), review.indexOf("onAct,\n"));
    expect(click).toContain("placeOf");
    expect(click).not.toMatch(/markViewed|recordDiffViewed|\bview\(/);
    for (const [path, guard] of [
      ["../src/screens/factory/RunScreen.tsx", 'shownChange(view === "diff", change, hunks, path)'],
      ["../src/screens/PlanReviewScreen.tsx", 'shownText(view === "plan", plan?.hash, text)'],
      ["../src/screens/run/ArtifactTab.tsx", "run.files.some((f) => f.diff)"],
    ] as const)
      expect(source(path)).toContain(guard);
  });

  it("numbers hunks through all files, as the server does, and locks what is indivisible", () => {
    const hunks = hunksOf(
      [
        "diff --git a/a.ts b/a.ts",
        "--- a/a.ts",
        "+++ b/a.ts",
        "@@ -1,2 +1,2 @@",
        " x",
        "-old",
        "+new",
        "@@ -9 +9 @@",
        "-diff --git in text",
        "+y",
        "diff --git a/b.ts b/c.ts",
        "rename from b.ts",
        "rename to c.ts",
        "--- a/b.ts",
        "+++ b/c.ts",
        "@@ -1 +1 @@",
        "-1",
        "+2",
        "\\ No newline at end of file",
        "",
      ].join("\n"),
    );
    expect(hunks.map((h) => [h.id, h.path, h.previousPath, h.locked !== null])).toEqual([
      ["h1", "a.ts", null, false],
      ["h2", "a.ts", null, false],
      ["h3", "c.ts", "b.ts", true],
    ]);
    expect(hunks[0]?.rows.map((r) => [r.kind, r.oldLine, r.newLine, r.text])).toEqual([
      ["hunk", null, null, "@@ -1,2 +1,2 @@"],
      ["ctx", 1, 1, "x"],
      ["del", 2, null, "old"],
      ["add", null, 2, "new"],
    ]);
  });

  it("times steps from recorded attempts and shows each agent once", () => {
    const detail = detailOf("r_a04");
    const steps = stepsOf(detail);
    expect(new Set(steps.map((s) => s.id)).size).toBe(steps.length);
    expect(steps.some((s) => s.intervals.length > 0)).toBe(true);
    const lanes = lanesOf(detail);
    expect(new Set(lanes.map((l) => l.id)).size).toBe(lanes.length);
  });

  it("blames the scanner only when the scan says so", () => {
    const row = (summary: string, result = "error") =>
      ({ name: "secret_scan", kind: "builtin.secret_scan", result, summary }) as unknown as GateRow;
    expect(missingScannerIn([row("Could not obtain the pinned gitleaks image")])).toBe(
      "secret_scan",
    );
    expect(missingScannerIn([row("Pinned gitleaks timed out")])).toBeNull();
    expect(missingScannerIn([row("gitleaks not found", "fail")])).toBeNull();
  });

  it("opens the approval an inbox row names", () => {
    const row = backend.inbox(OWNER).find((i) => i.run.id === "r_a05" && "approval" in i);
    if (!row || !("approval" in row)) throw new Error("no row");
    expect(approvalFor(row, detailOf("r_a05"))?.approvalId).toBe(row.approval.approvalId);
  });
});

describe("pull requests", () => {
  const runs = backend.runs();
  const known = new Map(
    runs.map((r) => [r.id, { detail: backend.detail(r.id, OWNER) ?? null, steward: null }]),
  );
  const pulls = pullRuns(runs).flatMap((r) => pullOf(r, known.get(r.id), []) ?? []);

  it("shows each pull request once, with its checks, size and recorded end", () => {
    expect(pulls.length).toBeGreaterThan(2);
    expect(new Set(pulls.map((p) => `${p.repo}#${p.number}`)).size).toBe(pulls.length);
    expect(pulls.find((p) => p.runId === "r_a05")).toMatchObject({ status: "open" });
    expect(pulls.find((p) => p.runId === "r_a08")?.status).toBe("merged");
    const canceled = { ...runs.find((r) => r.id === "r_a05"), status: "canceled" } as RunSummary;
    // The run ended. Nobody said what became of the pull request.
    expect(pullOf(canceled, undefined, [])?.status).toBe("open");
  });

  it("reports the queue only from what the forge answered, and overlaps from recorded files", () => {
    const run = runs.find((r) => r.id === "r_a05") as RunSummary;
    expect(queueOf([run], pulls)).toBeNull();
    const held = { ...run, status: "applying", detail: "It is in the merge queue." } as RunSummary;
    expect(queueOf([held], pulls)?.entries).toHaveLength(1);
    const conflict = {
      ...run,
      status: "blocked",
      blocked: { reason: "conflict", paths: ["src/a.ts"] },
    } as RunSummary;
    expect(collisionsOf([conflict], pulls, known)[0]).toMatchObject({
      kind: "conflict",
      path: "src/a.ts",
      options: [],
    });
  });
});

describe("generated files", () => {
  const workflows = [
    {
      name: "dev",
      version: 3,
      digest: "",
      source: { path: "" },
      intake: [],
      stages: [
        { id: "a", kind: "agent" },
        { id: "r", kind: "approval", approval: "review" },
      ],
    },
  ] as unknown as Parameters<typeof presetFiles>[2];
  const own = {
    path: "workflows/dev.yaml",
    content:
      "# ours\nkind: WorkflowTemplate\nmetadata: { name: dev, version: 3 }\nspec:\n  gates: { x: { y: 1 } }\n",
  };

  it("changes the autonomy of a workflow and nothing else in it", () => {
    for (const level of [1, 2, 3, 4, 5] as const) {
      const made = presetFiles(level, [own], workflows);
      if (!made.ok) throw new Error(made.error);
      const text = made.files[0]?.content ?? "";
      const doc = parse(text);
      expect(text).toContain("# ours");
      expect(doc.spec.gates).toEqual({ x: { y: 1 } });
      expect(doc.metadata.version).toBe(4);
      expect(doc.spec.autonomy.mode).toBe(
        ["approve", "approve", "shadow", "auto", "auto"][level - 1],
      );
      // High risk always waits for a person
      expect(doc.spec.autonomy.scope.tiers).not.toContain("high");
    }
  });

  it("writes each file once when a template and the file extending it are both compiled", () => {
    // This repository's own configuration, compiled as the server reports it
    const path = "workflows/dev.issue-to-pr.yaml";
    const saved = {
      path,
      content: readFileSync(new URL(`../../../.factory/${path}`, import.meta.url), "utf8"),
    };
    const [base] = workflows;
    if (!base) throw new Error("no workflow");
    const compiled = (version: number) => ({ ...base, name: "dev.issue-to-pr", version });
    for (const order of [
      [compiled(1), compiled(2)],
      [compiled(2), compiled(1)],
    ])
      for (const level of [1, 2, 3, 4, 5] as const) {
        const made = presetFiles(level, [saved], order);
        if (!made.ok) throw new Error(made.error);
        expect(made.files.map((f) => f.path)).toEqual([path]);
        expect(parse(made.files[0]?.content ?? "").metadata.version).toBe(3);
        const fresh = presetFiles(level, [], order);
        expect(fresh.ok && fresh.files).toHaveLength(1);
        expect(fresh.ok && parse(fresh.files[0]?.content ?? "").extends).toBe("dev.issue-to-pr@2");
      }
  });

  it("never replaces another workflow's file that has the name", () => {
    const other = {
      path: "workflows/dev.yaml",
      content: own.content.replace("name: dev", "name: x"),
    };
    const made = presetFiles(3, [other], workflows);
    expect(made.ok && made.files.map((f) => f.path)).toEqual(["workflows/dev-v4.yaml"]);
    const takenFallback = {
      path: "workflows/dev-v4.yaml",
      content: own.content.replace("name: dev", "name: y"),
    };
    const unique = presetFiles(3, [other, takenFallback], workflows);
    expect(unique.ok && unique.files.map((f) => f.path)).toEqual(["workflows/dev-v4-2.yaml"]);
  });

  it("extends a workflow that has no file, and says when a level doesn't apply", () => {
    const made = presetFiles(3, [], workflows);
    if (!made.ok) throw new Error(made.error);
    expect(parse(made.files[0]?.content ?? "")).toMatchObject({
      metadata: { name: "dev", version: 4 },
      extends: "dev@3",
    });
    expect(presetFiles(3, [], []).ok).toBe(false);
    expect(presetFiles(0, [], workflows).ok).toBe(false);
  });

  it("leaves only pull requests to start work at L0", () => {
    const factory = {
      path: "factory.yaml",
      content:
        "spec:\n  intake:\n    sources:\n      - { type: github.issue_labeled }\n      - { type: github.pull_request }\n",
    };
    const made = presetFiles(0, [factory], workflows);
    expect(made.ok && parse(made.files[0]?.content ?? "").spec.intake.sources).toEqual([
      { type: "github.pull_request" },
    ]);
  });

  it("saves a template beside the others and keeps what the form doesn't show", () => {
    const factory = {
      path: "factory.yaml",
      content: "spec:\n  quick_commands:\n    - { id: fix, label: Old, prompt: p, labels: [ci] }\n",
    };
    const prompt = {
      id: "fix",
      name: "Fix",
      goal: "G",
      scope: "",
      verification: "",
      doNotTouch: [],
    };
    const list = (made: ReturnType<typeof templateFile>) =>
      made.ok ? parse(made.files[0]?.content ?? "").spec.quick_commands : made.error;
    expect(list(templateFile(prompt, factory))).toEqual([
      { id: "fix", label: "Fix", prompt: "## Goal\nG", labels: ["ci"] },
    ]);
    expect(list(templateFile({ ...prompt, id: "", name: "New One!" }, factory))[1].id).toBe(
      "new-one",
    );
    expect(templateFile(prompt, undefined).ok).toBe(false);
  });
});

describe("trust badges (ADR-0033)", () => {
  const session = (over: Partial<DaemonPtySessionView>) =>
    ({
      id: "s",
      title: "S",
      mode: "sandbox",
      status: "running",
      unreadCount: 0,
      queuedPrompts: 0,
      ...over,
    }) as DaemonPtySessionView;

  it("names the recorded tier, whatever the mode is", () => {
    const label = (over: Partial<DaemonPtySessionView>) => sessionTrust(session(over)).label;
    expect(label({ trustTier: "local_isolated_subscription" })).toBe(
      "Local isolated subscription · outside Rule of Two",
    );
    expect(label({ trustTier: "direct_local" })).toBe("Direct local");
    expect(label({ trustTier: "cloud_microvm" })).toBe("Cloud MicroVM");
    expect(label({ trustTier: "governed" })).toBe("Governed Sandbox");
    for (const mode of ["sandbox", "local_byos", "ssh"] as const)
      expect(label({ mode })).not.toContain("Governed");
  });

  it("never calls a session governed in the fleet, and shows one that differs from its run", () => {
    const own = session({ trustTier: "local_isolated_subscription" });
    const labels = (kind: "run" | "session") =>
      trustBadges({ kind, attachedSessions: [own] }).map((b) => b.label);
    expect(labels("session")).toEqual(["Local isolated subscription · outside Rule of Two"]);
    expect(labels("run")).toHaveLength(2);
    const out = renderToStaticMarkup(
      createElement(CoordinatorDagView, { runs: [], sessions: [session({})] }),
    );
    expect(out).toContain("trust tier not recorded");
    expect(out).not.toContain("Governed Sandbox");
  });

  it("starts isolated by default, and as the owner only where they allowed it", () => {
    expect(launchMode({ directLocal: false }, [])).toBe("sandbox");
    expect(launchMode({ directLocal: true }, [])).toBe("local_byos");
    // A sandbox without a recorded tier proves nothing about what this computer offers
    expect(launchMode({ directLocal: true }, [session({})])).toBe("local_byos");
    const isolated = session({ trustTier: "local_isolated_subscription" });
    expect(launchMode({ directLocal: true }, [isolated])).toBe("sandbox");
  });
});

describe("the desktop bridge", () => {
  it("passes each Git operation on as it is, sign-off included", async () => {
    const calls: unknown[] = [];
    const daemon = {
      call: async (call: unknown) => {
        calls.push(call);
        return { ok: true as const, value: { commit: "abc" } };
      },
      stream: () => () => {},
    };
    const commit = {
      op: "worktrees.commit",
      request: { path: "/w", message: "m", signoff: true },
    } as const;
    const answer = await askGit(daemon, commit);
    expect(calls).toEqual([commit]);
    expect(answer.ok && answer.value.commit).toBe("abc");
    // A list where an object belongs, or no answer at all, is never a success
    expect((await askGit(daemon, { op: "repos.list" })).ok).toBe(false);
    const silent = { ...daemon, call: () => Promise.reject(new Error("gone")) };
    expect(await askGit(silent, commit)).toEqual({
      ok: false,
      error: "The desktop app did not answer",
    });
  });

  it("lists what the preload script exposes, and the demo runs no Git", async () => {
    const preload = readFileSync(new URL("../../mac/electron/preload.ts", import.meta.url), "utf8");
    const calls = readFileSync(new URL("../../mac/src/daemon-client.ts", import.meta.url), "utf8");
    const web = readFileSync(new URL("../src/workspace/desktop.ts", import.meta.url), "utf8");
    expect(preload).toContain("addRepoPath");
    expect(web).toContain("addRepoPath");
    for (const op of ["repos.list", "diff", "stage", "unstage", "commit", "gates", "push", "pr"]) {
      const name = op.includes(".") ? op : `worktrees.${op}`;
      expect(calls).toContain(`"${name}"`);
      expect(web).toContain(`"${name}"`);
    }
    const { daemon } = demoHost();
    expect((await askGit(daemon, { op: "worktrees.diff", path: "/x" })).ok).toBe(false);
    expect((await askGit(daemon, { op: "repos.list" })).ok).toBe(true);
  });
});

it("shares the rehearsal types with the contract instead of keeping its own", () => {
  const source = readFileSync(new URL("../src/data/config-rehearse.ts", import.meta.url), "utf8");
  expect(source).not.toMatch(/(?:interface|type) ConfigRehears\w+ (?:=|\{)/);
  const request: Shared.ConfigRehearseRequest = { title: "T" };
  expect(request.title).toBe("T");
});
