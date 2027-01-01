/**
 * Live fanout of a perf.optimize run (docs/ui/mockups-v0.html, frame 3). Candidates race in
 * separate sandboxes, scored by the same gates; one that games the benchmark is shown as
 * disqualified, not hidden. Three views of the same data: the candidate table (ours), the race
 * (ParallelAttempts) and every generation (FanoutGrid).
 */

import type { ArtifactView } from "@agentrail/contracts";
import { useId, useState } from "react";
import { Hash, Section } from "../../components/bits.tsx";
import { Badge } from "../../components/ui/badge.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Card, CardContent, CardHeader } from "../../components/ui/card.tsx";
import { FanoutGrid, type FanoutTask } from "../../components/ui/fan-out-grid.tsx";
import { type Attempt, ParallelAttempts } from "../../components/ui/parallel-attempts.tsx";
import { SegmentedControl } from "../../components/ui/segmented-control.tsx";
import { toast } from "../../components/ui/toaster.tsx";
import { useNow } from "../../data/react.tsx";
import { money } from "../../lib/format.ts";
import type { Candidate, FanoutState, RunDetail } from "../../model/types.ts";

type View = "table" | "race" | "compare" | "all";
type BranchView = "table" | "compare";

export type CandidateComparison = {
  costDeltaUsd: number;
  diffLinesDelta: number;
  gatesDelta: number;
  speedupDelta?: number;
  cheaperId?: string;
  smallerDiffId?: string;
  fasterId?: string;
};

/** Computes objective side-by-side metric deltas between two fanout candidates/branches. */
export function compareCandidates(left: Candidate, right: Candidate): CandidateComparison {
  const costDeltaUsd = Math.round((right.costUsd - left.costUsd) * 1000) / 1000;
  const diffLinesDelta = right.diffLines - left.diffLines;
  const gatesDelta = right.gatesPassed - left.gatesPassed;
  const speedupDelta =
    left.speedup !== undefined && right.speedup !== undefined
      ? Math.round((right.speedup - left.speedup) * 100) / 100
      : undefined;
  return {
    costDeltaUsd,
    diffLinesDelta,
    gatesDelta,
    ...(speedupDelta !== undefined ? { speedupDelta } : {}),
    ...(left.costUsd !== right.costUsd
      ? { cheaperId: left.costUsd < right.costUsd ? left.id : right.id }
      : {}),
    ...(left.diffLines !== right.diffLines
      ? { smallerDiffId: left.diffLines < right.diffLines ? left.id : right.id }
      : {}),
    ...(left.speedup !== undefined && right.speedup !== undefined && left.speedup !== right.speedup
      ? { fasterId: left.speedup > right.speedup ? left.id : right.id }
      : {}),
  };
}

const speed = (c: Candidate) =>
  c.speedup !== undefined
    ? `${c.speedup.toFixed(2)}×${c.ci !== undefined ? ` ±${c.ci.toFixed(2).replace(/^0/, "")}` : ""}`
    : "—";

export function toAttempt(c: Candidate): Attempt {
  const base = { id: c.id, name: c.id, approach: c.idea, model: "Sonnet 5.5", cost: c.costUsd };
  if (c.status === "running" || c.status === "queued") {
    return {
      ...base,
      status: "running",
      progress: c.gatesPassed / c.gatesTotal,
      step: c.runner ? `quick_bench on ${c.runner}` : `gates ${c.gatesPassed}/${c.gatesTotal}`,
    };
  }
  if (c.status === "disqualified") {
    return {
      ...base,
      status: "failed",
      progress: c.gatesPassed / c.gatesTotal,
      note: `Disqualified: ${c.disqualifiedBy?.gate} (${c.disqualifiedBy?.reason})`,
    };
  }
  return {
    ...base,
    status: "done",
    score: Math.max(0, Math.round(((c.speedup ?? 1) - 1) * 100)),
    note: `${speed(c)} · gates ${c.gatesPassed}/${c.gatesTotal} · ${c.diffLines} lines${c.status === "kept" ? " · kept" : ""}`,
    ...(c.startMs !== undefined && c.endMs !== undefined ? { took: c.endMs - c.startMs } : {}),
  };
}

