/**
 * Screens that need something this server doesn't serve (the ledger, work items and workflows on
 * a verify-only server; the review queue, runners and connections everywhere for now) say so
 * plainly instead of showing demo data as if it were real.
 */
import { Link, type RouteComponent } from "@tanstack/react-router";
import { EmptyState } from "../components/ui/empty-state.tsx";
import type { Capabilities } from "../data/client.ts";
import { useFactory } from "../data/react.tsx";

type Need = keyof Pick<Capabilities, "catalog" | "ledger" | "workItems" | "workflows" | "agents">;

export function NotAvailableYet({ title, text }: { title: string; text: string }) {
  return (
    <div className="sf-page">
      <EmptyState
        title={`${title}: not available yet`}
        text={text}
        action={<Link to="/runs">See the runs</Link>}
        tall
      />
    </div>
  );
}

const WHY: Record<Need, string> = {
  ledger: "Insights read the run ledger, and this data source has none.",
  catalog: "The factory server has no read model for this screen yet.",
  workItems:
    "This factory server only verifies pull requests. Work items arrive when it runs agents.",
  workflows:
    "This factory server doesn't serve its workflows. Read them in the repository's .factory/ directory.",
  agents:
    "This factory server only verifies pull requests: no agent writes a plan, so there is nothing to review here.",
};

export function gated(Screen: RouteComponent, need: Need, title: string) {
  return function GatedScreen() {
    const { client } = useFactory();
    if (!client.capabilities[need]) return <NotAvailableYet title={title} text={WHY[need]} />;
    return <Screen />;
  };
}
