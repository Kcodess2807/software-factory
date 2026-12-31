/**
 * Artifact, rendered by type (thin in the prototype): a code diff with a DiffTimeline, an IaC plan,
 * an SRE hypothesis board with citation chips, a perf yardstick, or a spec question. A pull request
 * shows its coordinates, diff stat and files (API v0 carries no diff bodies).
 * Showing the lines of the diff here counts as opening the diff of this exact version.
 */
import { Link } from "@tanstack/react-router";
import { useEffect } from "react";
import { AnnotatableDiffView } from "@/components/agent/AnnotatableDiffView";
import { Hash, Section } from "@/components/bits";
import { Badge } from "@/components/ui/badge";
import { DiffTimeline } from "@/components/ui/diff-timeline";
import { useFactory } from "@/data/react";
import { plural } from "@/lib/format";
import { safeHref } from "@/model/links";
import type { RunDetail } from "@/model/types";

export function ArtifactTab({ run }: { run: RunDetail }) {
  const { client } = useFactory();
  const hash = run.artifact?.hash;
  const readable = run.files.some((f) => f.diff);
  useEffect(() => {
    if (hash && readable) void client.recordDiffViewed(run.id, hash);
  }, [client, run.id, hash, readable]);

  return (
    <div className="sf-stack">
      {run.artifact && (
        <p className="sf-muted">
          <code>{run.artifact.type}</code> · version {run.artifact.version} ·{" "}
          <Hash value={run.artifact.hash} />
        </p>
      )}

      {(run.artifact?.type === "git/pull_request" || run.artifact?.type === "git/change") && (
        <PullRequest run={run} />
      )}

      {run.artifact?.type === "text/spec" && (
        <Section title="Plan">
          <p>
            This run's current artifact is a plan.{" "}
            <Link to="/runs/$runId/plan" params={{ runId: run.id }}>
              Read and review the plan
            </Link>
          </p>
        </Section>
      )}

      {run.plan && (
        <Section title="Plan · terraform">
          <table className="sf-table">
            <thead>
              <tr>
                <th scope="col">Resource</th>
                <th scope="col">Action</th>
                <th scope="col">Change</th>
              </tr>
            </thead>
            <tbody>
              {run.plan.map((p) => (
                <tr key={p.resource}>
                  <td>
                    <code>{p.resource}</code>
                  </td>
                  <td>
                    <Badge
                      tone={p.action === "delete" || p.action === "replace" ? "danger" : "warning"}
                    >
                      {p.action}
                    </Badge>
                  </td>
                  <td>{p.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      )}

      {run.hypotheses && (
        <Section title="Hypotheses · every claim cites a recorded query">
          <ul className="sf-hypotheses">
            {run.hypotheses.map((h) => (
              <li key={h.id}>
                <Badge
                  tone={
                    h.confidence === "high"
                      ? "success"
                      : h.confidence === "medium"
                        ? "warning"
                        : "neutral"
                  }
                >
                  {h.confidence}
                </Badge>{" "}
                {h.text}
                <span className="sf-chips">
                  {h.citations.map((c) => (
                    <code key={c} className="sf-chip">
                      {c}
                    </code>
                  ))}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {run.fanout && (
        <Section title="Yardstick (approved before the search)">
          <ul className="sf-plain">
            <li>
              Target: wall time of <code>parse_rows</code> on the large workload, minimize
            </li>
            <li>Minimum effect: {run.fanout.minEffectPct}% at the lower 95% bound</li>
            <li>Baseline A/A noise: ±{run.fanout.baselineNoisePct}%</li>
            <li>
              Guard: {run.fanout.guard}; the rest of <code>bench/</code> may not regress more than
              2%
            </li>
            <li>
              Protected for the whole run: <code>bench/**</code>, <code>tests/oracle/**</code>
            </li>
          </ul>
        </Section>
      )}

      {run.question && (
        <Section title="Open question">
          <blockquote className="sf-claim">{run.question.text}</blockquote>
        </Section>
      )}

      {run.files.length > 0 && run.artifact?.type === "git/pull_request" && !run.verifyOnly && (
        <DiffTimeline
          agent={{ id: run.id, name: "implement" }}
          context={run.artifact.pr ? `PR #${run.artifact.pr.number}` : undefined}
          edits={run.files.map((f, i) => ({
            at: 40 + i * 70,
            file: f.path,
            added: f.added,
            removed: f.removed,
          }))}
        />
      )}

      {run.files.some((f) => f.diff) && (
        <AnnotatableDiffView run={run} files={run.files.filter((f) => f.diff)} />
      )}

      {!run.artifact && !run.plan && !run.hypotheses && !run.question && (
        <p className="sf-muted">No artifact yet.</p>
      )}
    </div>
  );
}

/** A pull request: where it lives, what it changes, and every file with its line counts. */
function PullRequest({ run }: { run: RunDetail }) {
  const a = run.artifact;
  if (!a) return null;
  const stat =
    run.diffStat ??
    (run.files.length > 0
      ? {
          files: run.files.length,
          added: run.files.reduce((n, f) => n + f.added, 0),
          removed: run.files.reduce((n, f) => n + f.removed, 0),
        }
      : undefined);
  const title = a.pr ? `Pull request #${a.pr.number}` : (a.label ?? "Pull request");
  const href = safeHref(a.pr?.url) ?? safeHref(a.url);
  return (
    <Section
      title={title}
      aside={
        href ? (
          <a href={href} target="_blank" rel="noreferrer">
            Open on GitHub
          </a>
        ) : undefined
      }
    >
      <dl className="sf-kv sf-kv--wide">
        {a.repo && (
          <>
            <dt>Repository</dt>
            <dd>
              <code>{a.repo}</code>
            </dd>
          </>
        )}
        {a.pr && (
          <>
            <dt>Head</dt>
            <dd>
              <Hash value={a.pr.headSha} label={a.pr.headSha.slice(0, 7)} />
            </dd>
          </>
        )}
        {a.base && (
          <>
            <dt>Base</dt>
            <dd>
              <code>{a.base.ref}</code> @ <Hash value={a.base.sha} label={a.base.sha.slice(0, 7)} />
            </dd>
          </>
        )}
        {stat && (
          <>
            <dt>Diff stat</dt>
            <dd className="sf-mono" data-diffstat>
              {plural(stat.files, "file")} ·{" "}
              <span className="sf-s" data-s="pass">
                +{stat.added}
              </span>{" "}
              <span className="sf-s" data-s="fail">
                −{stat.removed}
              </span>
            </dd>
          </>
        )}
      </dl>
      {run.files.length > 0 && (
        <table className="sf-table sf-pr-files">
          <thead>
            <tr>
              <th scope="col">File</th>
              <th scope="col">Change</th>
              <th scope="col">Lines</th>
            </tr>
          </thead>
          <tbody>
            {run.files.map((f) => (
              <tr key={f.path}>
                <td>
                  <code>{f.path}</code>
                  {f.protected && (
                    <>
                      {" "}
                      <Badge tone="danger">protected</Badge>
                    </>
                  )}
                </td>
                <td>{f.status ?? (f.diff ? "modified" : "changed")}</td>
                <td className="sf-mono">
                  +{f.added} −{f.removed}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {run.files.length > 0 && run.files.every((f) => !f.diff) && (
        <p className="sf-muted">
          Line-by-line diffs open on GitHub; API v0 carries file stats, not diff bodies.
        </p>
      )}
    </Section>
  );
}
