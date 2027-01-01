/**
 * The factory shell: what it shows for a state, its keys, and what a new task is allowed to send.
 * Rendered to markup and checked as pure functions, so it runs on Node and on Bun without a DOM.
 */
import { readdirSync, readFileSync } from "node:fs";
import type { InboxItem, RunSummary, WorktreeResourceView } from "@agentrail/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  byGroup,
  type Choice,
  createBlock,
  DESTINATION_PATHS,
  DESTINATIONS,
  draftChoice,
  emptyDraft,
  FactoryShell,
  firstOwner,
  launchOf,
  matching,
  ownerFor,
  type Props,
  repoOfRun,
  type Scope,
  scopedRuns,
  shellKey,
  taskText,
  trustFacts,
  waitingForViewer,
  withRepo,
  withText,
} from "../src/components/factory/FactoryShell.tsx";
import { ThreadWorkspace } from "../src/components/factory/ThreadWorkspace.tsx";
import { createDemoBackend } from "../src/data/demo/backend.ts";
import { OWNER } from "../src/data/demo/scenarios.ts";
import { NOW } from "./helpers.ts";

const backend = createDemoBackend({ now: () => NOW });
const runs = backend.runs();
const worktree = (over: Partial<WorktreeResourceView> = {}): WorktreeResourceView => ({
  path: "/work/refunds",
  branch: "feature/refunds",
  main: false,
  prunable: false,
  stale: false,
  sizeBytes: 1,
  ...over,
});
const scope: Scope = { repo: "acme/web", worktree: null, runId: null };
const billing: Scope = { repo: "acme/billing", worktree: null, runId: null };
const choice = (over: Partial<Choice> = {}): Choice => ({
  repo: "acme/web",
  mode: "local-isolated",
  providerId: "codex",
  label: "Codex",
  unavailable: null,
  ...over,
});
const props = (over: Partial<Props> = {}): Props => ({
  state: { loading: false, pending: false, error: null, stale: false },
  health: { ok: true, version: "0.4.0-test", mode: "local", capabilities: ["agents"] },
  viewer: OWNER,
  scope,
  scopes: [scope, { ...scope, worktree: worktree() }, billing],
  choices: [choice()],
  current: "needs",
  runs,
  inbox: backend.inbox(OWNER),
  theme: "light",
  children: "the routed screen",
  onTheme: () => {},
  onNavigate: () => {},
  onCreate: async () => ({ ok: true, workItemId: "w", runId: "r", duplicate: false }),
  onReload: () => {},
  ...over,
});
const html = (over: Partial<Props> = {}) =>
  renderToStaticMarkup(createElement(FactoryShell, props(over)));

describe("the frame", () => {
  it("shows the six destinations in order, on real routes, with one current page", () => {
    const out = html();
    expect(DESTINATIONS.map((d) => d.label)).toEqual([
      "Threads",
      "Needs you",
      "Pull requests",
      "Fleet & Schedules",
      "Guardrails & Evals",
      "Setup, Prompts & Usage",
    ]);
    let at = 0;
    for (const d of DESTINATIONS) {
      const next = out.indexOf(`href="${d.href}"`, at);
      expect(next).toBeGreaterThanOrEqual(at);
      at = next;
    }
    expect(out.split('aria-current="page"')).toHaveLength(2);
    const router = readFileSync(new URL("../src/router.tsx", import.meta.url), "utf8");
    for (const d of DESTINATIONS) expect(router).toContain(`"${d.href}"`);
  });

  it("links each destination to exactly the page a click on it opens", () => {
    const out = html();
    const links = [
      ...out.matchAll(/<a href="([^"]+)"[^>]*>(?:<svg.*?<\/svg>)<span>([^<]+)<\/span>/g),
    ].map(([, href, label]) => [label?.replaceAll("&amp;", "&"), href]);
    expect(links).toEqual([
      ["Threads", "/threads"],
      ["Needs you", "/inbox"],
      ["Pull requests", "/prs"],
      ["Fleet & Schedules", "/fleet"],
      ["Guardrails & Evals", "/guardrails"],
      ["Setup, Prompts & Usage", "/setup"],
    ]);
    expect(DESTINATIONS.map((d) => d.href)).toEqual(
      DESTINATIONS.map((d) => DESTINATION_PATHS[d.id]),
    );
    // A click goes through the same table, so the two can't drift apart
    const layout = readFileSync(
      new URL("../src/screens/factory/FactoryLayout.tsx", import.meta.url),
      "utf8",
    );
    expect(layout).toContain("navigate({ to: DESTINATION_PATHS[surface] })");
  });

  it("renders the routed screen, names its keys and connects the menu to the drawer", () => {
    const out = html();
    expect(out).toContain("the routed screen");
    expect(out).toContain('aria-keyshortcuts="N"');
    expect(out).toContain('aria-keyshortcuts="Meta+K Control+K"');
    const rail = out.match(/<aside id="([^"]+)"/)?.[1];
    expect(rail).toBeTruthy();
    expect(out).toContain(`aria-controls="${rail}"`);
    expect(out).toContain('aria-expanded="false"');
  });

  it("shows the theme it is given as a switch and keeps no theme of its own", () => {
    const button = (out: string) => out.match(/<input[^>]*role="switch"[^>]*>/)?.[0];
    expect(button(html())).toContain('aria-checked="false"');
    expect(button(html({ theme: "dark" }))).toContain('aria-checked="true"');
    const source = readFileSync(
      new URL("../src/components/factory/FactoryShell.tsx", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/localStorage|dataset\.theme/);
  });
});

