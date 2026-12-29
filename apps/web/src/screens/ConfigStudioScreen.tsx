/**
 * Turnkey Web Config Studio (/config, ADR-0028).
 *
 * Browse and edit `.factory/` files (factory.yaml, ModelRouters, workflows, agents, benchmarks),
 * validate offline against v1beta1 schemas with live plan diffs, rehearse a sample work item
 * through the unsaved draft with the real workflow simulator, test intake & router filters with
 * zero silent drops, and save via atomic apply or Git PR proposal. The header shows when files
 * saved on disk differ from what the running coordinator loaded at startup.
 */
import type {
  ConfigApplyResponse,
  ConfigSaveMode,
  ConfigTestFilterResponse,
  ConfigValidateResponse,
} from "@agentrail/contracts";
import { useEffect, useMemo, useState } from "react";
import { EmptyState } from "../components/ui/empty-state.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import type {
  ConfigRehearsal,
  ConfigRehearseResponse,
  ConfigRevisionStatus,
  ConfigTreeWithRevision,
} from "../data/config-rehearse.ts";
import { useFactory } from "../data/react.tsx";
import {
  addRouterRule,
  buildPromoteConfigPatch,
  defaultRouterDraft,
  groupConfigTree,
  newAgentTemplate,
  newBenchmarkTemplate,
  readRouterForm,
  routerTarget,
  serializeRouterDraft,
  setRouterDefaultHarness,
  setRouterDefaultModel,
  setRouterName,
  setRouterRule,
  setRouterStrategy,
} from "../model/config-studio.ts";
import "../styles/studio-benchmarks.css";

type StudioTab = "code" | "router-form" | "simulator";

/** Scenarios in `factory simulate --scenario` YAML, as starting points for a rehearsal. */
const SCENARIO_PRESETS: { id: string; label: string; yaml: string }[] = [
  { id: "happy", label: "Everything passes (no scenario)", yaml: "" },
  { id: "high-risk", label: "Triage says high risk", yaml: "triage:\n  risk: high\n" },
  { id: "gate-retry", label: "Gates fail once, then pass", yaml: "gates: [failed, satisfied]\n" },
  {
    id: "changes",
    label: "Reviewer asks for changes once",
    yaml: "approvals:\n  review: [request_changes, approve]\n",
  },
];

const splitLabels = (text: string) =>
  text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/** The header badge: whether the running coordinator has the configuration saved on disk. */
function RevisionBadge({ revision }: { revision: ConfigRevisionStatus }) {
  if (revision.inSync) {
    return (
      <span
        className="sf-studio__revision"
        data-in-sync="true"
        title={`Running ${revision.running} since ${revision.loadedAt}`}
      >
        Running config matches saved files
      </span>
    );
  }
  const n = revision.changedPaths.length;
  return (
    <span
      className="sf-studio__revision"
      data-in-sync="false"
      title={`Changed since the coordinator started (${revision.loadedAt}):\n${revision.changedPaths.join("\n")}`}
    >
      Saved on disk, not running yet: restart the coordinator to activate ({n} file
      {n === 1 ? "" : "s"})
    </span>
  );
}

