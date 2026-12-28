/**
 * Context pack and intent briefing wiring for agent stages in `factory up` (P2-42).
 *
 * Bridges `@agentrail/context`'s `ContextService` (`context.attach(engine.core.handle)` in
 * `up-agents.ts`) to `@agentrail/agent-stage`'s `ContextPromptProvider` so each agent attempt
 * gets:
 * - a deterministic context pack assembled within the task profile's token budget (and filtered
 *   to `profile.spec.context.include` when specified), never trimming the issue text or stage
 *   instructions;
 * - an intent briefing from other live runs' path reservations in the same repository, naming
 *   only paths, holder ids, and optional visible run titles (never private content).
 *
 * Without a context service (solo mode with nothing configured, or a replica where context prompt
 * injection is disabled), `wireContextPrompt` returns `undefined`, leaving prompts byte-identical
 * to before.
 */

import { setTimeout as sleep } from "node:timers/promises";
import { createSecretGuard, redactPromptStrings } from "@agentrail/agent-stage";
import {
  BRIEFING_LIMITS,
  CONTEXT_SECTION_OVERHEAD_TOKENS,
  type ContextPromptProvider,
  MAX_CONTEXT_BUDGET_TOKENS,
  type PromptAttemptContext,
  type PromptBriefingEntry,
  type PromptContextPack,
  type PromptIntentBriefing,
} from "@agentrail/agent-stage/context";
import {
  assemblePack,
  type ContextRecord,
  type ContextService,
  type ContextView,
  holderKey,
  PACK_LIMITS,
  PATH_LIMITS,
  parsePathGlob,
  validId,
  validRepository,
  validRunId,
} from "@agentrail/context";
import type {
  ContextBudget,
  ContextRecordKind,
  ContextReservationHolder,
} from "@agentrail/contracts";
import type { AgentStageRequest, LeaseAccess } from "@agentrail/workflow";
import type { SecretStore } from "./up-secrets.ts";

/** Enough for 1,024 simultaneous installation tokens, including overlaps during rotation. */
const MAX_LIVE_GIT_TOKENS = 1024;

/** Observe credentials already obtained by factory up. Reading the list never fetches a secret. */
export function wireCoordinatorCredentials(
  env: Record<string, string | undefined>,
  now = Date.now,
  warn?: (message: string) => void,
) {
  const stored = new Map<string, string[]>();
  const expiring = new Map<string, number>();
  let warnedFull = false;
  function pruneExpired(time: number) {
    for (const [token, expiry] of expiring) if (expiry <= time) expiring.delete(token);
    if (expiring.size < MAX_LIVE_GIT_TOKENS) warnedFull = false;
  }
  const register = (name: string, value: string | undefined) => {
    if (!value) stored.delete(name);
    else if (name.startsWith("intake.") && name.endsWith(".signing_secret"))
      stored.set(name, [
        value,
        ...value
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean),
      ]);
    else stored.set(name, [value]);
  };
  type GitCredential = NonNullable<LeaseAccess["git"]>["credential"];
  type Registered = Awaited<ReturnType<GitCredential>>;
  type Registration =
    | Extract<Registered, { ok: true }>
    | { ok: false; error: Extract<Registered, { ok: false }>["error"] & { retryAfterMs?: number } };

  return {
    gitAtCapacity() {
      pruneExpired(now());
      return expiring.size >= MAX_LIVE_GIT_TOKENS;
    },
    *credentials() {
      pruneExpired(now());
      for (const value of [
        env.GITHUB_TOKEN,
        env.GITLAB_TOKEN,
        env.FORGEJO_TOKEN,
        env.BITBUCKET_TOKEN,
        env.AZURE_DEVOPS_TOKEN,
        env.ANTHROPIC_API_KEY,
        env.OPENAI_API_KEY,
        env.FACTORY_JUDGE_PROXY_TOKEN,
        env.AGENTRAIL_API_KEY,
      ])
        if (value) yield value;
      for (const values of stored.values()) yield* values;
      yield* expiring.keys();
    },
    gitCredential(
      resolve: GitCredential,
      waitForCapacity = false,
      wait = (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }),
    ) {
      return async (repo: string, signal: AbortSignal): Promise<Registration> => {
        for (;;) {
          const result = await resolve(repo, signal);
          if (!result.ok) return result;
          const time = now();
          pruneExpired(time);
          const { token, expiresAt } = result.value;
          if (expiresAt <= time) return result;
          const previous = expiring.get(token);
          if (previous === undefined && expiring.size >= MAX_LIVE_GIT_TOKENS) {
            const message = `Git credential registry at its cap of ${MAX_LIVE_GIT_TOKENS} live tokens. Retry after a token expires.`;
            if (!warnedFull) {
              warnedFull = true;
              warn?.(message);
            }
            const retryAfterMs = Math.max(1000, Math.min(...expiring.values()) - time);
            const error = { code: "credential_unavailable", message, retryAfterMs };
            if (!waitForCapacity || signal.aborted) return { ok: false, error };
            try {
              await wait(Math.min(2_147_483_647, retryAfterMs), signal);
            } catch {
              return { ok: false, error };
            }
            if (signal.aborted) return { ok: false, error };
            continue;
          }
          expiring.set(token, Math.max(previous ?? 0, expiresAt));
          return result;
        }
      };
    },
    secretStore(store: SecretStore): SecretStore {
      return {
        where: store.where,
        howToStore: (name) => store.howToStore(name),
        async get(name) {
          const value = await store.get(name);
          register(name, value);
          return value;
        },
        async set(name, value) {
          await store.set(name, value);
          register(name, value);
        },
        async create(name, value) {
          const result = await store.create(name, value);
          register(name, result.value);
          return result;
        },
      };
    },
  };
}

