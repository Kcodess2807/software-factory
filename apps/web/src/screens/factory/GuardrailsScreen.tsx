/** Guardrails: what every change has to pass and who decides, as the running workflows say it. */
import { Link } from "@tanstack/react-router";
import { Badge } from "../../components/ui/badge.tsx";
import { Card, CardContent, CardHeader } from "../../components/ui/card.tsx";
import { EmptyState } from "../../components/ui/empty-state.tsx";
import { Skeleton } from "../../components/ui/skeleton.tsx";
import { useViewer, useWorkflows } from "../../data/react.tsx";
import { plural } from "../../lib/format.ts";
import { useFactoryData } from "./data.tsx";

export function GuardrailsScreen() {
  const { client } = useFactoryData();
  const viewer = useViewer();
  const flows = useWorkflows();
  const list = flows.data ?? [];
  return (
    <div className="sf-fv">
      <h2>Guardrails</h2>
      <p className="sf-muted">
        Checks run away from the agent, and people approve the exact version the checks passed.
      </p>
      {!client.capabilities.workflows ? (
        <EmptyState
          title="The checks aren't reported here"
          text="This factory doesn't serve its workflows. Each run still shows the checks it ran."
          action={<Link to="/runs">See the runs</Link>}
        />
      ) : flows.error && !flows.data ? (
        <EmptyState title="Couldn't load the workflows" text={flows.error} />
      ) : flows.loading ? (
        <Skeleton height={200} />
      ) : list.length === 0 ? (
        <EmptyState
          title="No workflow, so no checks"
          text="Generate a starter configuration under Setup."
          action={<Link to="/config">Open the configuration</Link>}
        />
      ) : (
        list.map((w) => {
          const checked = w.stages.filter((s) => s.gates?.length);
          const decided = w.stages.filter((s) => s.approval);
          return (
            <Card key={`${w.name}@${w.version}`} as="section" aria-label={w.name}>
              <CardHeader
                title={`${w.name} v${w.version}`}
                description={w.description ?? w.source.path}
              />
              <CardContent className="sf-fv__stack">
                {checked.map((s) => (
                  <div key={s.id} className="sf-fx-row">
                    <strong>
                      {s.id}: {plural(s.gates?.length ?? 0, "check")}
                    </strong>
                    {s.gates?.map((g) => (
                      <Badge key={g}>{g}</Badge>
                    ))}
                  </div>
                ))}
                {checked.length === 0 && <p>No stage has a check.</p>}
                <p>
                  {decided.length === 0
                    ? "Nobody approves anything in this workflow."
                    : `People decide at ${decided.map((s) => `${s.id} (${s.approval})`).join(", ")}.`}
                </p>
              </CardContent>
            </Card>
          );
        })
      )}
      <p className="sf-fl__links">
        {client.capabilities.workflows && <Link to="/workflows">Workflows in full</Link>}
        <Link to="/setup" search={{ tab: "yaml" }}>
          Change them
        </Link>
        {viewer.mode === "team" && <Link to="/policy">Team policy</Link>}
        {client.operatorRequest && client.capabilities.agents && (
          <Link to="/operator">Kill switches and autonomy</Link>
        )}
      </p>
    </div>
  );
}
