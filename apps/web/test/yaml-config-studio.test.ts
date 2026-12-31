/**
 * The configuration studio: what may be saved and when, what a conflict keeps, the lists and
 * prompts people type, and the markup of each tab. No DOM: the session is plain code.
 */
import type { ConfigApplyRequest, LedgerEntry, Sha256 } from "@agentrail/contracts";
import * as fc from "fast-check";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { createKeep, KeepDrafts, keyOf } from "../src/components/factory/ThreadWorkspace.tsx";
import {
  assemblePrompt,
  type Conflict,
  configPathProblem,
  copyPathProblem,
  createConfigSession,
  modelUse,
  openPlaceholders,
  PROTECTED_PATHS,
  type Props,
  promptTask,
  readIncludeList,
  readPrompt,
  routeOf,
  sampleOf,
  saveBlock,
  YamlConfigStudio,
} from "../src/components/factory/YamlConfigStudio.tsx";
import type { ConfigStudioClient } from "../src/data/client.ts";
import { PRESETS } from "../src/screens/factory/presets.ts";

const MODES = ["atomic", "pr"] as const;
const sha = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}` as Sha256;

/** A server with files, a version that moves on every write, and the server's own 409. */
function fakeServer(files: Record<string, string>, over: Partial<ConfigStudioClient> = {}) {
  const saved = new Map(Object.entries(files));
  let version = 1;
  const applied: ConfigApplyRequest[] = [];
  const client: ConfigStudioClient = {
    tree: async () => ({
      ok: true,
      value: {
        root: ".factory",
        writable: true,
        supportedModes: ["atomic", "pr"],
        defaultMode: "atomic",
        entries: [...saved].map(([path, text]) => ({
          path,
          category: "other",
          format: "yaml",
          digest: sha(1),
          sizeBytes: text.length,
        })),
        revision: {
          running: sha(1),
          saved: sha(version),
          inSync: version === 1,
          changedPaths: [],
          loadedAt: "",
        },
      },
    }),
    readFile: async (path) => {
      const content = saved.get(path);
      return content === undefined
        ? { ok: false, error: "config file not found" }
        : {
            ok: true,
            value: { path, category: "other", format: "yaml", digest: sha(1), content },
          };
    },
    validate: async ({ files: f }) => ({
      ok: true,
      value: {
        ok: !f.some((x) => x.content.includes("BAD")),
        diagnostics: [],
        changes: [],
      },
    }),
    testFilter: async () => ({ ok: true, value: { matches: [], routers: [] } }),
    rehearse: async () => ({
      ok: true,
      value: { ok: true, diagnostics: [], changes: [], draft: true },
    }),
    apply: async (request) => {
      applied.push(request);
      if (request.expectedDigest && request.expectedDigest !== sha(version))
        return { ok: false, status: 409, error: "configuration changed" };
      if (request.mode === "pr")
        return {
          ok: true,
          value: {
            ok: true,
            mode: "pr",
            changed: true,
            changes: [],
            pr: { branch: request.branch ?? "", title: "", status: "prepared" },
          },
        };
      for (const f of request.files) saved.set(f.path, f.content);
      version += 1;
      return { ok: true, value: { ok: true, mode: "atomic", changed: true, changes: [] } };
    },
    ...over,
  };
  return {
    client,
    applied,
    saved,
    outside(path: string, text: string) {
      saved.set(path, text);
      version += 1;
    },
  };
}
async function editing(server: ReturnType<typeof fakeServer>, path: string, text: string) {
  const session = createConfigSession(server.client);
  await session.load();
  await session.open(path);
  session.edit(path, text);
  return session;
}

describe("saving", () => {
  it("saves exactly what was validated, against the version it was validated on", async () => {
    const server = fakeServer({ "a.yaml": "one" });
    const session = await editing(server, "a.yaml", "two");
    expect(saveBlock(session.get(), "atomic", MODES)).toContain("Validate");
    await session.validate();
    expect(saveBlock(session.get(), "atomic", MODES)).toBeNull();
    await session.save("atomic", MODES);
    expect(server.applied).toEqual([
      { files: [{ path: "a.yaml", content: "two" }], mode: "atomic", expectedDigest: sha(1) },
    ]);
    expect(session.get().said?.text).toContain("Saved 1 file");
    expect(session.get().said?.text).toContain("after a restart");
    expect(saveBlock(session.get(), "atomic", MODES)).toBe("Nothing has changed.");
  });

  it("takes any edit after the validation as something new", async () => {
    const server = fakeServer({ "a.yaml": "one" });
    const session = await editing(server, "a.yaml", "two");
    await session.validate();
    session.edit("a.yaml", "three");
    await session.save("atomic", MODES);
    expect(server.applied).toHaveLength(0);
    expect(session.get().said?.text).toContain("Validate exactly these files");
  });

  it("keeps the edit and shows the other version when somebody saved in between", async () => {
    const server = fakeServer({ "a.yaml": "one" });
    const session = await editing(server, "a.yaml", "mine");
    await session.validate();
    server.outside("a.yaml", "theirs");
    await session.save("atomic", MODES);
    expect(server.saved.get("a.yaml")).toBe("theirs");
    expect(session.get().conflict).toEqual({
      digest: sha(2),
      files: [{ path: "a.yaml", saved: "theirs" }],
    } satisfies Conflict);
    expect(session.get().buffers[0]?.content).toBe("mine");
    expect(saveBlock(session.get(), "atomic", MODES)).toContain("Settle");

    session.resolve("a.yaml", "mine");
    // Settling it isn't a review of the result
    expect(saveBlock(session.get(), "atomic", MODES)).toContain("Validate");
    await session.validate();
    await session.save("atomic", MODES);
    expect(server.saved.get("a.yaml")).toBe("mine");
  });

  it("finds a save that landed before the validation, not only after it", async () => {
    for (const look of ["validate", "reload"] as const) {
      const server = fakeServer({ "a.yaml": "one" });
      const session = await editing(server, "a.yaml", "mine");
      server.outside("a.yaml", "theirs");
      // Each of these reads the newer version. The edit was still made on the older one.
      if (look === "reload") await session.load();
      await session.validate();
      expect(session.get().buffers[0]).toMatchObject({ base: "one", baseDigest: sha(1) });
      await session.save("atomic", MODES);
      expect(server.applied.at(-1)?.expectedDigest).toBe(sha(1));
      expect(server.saved.get("a.yaml")).toBe("theirs");
      expect(session.get().conflict?.files).toEqual([{ path: "a.yaml", saved: "theirs" }]);
      await session.validate();
      await session.save("atomic", MODES);
      expect(server.saved.get("a.yaml")).toBe("theirs");

      session.resolve("a.yaml", "mine");
      await session.validate();
      await session.save("atomic", MODES);
      expect(server.saved.get("a.yaml")).toBe("mine");
    }
  });

  it("never lets a file opened later vouch for one opened earlier", async () => {
    const server = fakeServer({ "a.yaml": "one", "b.yaml": "b" });
    const session = await editing(server, "a.yaml", "mine");
    server.outside("a.yaml", "theirs");
    await session.open("b.yaml");
    session.edit("b.yaml", "bb");
    await session.validate();
    await session.save("atomic", MODES);
    expect(server.applied).toHaveLength(0);
    expect(session.get().conflict?.files.map((f) => f.path)).toEqual(["a.yaml"]);
  });

  it("reloads open files without an edit and leaves the edited ones", async () => {
    const server = fakeServer({ "a.yaml": "one", "b.yaml": "b" });
    const session = await editing(server, "a.yaml", "mine");
    await session.open("b.yaml");
    server.outside("b.yaml", "newer");
    await session.load();
    expect(session.get().buffers).toEqual([
      { path: "a.yaml", base: "one", baseDigest: sha(1), content: "mine" },
      { path: "b.yaml", base: "newer", baseDigest: sha(2), content: "newer" },
    ]);
  });

  it("asks for a new validation when only another file changed", async () => {
    const server = fakeServer({ "a.yaml": "one", "b.yaml": "b" });
    const session = await editing(server, "a.yaml", "two");
    await session.validate();
    server.outside("b.yaml", "other");
    await session.save("atomic", MODES);
    expect(session.get().conflict).toBeNull();
    expect(session.get().said?.text).toContain("Validate again");
    expect(session.get().buffers[0]?.content).toBe("two");
    // Its own file never moved, so nothing is left to settle
    await session.validate();
    await session.save("atomic", MODES);
    expect(server.saved.get("a.yaml")).toBe("two");
  });

  it("looks before it writes on a server that compares nothing", async () => {
    const server = fakeServer({ "a.yaml": "one" });
    const { tree } = server.client;
    server.client.tree = async () => {
      const r = await tree();
      if (r.ok) delete r.value.revision;
      return r;
    };
    const session = await editing(server, "a.yaml", "mine");
    await session.validate();
    server.outside("a.yaml", "theirs");
    await session.save("atomic", MODES);
    expect(server.applied).toHaveLength(0);
    expect(session.get().conflict?.files).toHaveLength(1);
  });

  it("says which files were written when the server failed half way", async () => {
    const server = fakeServer({ "a.yaml": "one", "b.md": "b" });
    server.client.apply = async () => {
      server.outside("a.yaml", "two");
      return { ok: false, status: 500, error: "disk full" };
    };
    const session = await editing(server, "a.yaml", "two");
    await session.open("b.md");
    session.edit("b.md", "bb");
    await session.validate();
    await session.save("atomic", MODES);
    expect(session.get().said?.text).toBe("disk full. Saved: a.yaml. Not saved: b.md.");
    expect(session.get().buffers.map((b) => b.base === b.content)).toEqual([true, false]);
  });

  it("never calls a prepared branch an open pull request, and keeps the drafts", async () => {
    const server = fakeServer({ "a.yaml": "one" });
    const session = await editing(server, "a.yaml", "two");
    await session.validate();
    await session.save("pr", MODES, { branch: "factory/x", title: "t", body: "b" });
    expect(session.get().said?.text).toContain("No pull request is open yet");
    expect(server.saved.get("a.yaml")).toBe("one");
    expect(session.get().buffers[0]?.content).toBe("two");
  });

  it("only proposes the protected paths, and refuses errors, policy and missing rights", async () => {
    const server = fakeServer({ [PROTECTED_PATHS]: "x" });
    const session = await editing(server, PROTECTED_PATHS, "y");
    await session.validate();
    expect(saveBlock(session.get(), "atomic", MODES)).toContain("pull request");
    expect(saveBlock(session.get(), "pr", MODES)).toBeNull();
    expect(saveBlock(session.get(), "pr", [])).toContain("role");
    session.edit(PROTECTED_PATHS, "BAD");
    await session.validate();
    expect(saveBlock(session.get(), "pr", MODES)).toContain("don't validate");
    const { tree, checked } = session.get();
    const state = {
      ...session.get(),
      checked: checked && {
        ...checked,
        result: {
          ok: true,
          diagnostics: [],
          changes: [],
          policyImpacts: [{ repo: "", workflow: "", status: "refused" as const, reasons: [] }],
        },
      },
    };
    expect(saveBlock(state, "pr", MODES)).toContain("Team policy");
    expect(
      saveBlock({ ...state, tree: tree && { ...tree, writable: false } }, "pr", MODES),
    ).toContain("read only");
  });

  it("keeps drafts through a dropped connection and does one thing at a time", async () => {
    const server = fakeServer({ "a.yaml": "one" });
    const session = await editing(server, "a.yaml", "two");
    server.client.validate = () => Promise.reject(new Error("offline"));
    await Promise.all([session.validate(), session.validate()]);
    expect(session.get()).toMatchObject({ error: "offline", busy: null, checked: null });
    expect(session.get().buffers[0]?.content).toBe("two");
  });

  it("loads generated files on top of what is saved, without writing", async () => {
    const server = fakeServer({ "a.yaml": "one" });
    const session = createConfigSession(server.client);
    await session.take([
      { path: "a.yaml", content: "gen" },
      { path: "new.yaml", content: "n" },
    ]);
    expect(session.get().buffers.map((b) => b.base)).toEqual(["one", null]);
    expect(server.applied).toHaveLength(0);
    session.discard("new.yaml");
    expect(session.get().buffers).toHaveLength(1);
  });
});

describe("paths", () => {
  it("follows the server on what may be edited", () => {
    expect(configPathProblem("workflows/a.yaml")).toBeNull();
    expect(configPathProblem(PROTECTED_PATHS)).toBeNull();
    for (const bad of ["../a.yaml", "/a.yaml", "worktree.yaml", "Worktree.yaml", "run.sh"])
      expect(configPathProblem(bad)).not.toBeNull();
  });

  it("reads an include list without guessing", () => {
    const list = readIncludeList(
      "# local\r\n.env\n\nmy file.txt\n.env\nconfig/\n!keep\n*.pem\n../x\n/abs\nC:\\x\n.git/config\n a \n",
    );
    expect(list.paths).toEqual([".env", "my file.txt", "config"]);
    expect(list.repeated).toEqual([".env"]);
    expect(list.problems.map((p) => p.line)).toEqual([7, 8, 9, 10, 11, 12, 13]);
  });

  it("never lets a path out of the repository or into .git", () => {
    fc.assert(
      fc.property(fc.string(), (path) => {
        if (copyPathProblem(path) !== null) return;
        expect(path.split("/")).not.toContain("..");
        expect(path.startsWith("/")).toBe(false);
        expect(path.toLowerCase().split("/")[0]).not.toBe(".git");
        expect(path).not.toMatch(/[\\\n\r\0]/);
      }),
    );
  });
});

describe("prompts", () => {
  const prompt = {
    id: "x",
    name: "Fix CI",
    goal: "Make it green",
    scope: "packages/web",
    verification: "bun run check",
    doNotTouch: ["schemas/", "the public API"],
  };
  it("assembles every part and reads it back", () => {
    const text = assemblePrompt(prompt);
    expect(text).toContain("## Do NOT touch\n- schemas/\n- the public API");
    const { id: _, name: __, ...parts } = prompt;
    expect(readPrompt(text)).toEqual(parts);
    expect(readPrompt("Just do it").goal).toBe("Just do it");
  });
  it("keeps repeated exclusions of a prompt written by hand", () => {
    expect(readPrompt("a\n\n## Do NOT touch\n- x\n\n## Do NOT touch\n- y").doNotTouch).toEqual([
      "x",
      "y",
    ]);
  });
  it("fills a task and names what is still open", () => {
    expect(promptTask(prompt, "acme/web")).toMatchObject({ title: "Fix CI", repo: "acme/web" });
    expect(openPlaceholders("Fix {{ issue }} in <REPO NAME>, TODO, a < b")).toEqual([
      "{{ issue }}",
      "<REPO NAME>",
      "TODO",
    ]);
  });
});

describe("usage", () => {
  const entry = (id: string, version: number, usd: number, inputTokens?: number) =>
    ({
      id,
      version,
      updatedAt: "2026-12-01T00:00:00Z",
      cost: { usd, byModel: [{ model: "a/b", usd, ...(inputTokens ? { inputTokens } : {}) }] },
    }) as unknown as LedgerEntry;
  it("counts the newest version of an entry once, and unreported tokens as unknown", () => {
    const [use] = modelUse([entry("1", 1, 5, 10), entry("1", 2, 7, 10), entry("2", 1, 1)], null);
    expect(use).toMatchObject({ runs: 2, usd: 8, inputTokens: null });
    expect(modelUse([entry("1", 1, 5)], Date.parse("2026-12-02T00:00:00Z"))).toEqual([]);
  });
});

const props = (over: Partial<Props> = {}): Props => ({
  state: { loading: false, pending: false, error: null, stale: false },
  repo: "acme/web",
  tab: "environment",
  client: fakeServer({ "factory.yaml": "x" }).client,
  checks: [
    {
      id: "gitleaks",
      label: "Secret scanner",
      state: "missing",
      detail: "It isn't there.",
      remedy: "bash scripts/ci/install-gitleaks.sh",
    },
  ],
  selectedTool: "gitleaks",
  modes: MODES,
  hooks: {
    digest: sha(1),
    value: { envCopy: [".env"], postCreate: ["bun install"], sharedCaches: [{ path: "nm" }] },
  },
  presets: PRESETS,
  workflows: [],
  prompts: [],
  connections: null,
  ledger: null,
  budgets: null,
  onTab: () => {},
  onEnvCopy: () => {},
  onUsePrompt: () => {},
  onReload: () => {},
  ...over,
});
const html = (over: Partial<Props> = {}) =>
  renderToStaticMarkup(createElement(YamlConfigStudio, props(over)));

describe("results of a form that changed since", () => {
  const sample = { title: "T", body: "", labels: ["ci"], workflow: "dev@1", scenario: "a: 1" };
  const route = { source: "github.issue_labeled", payload: '{"a":1}', labels: ["ci"], risk: "low" };
  const server = fakeServer({ "a.yaml": "one" });
  async function markup(change: { sample?: object; route?: object; text?: string; repo?: string }) {
    const session = createConfigSession(server.client);
    await session.load();
    await session.rehearse(sampleOf(sample, "acme/web"));
    const asked = routeOf(route);
    if (!asked) throw new Error("the event can't be read");
    await session.route(asked);
    if (change.text !== undefined) {
      await session.open("a.yaml");
      session.edit("a.yaml", change.text);
    }
    const keep = createKeep();
    const repo = change.repo ?? "acme/web";
    keep.write<unknown>(keyOf("config", repo), null, () => session);
    keep.write<unknown>(keyOf("sample", repo), null, () => ({ ...sample, ...change.sample }));
    keep.write<unknown>(keyOf("route", repo), null, () => ({ ...route, ...change.route }));
    const out = renderToStaticMarkup(
      createElement(
        KeepDrafts,
        { keep } as Parameters<typeof KeepDrafts>[0],
        createElement(YamlConfigStudio, props({ tab: "yaml", client: server.client, repo })),
      ),
    );
    return {
      rehearsal: out.includes("The files or the task changed since this was rehearsed."),
      routing: out.includes("The files or the event changed since this was tested."),
    };
  }

  it("stands while nothing changed", async () => {
    expect(await markup({})).toEqual({ rehearsal: false, routing: false });
  });
  it("is out of date after any change to the task", async () => {
    for (const change of [
      { title: "U" },
      { body: "more" },
      { labels: [] },
      { workflow: "dev@2" },
      { scenario: "a: 2" },
    ])
      expect(await markup({ sample: change })).toEqual({ rehearsal: true, routing: false });
    expect((await markup({ repo: "acme/api" })).rehearsal).toBe(true);
  });
  it("is out of date after any change to the event, one that can't be read included", async () => {
    for (const change of [
      { source: "schedule.cron" },
      { payload: '{"a":2}' },
      { payload: "{" },
      { labels: ["ci", "bug"] },
      { risk: "high" },
      { risk: "" },
    ])
      expect(await markup({ route: change })).toEqual({ rehearsal: false, routing: true });
  });
  it("is out of date after a change to the files", async () => {
    expect(await markup({ text: "two" })).toEqual({ rehearsal: true, routing: true });
  });
});

describe("the markup", () => {
  it("points a missing scanner at the pinned script and installs nothing itself", () => {
    const out = html({ onReturnToGate: () => {} });
    expect(out).toContain("scripts/ci/install-gitleaks.sh");
    expect(out).toContain("This page installs nothing");
    expect(out).toContain("Back to the check that needs it");
    expect(out).not.toMatch(/>Install/);
  });
  it("shows hooks and caches as kept, and the list as read only without a handler", () => {
    const out = html();
    for (const text of ["bun install", "nm", "kept exactly as they are"])
      expect(out).toContain(text);
    const { onEnvCopy: _, ...without } = props();
    expect(renderToStaticMarkup(createElement(YamlConfigStudio, without))).toMatch(
      /<input[^>]*disabled/,
    );
  });
  it("offers six levels in order and generates only with a real adapter", () => {
    const out = html({ tab: "yaml" });
    const at = [0, 1, 2, 3, 4, 5].map((n) => out.indexOf(`>L${n}<`));
    expect(at.every((x, i) => x > (at[i - 1] ?? 0))).toBe(true);
    expect(out).toContain("This factory can&#x27;t generate files.");
  });
  it("tells missing usage from none, and says when there is no configuration", () => {
    expect(html({ tab: "usage" })).toContain("That isn&#x27;t the same as none");
    expect(html({ tab: "yaml", client: null })).toContain("No configuration here");
  });
});