/** Default context pack budget when a stage has no task profile. */
export const DEFAULT_CONTEXT_BUDGET_TOKENS = 4000;

type IncludeKind = NonNullable<ContextBudget["include"]>[number];

const INCLUDE_TO_KIND: Record<IncludeKind, ContextRecordKind> = {
  decisions: "decision",
  specs: "spec",
  conventions: "convention",
  runbooks: "runbook",
  notes: "note",
  related_runs: "run_summary",
};

export type WireContextPromptOptions = {
  /** Current credentials registered by the coordinator. Shapes are always scrubbed. */
  credentials?: () => Iterable<string>;
  /**
   * The team context service (`context.attach(engine.core.handle)` in `up-agents.ts`).
   * Omit (or pass `undefined`) when no context service is configured.
   */
  service?: ContextService | undefined;
  /**
   * Set `false` to disable prompt context injection (for example on a replica).
   * Defaults to `true` when `service` is provided.
   */
  enabled?: boolean;
  /** Default token budget when `request.profile` is absent. Default `4000`. */
  defaultBudgetTokens?: number;
  /** Clock for checking live path reservations. Default `Date.now`. */
  clock?: () => number;
  /**
   * Optional lookup for another run's visible title (for example from `engine.view(runId)` when
   * the run belongs to the same repository and the reader may see it). Return `undefined` if the
   * title is unavailable or not visible to this reader. Never return private content.
   */
  runTitle?: (
    runId: string,
    repository: string,
  ) => Promise<string | undefined> | string | undefined;
  /**
   * Optional resolver for this attempt's declared paths (for example from a partitioned fanout).
   * Merged with any live reservations this attempt already holds. No work item parameter is
   * read for paths: the contract names none (P2-R2 L6).
   */
  pathsFor?: (
    request: AgentStageRequest,
  ) => Promise<readonly string[] | undefined> | readonly string[] | undefined;
  /**
   * Optional resolver for seed context record ids linked to this work item. No work item
   * parameter is read for seeds: the contract names none (P2-R2 L6).
   */
  seedsFor?: (
    request: AgentStageRequest,
  ) => Promise<readonly string[] | undefined> | readonly string[] | undefined;
  /** Warning sink for non-fatal context read errors. */
  onWarning?: (message: string) => void;
};

/**
 * The view a pack is assembled from (P2-R2 L6). Every record it gives, by id (a seed, a relation,
 * a record that supersedes one) or in `records()`, applies to the run's repository: the team's,
 * or that repository's, as the Factory MCP's `context.get` rules. With an `include`, its kind is
 * also listed there. `assemblePack` still checks a scoped record's paths itself.
 */
