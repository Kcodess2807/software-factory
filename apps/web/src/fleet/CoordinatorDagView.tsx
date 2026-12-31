import type { DaemonPtySessionView, DaemonTrustTier, RunSummary } from "@agentrail/contracts";
import { useMemo } from "react";
import { Badge, type BadgeTone } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Card, CardContent, CardHeader } from "../components/ui/card.tsx";
import { EmptyState } from "../components/ui/empty-state.tsx";
import { money } from "../lib/format.ts";
import { sessionTrust, TRUST_TEXT } from "../workspace/model.ts";
import { buildCoordinatorDag, type CoordinatorDag, type CoordinatorTreeNode } from "./model.ts";

export type CoordinatorDagViewProps = {
  runs: readonly RunSummary[];
  sessions: readonly DaemonPtySessionView[];
  selectedNodeId?: string;
  onSelectNode?: (node: CoordinatorTreeNode) => void;
  onCompareNodes?: (left: CoordinatorTreeNode, right: CoordinatorTreeNode) => void;
  onOpenLauncher?: () => void;
  className?: string;
};

const TIER_TONE: Record<DaemonTrustTier, BadgeTone> = {
  governed: "info",
  local_isolated_subscription: "warning",
  direct_local: "warning",
  cloud_microvm: "purple",
};
type TrustBadge = { label: string; detail: string; tone: BadgeTone };

/**
 * The trust of everything a node stands for (ADR-0033). A run is governed. Sessions say what their
 * host recorded, so one that is attached to a run and isn't governed shows beside it.
 */
export function trustBadges(
  node: Pick<CoordinatorTreeNode, "kind" | "attachedSessions">,
): TrustBadge[] {
  const badges = new Map<string, TrustBadge>();
  if (node.kind === "run")
    badges.set(TRUST_TEXT.governed.label, { ...TRUST_TEXT.governed, tone: TIER_TONE.governed });
  for (const session of node.attachedSessions) {
    const text = sessionTrust(session);
    badges.set(text.label, {
      ...text,
      tone: session.trustTier
        ? (TIER_TONE[session.trustTier] ?? "neutral")
        : session.mode === "local_byos"
          ? "warning"
          : "neutral",
    });
  }
  return [...badges.values()];
}

function statusTone(status: string): BadgeTone {
  switch (status) {
    case "succeeded":
    case "idle":
      return "success";
    case "failed":
    case "blocked":
    case "rejected":
      return "danger";
    case "awaiting_approval":
    case "awaiting_input":
    case "waiting_input":
      return "warning";
    case "running":
    case "verifying":
    case "applying":
    case "starting":
      return "info";
    default:
      return "neutral";
  }
}

function isLiveStatus(status: string): boolean {
  return (
    status === "running" || status === "verifying" || status === "applying" || status === "starting"
  );
}