export function toFanoutTask(c: Candidate): FanoutTask {
  const status: FanoutTask["status"] =
    c.status === "queued"
      ? "queued"
      : c.status === "running"
        ? "running"
        : c.status === "disqualified"
          ? "failed"
          : "done";
  const t: FanoutTask = {
    id: c.id,
    label: `${c.id} · ${c.idea}`,
    status,
    worker: `generation ${c.generation}`,
    cost: c.costUsd,
  };
  if (c.startMs !== undefined) t.start = c.startMs;
  if (c.endMs !== undefined) t.end = c.endMs;
  if (c.speedup !== undefined && status === "done")
    t.result = `${speed(c)}${c.status === "kept" ? " · kept for the next generation" : ""}`;
  if (c.disqualifiedBy) t.error = `${c.disqualifiedBy.gate}: ${c.disqualifiedBy.reason}`;
  return t;
}

const STRATEGY: Record<NonNullable<FanoutState["strategy"]>, string> = {
  best_by: "the best score by the workflow's measure",
  pareto: "the candidates no other beats on every measure",
  judge: "a judge model's pick",
  human: "a person's pick",
};

const BRANCH_STATE: Record<Candidate["status"], { text: string; s: string }> = {
  queued: { text: "queued", s: "neutral" },
  running: { text: "running", s: "running" },
  passed: { text: "candidate", s: "pass" },
  kept: { text: "kept", s: "pass" },
  disqualified: { text: "out", s: "fail" },
};

/** The branches' artifacts by branch, oldest first (`stage.branch`). */
export function artifactsByBranch(
  artifacts: readonly ArtifactView[] = [],
): Map<string, ArtifactView[]> {
  const out = new Map<string, ArtifactView[]>();
  for (const a of artifacts) {
    const b = a.stage.branch;
    if (!b) continue;
    out.set(b, [...(out.get(b) ?? []), a]);
  }
  return out;
}