function packView(
  view: ContextView,
  repository: string | undefined,
  allowed: ReadonlySet<ContextRecordKind> | undefined,
  redact: (text: string) => string,
): ContextView {
  const keep = (record: ContextRecord | undefined): record is ContextRecord => {
    if (record === undefined) return false;
    if (allowed !== undefined && !allowed.has(record.kind)) return false;
    const { scope } = record.content;
    return scope.level === "team" || scope.repository === repository;
  };
  // A seed body can be cut mid-credential by assemblePack. Scrub it before budgeting.
  const scrub = (record: ContextRecord): ContextRecord => ({
    ...record,
    content: {
      ...record.content,
      body: redact(record.content.body),
      title: redact(record.content.title),
    },
  });
  const records = () => view.records().filter(keep).map(scrub);
  return {
    get position() {
      return view.position;
    },
    get event() {
      return view.event;
    },
    get: (id) => {
      const record = view.get(id);
      return keep(record) ? scrub(record) : undefined;
    },
    revision: (id, revision) => {
      const record = view.revision(id, revision);
      return keep(record) ? scrub(record) : undefined;
    },
    history: (id) => (keep(view.get(id)) ? view.history(id) : []),
    records,
    count: () => records().length,
    outgoing: (id) => view.outgoing(id),
    incoming: (id) => view.incoming(id),
    reservations: (query) => view.reservations(query),
    conflicts: (query) => view.conflicts(query),
  };
}

