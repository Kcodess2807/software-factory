/**
 * One findings report (`/findings/$reportId`): found among `findingsReports`, its Markdown read
 * from the blob store by hash.
 */
import { Link, useParams } from "@tanstack/react-router";
import { FindingsReportBody } from "../components/agent/FindingsReport.tsx";
import { EmptyState } from "../components/ui/empty-state.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { useBlob, useFindingsReports } from "../data/react.tsx";

export function FindingsReportScreen() {
  const { reportId } = useParams({ from: "/findings/$reportId" });
  const reports = useFindingsReports();
  const item = reports.data?.find((r) => r.report.reportId === reportId);
  const blob = useBlob(item?.report.markdown);
  return (
    <div className="sf-page sf-findings-report">
      <nav className="sf-crumbs" aria-label="Breadcrumb">
        <Link to="/inbox">Needs you</Link> <span aria-hidden="true">/</span> <code>{reportId}</code>
      </nav>
      <header className="sf-page__head">
        <h1>{item?.title ?? "Findings report"}</h1>
      </header>
      {reports.error && !reports.data ? (
        <EmptyState title="Couldn't load the reports" text={reports.error} tall />
      ) : !reports.data ? (
        <Skeleton height={220} />
      ) : !item ? (
        <EmptyState
          title="No such report"
          text="The factory keeps the newest 12 reports; this one isn't among them."
          tall
        />
      ) : blob.status === "ready" ? (
        <FindingsReportBody item={item} markdown={blob.blob.text} />
      ) : blob.status === "failed" ? (
        <EmptyState title="Couldn't read the report" text={blob.error} tall />
      ) : (
        <Skeleton height={220} />
      )}
    </div>
  );
}