describe("the state matrix", () => {
  it("leads an empty factory to Setup", () => {
    const out = html({ current: "threads", scopes: [], runs: [], inbox: [] });
    expect(out).toContain("No repositories yet");
    expect(out).toContain("Open Setup");
  });

  it("offers a task where a repository has no threads, and says why when it can't", () => {
    expect(html({ current: "threads", runs: [] })).toContain("No threads in acme/web yet");
    const { onCreate: _, ...without } = props({ current: "threads", runs: [] });
    const out = renderToStaticMarkup(createElement(FactoryShell, without));
    expect(out).toContain("can&#x27;t start tasks from here yet");
  });

  it("shows counters as unknown while loading", () => {
    const out = html({ state: { loading: true, pending: false, error: null, stale: false } });
    expect(out).toContain("– live");
    expect(out).toContain("count not known yet");
    expect(out).not.toMatch(/\d+ live/);
  });

  it("keeps the screen under an error and offers a retry", () => {
    const out = html({
      state: { loading: false, pending: false, error: "No answer", stale: false },
    });
    expect(out).toMatch(/role="alert"[^>]*>.*No answer.*Retry/s);
    expect(out).toContain("the routed screen");
  });

  it("keeps the screen and offers a reload when the view is out of date", () => {
    const out = html({ state: { loading: false, pending: false, error: null, stale: true } });
    expect(out).toContain('data-stale="true"');
    expect(out).toMatch(/out of date.*Reload/s);
    expect(out).toContain("the routed screen");
  });
});

describe("keys", () => {
  const at = { mac: true, editing: false, terminal: false, dialog: false };
  it("opens commands with the platform's own modifier", () => {
    expect(shellKey({ key: "k", metaKey: true }, at)).toBe("command");
    expect(shellKey({ key: "k", ctrlKey: true }, at)).toBeUndefined();
    expect(shellKey({ key: "k", ctrlKey: true }, { ...at, mac: false })).toBe("command");
    expect(shellKey({ key: "k", metaKey: true }, { ...at, editing: true })).toBe("command");
  });

  it("opens a new task with N, but never while someone is typing or busy elsewhere", () => {
    expect(shellKey({ key: "n" }, at)).toBe("new");
    for (const where of ["editing", "terminal", "dialog"] as const)
      expect(shellKey({ key: "n" }, { ...at, [where]: true })).toBeUndefined();
    for (const mod of ["metaKey", "ctrlKey", "altKey", "shiftKey", "repeat", "isComposing"])
      expect(shellKey({ key: "n", [mod]: true }, at)).toBeUndefined();
    expect(shellKey({ key: "k", metaKey: true }, { ...at, terminal: true })).toBeUndefined();
  });
});

