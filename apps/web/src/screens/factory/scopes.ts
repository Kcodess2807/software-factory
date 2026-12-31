/**
 * Which repositories and worktrees there are, where a task runs, and which of the six destinations
 * a page belongs to. Pure.
 */
import type { RunsResponse, WorktreeResourceView } from "@agentrail/contracts";
import { parse } from "yaml";
import type { Mode, Scope, Surface } from "../../components/factory/index.tsx";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const SLUG = /^(?!\.{1,2}\/)[A-Za-z0-9_.-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;

/** An `owner/name`, which is all the API takes for a repository. */
export const isSlug = (repo: string): boolean => SLUG.test(repo);

export type FactoryFile = {
  /** Its own name, to call a factory by whose repository has no `owner/name` */
  name: string | null;
  repos: string[];
  /** Where its default pool runs, or null when the file doesn't say */
  mode: Mode | null;
};

const HERE = new Set(["docker", "os-sandbox", "os_sandbox", "native", "local"]);

/** What factory.yaml says about repositories and where work runs. A broken file says nothing. */
export function readFactoryFile(text: string): FactoryFile {
  let doc: unknown;
  try {
    doc = parse(text);
  } catch {
    doc = undefined;
  }
  const spec = isRecord(doc) && isRecord(doc.spec) ? doc.spec : {};
  const meta = isRecord(doc) && isRecord(doc.metadata) ? doc.metadata : {};
  const sources = isRecord(spec.intake) ? spec.intake.sources : undefined;
  const repos = (Array.isArray(sources) ? sources : []).flatMap((s: unknown) => {
    const filter = isRecord(s) && isRecord(s.filter) ? s.filter : {};
    return [filter.repo, ...(Array.isArray(filter.repos) ? filter.repos : [])];
  });
  const routing = Array.isArray(spec.routing) ? spec.routing : [];
  const main = routing.find((r) => isRecord(r) && typeof r.default === "string")?.default;
  const pool = isRecord(spec.pools) && typeof main === "string" ? spec.pools[main] : undefined;
  const providers = isRecord(pool) && Array.isArray(pool.providers) ? pool.providers : [];
  const [first] = providers.filter(isRecord);
  return {
    name: typeof meta.name === "string" ? meta.name : null,
    repos: [...new Set(repos.filter((r) => typeof r === "string" && isSlug(r)))],
    mode: !first
      ? null
      : first.isolation === "direct"
        ? "direct-local"
        : typeof first.type === "string" && HERE.has(first.type)
          ? "local-isolated"
          : "cloud-microvm",
  };
}

/**
 * Every place a person can be: each repository, then its worktrees. A worktree goes to the
 * repository its run is recorded for, or to the only one there is. Its path is never read for it.
 */
export function scopesOf(
  repos: readonly string[],
  worktrees: readonly WorktreeResourceView[],
  runs: RunsResponse,
): Scope[] {
  const recorded = new Map(runs.map((r) => [r.id, r.artifact?.git?.repo]));
  const [only] = repos;
  return repos.flatMap((repo): Scope[] => [
    { repo, worktree: null, runId: null },
    ...worktrees
      .filter((w) => {
        const known = w.activeRunId && recorded.get(w.activeRunId);
        return known ? known === repo : repos.length === 1 && repo === only;
      })
      .map((worktree) => ({ repo, worktree, runId: null })),
  ]);
}

/** The repositories runs name, the busiest first, then the ones only the configuration names. */
export function reposOf(runs: RunsResponse, configured: readonly string[]): string[] {
  const seen = new Map<string, number>();
  for (const r of runs) {
    const repo = r.artifact?.git?.repo;
    if (repo) seen.set(repo, (seen.get(repo) ?? 0) + 1);
  }
  const named = [...seen].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return [...new Set([...named.map(([repo]) => repo), ...configured])];
}

export type SurfacePath = "/threads" | "/inbox" | "/prs" | "/fleet" | "/guardrails" | "/setup";
export const HOME: Record<Surface, SurfacePath> = {
  threads: "/threads",
  needs: "/inbox",
  pulls: "/prs",
  fleet: "/fleet",
  guardrails: "/guardrails",
  setup: "/setup",
};

const PLACES: readonly [Surface, RegExp][] = [
  ["needs", /^\/(?:inbox|findings|notifications)(?:\/|$)/],
  ["pulls", /^\/(?:prs|pulls)(?:\/|$)/],
  ["fleet", /^\/(?:fleet|schedules|runs|work-items|runners|nodes)\/?$/],
  ["fleet", /^\/work-items\//],
  [
    "guardrails",
    /^\/(?:guardrails|benchmarks|insights|policy|budgets|workflows|review|operator)(?:\/|$)/,
  ],
  ["setup", /^\/(?:setup|config|settings|connections|team|context|org)(?:\/|$)/],
];

/**
 * The destination a page belongs to. The shell says "no threads yet" in place of an empty Threads
 * page, and the workspace has to open before there is any run, so until then it counts as Fleet.
 */
export function surfaceOf(path: string, hasRuns: boolean): Surface {
  const found = PLACES.find(([, at]) => at.test(path));
  if (found) return found[0];
  return /^\/workspace(?:\/|$)/.test(path) && !hasRuns ? "fleet" : "threads";
}

/** The run a page is about. */
export function runOfPath(path: string): string | null {
  const id = /^\/runs\/([^/]+)/.exec(path)?.[1];
  if (!id) return null;
  try {
    return decodeURIComponent(id);
  } catch {
    return null;
  }
}