function DagNodeCard({
  node,
  selectedNodeId,
  onSelectNode,
  onCompareNodes,
}: {
  node: CoordinatorTreeNode;
  selectedNodeId?: string;
  onSelectNode?: (node: CoordinatorTreeNode) => void;
  onCompareNodes?: (left: CoordinatorTreeNode, right: CoordinatorTreeNode) => void;
}) {
  const tone = statusTone(node.status);
  const live = isLiveStatus(node.status);
  const canCompareChildren = node.children.length >= 2 && Boolean(onCompareNodes);

  return (
    <div className="sf-dag__branch" data-depth={node.depth}>
      <Card
        interactive={Boolean(onSelectNode)}
        selected={selectedNodeId === node.id}
        className="sf-dag__card"
      >
        <CardHeader
          title={
            onSelectNode ? (
              <button
                type="button"
                className="sf-dag__title-btn"
                aria-pressed={selectedNodeId === node.id}
                onClick={() => onSelectNode(node)}
              >
                {node.title}
              </button>
            ) : (
              node.title
            )
          }
          description={
            <span className="sf-dag__meta-line">
              <code>{node.id}</code>
              {node.harness && <span>· {node.harness}</span>}
              {node.activeStage && <span>· stage: {node.activeStage}</span>}
              {node.branch && <code>· {node.branch}</code>}
            </span>
          }
          action={
            <div className="sf-dag__badges">
              {trustBadges(node).map((b) => (
                <Badge key={b.label} tone={b.tone} title={b.detail}>
                  {b.label}
                </Badge>
              ))}
              <Badge tone={tone} dot={live} live={live}>
                {node.status.replaceAll("_", " ")}
              </Badge>
            </div>
          }
        />
        <CardContent>
          <div className="sf-dag__stats">
            <span className="sf-dag__stat">
              <span className="sf-muted">Cost</span>
              <strong className="sf-mono">{money(node.aggregatedCostUsd)}</strong>
              {node.children.length > 0 && node.ownCostUsd !== node.aggregatedCostUsd && (
                <span className="sf-muted sf-mono">({money(node.ownCostUsd)} own)</span>
              )}
            </span>

            <span className="sf-dag__stat">
              <span className="sf-muted">Gates</span>
              {node.aggregatedGates.total > 0 ? (
                <Badge
                  tone={
                    node.aggregatedGates.failed > 0
                      ? "danger"
                      : node.aggregatedGates.allPassed
                        ? "success"
                        : "info"
                  }
                >
                  {node.aggregatedGates.passed}/{node.aggregatedGates.total}
                </Badge>
              ) : (
                <span className="sf-muted">—</span>
              )}
            </span>

            {node.unreadCount > 0 && (
              <Badge tone="warning" count={node.unreadCount} aria-label="Unread activity" />
            )}

            {node.queuedPrompts > 0 && (
              <Badge tone="purple">{`${node.queuedPrompts} queued`}</Badge>
            )}

            {canCompareChildren && (
              <Button
                variant="secondary"
                size="sm"
                className="sf-dag__compare-btn"
                onClick={() => {
                  const left = node.children[0];
                  const right = node.children[1];
                  if (left && right) onCompareNodes?.(left, right);
                }}
              >
                Compare side-by-side
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {node.children.length > 0 && (
        <ul className="sf-dag__children" aria-label={`Sub-agents of ${node.title}`}>
          {node.children.map((child) => (
            <li key={child.id}>
              <DagNodeCard
                node={child}
                selectedNodeId={selectedNodeId}
                onSelectNode={onSelectNode}
                onCompareNodes={onCompareNodes}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function CoordinatorDagView({
  runs,
  sessions,
  selectedNodeId,
  onSelectNode,
  onCompareNodes,
  onOpenLauncher,
  className,
}: CoordinatorDagViewProps) {
  const dag: CoordinatorDag = useMemo(() => buildCoordinatorDag(runs, sessions), [runs, sessions]);

  const canCompareRoots = dag.roots.length >= 2 && Boolean(onCompareNodes);

  return (
    <>
      <style href="sf-coordinator-dag" precedence="default">
        {dagCss}
      </style>
      <section
        className={["sf-dag", className].filter(Boolean).join(" ")}
        aria-label="Coordinator agent hierarchy"
      >
        <header className="sf-dag__summary">
          <div className="sf-dag__summary-pills">
            <Badge tone="info" dot={dag.activeCount > 0} live={dag.activeCount > 0}>
              {`${dag.activeCount} active`}
            </Badge>
            <Badge tone="neutral">{`${dag.totalNodes} agents`}</Badge>
            <Badge tone="neutral">{`${money(dag.totalCostUsd)} total`}</Badge>
            {dag.totalUnread > 0 && <Badge tone="warning">{`${dag.totalUnread} unread`}</Badge>}
          </div>
          <div className="sf-dag__summary-actions">
            {canCompareRoots && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  const left = dag.roots[0];
                  const right = dag.roots[1];
                  if (left && right) onCompareNodes?.(left, right);
                }}
              >
                Compare top agents
              </Button>
            )}
            {onOpenLauncher && (
              <Button variant="primary" size="sm" onClick={onOpenLauncher}>
                + Launch Fleet
              </Button>
            )}
          </div>
        </header>

        {dag.roots.length === 0 ? (
          <EmptyState
            title="No active coordinator or sub-agents"
            text="Launch a parallel agent fleet or start a workspace session to track parent/child delegation here."
            action={
              onOpenLauncher ? (
                <Button variant="secondary" size="sm" onClick={onOpenLauncher}>
                  Launch Fleet
                </Button>
              ) : undefined
            }
          />
        ) : (
          <ul className="sf-dag__roots" aria-label="Root coordinators and sessions">
            {dag.roots.map((root) => (
              <li key={root.id}>
                <DagNodeCard
                  node={root}
                  selectedNodeId={selectedNodeId}
                  onSelectNode={onSelectNode}
                  onCompareNodes={onCompareNodes}
                />
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

const dagCss = /* css */ `
.sf-dag {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  font-family: var(--sf-font);
  color: var(--sf-ink);
}

.sf-dag__summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.5rem 0.75rem;
  border: 1px solid var(--sf-border);
  border-radius: var(--sf-radius);
  background: var(--sf-surface);
}

.sf-dag__summary-pills,
.sf-dag__summary-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
}

.sf-dag__roots {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.sf-dag__branch {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.sf-dag__children {
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  margin: 0 0 0 1.25rem;
  padding: 0 0 0 0.85rem;
  border-left: 2px solid var(--sf-border-strong);
}

.sf-dag__title-btn {
  all: unset;
  cursor: pointer;
  color: inherit;
  font: inherit;
}

.sf-dag__title-btn:focus-visible {
  outline: 2px solid var(--sf-focus);
  outline-offset: 2px;
  border-radius: var(--sf-radius-sm);
}

.sf-dag__meta-line {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 0.35rem;
  font-size: 0.76rem;
}

.sf-dag__badges {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
}

.sf-dag__stats {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.65rem;
  font-size: 0.8rem;
}

.sf-dag__stat {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
}

.sf-dag__compare-btn {
  margin-left: auto;
}
`;