describe("what belongs to a repository", () => {
  const run = (over: Partial<RunSummary>): RunSummary =>
    ({ ...runs[0], artifact: undefined, ...over }) as RunSummary;

  it("uses what was recorded and never guesses between repositories", () => {
    const loose = run({ id: "r_loose" });
    expect(repoOfRun(loose, [scope, billing])).toBeUndefined();
    expect(repoOfRun(loose, [scope])).toBe("acme/web");
    expect(
      repoOfRun(loose, [scope, { ...billing, worktree: worktree({ activeRunId: "r_loose" }) }]),
    ).toBe("acme/billing");
  });

  it("counts only live runs of the repository, and says how many have no known one", () => {
    const list = [
      run({ id: "a", status: "running" }),
      run({ id: "b", status: "succeeded" }),
      run({ id: "c", status: "verifying" }),
    ];
    const scopes = [{ ...scope, runId: "a" }, { ...scope, runId: "b" }, billing];
    const found = scopedRuns(list, "acme/web", scopes);
    expect(found.runs.map((r) => r.id).sort()).toEqual(["a", "b"]);
    expect(found).toMatchObject({ live: 1, unplaced: 1 });
  });

  it("counts a waiting row only if it is the viewer's and an action is open to them", () => {
    const row = (mine: boolean, disabledReason?: string) =>
      ({ mine, actions: [{ id: "approve", label: "Approve", disabledReason }] }) as InboxItem;
    expect(waitingForViewer([row(true), row(false), row(true, "Not an approver")])).toHaveLength(1);
  });
});

describe("the trust boundary", () => {
  it("leaves an unreported isolation unknown and calls direct execution what it is", () => {
    const value = (isolation?: RunSummary["isolation"]) =>
      trustFacts(null, null, { ...runs[0], isolation } as RunSummary).facts.find(
        (f) => f.name === "Isolation",
      )?.value;
    expect(value()).toBe("Unknown");
    expect(value("direct")).toContain("None");
    expect(value("microvm")).toBe("microvm");
  });

  it("keeps a replica read only", () => {
    const health = { ...props().health, node: { id: "n2", role: "replica" } } as Props["health"];
    expect(trustFacts(health, null, undefined).readOnly).toContain("read-only replica");
    expect(createBlock(props({ health }))).toContain("read-only replica");
    expect(html({ health })).toContain("Replica, read only");
  });
});

describe("a new task", () => {
  const draft = { ...emptyDraft(scope), text: "\n  Fix refunds \n\nOnly partial ones\n" };
  const choices = [
    choice(),
    choice({ providerId: "claude", unavailable: "Signed out" }),
    choice({ mode: "direct-local" }),
    choice({ repo: "acme/billing", providerId: "claude" }),
  ];

  it("takes the first line that says something as the title", () => {
    expect(taskText(draft.text)).toEqual({ title: "Fix refunds", body: "Only partial ones" });
    expect(taskText(" \n ")).toEqual({ title: "" });
  });

  it("sends exactly the scope, the provider and the confirmed references on screen", () => {
    const url = "https://github.com/acme/web/issues/1";
    const source = { service: "GitHub", url, title: null } as const;
    const made = launchOf(draft, { scopes: props().scopes, choices }, [
      { ...source, status: "ready" },
      { ...source, url: `${url}2`, status: "failed" },
    ]);
    expect(made).toEqual({
      ok: true,
      launch: {
        item: { title: "Fix refunds", body: "Only partial ones", repo: "acme/web" },
        scope,
        choice: choices[0],
        sources: [url],
      },
    });
  });

  it("refuses an unavailable provider instead of falling back to another mode", () => {
    const only = [choice({ unavailable: "Signed out" }), choice({ mode: "direct-local" })];
    expect(draftChoice(draft, only)).toBeNull();
    expect(launchOf(draft, { scopes: [scope], choices: only }, [])).toMatchObject({ ok: false });
  });

  it("waits for a lookup that is still running", () => {
    const pending = {
      service: "GitHub",
      url: "https://github.com/acme/web/issues/1",
      title: null,
      status: "resolving",
    } as const;
    expect(launchOf(draft, { scopes: [scope], choices }, [pending])).toMatchObject({ ok: false });
  });

  it("drops the worktree and an unavailable provider when the repository changes", () => {
    const before = { ...draft, worktree: "/work/refunds", providerId: "codex" };
    expect(withRepo(before, "acme/billing", choices)).toMatchObject({
      repo: "acme/billing",
      worktree: null,
      providerId: null,
      text: draft.text,
    });
    expect(withRepo({ ...before, providerId: "claude" }, "acme/billing", choices).providerId).toBe(
      "claude",
    );
  });

  it("refuses a worktree that is gone", () => {
    expect(
      launchOf({ ...draft, worktree: "/gone" }, { scopes: props().scopes, choices }, []),
    ).toMatchObject({ ok: false, why: expect.stringContaining("gone") });
  });

  it("keeps a removed link off until it leaves the text and comes back", () => {
    const link = "https://github.com/acme/web/issues/1";
    const off = { ...withText(draft, `Fix ${link}`), dropped: ["github:acme/web#1"] };
    expect(withText(off, `Fix this ${link}`).dropped).toEqual(["github:acme/web#1"]);
    expect(withText(withText(off, "Fix"), `Fix ${link}`).dropped).toEqual([]);
  });

  it("moves through rows in the order they are drawn", () => {
    const rows = ["a1", "b1", "a2", "b2"].map((id) => ({ id, label: id, group: id.slice(0, 1) }));
    expect([...byGroup(rows).values()].flat().map((r) => r.id)).toEqual(["a1", "a2", "b1", "b2"]);
  });

  it("finds commands by any of their words", () => {
    const rows = [
      { id: "1", group: "Go to", label: "Pull requests" },
      { id: "2", group: "Waiting for you", label: "Approve the refund plan" },
    ];
    expect(matching(rows, "refund wait").map((r) => r.id)).toEqual(["2"]);
    expect(matching(rows, "")).toHaveLength(2);
  });
});