function collectValidPaths(lists: readonly (readonly string[] | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const raw of list) {
      if (out.length >= PATH_LIMITS.perList) return out;
      if (seen.has(raw) || !parsePathGlob(raw).ok) continue;
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}

function collectValidSeeds(lists: readonly (readonly string[] | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const raw of list) {
      if (out.length >= PACK_LIMITS.seeds) return out;
      if (seen.has(raw) || !validId(raw)) continue;
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}

type GroupedHolder = {
  holder: ContextReservationHolder;
  paths: string[];
  expiresAt: string;
};

function groupByHolder(
  entries: readonly {
    holder: ContextReservationHolder;
    paths: readonly string[];
    expiresAt: string;
  }[],
): GroupedHolder[] {
  const byKey = new Map<
    string,
    { holder: ContextReservationHolder; paths: Set<string>; expiresAt: string }
  >();
  for (const entry of entries) {
    const key = holderKey(entry.holder);
    const existing = byKey.get(key);
    if (existing) {
      for (const path of entry.paths) existing.paths.add(path);
      if (Date.parse(entry.expiresAt) > Date.parse(existing.expiresAt)) {
        existing.expiresAt = entry.expiresAt;
      }
    } else {
      byKey.set(key, {
        holder: entry.holder,
        paths: new Set(entry.paths),
        expiresAt: entry.expiresAt,
      });
    }
  }
  return [...byKey.values()].map(({ holder, paths, expiresAt }) => ({
    holder,
    paths: [...paths],
    expiresAt,
  }));
}

/**
 * Wires the context service into the coordinator's attempt request builder.
 *
 * Returns `undefined` when no context service is configured or `enabled` is `false`.
 */
export function wireContextPrompt(
  options: WireContextPromptOptions,
): ContextPromptProvider | undefined {
  const { service } = options;
  if (!service || options.enabled === false) return undefined;
  const clock = options.clock ?? Date.now;
  const defaultBudgetTokens = options.defaultBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS;

  return async (
    request: AgentStageRequest,
    signal?: AbortSignal,
  ): Promise<PromptAttemptContext | undefined> => {
    if (signal?.aborted) return undefined;
    try {
      const view = await service.view();
      if (signal?.aborted) return undefined;

      const now = clock();
      const repository = validRepository(request.repo.slug) ? request.repo.slug : undefined;
      const holder: ContextReservationHolder | undefined = validRunId(request.runId)
        ? {
            kind: "run",
            runId: request.runId,
            ...(request.stage.branch !== undefined && /^b[1-9][0-9]*$/.test(request.stage.branch)
              ? { branch: request.stage.branch }
              : {}),
          }
        : undefined;

      // 1. Gather this attempt's declared paths (the resolver, and its own live reservations in
      //    this repository).
      const resolvedPaths = options.pathsFor ? await options.pathsFor(request) : undefined;
      if (signal?.aborted) return undefined;
      const ownHeldPaths =
        repository && holder
          ? view
              .reservations({ now, repository })
              .filter((r) => holderKey(r.holder) === holderKey(holder))
              .flatMap((r) => r.paths)
          : undefined;
      const ownPaths = collectValidPaths([resolvedPaths, ownHeldPaths]);

      // 2. Gather linked seed record ids.
      const resolvedSeeds = options.seedsFor ? await options.seedsFor(request) : undefined;
      if (signal?.aborted) return undefined;
      const seeds = collectValidSeeds([resolvedSeeds]);

      // 3. Build the intent briefing from other live reservations in the same repository.
      //    Never reads or exposes private content (no reservation purpose, bodies, or artifacts).
      let briefing: PromptIntentBriefing | undefined;
      if (repository) {
        const hasOwnPaths = ownPaths.length > 0;
        const grouped: GroupedHolder[] = hasOwnPaths
          ? groupByHolder(
              view
                .conflicts({
                  repository,
                  paths: ownPaths,
                  now,
                  ...(holder ? { holder } : {}),
                })
                .map((conflict) => ({
                  holder: conflict.holder,
                  paths: conflict.paths.map((overlap) => overlap.theirs),
                  expiresAt: conflict.expiresAt,
                })),
            )
          : groupByHolder(
              view
                .reservations({ now, repository })
                .filter((r) => !holder || holderKey(r.holder) !== holderKey(holder))
                .map((r) => ({
                  holder: r.holder,
                  paths: r.paths,
                  expiresAt: r.expiresAt,
                })),
            );

        if (grouped.length > 0) {
          const entries: PromptBriefingEntry[] = [];
          // Bounded (P2-R2 L7): the briefing rides on the attempt request, and the prompt shows
          // no more than this anyway.
          for (const group of grouped.slice(0, BRIEFING_LIMITS.entries)) {
            if (signal?.aborted) return undefined;
            let title: string | undefined;
            if (group.holder.kind === "run" && options.runTitle) {
              try {
                title = await options.runTitle(group.holder.runId, repository);
              } catch {
                title = undefined;
              }
            }
            entries.push({
              holder: group.holder,
              paths: group.paths.slice(0, BRIEFING_LIMITS.pathsPerEntry),
              expiresAt: group.expiresAt,
              ...(title ? { title } : {}),
              overlaps: hasOwnPaths,
            });
          }
          briefing = {
            repository,
            ...(hasOwnPaths ? { ownPaths } : {}),
            entries,
            // All active, in-scope holders expose coordination metadata. Only titles have
            // separate visibility. Count after repository, self, overlap and holder grouping.
            omitted: grouped.length - entries.length,
          };
        }
      }

      // Read credentials after the asynchronous lookups. A token may have rotated while
      // waiting for paths or a title. From here through handoff, assembly is synchronous.
      const guard = createSecretGuard();
      for (const value of options.credentials?.() ?? []) guard.addCredential(value);
      // 4. Build the context pack within the task profile's token budget (accounting for the
      //    `# Context` wrapper and fence so the whole section fits inside the profile budget).
      // Capped here rather than in the schema (P2-R2 L7): the request carrying the pack must fit
      // the commit that hands it over.
      const budgetTokens = Math.min(
        request.profile?.spec.context.budget_tokens ?? defaultBudgetTokens,
        MAX_CONTEXT_BUDGET_TOKENS,
      );
      const packBudget = Math.max(0, budgetTokens - CONTEXT_SECTION_OVERHEAD_TOKENS);
      let pack: PromptContextPack | undefined;
      if (packBudget > 0) {
        const include = request.profile?.spec.context.include;
        const allowed =
          include && include.length > 0
            ? new Set(include.map((k) => INCLUDE_TO_KIND[k]))
            : undefined;
        const text = request.workItem.title.slice(0, PACK_LIMITS.text);
        const assembled = assemblePack(packView(view, repository, allowed, guard.redact), {
          budget: { tokens: packBudget },
          ...(repository ? { repository } : {}),
          ...(repository && ownPaths.length > 0 ? { paths: ownPaths } : {}),
          ...(seeds.length > 0 ? { seeds } : {}),
          ...(text ? { text } : {}),
        });
        if (assembled.ok && assembled.pack.items.length > 0) {
          pack = {
            asOf: assembled.pack.asOf,
            budget: { tokens: budgetTokens, used: assembled.pack.budget.used },
            items: assembled.pack.items,
            omittedCount: assembled.pack.omittedCount,
          };
        }
      }

      if (!pack && !briefing) return undefined;
      const context = redactPromptStrings(
        {
          ...(pack ? { pack } : {}),
          ...(briefing ? { briefing } : {}),
        },
        guard.redact,
      );
      if (!guard.leaks(JSON.stringify(context))) return context;
      // A value spanning JSON syntax cannot be removed by editing individual strings.
      // Withhold the affected optional section before the request crosses the wire.
      if (context.pack && guard.leaks(JSON.stringify({ pack: context.pack }))) delete context.pack;
      if (context.briefing && guard.leaks(JSON.stringify({ briefing: context.briefing })))
        delete context.briefing;
      return (context.pack || context.briefing) && !guard.leaks(JSON.stringify(context))
        ? context
        : undefined;
    } catch (error) {
      if (!signal?.aborted) {
        options.onWarning?.(
          `context prompt: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return undefined;
    }
  };
}