function BranchComparePanel({
  candidates,
  byBranch,
}: {
  candidates: readonly Candidate[];
  byBranch: Map<string, ArtifactView[]>;
}) {
  const leftSelectId = useId();
  const rightSelectId = useId();
  const [leftId, setLeftId] = useState(candidates[0]?.id ?? "");
  const [rightId, setRightId] = useState(candidates[1]?.id ?? candidates[0]?.id ?? "");

  if (candidates.length < 2) {
    return (
      <p className="sf-muted">Side-by-side comparison needs at least two branches or candidates.</p>
    );
  }

  const left = candidates.find((c) => c.id === leftId) ?? candidates[0]!;
  const right = candidates.find((c) => c.id === rightId) ?? candidates[1] ?? left;
  const cmp = compareCandidates(left, right);

  const renderCard = (c: Candidate, side: "left" | "right") => {
    const artifacts = byBranch.get(c.id) ?? [];
    const st = BRANCH_STATE[c.status];
    return (
      <Card key={`${side}-${c.id}`} data-compare-side={side}>
        <CardHeader
          title={
            <span>
              <code>{c.id}</code>
              {c.runner ? <span className="sf-muted"> · on {c.runner}</span> : null}
            </span>
          }
          description={c.summary ?? c.idea}
          titleAs="h3"
          action={
            <Badge
              tone={
                st.s === "pass"
                  ? "success"
                  : st.s === "fail"
                    ? "danger"
                    : st.s === "running"
                      ? "info"
                      : "neutral"
              }
            >
              {st.text}
            </Badge>
          }
        />
        <CardContent>
          <dl className="sf-kv">
            <dt>Gates</dt>
            <dd>
              {c.disqualifiedBy ? (
                <span className="sf-s" data-s="fail">
                  ✕ {c.disqualifiedBy.gate}
                  {c.disqualifiedBy.reason ? ` (${c.disqualifiedBy.reason})` : ""}
                </span>
              ) : (
                <span className="sf-mono">
                  {c.gatesPassed}/{c.gatesTotal} passed
                </span>
              )}
            </dd>
            {c.speedup !== undefined && (
              <>
                <dt>Speedup</dt>
                <dd className="sf-mono">{speed(c)}</dd>
              </>
            )}
            <dt>Diff size</dt>
            <dd className="sf-mono">
              {c.diffLines} lines
              {cmp.smallerDiffId === c.id && (
                <>
                  {" "}
                  <Badge tone="success">smaller diff</Badge>
                </>
              )}
            </dd>
            <dt>Spend</dt>
            <dd className="sf-mono">
              {money(c.costUsd)}
              {cmp.cheaperId === c.id && (
                <>
                  {" "}
                  <Badge tone="success">lower cost</Badge>
                </>
              )}
            </dd>
          </dl>
          {artifacts.length > 0 && (
            <div style={{ marginTop: "0.75rem" }}>
              <strong style={{ fontSize: "0.8rem" }}>Artifacts</strong>
              <ul className="sf-plain sf-artifacts" style={{ marginTop: "0.25rem" }}>
                {artifacts.map((a) => (
                  <li key={`${a.name}:${a.hash}`}>
                    <code>{a.name}</code> <span className="sf-muted">{a.type}</span>{" "}
                    <Hash value={a.hash} />
                  </li>
                ))}
              </ul>
            </div>
          )}
        </CardContent>
      </Card>
    );
  };

  return (
    <div className="sf-stack" data-branch-compare>
      <div
        className="sf-ops-strip"
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "1rem",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "0.4rem" }}>
          <label htmlFor={leftSelectId} style={{ fontSize: "0.8rem", fontWeight: 600 }}>
            Left branch
          </label>
          <select
            id={leftSelectId}
            value={left.id}
            onChange={(e) => setLeftId(e.target.value)}
            style={{
              padding: "0.25rem 0.5rem",
              borderRadius: "var(--sf-radius)",
              border: "1px solid var(--sf-border)",
              background: "var(--sf-tray)",
              color: "var(--sf-ink)",
              fontFamily: "var(--sf-mono)",
            }}
          >
            {candidates.map((c) => (
              <option key={c.id} value={c.id}>
                {c.id} ({BRANCH_STATE[c.status].text})
              </option>
            ))}
          </select>
        </div>
        <span className="sf-muted">vs</span>
        <div style={{ display: "flex", alignItems: "center", gap: "0.4rem" }}>
          <label htmlFor={rightSelectId} style={{ fontSize: "0.8rem", fontWeight: 600 }}>
            Right branch
          </label>
          <select
            id={rightSelectId}
            value={right.id}
            onChange={(e) => setRightId(e.target.value)}
            style={{
              padding: "0.25rem 0.5rem",
              borderRadius: "var(--sf-radius)",
              border: "1px solid var(--sf-border)",
              background: "var(--sf-tray)",
              color: "var(--sf-ink)",
              fontFamily: "var(--sf-mono)",
            }}
          >
            {candidates.map((c) => (
              <option key={c.id} value={c.id}>
                {c.id} ({BRANCH_STATE[c.status].text})
              </option>
            ))}
          </select>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", marginLeft: "auto" }}>
          <Badge tone="neutral">
            Δ diff: {cmp.diffLinesDelta > 0 ? `+${cmp.diffLinesDelta}` : cmp.diffLinesDelta} lines
          </Badge>
          <Badge tone="neutral">
            Δ cost: {cmp.costDeltaUsd > 0 ? `+${money(cmp.costDeltaUsd)}` : money(cmp.costDeltaUsd)}
          </Badge>
          {cmp.speedupDelta !== undefined && (
            <Badge tone="info">
              Δ speedup:{" "}
              {cmp.speedupDelta > 0
                ? `+${cmp.speedupDelta.toFixed(2)}×`
                : `${cmp.speedupDelta.toFixed(2)}×`}
            </Badge>
          )}
        </div>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))",
          gap: "0.75rem",
        }}
      >
        {renderCard(left, "left")}
        {renderCard(right, "right")}
      </div>
    </div>
  );
}

