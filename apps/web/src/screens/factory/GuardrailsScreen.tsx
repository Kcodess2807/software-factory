/** Guardrails: what every change has to pass and who decides, as the running workflows say it. */
import type { WorkflowsResponse } from "@agentrail/contracts";
import { Link } from "@tanstack/react-router";
import { parse } from "yaml";
import {
  type Configured,
  configuredOf,
  EvalScorecardPanel,
} from "../../components/factory/EvalScorecardPanel.tsx";
import { Badge } from "../../components/ui/badge.tsx";
import { Card, CardContent, CardHeader } from "../../components/ui/card.tsx";
import { EmptyState } from "../../components/ui/empty-state.tsx";
import { Skeleton } from "../../components/ui/skeleton.tsx";
import type { FactoryClient } from "../../data/client.ts";
import { useViewer, useWorkflows } from "../../data/react.tsx";
import { plural } from "../../lib/format.ts";
import { useFactoryData, useLoaded } from "./data.tsx";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const specIn = (text: string): Record<string, unknown> => {
  try {
    const doc: unknown = parse(text);
    return isRecord(doc) && isRecord(doc.spec) ? doc.spec : {};
  } catch {
    return {};
  }
};
const named = (w: WorkflowsResponse[number], gate: string) => `${w.name}@${w.version} ${gate}`;

/**
 * How the evaluations and judges of the running workflows are set up. The files on disk say it, so
 * it is only known while they are the ones the factory runs. Of a file, only its kind, target,
 * enforcement and holdout mark are kept.
 */
export async function readConfigured(
  client: Pick<FactoryClient, "configStudio">,
  flows: WorkflowsResponse,
): Promise<{ inSync: boolean; gates: ReadonlyMap<string, Configured> }> {
  const gates = new Map<string, Configured>();
  const studio = client.configStudio;
  const tree = studio && (await studio.tree());
  if (!studio || !tree?.ok || !tree.value.revision) return { inSync: true, gates };
  if (!tree.value.revision.inSync) return { inSync: false, gates };
  const { entries } = tree.value;
  const specOf = async (path: string | undefined) => {
    const file = path === undefined ? undefined : await studio.readFile(path);
    return file?.ok ? specIn(file.value.content) : {};
  };
  await Promise.all(
    flows.map(async (w) => {
      const path = w.source.path.replace(/^\.factory\//, "");
      const own = (await specOf(entries.find((e) => e.path === path)?.path)).gates;
      const names = new Set(w.stages.flatMap((s) => s.gates ?? []));
      await Promise.all(
        [...names].map(async (gate) => {
          const inline = isRecord(own) && isRecord(own[gate]) ? own[gate] : {};
          const shared = entries.find((e) => e.category === "gates" && e.name === gate);
          const found = configuredOf({ ...(await specOf(shared?.path)), ...inline });
          if (found) gates.set(named(w, gate), found);
        }),
      );
    }),
  );
  return { inSync: true, gates };
}

export function GuardrailsScreen() {
  const { client } = useFactoryData();
  const viewer = useViewer();
  const flows = useWorkflows();
  const list = flows.data ?? [];
  const configured = useLoaded(
    `configured:${list.map((w) => `${w.name}@${w.version}:${w.digest}`).join()}`,
    () => readConfigured(client, list),
  );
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
                  <div key={s.id} className="sf-fv__stack">
                    <div className="sf-fx-row">
                      <strong>
                        {s.id}: {plural(s.gates?.length ?? 0, "check")}
                      </strong>
                      {s.gates?.map((g) => (
                        <Badge key={g}>{g}</Badge>
                      ))}
                    </div>
                    {s.gates?.map((g) => {
                      const how = configured.data?.gates.get(named(w, g));
                      return (
                        how && (
                          <EvalScorecardPanel
                            key={g}
                            surface="guardrails"
                            gate={g}
                            configured={how}
                            state={{ kind: "active" }}
                            onReload={configured.reload}
                          />
                        )
                      );
                    })}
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
      {configured.data?.inSync === false && (
        <p className="sf-muted">
          The saved configuration isn't the one that runs, so what each evaluation tests isn't
          shown.
        </p>
      )}
      {list.length > 0 && (
        <p className="sf-muted">
          Results are on each run. <Link to="/runs">See the runs</Link>
        </p>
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