/** Stage-by-stage path, approval stops, gate passes and retries of one rehearsal. */
function RehearsalResult({ r }: { r: ConfigRehearsal }) {
  const tier = r.risk.at(-1);
  const stops = new Set(r.approvals.map((a) => `${a.stage}#${a.attempt}`));
  return (
    <div className="sf-stack">
      <div className={r.status === "succeeded" ? "sf-studio__banner-ok" : "sf-studio__diag"}>
        <strong className="sf-mono">
          {r.workflow.name}@{r.workflow.version}
        </strong>{" "}
        ({r.workflow.file}) on {r.workItem.repo}: risk <strong>{tier?.tier ?? "low"}</strong>
        {tier ? ` (set by ${tier.setBy})` : ""}, result <strong>{r.status}</strong>
        {r.blocked
          ? ` at ${r.blocked.stage ?? "the run"}: ${r.blocked.detail || r.blocked.reason}`
          : ""}
        {r.reason && !r.blocked ? ` (${r.reason})` : ""}
      </div>

      <div>
        <strong>Stages</strong>
        <ol className="sf-studio__path" aria-label="Rehearsed stage path">
          {r.stages.map((s, i) => (
            <li
              // Stages repeat across attempts; the position keeps keys unique.
              // biome-ignore lint/suspicious/noArrayIndexKey: path order is the identity
              key={`${s.stage}-${s.attempt}-${i}`}
              className="sf-studio__step"
              data-entered={s.entered}
              data-stop={stops.has(`${s.stage}#${s.attempt}`)}
            >
              <span className="sf-mono">
                {i + 1}. {s.stage}
                {s.entered && s.attempt > 1 ? ` #${s.attempt}` : ""}
              </span>
              <span className="sf-muted">
                {s.entered ? (s.kind ?? "") : `skipped: ${s.skippedReason ?? "skipped"}`}
              </span>
            </li>
          ))}
        </ol>
      </div>

      <div>
        <strong>Approval stops</strong>
        {r.approvals.length === 0 ? (
          <p className="sf-muted">No stage waits for people on this path.</p>
        ) : (
          <div className="sf-bench__table-wrap">
            <table className="sf-bench__table">
              <thead>
                <tr>
                  <th>Stage</th>
                  <th>Policy</th>
                  <th>Needs</th>
                  <th>Who can approve</th>
                  <th>Excluded</th>
                  <th>Outcome</th>
                </tr>
              </thead>
              <tbody>
                {r.approvals.map((a) => (
                  <tr key={`${a.stage}-${a.attempt}-${a.policy}`}>
                    <td className="sf-mono">{a.stage}</td>
                    <td className="sf-mono">{a.policy}</td>
                    <td>{a.required.map((q) => `${q.count} from ${q.group}`).join(", ") || "—"}</td>
                    <td>
                      {a.approvers.join(", ") || "—"}
                      {a.required.some((q) => q.eligible.length > 0) && (
                        <div className="sf-muted sf-mono">
                          eligible: {a.required.flatMap((q) => q.eligible).join(", ")}
                        </div>
                      )}
                    </td>
                    <td>{[...a.excludes, ...a.excluded].join(", ") || "—"}</td>
                    <td>
                      {a.blocked ? (
                        <span className="sf-bench__pill sf-bench__pill--fail" title={a.blocked}>
                          blocked
                        </span>
                      ) : a.decision ? (
                        <span className="sf-bench__pill sf-bench__pill--pass">
                          {a.decision}
                          {a.decidedBy ? ` by ${a.decidedBy}` : ""}
                        </span>
                      ) : (
                        <span className="sf-bench__pill sf-bench__pill--wait">waiting</span>
                      )}
                      {a.blocked && <div className="sf-muted">{a.blocked}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {r.gatePasses.length > 0 && (
        <div>
          <strong>Gate passes</strong>
          <div className="sf-bench__table-wrap">
            <table className="sf-bench__table">
              <thead>
                <tr>
                  <th>Stage</th>
                  <th>Outcome</th>
                  <th>Gates</th>
                </tr>
              </thead>
              <tbody>
                {r.gatePasses.map((g, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: passes are listed in log order
                  <tr key={`${g.stage}-${g.attempt}-${i}`}>
                    <td className="sf-mono">
                      {g.stage} #{g.attempt}
                    </td>
                    <td>
                      <span
                        className={`sf-bench__pill ${g.outcome === "satisfied" ? "sf-bench__pill--pass" : "sf-bench__pill--fail"}`}
                      >
                        {g.outcome}
                      </span>
                      {g.stoppedAt ? <span className="sf-muted"> at {g.stoppedAt}</span> : null}
                    </td>
                    <td className="sf-mono">
                      {g.results.map((x) => `${x.gate}: ${x.result}`).join(", ")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {r.retries.length > 0 && (
        <div>
          <strong>Retries</strong>
          <ul>
            {r.retries.map((x) => (
              <li key={`${x.stage}-${x.attempt}`} className="sf-mono">
                {x.stage} #{x.attempt}: {x.cause}
                {x.gate ? ` (${x.gate})` : ""}
              </li>
            ))}
          </ul>
        </div>
      )}

      <p className="sf-muted">
        {r.eventCount} events a real run would record.{" "}
        {r.replayMatches
          ? "Replaying the log gives the same run."
          : "Replaying the log gives a different run: this is an engine bug, please report it."}
      </p>
    </div>
  );
}

export interface ConfigStudioProps {
  promote?: string;
}

export function ConfigStudioScreen({ promote }: ConfigStudioProps) {
  const { client } = useFactory();
  const studio = client.configStudio;
  const [tree, setTree] = useState<ConfigTreeWithRevision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activePath, setActivePath] = useState<string>("");
  /** The file the editor's text was read from; empty for a new one. */
  const [openedPath, setOpenedPath] = useState<string>("");
  const [content, setContent] = useState<string>("");
  const [dirty, setDirty] = useState(false);
  const [tab, setTab] = useState<StudioTab>("code");
  const [validation, setValidation] = useState<ConfigValidateResponse | null>(null);
  const [saveMode, setSaveMode] = useState<ConfigSaveMode>("atomic");
  const [prBranch, setPrBranch] = useState("");
  const [prTitle, setPrTitle] = useState("");
  const [saveResult, setSaveResult] = useState<ConfigApplyResponse | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Filter & Router simulator state
  const [simSource, setSimSource] = useState("github.issue");
  const [simLabels, setSimLabels] = useState("bug");
  const [simRisk, setSimRisk] = useState<"low" | "medium" | "high">("high");
  const [simRetry, setSimRetry] = useState(0);
  const [simLines, setSimLines] = useState(120);
  const [simResult, setSimResult] = useState<ConfigTestFilterResponse | null>(null);

  // Draft rehearsal state
  const [rehTitle, setRehTitle] = useState("Fix checkout rounding error");
  const [rehLabels, setRehLabels] = useState("bug");
  const [rehWorkflow, setRehWorkflow] = useState("");
  const [rehScenario, setRehScenario] = useState("");
  const [rehResult, setRehResult] = useState<ConfigRehearseResponse | null>(null);
  const [rehError, setRehError] = useState<string | null>(null);

  const grouped = useMemo(() => groupConfigTree(tree?.entries ?? []), [tree]);
  const routerForm = useMemo(() => readRouterForm(content), [content]);
  const target = routerForm ? routerTarget(routerForm.name, tree?.entries ?? []) : openedPath;
  const replaces = tree?.entries.some((entry) => entry.path === target);

  async function openFile(path: string) {
    if (!studio) return;
    const res = await studio.readFile(path);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setActivePath(res.value.path);
    setOpenedPath(res.value.path);
    setContent(res.value.content);
    setDirty(false);
    setValidation(null);
    setSaveResult(null);
    setSaveError(null);
  }

  async function loadTree(selectPath?: string) {
    if (!studio) return;
    const res = await studio.tree();
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setTree(res.value);
    setSaveMode(res.value.defaultMode);
    if (selectPath) {
      await openFile(selectPath);
    } else if (!activePath && res.value.entries.length > 0) {
      const preferred =
        res.value.entries.find((e) => e.category === "routers")?.path ?? res.value.entries[0]!.path;
      await openFile(preferred);
    }
  }

  useEffect(() => {
    if (!studio) return;
    let cancelled = false;
    void studio.tree().then(async (res) => {
      if (cancelled) return;
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setTree(res.value);
      setSaveMode(res.value.defaultMode);
      if (res.value.entries.length > 0) {
        const preferred =
          res.value.entries.find((e) => e.category === "routers")?.path ??
          res.value.entries[0]?.path;
        if (preferred) {
          const loaded = await studio.readFile(preferred);
          if (!cancelled && loaded.ok) {
            setActivePath(loaded.value.path);
            setOpenedPath(loaded.value.path);
            setContent(loaded.value.content);
            setDirty(false);
          }
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [studio]);

  useEffect(() => {
    if (!promote) return;
    const [variantId, kind, target] = promote.split(":");
    const patch = buildPromoteConfigPatch({
      variantId: variantId || "winner",
      label: variantId || "Benchmark winner",
      ...(kind === "router" ? { router: target } : { model: target }),
    });
    setActivePath(patch.path);
    setContent(patch.content);
    setDirty(true);
    setTab("code");
  }, [promote]);

  if (!studio) {
    return (
      <div className="sf-page">
        <header className="sf-page__head">
          <h1>Config Studio</h1>
        </header>
        <EmptyState
          title="Config Studio is unavailable on this connection"
          text="Connect to a local or hosted factory coordinator with Config Studio enabled."
          tall
        />
      </div>
    );
  }

  if (error && !tree) {
    return (
      <div className="sf-page">
        <header className="sf-page__head">
          <h1>Config Studio</h1>
        </header>
        <EmptyState title="Couldn't load .factory configuration" text={error} tall />
      </div>
    );
  }

  if (!tree) {
    return (
      <div className="sf-page">
        <header className="sf-page__head">
          <h1>Config Studio</h1>
        </header>
        <Skeleton height={320} />
      </div>
    );
  }

  async function handleValidate() {
    if (!studio || !activePath) return;
    setBusy(true);
    setSaveError(null);
    const res = await studio.validate({
      files: [{ path: activePath, content }],
      checkTeamPolicy: true,
    });
    setBusy(false);
    if (!res.ok) {
      setSaveError(res.error);
      return;
    }
    setValidation(res.value);
  }

  async function handleSave() {
    if (!studio || !activePath) return;
    setBusy(true);
    setSaveError(null);
    setSaveResult(null);
    const res = await studio.apply({
      mode: saveMode,
      files: [{ path: activePath, content }],
      ...(saveMode === "pr" && prBranch.trim() ? { branch: prBranch.trim() } : {}),
      ...(saveMode === "pr" && prTitle.trim() ? { prTitle: prTitle.trim() } : {}),
    });
    setBusy(false);
    if (!res.ok) {
      setSaveError(res.error);
      return;
    }
    setSaveResult(res.value);
    if (saveMode === "atomic") {
      setDirty(false);
      await loadTree(activePath);
    }
  }

  async function handleRehearse() {
    if (!studio) return;
    setBusy(true);
    setRehError(null);
    const res = await studio.rehearse({
      title: rehTitle.trim() || "Sample work item",
      labels: splitLabels(rehLabels),
      ...(rehWorkflow.trim() ? { workflow: rehWorkflow.trim() } : {}),
      ...(rehScenario.trim() ? { scenario: rehScenario } : {}),
      ...(dirty && activePath ? { files: [{ path: activePath, content }] } : {}),
    });
    setBusy(false);
    if (res.ok) setRehResult(res.value);
    else setRehError(res.error);
  }

  async function handleSimulate() {
    if (!studio) return;
    setBusy(true);
    const labels = splitLabels(simLabels);
    const res = await studio.testFilter({
      source: simSource,
      payload: { title: "Simulated work item", labels },
      workItem: { riskTier: simRisk, labels, domain: "software" },
      stage: {
        id: "implement",
        attempt: simRetry + 1,
        retryCount: simRetry,
        priorGateFailures: simRetry,
      },
      diff: { filesChanged: 3, linesChanged: simLines, paths: ["src/auth.ts"] },
      ...(dirty && activePath ? { overrides: [{ path: activePath, content }] } : {}),
    });
    setBusy(false);
    if (res.ok) setSimResult(res.value);
    else setSaveError(res.error);
  }

  function createNewFile(kind: "router" | "agent" | "benchmark") {
    setOpenedPath("");
    if (kind === "router") {
      const draft = defaultRouterDraft("tiered-coding");
      setActivePath(routerTarget(draft.name, tree?.entries ?? []));
      setContent(serializeRouterDraft(draft));
      setDirty(true);
      setTab("router-form");
    } else if (kind === "agent") {
      setActivePath("agents/reviewer.md");
      setContent(newAgentTemplate("reviewer", "coding-tier"));
      setDirty(true);
      setTab("code");
    } else {
      setActivePath("benchmarks/issue-to-pr-bench.yaml");
      setContent(newBenchmarkTemplate("issue-to-pr-bench"));
      setDirty(true);
      setTab("code");
    }
    setValidation(null);
    setSaveResult(null);
  }

  function editRouterFile(next: string) {
    setContent(next);
    setDirty(true);
  }

  function renameRouter(name: string) {
    editRouterFile(setRouterName(content, name));
    setActivePath(routerTarget(name, tree?.entries ?? []));
  }

  return (
    <div className="sf-page">
      <header className="sf-page__head">
        <div>
          <h1>Config Studio</h1>
          <p className="sf-muted">
            Edit <code>.factory/</code> definitions with offline v1beta1 validation, draft
            rehearsal, live intake &amp; model-router simulation, and atomic apply or Git PR
            proposals.
          </p>
        </div>
        {tree.revision && <RevisionBadge revision={tree.revision} />}
      </header>

      <div className="sf-studio">
        <aside className="sf-studio__sidebar">
          <div className="sf-studio__actions">
            <button
              type="button"
              className="sf-studio__btn"
              onClick={() => createNewFile("router")}
            >
              + Router
            </button>
            <button type="button" className="sf-studio__btn" onClick={() => createNewFile("agent")}>
              + Agent
            </button>
            <button
              type="button"
              className="sf-studio__btn"
              onClick={() => createNewFile("benchmark")}
            >
              + Benchmark
            </button>
          </div>
          {grouped.map((group) => (
            <div key={group.category}>
              <div className="sf-studio__group-title">{group.label}</div>
              <div className="sf-studio__file-list">
                {group.entries.map((entry) => (
                  <button
                    key={entry.path}
                    type="button"
                    className="sf-studio__file-btn"
                    data-active={entry.path === activePath}
                    onClick={() => void openFile(entry.path)}
                  >
                    <span className="sf-mono">{entry.path.replace(/^[^/]+\//, "")}</span>
                  </button>
                ))}
              </div>
            </div>
          ))}
        </aside>

        <section className="sf-studio__panel sf-stack">
          <div className="sf-studio__toolbar">
            <div className="sf-studio__tabs" role="tablist">
              <button
                type="button"
                role="tab"
                className="sf-studio__tab"
                data-active={tab === "code"}
                onClick={() => setTab("code")}
              >
                YAML / Markdown
              </button>
              <button
                type="button"
                role="tab"
                className="sf-studio__tab"
                data-active={tab === "router-form"}
                onClick={() => setTab("router-form")}
              >
                Model Router Builder
              </button>
              <button
                type="button"
                role="tab"
                className="sf-studio__tab"
                data-active={tab === "simulator"}
                onClick={() => setTab("simulator")}
              >
                Rehearse &amp; Test Filters
              </button>
            </div>
            <span className="sf-mono sf-muted">
              .factory/{activePath || "(select a file)"} {dirty ? "· unsaved" : ""}
            </span>
          </div>

          {tab === "code" && (
            <div className="sf-stack">
              <div className="sf-studio__field">
                <label htmlFor="sf-config-path">Path inside .factory/</label>
                <input
                  id="sf-config-path"
                  className="sf-studio__input sf-mono"
                  value={activePath}
                  onChange={(e) => {
                    setActivePath(e.target.value);
                    setDirty(true);
                  }}
                />
              </div>
              <textarea
                aria-label="Configuration file editor"
                className="sf-studio__editor"
                value={content}
                onChange={(e) => {
                  setContent(e.target.value);
                  setDirty(true);
                }}
                spellCheck={false}
              />
            </div>
          )}

          {target !== openedPath && (replaces || openedPath) && (
            <div className="sf-studio__diag">
              {replaces ? (
                <>
                  <code>.factory/{target}</code> already holds a router with this name. Applying
                  replaces it.
                </>
              ) : (
                <>
                  Applying creates <code>.factory/{target}</code>.
                </>
              )}
              {openedPath && (
                <>
                  {" "}
                  <code>.factory/{openedPath}</code> stays as it is.
                </>
              )}
            </div>
          )}

          {tab === "router-form" && !routerForm && (
            <EmptyState
              title="No router to show here"
              text="Open a router from the list or add one with + Router. A router in JSON, or with YAML errors, aliases or merge keys, can only be edited in the YAML tab."
            />
          )}

          {tab === "router-form" && routerForm && (
            <div className="sf-studio__form">
              <div className="sf-studio__grid2">
                <div className="sf-studio__field">
                  <label htmlFor="rf-name">Router name</label>
                  <input
                    id="rf-name"
                    className="sf-studio__input sf-mono"
                    value={routerForm.name}
                    onChange={(e) => renameRouter(e.target.value)}
                  />
                </div>
                <div className="sf-studio__field">
                  <label htmlFor="rf-strategy">Strategy</label>
                  <select
                    id="rf-strategy"
                    className="sf-studio__select"
                    value={routerForm.strategy}
                    onChange={(e) =>
                      editRouterFile(
                        setRouterStrategy(
                          content,
                          e.target.value === "classifier" ? "classifier" : "rules",
                        ),
                      )
                    }
                  >
                    <option value="rules">Deterministic CEL rules (offline replayable)</option>
                    <option value="classifier">Bounded LLM classifier (fail-closed default)</option>
                  </select>
                </div>
              </div>

              <div className="sf-studio__grid2">
                <div className="sf-studio__field">
                  <label htmlFor="rf-default-model">Default concrete model</label>
                  <input
                    id="rf-default-model"
                    className="sf-studio__input sf-mono"
                    value={routerForm.defaultModel}
                    onChange={(e) => editRouterFile(setRouterDefaultModel(content, e.target.value))}
                  />
                </div>
                <div className="sf-studio__field">
                  <label htmlFor="rf-default-harness">Default harness (optional)</label>
                  <input
                    id="rf-default-harness"
                    className="sf-studio__input sf-mono"
                    placeholder="claude-code, codex, gemini-cli"
                    value={routerForm.defaultHarness}
                    onChange={(e) =>
                      editRouterFile(setRouterDefaultHarness(content, e.target.value))
                    }
                  />
                </div>
              </div>

              <div className="sf-stack">
                <div className="sf-studio__toolbar">
                  <strong>Ordered CEL rules (first match wins)</strong>
                  <button
                    type="button"
                    className="sf-studio__btn"
                    onClick={() => editRouterFile(addRouterRule(content))}
                  >
                    + Add rule
                  </button>
                </div>
                {routerForm.rules.map((rule, idx) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: rules are positional, and their ids are edited here
                  <div key={idx} className="sf-studio__rule-card">
                    <div className="sf-studio__grid2">
                      <div className="sf-studio__field">
                        <label htmlFor={`rule-id-${idx}`}>Rule ID</label>
                        <input
                          id={`rule-id-${idx}`}
                          className="sf-studio__input sf-mono"
                          value={rule.id}
                          onChange={(e) =>
                            editRouterFile(setRouterRule(content, idx, "id", e.target.value))
                          }
                        />
                      </div>
                      <div className="sf-studio__field">
                        <label htmlFor={`rule-model-${idx}`}>Target model</label>
                        <input
                          id={`rule-model-${idx}`}
                          className="sf-studio__input sf-mono"
                          value={rule.model}
                          onChange={(e) =>
                            editRouterFile(setRouterRule(content, idx, "model", e.target.value))
                          }
                        />
                      </div>
                    </div>
                    <div className="sf-studio__field">
                      <label htmlFor={`rule-when-${idx}`}>
                        When (CEL expression over work, risk, change, stage)
                      </label>
                      <textarea
                        id={`rule-when-${idx}`}
                        className="sf-studio__input sf-mono"
                        rows={rule.when.split("\n").length}
                        value={rule.when}
                        onChange={(e) =>
                          editRouterFile(setRouterRule(content, idx, "when", e.target.value))
                        }
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === "simulator" && (
            <div className="sf-stack">
              <section className="sf-studio__section" aria-labelledby="reh-heading">
                <div>
                  <strong id="reh-heading">Rehearse draft</strong>
                  <p className="sf-muted">
                    Walk a sample work item through the workflow with the real simulator: which
                    stages run or are skipped, where it stops for approval and who can approve.
                    Nothing runs and nothing is saved.{" "}
                    {dirty && activePath ? (
                      <>
                        Uses your unsaved edit to <code>.factory/{activePath}</code>.
                      </>
                    ) : (
                      "No unsaved edits: rehearses the files saved on disk."
                    )}
                  </p>
                </div>
                <div className="sf-studio__grid2">
                  <div className="sf-studio__field">
                    <label htmlFor="reh-title">Sample title</label>
                    <input
                      id="reh-title"
                      className="sf-studio__input"
                      value={rehTitle}
                      onChange={(e) => setRehTitle(e.target.value)}
                    />
                  </div>
                  <div className="sf-studio__field">
                    <label htmlFor="reh-labels">Labels (comma-separated)</label>
                    <input
                      id="reh-labels"
                      className="sf-studio__input sf-mono"
                      value={rehLabels}
                      onChange={(e) => setRehLabels(e.target.value)}
                    />
                  </div>
                  <div className="sf-studio__field">
                    <label htmlFor="reh-workflow">Workflow (optional)</label>
                    <input
                      id="reh-workflow"
                      className="sf-studio__input sf-mono"
                      placeholder="the workflow issue intake starts"
                      value={rehWorkflow}
                      onChange={(e) => setRehWorkflow(e.target.value)}
                    />
                  </div>
                  <div className="sf-studio__field">
                    <label htmlFor="reh-preset">Scenario</label>
                    <select
                      id="reh-preset"
                      className="sf-studio__select"
                      value={SCENARIO_PRESETS.find((p) => p.yaml === rehScenario)?.id ?? "custom"}
                      onChange={(e) => {
                        const preset = SCENARIO_PRESETS.find((p) => p.id === e.target.value);
                        if (preset) setRehScenario(preset.yaml);
                      }}
                    >
                      {SCENARIO_PRESETS.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label}
                        </option>
                      ))}
                      <option value="custom" disabled>
                        Custom (edited below)
                      </option>
                    </select>
                  </div>
                </div>
                <div className="sf-studio__field">
                  <label htmlFor="reh-scenario">
                    Scenario YAML (as <code>factory simulate --scenario</code>: triage, gates,
                    approvals, agents, effects)
                  </label>
                  <textarea
                    id="reh-scenario"
                    className="sf-studio__input sf-mono sf-studio__textarea"
                    placeholder="Empty: triage says low risk, every gate passes, every approval approves."
                    value={rehScenario}
                    onChange={(e) => setRehScenario(e.target.value)}
                    spellCheck={false}
                  />
                </div>
                <div>
                  <button
                    type="button"
                    className="sf-studio__btn sf-studio__btn--primary"
                    disabled={busy}
                    onClick={() => void handleRehearse()}
                  >
                    {dirty && activePath ? "Rehearse draft" : "Rehearse saved config"}
                  </button>
                </div>
                {rehError && <div className="sf-studio__diag">{rehError}</div>}
                {rehResult && !rehResult.ok && (
                  <div className="sf-stack">
                    {rehResult.diagnostics.map((d) => (
                      <div
                        key={`${d.path}:${d.pointer}:${d.code}:${d.message}`}
                        className="sf-studio__diag"
                      >
                        <strong className="sf-mono">{d.path}</strong> {d.pointer} — {d.message}
                      </div>
                    ))}
                  </div>
                )}
                {rehResult?.rehearsal && <RehearsalResult r={rehResult.rehearsal} />}
              </section>

              <section className="sf-studio__section" aria-labelledby="sim-heading">
                <strong id="sim-heading">Intake filters &amp; model routers</strong>
                <div className="sf-studio__grid2">
                  <div className="sf-studio__field">
                    <label htmlFor="sim-source">Inbound source</label>
                    <select
                      id="sim-source"
                      className="sf-studio__select"
                      value={simSource}
                      onChange={(e) => setSimSource(e.target.value)}
                    >
                      <option value="github.issue">github.issue</option>
                      <option value="github.pull_request">github.pull_request</option>
                      <option value="linear.issue">linear.issue</option>
                      <option value="jira.issue">jira.issue</option>
                      <option value="slack.message">slack.message</option>
                      <option value="pagerduty.incident">pagerduty.incident</option>
                      <option value="sentry.alert">sentry.alert</option>
                    </select>
                  </div>
                  <div className="sf-studio__field">
                    <label htmlFor="sim-labels">Labels (comma-separated)</label>
                    <input
                      id="sim-labels"
                      className="sf-studio__input sf-mono"
                      value={simLabels}
                      onChange={(e) => setSimLabels(e.target.value)}
                    />
                  </div>
                  <div className="sf-studio__field">
                    <label htmlFor="sim-risk">Risk tier</label>
                    <select
                      id="sim-risk"
                      className="sf-studio__select"
                      value={simRisk}
                      onChange={(e) => setSimRisk(e.target.value as "low" | "medium" | "high")}
                    >
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                    </select>
                  </div>
                  <div className="sf-studio__field">
                    <label htmlFor="sim-retry">Prior gate retries</label>
                    <input
                      id="sim-retry"
                      type="number"
                      min={0}
                      max={10}
                      className="sf-studio__input sf-mono"
                      value={simRetry}
                      onChange={(e) => setSimRetry(Number(e.target.value) || 0)}
                    />
                  </div>
                  <div className="sf-studio__field">
                    <label htmlFor="sim-lines">Diff lines changed</label>
                    <input
                      id="sim-lines"
                      type="number"
                      min={0}
                      className="sf-studio__input sf-mono"
                      value={simLines}
                      onChange={(e) => setSimLines(Number(e.target.value) || 0)}
                    />
                  </div>
                </div>
                <div>
                  <button
                    type="button"
                    className="sf-studio__btn sf-studio__btn--primary"
                    disabled={busy}
                    onClick={() => void handleSimulate()}
                  >
                    Run filter &amp; router simulation
                  </button>
                </div>
                {simResult && (
                  <div className="sf-stack">
                    <div>
                      <strong>Intake match log (zero silent drops)</strong>
                      <div className="sf-bench__table-wrap">
                        <table className="sf-bench__table">
                          <thead>
                            <tr>
                              <th>Intake ID</th>
                              <th>Source</th>
                              <th>Workflow</th>
                              <th>Result</th>
                              <th>Reason</th>
                            </tr>
                          </thead>
                          <tbody>
                            {simResult.matches.map((m) => (
                              <tr key={m.id}>
                                <td className="sf-mono">{m.id}</td>
                                <td className="sf-mono">{m.sourceType}</td>
                                <td className="sf-mono">{m.workflow}</td>
                                <td>
                                  <span
                                    className={`sf-bench__pill ${m.matched ? "sf-bench__pill--pass" : "sf-bench__pill--fail"}`}
                                  >
                                    {m.matched ? "matched" : "skipped"}
                                  </span>
                                </td>
                                <td>{m.reasons.join("; ")}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                    <div>
                      <strong>ModelRouter decisions</strong>
                      <div className="sf-bench__table-wrap">
                        <table className="sf-bench__table">
                          <thead>
                            <tr>
                              <th>Router</th>
                              <th>Route</th>
                              <th>Resolved model</th>
                              <th>Reason</th>
                            </tr>
                          </thead>
                          <tbody>
                            {simResult.routers.map((r) => (
                              <tr key={r.router}>
                                <td className="sf-mono">{r.router}</td>
                                <td className="sf-mono">{r.decision?.matchedRoute ?? "refused"}</td>
                                <td className="sf-mono">{r.decision?.resolvedModel ?? "—"}</td>
                                <td>{r.decision?.reason ?? r.error}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </div>
                )}
              </section>
            </div>
          )}

          {/* Validation & Save Bar */}
          {tab !== "simulator" && (
            <div className="sf-stack">
              <div className="sf-studio__toolbar">
                <div className="sf-studio__actions">
                  <button
                    type="button"
                    className="sf-studio__btn"
                    disabled={busy || !activePath}
                    onClick={() => void handleValidate()}
                  >
                    Validate &amp; plan diff
                  </button>
                  <select
                    aria-label="Save mode"
                    className="sf-studio__select"
                    style={{ width: "auto" }}
                    value={saveMode}
                    onChange={(e) => setSaveMode(e.target.value as ConfigSaveMode)}
                    disabled={!tree.writable}
                  >
                    <option value="atomic">Atomic apply to .factory/</option>
                    <option value="pr">Propose as Git PR</option>
                  </select>
                  <button
                    type="button"
                    className="sf-studio__btn sf-studio__btn--primary"
                    disabled={busy || !tree.writable || !activePath}
                    onClick={() => void handleSave()}
                  >
                    {saveMode === "pr" ? "Propose PR" : "Apply atomically"}
                  </button>
                </div>
              </div>

              {saveMode === "pr" && (
                <div className="sf-studio__grid2">
                  <div className="sf-studio__field">
                    <label htmlFor="pr-branch">PR branch (optional)</label>
                    <input
                      id="pr-branch"
                      className="sf-studio__input sf-mono"
                      placeholder="factory/update-router"
                      value={prBranch}
                      onChange={(e) => setPrBranch(e.target.value)}
                    />
                  </div>
                  <div className="sf-studio__field">
                    <label htmlFor="pr-title">PR title (optional)</label>
                    <input
                      id="pr-title"
                      className="sf-studio__input"
                      placeholder="chore(factory): update model router"
                      value={prTitle}
                      onChange={(e) => setPrTitle(e.target.value)}
                    />
                  </div>
                </div>
              )}

              {saveError && <div className="sf-studio__diag">{saveError}</div>}
              {saveResult && (
                <div className="sf-studio__banner-ok">
                  {saveResult.mode === "pr"
                    ? `Prepared PR proposal on branch ${saveResult.pr?.branch ?? "factory/config"}${saveResult.pr?.url ? ` (${saveResult.pr.url})` : ""}.`
                    : saveResult.changed
                      ? `Applied ${saveResult.changes.filter((c) => c.action !== "unchanged").length} file(s) atomically to .factory/.`
                      : "No changes to apply."}
                </div>
              )}

              {validation && (
                <div className="sf-stack">
                  {validation.ok ? (
                    <div className="sf-studio__banner-ok">
                      Valid against factory/v1beta1 schemas and router CEL checks.
                    </div>
                  ) : (
                    validation.diagnostics.map((d) => (
                      <div
                        key={`${d.path}:${d.pointer}:${d.code}:${d.message}`}
                        className="sf-studio__diag"
                      >
                        <strong className="sf-mono">{d.path}</strong> {d.pointer} — {d.message}
                      </div>
                    ))
                  )}
                  {validation.changes.map(
                    (ch) =>
                      ch.diff && (
                        <div key={ch.path}>
                          <div className="sf-studio__group-title">
                            Plan diff · {ch.path} ({ch.action})
                          </div>
                          <pre className="sf-studio__diff">{ch.diff}</pre>
                        </div>
                      ),
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