/**
 * Any fanout that isn't a scored search (independent, blackboard or partitioned): each branch
 * with what it reported, its gates, and what it produced. A branch's artifacts are its own
 * candidates, never the run's: the run's artifacts are on the Decision tab once selection (and,
 * for a partitioned fanout, `integrate`) has made one the run's.
 */
function BranchesView({ run, f }: { run: RunDetail; f: FanoutState }) {
  const [view, setView] = useState<BranchView>("table");
  const byBranch = artifactsByBranch(run.branchArtifacts);
  const rows = [...f.candidates].sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
  return (
    <div className="sf-fanout" data-fanout-kind="branches">
      <p className="sf-run__meta">
        <code>
          {f.stageId ?? "fanout"} · {f.width} {f.width === 1 ? "branch" : "branches"}
          {f.keep !== undefined ? ` · keeps ${f.keep}` : ""}
        </code>
        {f.strategy && <span>picked by {STRATEGY[f.strategy]}</span>}
        {f.share === "blackboard" && <span>branches share a blackboard</span>}
        <span className="sf-mono">{money(run.costUsd)} so far</span>
      </p>
      {rows.length >= 2 && (
        <SegmentedControl<BranchView>
          size="sm"
          aria-label="Branches view"
          value={view}
          onChange={setView}
          options={[
            { value: "table", label: "Branches", count: rows.length },
            { value: "compare", label: "Compare side-by-side" },
          ]}
        />
      )}
      <div className="sf-fanout__grid">
        <div className="sf-fanout__main">
          {view === "compare" ? (
            <BranchComparePanel candidates={rows} byBranch={byBranch} />
          ) : (
            <div className="sf-scroll-x">
              <table className="sf-table sf-cands">
                <caption className="sf-sr">Fanout branches</caption>
                <thead>
                  <tr>
                    <th scope="col">Branch</th>
                    <th scope="col">What it reports (not verified)</th>
                    <th scope="col">State</th>
                    <th scope="col">Gates</th>
                    <th scope="col">Diff</th>
                    <th scope="col">Spent</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((c) => (
                    <tr key={c.id} data-branch={c.id} data-status={c.status}>
                      <th scope="row">
                        <code>{c.id}</code>
                        {c.runner && <span className="sf-muted"> · on {c.runner}</span>}
                      </th>
                      <td>{c.summary ?? <span className="sf-muted">–</span>}</td>
                      <td>
                        <span className="sf-s" data-s={BRANCH_STATE[c.status].s}>
                          {BRANCH_STATE[c.status].text}
                        </span>
                      </td>
                      <td>
                        {c.disqualifiedBy ? (
                          <span className="sf-s" data-s="fail">
                            ✕ {c.disqualifiedBy.gate}
                            {c.disqualifiedBy.reason && (
                              <>
                                <br />
                                <span className="sf-mono">{c.disqualifiedBy.reason}</span>
                              </>
                            )}
                          </span>
                        ) : (
                          <span className="sf-mono">
                            {c.gatesPassed}/{c.gatesTotal}
                          </span>
                        )}
                      </td>
                      <td className="sf-mono">{c.diffLines}</td>
                      <td className="sf-mono">{money(c.costUsd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <Section title="What each branch produced">
            {byBranch.size === 0 ? (
              <p className="sf-muted">No branch has produced anything yet.</p>
            ) : (
              <ul className="sf-plain sf-artifacts" data-branch-artifacts>
                {[...byBranch].flatMap(([branch, list]) =>
                  list.map((a) => (
                    <li key={`${branch}:${a.name}:${a.hash}`} data-branch={branch}>
                      <code>{branch}</code> <code>{a.name}</code>{" "}
                      <span className="sf-muted">{a.type}</span> <Hash value={a.hash} />
                      {a.git && (
                        <span className="sf-muted">
                          {" "}
                          · <code>{a.git.ref}</code>
                        </span>
                      )}
                      {a.supersededBy && (
                        <span className="sf-muted"> · replaced by a newer version</span>
                      )}
                    </li>
                  )),
                )}
              </ul>
            )}
            <p className="sf-muted">
              A branch's work is a candidate. It becomes the run's only when it is selected
              {f.strategy ? "" : " (or merged with the others)"}, and then it is checked and bound
              for approval like any change.
            </p>
          </Section>
        </div>
        <aside className="sf-fanout__side">
          {f.share === "blackboard" && (
            <Section title="Blackboard · shared by siblings">
              {f.blackboard.length === 0 ? (
                <p className="sf-muted">No notes yet.</p>
              ) : (
                <ul className="sf-notes">
                  {f.blackboard.map((n) => (
                    <li key={n.id}>
                      <code className="sf-muted">{n.candidateId}</code> {n.text}
                    </li>
                  ))}
                </ul>
              )}
            </Section>
          )}
          {f.selection && (
            <Section title="Next">
              <p className="sf-muted">{f.selection}</p>
            </Section>
          )}
        </aside>
      </div>
    </div>
  );
}

export function FanoutTab({ run }: { run: RunDetail }) {
  const f = run.fanout;
  if (!f) return null;
  return f.kind === "branches" ? <BranchesView run={run} f={f} /> : <SearchView run={run} f={f} />;
}

/** A scored search over generations (perf.optimize): candidates, the race, every generation. */
function SearchView({ run, f }: { run: RunDetail; f: FanoutState }) {
  const [view, setView] = useState<View>("table");
  const now = useNow(1000);
  const current = f.candidates
    .filter((c) => c.generation === f.generation)
    .sort((a, b) => rank(a) - rank(b) || (b.speedup ?? 0) - (a.speedup ?? 0));
  const maxGain = Math.max(
    ...current.filter((c) => c.status !== "disqualified").map((c) => (c.speedup ?? 1) - 1),
    0.01,
  );
  const kept = current.filter((c) => c.status === "kept");
  const running = current.find((c) => c.status === "running");

  return (
    <div className="sf-fanout">
      <p className="sf-run__meta">
        <code>
          {run.template.name} v{run.template.version} · generation {f.generation} of{" "}
          {f.maxGenerations} · width {f.width}
        </code>
        <span>baseline 1.00× · A/A noise ±{f.baselineNoisePct}%</span>
        <span>min effect {f.minEffectPct}%</span>
        <span className="sf-mono">{money(run.costUsd)} so far</span>
      </p>
      <SegmentedControl<View>
        size="sm"
        aria-label="Fanout view"
        value={view}
        onChange={setView}
        options={[
          { value: "table", label: "Candidates" },
          { value: "race", label: "Race" },
          { value: "compare", label: "Compare" },
          { value: "all", label: "All generations", count: f.candidates.length },
        ]}
      />
      <div className="sf-fanout__grid">
        <div className="sf-fanout__main">
          {view === "table" && (
            <div className="sf-scroll-x">
              <table className="sf-table sf-cands">
                <caption className="sf-sr">Generation {f.generation} candidates</caption>
                <thead>
                  <tr>
                    <th scope="col">#</th>
                    <th scope="col">Idea</th>
                    <th scope="col">quick_bench</th>
                    <th scope="col">Gates</th>
                    <th scope="col">Diff</th>
                  </tr>
                </thead>
                <tbody>
                  {current.map((c) => (
                    <tr key={c.id} data-status={c.status}>
                      <td>
                        <code>{c.id}</code>
                        {c.status === "kept" && <span className="sf-sr"> (kept)</span>}
                      </td>
                      <td>{c.idea}</td>
                      <td className="sf-mono">
                        {c.status === "running" ? (
                          <span>
                            <span className="sf-pulse" aria-hidden="true" />{" "}
                            <span className="sf-muted">running on {c.runner}</span>
                          </span>
                        ) : c.status === "disqualified" ? (
                          <span className={c.speedup ? "sf-s" : "sf-muted"} data-s="fail">
                            {c.speedup ? `${c.speedup.toFixed(2)}×` : "—"}
                          </span>
                        ) : (
                          <>
                            {speed(c)}
                            <span className="sf-bar" aria-hidden="true">
                              <b
                                style={{
                                  width: `${Math.round((100 * ((c.speedup ?? 1) - 1)) / maxGain)}%`,
                                }}
                              />
                            </span>
                          </>
                        )}
                      </td>
                      <td>
                        {c.disqualifiedBy ? (
                          <span className="sf-s" data-s="fail">
                            ✕ {c.disqualifiedBy.gate}
                            <br />
                            <span className="sf-mono">{c.disqualifiedBy.reason}</span>
                          </span>
                        ) : c.gatesPassed === c.gatesTotal ? (
                          <span className="sf-s" data-s="pass">
                            ✓ {c.gatesPassed}/{c.gatesTotal}
                          </span>
                        ) : (
                          <span className="sf-muted">
                            {c.gatesPassed}/{c.gatesTotal}
                          </span>
                        )}
                      </td>
                      <td className="sf-mono">{c.diffLines}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {view === "race" && (
            <ParallelAttempts
              title={`Generation ${f.generation}`}
              task="Score: % faster than baseline on quick_bench"
              attempts={current.map(toAttempt)}
              picked={kept[0]?.id ?? null}
              onPick={(a) =>
                toast.info(`${a.name} sent to confirm`, {
                  description:
                    "Fixture only. Confirm re-measures on held-out inputs, 50 interleaved runs.",
                })
              }
            />
          )}
          {view === "compare" && (
            <BranchComparePanel
              candidates={current}
              byBranch={artifactsByBranch(run.branchArtifacts)}
            />
          )}
          {view === "all" && (
            <FanoutGrid
              title="Search"
              job={`${f.maxGenerations} generations × ${f.width}`}
              tasks={f.candidates.map(toFanoutTask)}
              workers={f.width}
              now={now - run.startedAt}
            />
          )}
        </div>
        <aside className="sf-fanout__side">
          <Section title="Blackboard · shared by siblings">
            <ul className="sf-notes">
              {f.blackboard.map((n) => (
                <li key={n.id}>
                  <code className="sf-muted">{n.candidateId}</code> {n.text}
                </li>
              ))}
            </ul>
          </Section>
          <Section title="Next">
            <p className="sf-muted">
              The top {kept.length} ({f.selection}) seed generation {f.generation + 1}. The winner
              is then re-measured: 50 interleaved runs on a dedicated bench machine, with held-out
              inputs.
            </p>
          </Section>
        </aside>
      </div>
      <div className="sf-acts">
        {running && (
          <Button
            variant="secondary"
            onClick={() =>
              toast(`${running.id} terminal`, {
                description: "Streaming a sandbox terminal is Phase 1.",
              })
            }
          >
            Watch {running.id} terminal
          </Button>
        )}
        <Button
          variant="secondary"
          onClick={() =>
            toast("Stop search", {
              description: "Would end the loop and confirm the current best.",
            })
          }
        >
          Stop search
        </Button>
        {kept[0] && (
          <Button
            variant="secondary"
            onClick={() =>
              toast.info(`${kept[0]?.id} sent to confirm`, { description: "Fixture only." })
            }
          >
            Send {kept[0].id} to confirm now
          </Button>
        )}
        <span className="sf-policy">The guard: {f.guard}</span>
      </div>
    </div>
  );
}

const rank = (c: Candidate) =>
  ({ kept: 0, passed: 1, running: 2, queued: 3, disqualified: 4 })[c.status];