describe("whose drafts they are", () => {
  const ann = firstOwner("ann");

  it("keeps them out of sight while nobody is known, for the same person to find again", () => {
    const away = ownerFor(ann, undefined);
    expect(away.away).toBe(true);
    expect(away.lobby).not.toBe(ann.lobby);
    expect(ownerFor(away, undefined)).toBe(away);
    const back = ownerFor(away, "ann");
    expect([back.away, back.turn, back.keep === ann.keep]).toEqual([false, 0, true]);
    expect(ownerFor(ann, "ann")).toBe(ann);
  });

  it("passes nothing on, neither from one person to another nor from nobody", () => {
    for (const from of [ann, ownerFor(ann, undefined), firstOwner(undefined)]) {
      const bob = ownerFor(from, "bob");
      expect([bob.id, bob.away, bob.turn]).toEqual(["bob", false, from.turn + 1]);
      for (const old of [from.keep, from.lobby]) expect(bob.keep).not.toBe(old);
    }
  });

  it("shows nothing of the factory's work until it is known who is looking", () => {
    expect(html()).toContain("CSV export drops the last row");
    const place = {
      repo: "secret/place",
      worktree: worktree({
        branch: "secret-branch",
        path: "/secret-path",
        activeRunId: "r_secret",
      }),
      runId: "r_secret",
    };
    const secret = { scope: place, scopes: [place] };
    expect(html(secret)).toContain("secret/place");
    expect(html(secret)).toContain("secret-branch");
    expect(html({ ...secret, viewer: null })).not.toContain("secret");
    const nobody = html({ viewer: null });
    expect(nobody).toContain("You aren&#x27;t signed in");
    expect(nobody).not.toContain("the routed screen");
    for (const r of runs) expect(nobody).not.toContain(r.workItem.title);
    const state = { loading: true, pending: false, error: null, stale: false };
    const asking = html({ viewer: null, state });
    expect(asking).toContain("Finding out who you are");
    expect(asking).not.toContain("the routed screen");
  });
});

