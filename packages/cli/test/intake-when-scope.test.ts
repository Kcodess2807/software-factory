import { afterEach, describe, expect, it } from "vitest";
import { type ScopeWorld, scopeAt } from "../src/checks/cel-scope.ts";
import { run } from "../src/main.ts";
import type { ValidationReport } from "../src/validate.ts";
import type { DocEntry } from "../src/workspace.ts";
import { type TempRepo, tempRepo } from "./repos.ts";

/** `factory validate` declares what verify intake binds for a `github.pull_request` source's `when`. */
describe("an intake source's `when`", () => {
  const repos: TempRepo[] = [];
  afterEach(() => {
    for (const repo of repos.splice(0)) repo.dispose();
  });
  const problems = (source: string) => {
    const repo = tempRepo({
      ".factory/factory.yaml": `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: demo }
spec:
  intake:
    sources:
${source}
  pools:
    laptop: { providers: [{ type: docker, isolation: container }] }
  routing:
    - { default: laptop }
`,
    });
    repos.push(repo);
    const out = run(["validate", ".factory/factory.yaml", "--json"], { cwd: repo.dir });
    return (JSON.parse(out.stdout) as ValidationReport).problems
      .filter((p) => p.code.startsWith("cel-"))
      .map((p) => `${p.code}: ${p.message}`);
  };

  it("sees the pull request and the event on a github.pull_request source", () => {
    expect(
      problems(`      - type: github.pull_request
        when: "!pr.isFork && !pr.draft && pr.baseRef == 'main' && pr.headRef != '' && 'x' in pr.labels && pr.author != '' && event.type == 'github.pull_request'"`),
    ).toEqual([]);
  });

  it("doesn't see work on a github.pull_request source, which verify intake doesn't bind", () => {
    expect(
      problems(`      - type: github.pull_request
        when: "work.repo == 'acme/widgets'"`),
    ).toEqual([expect.stringMatching(/^cel-error: .*undeclared reference to 'work'/)]);
  });

  it("doesn't see pr on another source type", () => {
    expect(
      problems(`      - type: github.issue_labeled
        filter: { label: factory }
        when: "pr.isFork"`),
    ).toEqual([expect.stringMatching(/^cel-error: .*undeclared reference to 'pr'/)]);
  });

  it("sees pull_request, work, and event on github.pull_request_opened and github.pull_request_synchronized sources", () => {
    for (const type of ["github.pull_request_opened", "github.pull_request_synchronized"]) {
      expect(
        problems(`      - id: pr_intake
        type: ${type}
        filter: { repos: [acme/app] }
        when: "!pull_request.is_fork && !pull_request.draft && pull_request.number > 0 && pull_request.title != '' && pull_request.url != '' && 'review' in pull_request.labels && pull_request.author != '' && pull_request.base_ref == 'main' && pull_request.base_sha != '' && pull_request.head_ref != '' && pull_request.head_sha != '' && work.repo == 'acme/app' && event.type == '${type}'"
        admission:
          dedupe_key: "{{ work.repo }}#{{ pull_request.number }}@{{ pull_request.head_sha }}"`),
      ).toEqual([]);
    }
  });

  it("rejects unknown fields, pr, and misplaced pull_request bindings on PR work intake sources", () => {
    expect(
      problems(`      - type: github.pull_request_opened
        filter: { repos: [acme/app] }
        when: "pull_request.unknown == 'x'"`),
    ).toEqual([expect.stringMatching(/^cel-error: .*undefined field 'unknown'/)]);
    expect(
      problems(`      - type: github.pull_request_opened
        filter: { repos: [acme/app] }
        when: "!pr.isFork"`),
    ).toEqual([expect.stringMatching(/^cel-error: .*undeclared reference to 'pr'/)]);
    expect(
      problems(`      - type: github.issue_labeled
        filter: { label: factory }
        when: "!pull_request.is_fork"`),
    ).toEqual([expect.stringMatching(/^cel-error: .*undeclared reference to 'pull_request'/)]);
    expect(
      problems(`      - type: github.pull_request
        when: "!pull_request.is_fork"`),
    ).toEqual([expect.stringMatching(/^cel-error: .*undeclared reference to 'pull_request'/)]);
  });

  it("validates pull_request bindings on a WorkflowTemplate PR work intake source", () => {
    const repo = tempRepo({
      ".factory/factory.yaml": `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: demo }
spec:
  pools:
    laptop: { providers: [{ type: docker, isolation: container }] }
  routing:
    - { default: laptop }
`,
      ".factory/workflows/pr.yaml": `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: demo.pr, version: 1 }
spec:
  intake:
    sources:
      - type: github.pull_request_opened
        when: "!pull_request.is_fork && pull_request.base_ref == 'main' && work.repo == 'acme/app'"
        admission:
          dedupe_key: "{{ work.repo }}#{{ pull_request.number }}@{{ pull_request.head_sha }}"
      - type: github.pull_request_synchronized
        when: "!pull_request.draft && pull_request.head_sha != '' && event.type == 'github.pull_request_synchronized'"
  stages:
    - { id: plan, kind: agent, prompt: "plan" }
`,
    });
    repos.push(repo);
    const out = run(["validate", ".factory/workflows/pr.yaml", "--json"], { cwd: repo.dir });
    const celProblems = (JSON.parse(out.stdout) as ValidationReport).problems
      .filter((p) => p.code.startsWith("cel-"))
      .map((p) => `${p.code}: ${p.message}`);
    expect(celProblems).toEqual([]);
  });

  it("sees the runtime Jira event and work fields on a jira.issue source", () => {
    expect(
      problems(`      - id: jira_issues
        type: jira.issue
        filter: { repo: acme/app, label: factory }
        when: "event.type == 'jira.issue' && event.source == 'jira_issues' && event.externalId != '' && event.issueId != '' && event.statusId != '' && event.title != '' && event.url != '' && 'urgent' in event.labels && work.repo == 'acme/app'"`),
    ).toEqual([]);
  });

  it("rejects unknown fields, pr, and non-boolean expressions on a jira.issue source", () => {
    expect(
      problems(`      - id: jira_issues
        type: jira.issue
        filter: { repo: acme/app, label: factory }
        when: "event.unknown == 'x'"`),
    ).toEqual([expect.stringMatching(/^cel-error: .*undefined field 'unknown'/)]);
    expect(
      problems(`      - id: jira_issues
        type: jira.issue
        filter: { repo: acme/app, label: factory }
        when: "pr.isFork"`),
    ).toEqual([expect.stringMatching(/^cel-error: .*undeclared reference to 'pr'/)]);
    expect(
      problems(`      - id: jira_issues
        type: jira.issue
        filter: { repo: acme/app, label: factory }
        when: "event.title"`),
    ).toEqual([expect.stringMatching(/^cel-error: .*bool/)]);
  });

  it("validates all supported Jira event bindings on a WorkflowTemplate intake source", () => {
    const repo = tempRepo({
      ".factory/factory.yaml": `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: demo }
spec:
  pools:
    laptop: { providers: [{ type: docker, isolation: container }] }
  routing:
    - { default: laptop }
`,
      ".factory/workflows/jira.yaml": `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: demo.jira, version: 1 }
spec:
  intake:
    sources:
      - type: jira.issue
        when: "event.type == 'jira.issue' && event.source == 'jira_issues' && event.externalId != '' && event.issueId != '' && event.statusId != '' && event.title != '' && event.url != '' && 'urgent' in event.labels && work.repo == 'acme/app'"
  stages:
    - { id: plan, kind: agent, prompt: "plan" }
`,
    });
    repos.push(repo);
    const out = run(["validate", ".factory/workflows/jira.yaml", "--json"], { cwd: repo.dir });
    const celProblems = (JSON.parse(out.stdout) as ValidationReport).problems
      .filter((p) => p.code.startsWith("cel-"))
      .map((p) => `${p.code}: ${p.message}`);
    expect(celProblems).toEqual([]);
  });

  it("indexes raw spec.intake.sources on a WorkflowTemplate even when extends shifts effective source indexes", () => {
    const makeEntry = (rawSources: unknown[]): DocEntry =>
      ({
        file: ".factory/workflows/child.yaml",
        abs: "/tmp/.factory/workflows/child.yaml",
        dirKind: "WorkflowTemplate",
        kind: "WorkflowTemplate",
        data: {
          apiVersion: "factory/v1beta1",
          kind: "WorkflowTemplate",
          metadata: { name: "demo.child", version: 1 },
          spec: {
            extends: "demo.base@1",
            intake: { sources: rawSources },
          },
        },
        typed: {
          spec: {
            extends: "demo.base@1",
            intake: { sources: rawSources },
          },
        },
        index: 0,
        name: "demo.child",
        parsed: true,
      }) as unknown as DocEntry;

    const makeWorld = (entry: DocEntry, effectiveSources: unknown[]): ScopeWorld => {
      const effective = new Map();
      effective.set(entry, {
        spec: { intake: { sources: effectiveSources } },
        typed: { intake: { sources: effectiveSources } },
      });
      return {
        ws: {
          root: "/tmp/.factory",
          rootDisplay: ".factory",
          entries: [entry],
          otherFiles: new Set(),
          problems: [],
          single: true,
        },
        effective,
      };
    };

    const jiraAtRaw0 = makeEntry([{ type: "jira.issue", when: "event.issueId != ''" }]);
    const jiraWorld = makeWorld(jiraAtRaw0, [
      { type: "github.issue_labeled", when: "event.type == 'github.issue_labeled'" },
      { type: "jira.issue", when: "event.issueId != ''" },
    ]);
    const jiraScope = scopeAt(jiraWorld, jiraAtRaw0, "WorkflowTemplate", [
      "spec",
      "intake",
      "sources",
      0,
      "when",
    ]);
    expect(jiraScope.variables.event).toEqual({
      type: "string",
      source: "string",
      externalId: "string",
      issueId: "string",
      statusId: "string",
      title: "string",
      url: "string",
      labels: ["string"],
    });
    expect(jiraScope.variables.work).toBeDefined();

    const ghAtRaw0 = makeEntry([{ type: "github.issue_labeled", when: "event.type != ''" }]);
    const ghWorld = makeWorld(ghAtRaw0, [{ type: "jira.issue", when: "event.issueId != ''" }]);
    const ghScope = scopeAt(ghWorld, ghAtRaw0, "WorkflowTemplate", [
      "spec",
      "intake",
      "sources",
      0,
      "when",
    ]);
    expect(ghScope.variables.event).not.toHaveProperty("issueId");
    expect(ghScope.variables.work).toBeDefined();
  });
});