describe("what the shell knows and its views don't", () => {
  const thread = createElement(ThreadWorkspace, {
    state: props().state,
    scope: { ...scope, runId: "r_a03" },
    detail: backend.detail("r_a03", OWNER),
    messages: [],
    choices: [],
    choice: null,
    sources: [],
    plan: null,
    steps: [],
    context: null,
    onChoice: () => {},
    onReview: () => {},
    onNewTask: () => {},
    canGuide: true,
    canAnswer: true,
    onAct: async () => ({ ok: true as const }),
    onReload: () => {},
  });
  const under = (over: Partial<Props>) => html({ ...over, children: thread });

  it("holds back every send under it on a replica, without a viewer and offline", () => {
    expect(under({})).toContain("Goes to implement");
    const health = { ...props().health, node: { id: "n2", role: "replica" } } as Props["health"];
    expect(under({ health })).not.toContain("Goes to implement");
    expect(under({ viewer: null })).not.toContain("Goes to");
    const state = { loading: false, pending: false, error: "offline", stale: false };
    expect(under({ state })).toContain("can&#x27;t be reached");
    expect(createBlock(props({ state }))).toContain("can't be reached");
    expect(under({ state: { ...state, error: null, stale: true } })).not.toContain("Goes to");
  });
});

describe("tokens and widths", () => {
  const src = new URL("../src/", import.meta.url);
  const read = (path: string) => readFileSync(new URL(path, src), "utf8");
  const css = read("styles/factory.css");
  const factory = readdirSync(new URL("components/factory/", src))
    .filter((f) => f.endsWith(".tsx"))
    .map((f) => ({
      name: f,
      text: read(`components/factory/${f}`),
    }));

  it("leaves no reference to a variable the app never defined", () => {
    const legacy =
      /var\(--(?:background|border|card|font-mono|font-sans|foreground|muted-foreground|primary|radius|ring)\b/;
    const files = (readdirSync(src, { recursive: true }) as string[]).filter(
      (f) => /\.(?:tsx|css)$/.test(f) && !f.replaceAll("\\", "/").startsWith("components/ui/"),
    );
    expect(files.length).toBeGreaterThan(50);
    expect(files.filter((f) => legacy.test(read(f)))).toEqual([]);
  });

  it("uses only tokens that tokens.css loads", () => {
    const loaded = new Set(read("styles/tokens.css").match(/--sf-[\w-]+(?=:)/g));
    const used = [css, ...factory.map((f) => f.text)].flatMap(
      (t) => t.match(/(?<=var\()--sf-[\w-]+/g) ?? [],
    );
    expect(used.length).toBeGreaterThan(50);
    const local = new Set(["--sf-under-header", "--sf-cam"]);
    expect([...new Set(used)].filter((t) => !loaded.has(t) && !local.has(t))).toEqual([]);
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
  });

  it("marks annotated diff lines the way the stylesheet colors them", () => {
    const view = read("components/agent/AnnotatableDiffView.tsx");
    expect(view).toContain("data-kind={dataKind}");
    expect(view).not.toContain("data-k=");
    for (const kind of ["add", "del", "hunk"])
      expect(read("styles/app.css")).toContain(`.sf-diff__line[data-kind="${kind}"]`);
  });

  it("licenses every component and builds on the retained primitives only", () => {
    const { free } = JSON.parse(readFileSync(new URL("../affectui.json", import.meta.url), "utf8"));
    for (const f of factory) {
      expect(f.text.startsWith("// SPDX-License-Identifier: Apache-2.0\n")).toBe(true);
      for (const [, name] of f.text.matchAll(/from "\.\.\/ui\/([\w-]+)\.tsx"/g))
        expect(free).toContain(name);
    }
  });

  it("has the documented rail, gutters and breakpoints, with a hidden closed drawer", () => {
    expect(css).toMatch(/\.sf-fsh__rail\s*\{[^}]*width: 252px;[^}]*max-height: 1080px;/s);
    expect(css).toMatch(/\.sf-fsh__body\s*\{[^}]*margin-left: 276px;/s);
    const [compact, tablet, phone] = [1180, 900, 640].map((w) =>
      css.indexOf(`@media (max-width: ${w}px)`),
    );
    expect(compact).toBeGreaterThan(0);
    expect(tablet).toBeGreaterThan(compact ?? 0);
    expect(phone).toBeGreaterThan(tablet ?? 0);
    expect(css.slice(tablet, phone)).toMatch(/\.sf-fsh__rail\s*\{\s*visibility: hidden;/);
    expect(css.slice(phone)).toContain("width: min(320px, 100vw - 24px);");
    for (const [, min] of css.matchAll(/repeat\(auto-fit, minmax\((.+?), 1fr\)\)/g))
      expect(min).toMatch(/^min\(100%, \d+px\)$/);
  });
});
