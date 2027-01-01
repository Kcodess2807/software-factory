/**
 * FactoryClient over HTTP API v0 (packages/contracts/src/api.ts), the API `factory up` serves.
 *
 * A verify-only server (Milestone 1a) has runs, run detail, the Inbox's gate asks, two event
 * streams and one action (`rerun_gate`). An agent-run server (Milestone 1b) adds work items, the
 * cost estimate, workflows, blobs and every other action kind. `connectHttpClient` asks the
 * server which it is, and `capabilities` says so up front, so screens disable or hide what the
 * server can't do instead of failing.
 *
 * Every action carries what the person saw (an approval's `bindsTo`, a waiver's artifact hash)
 * and an `Idempotency-Key`, so a retried request lands once. A refusal (409) comes back as a
 * `Result` with the server's `code` and a sentence for it.
 *
 * fetch and EventSource are injected; nothing here touches a global except through them.
 */
import type {
  AccessError,
  AddBenchmarkCaseRequest,
  ApiError,
  BenchmarkDetailResponse,
  BenchmarkListResponse,
  BenchmarkReportView,
  ConfigApplyRequest,
  ConfigApplyResponse,
  ConfigFileResponse,
  ConfigRehearseRequest,
  ConfigRehearseResponse,
  ConfigTestFilterRequest,
  ConfigTestFilterResponse,
  ConfigValidateRequest,
  ConfigValidateResponse,
  DirectoryResponse,
  EstimateResponse,
  FactoryEvent,
  FindingFeedbackRequest,
  FindingFeedbackResponse,
  HealthResponse,
  InboxResponse,
  LedgerResponse,
  MeResponse,
  NodeSummary,
  NodesResponse,
  NodeView,
  PatchSelectionResult,
  PruneResourcesRequest,
  PruneResourcesResponse,
  QuickCommandsResponse,
  ResourcesResponse,
  RunActionRequest,
  RunActionResponse,
  RunDetailResponse,
  RunsResponse,
  SaveRepoRuleResponse,
  WorkflowsResponse,
  WorkItemCreated,
  WorkItemsResponse,
} from "@agentrail/contracts";
import { isSha256, MOBILE_WORKSPACE_HEADER, parseCognitiveTour } from "@agentrail/contracts";
import { API_PREFIX, API_ROUTES as ROUTES } from "@agentrail/contracts/api";
import { accessMessage, isAccessError, viewerOf } from "../model/access.ts";
import type { RunEvent } from "../model/events.ts";
import { asSessionEvent } from "../model/session.ts";
import type { Principal, RunDetail } from "../model/types.ts";
import { operatorRequest } from "../phase4/client.ts";
import {
  API_ACTIONS,
  isRefusal,
  refused,
  toActionRequest,
  toDecideRequest,
  UNSUPPORTED_BY_API,
} from "./actions.ts";
import type {
  BlobText,
  Capabilities,
  ConnectionState,
  FactoryClient,
  LedgerQuery,
  Result,
  ReviewedRun,
  ReviewProof,
  RunAction,
  Unsubscribe,
  WorkspaceClient,
} from "./client.ts";
import { NO_TEAM, NOT_AVAILABLE } from "./client.ts";
import { CONFIG_REHEARSE_ROUTE, type ConfigTreeWithRevision } from "./config-rehearse.ts";
import {
  principalsOf,
  principalsOfDetail,
  toInboxItem,
  toPrincipal,
  toRunDetail,
  toRunEvent,
  toRunSummary,
} from "./contract-map.ts";
import {
  type Backoff,
  type EventSourceFactory,
  type EventStream,
  openEventStream,
  type StreamState,
  splitEventId,
  type Timers,
} from "./sse.ts";
import { createTeamHttp } from "./team-http.ts";

/** The snapshot's last event id on every GET (api.ts, EVENT_HEAD_HEADER). */
export const EVENT_HEAD = "x-factory-event-head";

export { ROUTES };

const withId = (route: string, id: string) => route.replace(":id", encodeURIComponent(id));

/** The ledger's query string: `?group=a&group=b`, or nothing. */
export function ledgerQuery(query: LedgerQuery | undefined): string {
  const groups = query?.group ?? [];
  if (groups.length === 0) return "";
  const q = new URLSearchParams();
  for (const g of groups) q.append("group", g);
  return `?${q.toString()}`;
}
const withHash = (route: string, hash: string) => route.replace(":hash", encodeURIComponent(hash));

/** A verify-only server (Milestone 1a): reads, the ledger and `rerun_gate`. */
export const V0_CAPABILITIES: Capabilities = {
  decide: false,
  bulkApprove: false,
  actions: new Set<RunAction["kind"]>(["rerun_gate"]),
  people: false,
  ledger: true,
  catalog: false,
  workItems: false,
  workflows: false,
  blobs: false,
  agents: false,
};

/**
 * An agent-run server (Milestone 1b): decisions, every action kind the API has, work items with
 * the estimate, workflows and blobs. Bulk approve has no route (each decision carries its own
 * bindings), and the review queue, runners and connections have no read model yet.
 */
export const AGENT_CAPABILITIES: Capabilities = {
  ...V0_CAPABILITIES,
  decide: true,
  actions: API_ACTIONS,
  workItems: true,
  workflows: true,
  blobs: true,
  agents: true,
};

/**
 * What a server that says what it can do (`HealthResponse.capabilities`) may be offered:
 * `agents` is everything of Milestone 1b, `verify` alone is a verify-only server, and neither
 * is a server that only reads (no action at all). Undefined when the server sends no list (an
 * older server): probe it instead.
 */
export function capabilitiesFromHealth(health: HealthResponse): Capabilities | undefined {
  const list = health.capabilities;
  if (!Array.isArray(list)) return undefined;
  if (list.includes("agents")) {
    // An agent server without `verify` has no verify-only runs, but its own runs' gates still
    // re-run through the coordinator, so the action set stays the API's
    return AGENT_CAPABILITIES;
  }
  if (list.includes("verify")) return V0_CAPABILITIES;
  return { ...V0_CAPABILITIES, actions: new Set<RunAction["kind"]>() };
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type HttpClientOptions = {
  /** "" (same origin, the default) or an origin such as "http://127.0.0.1:7347" */
  baseUrl?: string;
  fetch: FetchLike;
  EventSource: EventSourceFactory;
  /** The signed-in person, from GET me (Phase 2: with their mode, roles and permitted actions) */
  me: MeResponse;
  /** GET health's answer at connection time: the node that answered, until `node()` asks again */
  health?: HealthResponse;
  /** What the server can do (`connectHttpClient` finds out). Default: a verify-only server */
  capabilities?: Capabilities;
  /** A fresh `Idempotency-Key` per action. Default: a random UUID */
  newKey?: () => string;
  timers?: Timers;
  backoff?: Backoff;
};

export type HttpClient = FactoryClient &
  WorkspaceClient & {
    /** Closes every open stream */
    close(): void;
    /**
     * The refusal that ended this browser's access, once a request got one (`refusalOf`): the
     * session was lost, or the node stopped serving. Undefined while access holds. The app shows
     * the refused page in place of everything it showed, and the client closes its streams.
     */
    refusal(): AccessError | undefined;
    subscribeRefusal(listener: (access: AccessError) => void): Unsubscribe;
  };

/** A non-2xx answer or a body of the wrong shape. */
export class ApiFailure extends Error {
  readonly status: number;
  /** The error body, when the server sent JSON (an `AccessError` on 401, 403 and 503) */
  readonly body: unknown;
  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (text.length === 0) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiFailure(res.status, `Not JSON from the server (HTTP ${res.status})`);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A factory server refusing this browser (ADR-0015, ADR-0013), from a response's status and JSON
 * body: an `AccessError` on 401, 403 or 503, or any 401 (HTTP's "who are you?": the server is
 * there and wants a session). Undefined for anything else, so a server that is down, or a proxy
 * with no server behind it, still isn't mistaken for one that refused.
 */
export function refusalOf(status: number, body: unknown): AccessError | undefined {
  if ((status === 401 || status === 403 || status === 503) && isAccessError(body)) return body;
  if (status === 401)
    return {
      ok: false,
      code: "unauthenticated",
      error: isObject(body) && typeof body.error === "string" ? body.error : "HTTP 401",
    };
  return undefined;
}

/**
 * Refusals that end the browser's access to the whole app, not one request: no session (or a lost
 * one), a request that isn't a person's, a replica that serves nothing yet. A role, a restricted
 * record or a read-only replica refuses one request and the app goes on.
 */
const ENDS_ACCESS: ReadonlySet<AccessError["code"]> = new Set<AccessError["code"]>([
  "unauthenticated",
  "not_a_person",
  "replica_syncing",
]);

/** The refusal in an `ApiFailure`, if it is one. */
const refusalIn = (e: unknown): AccessError | undefined =>
  e instanceof ApiFailure ? refusalOf(e.status, e.body) : undefined;

const errorText = (body: unknown, status: number): string =>
  isObject(body) && body.ok === false && typeof body.error === "string"
    ? (body as ApiError).error
    : `HTTP ${status}`;

/** Shape checks at the edge: enough to fail loudly on a wrong server, not a full schema check. */
const isRunSummaryLike = (v: unknown): boolean =>
  isObject(v) &&
  typeof v.id === "string" &&
  typeof v.status === "string" &&
  isObject(v.workItem) &&
  isObject(v.workflow) &&
  Array.isArray(v.stages);

const isRunsResponse = (v: unknown): v is RunsResponse =>
  Array.isArray(v) && v.every(isRunSummaryLike);
function validProof(value: unknown, detail: RunDetailResponse): value is ReviewProof {
  if (!isObject(value) || !isObject(value.pyramid)) return false;
  const tour = parseCognitiveTour(value.tour);
  const p = value.pyramid;
  const change = detail.run.artifact;
  const card = detail.evidence[0];
  return (
    !!tour &&
    !!card &&
    !!change &&
    card.runId === detail.run.id &&
    card.approving.some((b) => b.name === change.name && b.hash === change.hash) &&
    tour.artifactHash === change.hash &&
    tour.evidenceHash === card.evidenceHash &&
    p.evidenceHash === tour.evidenceHash &&
    (p.affected === null ||
      (Array.isArray(p.affected) && p.affected.every((s) => typeof s === "string"))) &&
    Array.isArray(p.rationale) &&
    p.rationale.every(
      (r) =>
        isObject(r) &&
        typeof r.text === "string" &&
        (r.source === "policy" || r.source === "verifier" || r.source === "agent"),
    ) &&
    Array.isArray(p.facts) &&
    p.facts.every(
      (f) =>
        isObject(f) &&
        f.artifactHash === change.hash &&
        f.evidenceHash === tour.evidenceHash &&
        card.gates.some((g) => g.name === f.gate && g.artifactHash === change.hash) &&
        ((f.kind === "tests" &&
          [f.passed, f.skipped, f.failed, f.total].every(
            (n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0,
          )) ||
          (f.kind === "judge" &&
            typeof f.attempt === "number" &&
            f.attempt >= 1 &&
            Number.isSafeInteger(f.attempt) &&
            typeof f.outcome === "string" &&
            ["pass", "veto", "inconclusive", "error"].includes(f.outcome)) ||
          (f.kind === "agentrail_eval" &&
            (f.score === null || (typeof f.score === "number" && f.score >= 0 && f.score <= 100)) &&
            typeof f.target === "string" &&
            (f.unit === "%" || f.unit === "/100") &&
            ["deployed", "candidate", "local_replay"].includes(f.target))),
    )
  );
}

function feedbackSnapshot(
  v: unknown,
  runId: string,
): v is Extract<FindingFeedbackResponse, { ok: true }> {
  if (!isObject(v) || v.ok !== true || !Array.isArray(v.records) || !isObject(v.counts))
    return false;
  let useful = 0;
  for (const r of v.records) {
    if (
      !isObject(r) ||
      r.runId !== runId ||
      typeof r.id !== "string" ||
      !isObject(r.actor) ||
      typeof r.actor.id !== "string" ||
      typeof r.findingId !== "string" ||
      !isSha256(r.artifactHash) ||
      typeof r.at !== "string" ||
      typeof r.reason !== "string" ||
      !["false_positive", "duplicate", "not_actionable", "wrong_scope", "other"].includes(
        r.reason,
      ) ||
      (r.note !== undefined && typeof r.note !== "string") ||
      (r.value !== "useful" && r.value !== "not_useful")
    )
      return false;
    if (r.value === "useful") useful++;
  }
  return v.counts.useful === useful && v.counts.not_useful === v.records.length - useful;
}

const isRunDetailResponse = (
  v: unknown,
): v is RunDetailResponse & Pick<RunDetail, "contextProvenance"> =>
  isObject(v) &&
  isRunSummaryLike(v.run) &&
  Array.isArray(v.evidence) &&
  Array.isArray(v.events) &&
  (v.contextProvenance === undefined ||
    (Array.isArray(v.contextProvenance) &&
      v.contextProvenance.every(
        (dispatch) =>
          isObject(dispatch) &&
          typeof dispatch.leaseId === "string" &&
          isObject(dispatch.stage) &&
          typeof dispatch.stage.id === "string" &&
          Number.isSafeInteger(dispatch.stage.attempt) &&
          (dispatch.stage.iteration === undefined ||
            Number.isSafeInteger(dispatch.stage.iteration)) &&
          (dispatch.stage.branch === undefined || typeof dispatch.stage.branch === "string") &&
          Array.isArray(dispatch.records) &&
          dispatch.records.every(
            (record) =>
              isObject(record) &&
              typeof record.id === "string" &&
              Number.isSafeInteger(record.revision),
          ),
      )));
const isInboxResponse = (v: unknown): v is InboxResponse =>
  Array.isArray(v) && v.every((i) => isObject(i) && typeof i.id === "string" && isObject(i.run));
const isLedgerResponse = (v: unknown): v is LedgerResponse =>
  Array.isArray(v) &&
  v.every(
    (e) =>
      isObject(e) &&
      typeof e.id === "string" &&
      typeof e.runId === "string" &&
      isObject(e.outcome) &&
      typeof e.outcome.value === "string" &&
      isObject(e.taskKind) &&
      isObject(e.cost) &&
      isObject(e.time) &&
      Array.isArray(e.gates),
  );
const isHealthResponse = (v: unknown): v is HealthResponse =>
  isObject(v) &&
  v.ok === true &&
  typeof v.version === "string" &&
  v.mode === "local" &&
  (v.capabilities === undefined ||
    (Array.isArray(v.capabilities) && v.capabilities.every((c) => typeof c === "string")));
const isPrincipal = (v: unknown): v is MeResponse =>
  isObject(v) && typeof v.id === "string" && typeof v.kind === "string";
const isRange = (v: unknown): boolean =>
  isObject(v) &&
  typeof v.low === "number" &&
  typeof v.expected === "number" &&
  typeof v.high === "number";
const isEstimate = (v: unknown): v is EstimateResponse =>
  isObject(v) &&
  isRange(v.usd) &&
  isRange(v.minutes) &&
  isObject(v.basis) &&
  typeof v.basis.kind === "string" &&
  Array.isArray(v.byStage);
const isWorkItemsResponse = (v: unknown): v is WorkItemsResponse =>
  Array.isArray(v) &&
  v.every(
    (row) =>
      isObject(row) &&
      isObject(row.workItem) &&
      typeof row.workItem.id === "string" &&
      typeof row.workItem.title === "string" &&
      Array.isArray(row.runIds),
  );
const isWorkItemCreated = (v: unknown): v is WorkItemCreated =>
  isObject(v) && v.ok === true && typeof v.workItemId === "string" && typeof v.runId === "string";
const isWorkflowsResponse = (v: unknown): v is WorkflowsResponse =>
  Array.isArray(v) &&
  v.every(
    (w) =>
      isObject(w) &&
      typeof w.name === "string" &&
      typeof w.version === "number" &&
      Array.isArray(w.stages) &&
      Array.isArray(w.intake),
  );
const isNodeView = (v: unknown): v is NodeView =>
  isObject(v) &&
  typeof v.id === "string" &&
  (v.role === "solo" || v.role === "coordinator" || v.role === "replica");
const isDirectoryResponse = (v: unknown): v is DirectoryResponse =>
  isObject(v) &&
  (v.view === "full" || v.view === "public") &&
  typeof v.owner === "string" &&
  Array.isArray(v.users) &&
  v.users.every((u) => isObject(u) && typeof u.id === "string" && Array.isArray(u.roles)) &&
  Array.isArray(v.groups);
const isNodesResponse = (v: unknown): v is NodesResponse =>
  isObject(v) &&
  Array.isArray(v.nodes) &&
  v.nodes.every(
    (n) =>
      isObject(n) &&
      typeof n.id === "string" &&
      Array.isArray(n.roles) &&
      typeof n.state === "string" &&
      typeof n.lastSeenAt === "string",
  );
const isFactoryEvent = (v: unknown): v is FactoryEvent =>
  isObject(v) &&
  typeof v.id === "string" &&
  typeof v.type === "string" &&
  typeof v.stream === "string" &&
  isObject(v.payload) &&
  isObject(v.actor);

type Snapshot<T> = { body: T; head: string | undefined };

async function getSnapshot<T>(
  fetchFn: FetchLike,
  url: string,
  guard: (v: unknown) => v is T,
  init?: RequestInit,
): Promise<Snapshot<T>> {
  const res = await fetchFn(url, { headers: { accept: "application/json" }, ...init });
  const body = await readJson(res);
  if (!res.ok)
    throw new ApiFailure(
      res.status,
      isAccessError(body) ? accessMessage(body) : errorText(body, res.status),
      body,
    );
  if (!guard(body)) throw new ApiFailure(res.status, `Unexpected response from ${url}`);
  const head = res.headers.get(EVENT_HEAD) ?? undefined;
  return { body, head: head === "" ? undefined : head };
}

async function getJson<T>(
  fetchFn: FetchLike,
  url: string,
  guard: (v: unknown) => v is T,
  init?: RequestInit,
): Promise<T> {
  return (await getSnapshot(fetchFn, url, guard, init)).body;
}

/**
 * The earliest of several snapshot heads, so a stream opened after all of them misses nothing
 * any of them left out. Undefined when they can't be ordered (different nodes, odd ids): the
 * stream then starts at the beginning, which is slow but complete.
 */
export function earliestHead(heads: readonly string[]): string | undefined {
  let best: { id: string; node: string; seq: number } | undefined;
  for (const id of heads) {
    const parts = splitEventId(id);
    if (!parts) return undefined;
    const [node, seq] = parts;
    if (best && best.node !== node) return undefined;
    if (!best || seq < best.seq) best = { id, node, seq };
  }
  return best?.id;
}

const RANK: Record<StreamState, number> = { live: 0, connecting: 1, reconnecting: 2, offline: 3 };

export function createHttpClient(opts: HttpClientOptions): HttpClient {
  const base = opts.baseUrl ?? "";
  const url = (path: string) => `${base}${path}`;
  /**
   * Every request goes through `fetchFn`, which watches for a refusal that ends access (a session
   * lost while the app is open, ADR-0015): the first one closes the streams and tells the app,
   * which shows the refused page instead of anything it read before.
   */
  let lost: AccessError | undefined;
  const refusalListeners = new Set<(access: AccessError) => void>();
  const notice = (status: number, body: unknown) => {
    if (lost) return;
    const access = refusalOf(status, body);
    if (!access || !ENDS_ACCESS.has(access.code)) return;
    lost = access;
    closeFeeds();
    for (const l of [...refusalListeners]) l(access);
  };
  const fetchFn: FetchLike = async (input, init) => {
    const res = await opts.fetch(input, init);
    if (!lost && (res.status === 401 || res.status === 403 || res.status === 503)) {
      let body: unknown;
      try {
        body = await readJson(res.clone());
      } catch {
        body = undefined;
      }
      notice(res.status, body);
    }
    return res;
  };
  const me = toPrincipal(opts.me);
  const viewer = viewerOf(opts.me);
  let lastNode: NodeView | undefined = isNodeView(opts.health?.node) ? opts.health.node : undefined;
  const people = new Map<string, Principal>([[me.id, me]]);
  const learn = (list: readonly { id: string; kind: string }[]) => {
    for (const p of list) {
      const principal = toPrincipal(p as MeResponse);
      if (!people.has(principal.id)) people.set(principal.id, principal);
    }
  };
  const diffViews = new Map<string, Set<string>>();

  type Feed = {
    /** Undefined while the feed waits for the snapshots it continues from */
    stream: EventStream | undefined;
    listeners: Set<(e: RunEvent) => void>;
    runId: string;
  };
  const feeds = new Map<string, Feed>();
  /**
   * Snapshot-then-stream (api.ts): a feed continues from the event head of the snapshots read
   * for it. `heads` holds the newest head per feed path; `pending` the snapshots still in
   * flight, which a feed opening now waits for so it doesn't start before them.
   */
  const heads = new Map<string, string>();
  const pending = new Map<string, Set<Promise<string | undefined>>>();
  function snapshot<T>(feedPath: string, read: Promise<Snapshot<T>>): Promise<T> {
    const head = read.then(
      (s) => s.head,
      () => undefined,
    );
    const set = pending.get(feedPath) ?? new Set();
    set.add(head);
    pending.set(feedPath, set);
    void head.then((h) => {
      set.delete(head);
      if (set.size === 0 && pending.get(feedPath) === set) pending.delete(feedPath);
      if (h !== undefined) heads.set(feedPath, h);
    });
    return read.then((s) => s.body);
  }
  /** A fresh head for a feed whose cursor the server no longer accepts: its snapshot's head. */
  const refreshCursor = (snapshotRoute: string) => async () => {
    const res = await fetchFn(url(snapshotRoute), { headers: { accept: "application/json" } });
    await res.body?.cancel().catch(() => {});
    return res.ok ? (res.headers.get(EVENT_HEAD) ?? undefined) : undefined;
  };
  const connectionListeners = new Set<(s: ConnectionState) => void>();
  let lastConnection: ConnectionState = "live";
  function closeFeeds() {
    for (const f of feeds.values()) f.stream?.close();
    feeds.clear();
    announce();
  }

  const connection = (): ConnectionState => {
    let worst: StreamState = "live";
    for (const f of feeds.values()) {
      const state = f.stream ? f.stream.state() : "connecting";
      if (RANK[state] > RANK[worst]) worst = state;
    }
    return worst;
  };
  const announce = () => {
    const now = connection();
    if (now === lastConnection) return;
    lastConnection = now;
    for (const l of connectionListeners) l(now);
  };

  /** One stream per path, shared by every subscriber, closed when the last one leaves. */
  function follow(
    path: string,
    runId: string,
    snapshotRoute: string,
    listener: (e: RunEvent) => void,
  ): Unsubscribe {
    let feed = feeds.get(path);
    if (!feed) {
      const listeners = new Set<(e: RunEvent) => void>();
      const deliver = (e: RunEvent) => {
        for (const l of [...listeners]) l(e);
      };
      const created: Feed = { stream: undefined, listeners, runId };
      const open = (lastEventId: string | undefined) => {
        if (feeds.get(path) !== created || lost) return;
        created.stream = openEventStream({
          url: url(path),
          EventSource: opts.EventSource,
          ...(lastEventId !== undefined ? { lastEventId } : {}),
          ...(opts.timers ? { timers: opts.timers } : {}),
          ...(opts.backoff ? { backoff: opts.backoff } : {}),
          refreshCursor: refreshCursor(snapshotRoute),
          onMessage: (m) => {
            let parsed: unknown;
            try {
              parsed = JSON.parse(m.data);
            } catch {
              return;
            }
            if (!isFactoryEvent(parsed)) return;
            deliver(toRunEvent(parsed, people));
          },
          onState: () => announce(),
          onResync: () => deliver({ type: "stream.resynced", runId, at: Date.now() }),
        });
        announce();
      };
      feed = created;
      feeds.set(path, created);
      const inFlight = pending.get(path);
      if (inFlight && inFlight.size > 0) {
        // Opening now would start before (or long after) the snapshots being read: wait for
        // them, then continue from the earliest, so no reader misses an event.
        void Promise.all([...inFlight]).then((read) => {
          const known = read.filter((h): h is string => h !== undefined);
          open(known.length > 0 ? earliestHead(known) : heads.get(path));
        });
      } else {
        open(heads.get(path));
      }
      announce();
    }
    const current = feed;
    current.listeners.add(listener);
    return () => {
      current.listeners.delete(listener);
      if (current.listeners.size === 0 && feeds.get(path) === current) {
        current.stream?.close();
        feeds.delete(path);
        announce();
      }
    };
  }

  const capabilities = opts.capabilities ?? V0_CAPABILITIES;
  const newKey = opts.newKey ?? randomKey;
  const blobs = new Map<string, BlobText>();
  const failure = (e: unknown): { ok: false; error: string } => ({
    ok: false,
    error: e instanceof Error ? e.message : String(e),
  });

  /** Retry a dropped keyed POST once, including a drop while reading its receipt. */
  async function post(path: string, body: unknown, key?: string) {
    const request = {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...(key && { "idempotency-key": key }),
      },
      body: JSON.stringify(body),
    };
    async function send() {
      const res = await fetchFn(url(path), request);
      const data = await readJson(res).catch((error) => {
        // An HTTP refusal or malformed JSON is an answer, not a transport failure.
        if (res.ok && !(error instanceof ApiFailure)) throw error;
        return undefined;
      });
      return { status: res.status, ok: res.ok, body: data };
    }
    try {
      return await send();
    } catch (error) {
      if (!key) throw error;
      return send();
    }
  }

  async function sendAction(runId: string, request: RunActionRequest): Promise<Result> {
    let res: Awaited<ReturnType<typeof post>>;
    try {
      res = await post(withId(ROUTES.runActions, runId), request, newKey());
    } catch (e) {
      return failure(e);
    }
    const parsed: RunActionResponse | unknown = res.body;
    if (res.ok && isObject(parsed) && parsed.ok === true) return { ok: true, value: undefined };
    // 401, 403 or 503 before any action rule ran: a role, a replica, no session (ADR-0015)
    if (isAccessError(parsed)) return { ok: false, error: accessMessage(parsed) };
    const text = errorText(parsed, res.status);
    if (isObject(parsed) && isRefusal(parsed.code)) return refused(parsed.code, text);
    if (res.status === 501) return { ok: false, error: NOT_AVAILABLE };
    return { ok: false, error: text };
  }

  async function jsonRequest<T>(
    path: string,
    method: "POST" | "PUT" | "GET" = "GET",
    body?: unknown,
  ): Promise<Result<T>> {
    try {
      const res = await fetchFn(url(path), {
        method,
        headers: {
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const data = await readJson(res);
      if (!res.ok)
        return {
          ok: false,
          status: res.status,
          error: errorText(data, res.status),
          ...(isObject(data) && isRefusal(data.code) ? { code: data.code } : {}),
        };
      return { ok: true, value: data as T };
    } catch (e) {
      return failure(e);
    }
  }
  async function feedback(
    runId: string,
    req?: FindingFeedbackRequest,
  ): Promise<FindingFeedbackResponse> {
    const res = await jsonRequest<unknown>(
      withId(ROUTES.findingFeedback, runId),
      req ? "POST" : "GET",
      req,
    );
    if (!res.ok) return res;
    if (
      !feedbackSnapshot(res.value, runId) ||
      (req &&
        !res.value.records.some(
          (r) =>
            r.actor.id === me.id &&
            r.findingId === req.findingId &&
            r.artifactHash === req.artifactHash &&
            r.value === req.value &&
            r.reason === req.reason &&
            r.note === req.note,
        ))
    )
      return { ok: false, error: "Unexpected feedback response" };
    return res.value;
  }

  const teamHttp = createTeamHttp({
    fetch: fetchFn,
    url,
    routes: ROUTES,
    viewer,
    newKey,
  });

  return {
    ...teamHttp,
    operatorRequest: operatorRequest((path, init) => fetchFn(url(path), init)),
    source: "api",
    capabilities,
    // In solo mode GET me is the factory's owner
    ownerId: me.id,
    connection,
    subscribeConnection(listener) {
      connectionListeners.add(listener);
      return () => connectionListeners.delete(listener);
    },
    me: () => me,
    // v0 has no people route: everyone the runs named so far, starting with you
    listPeople: async () => [...people.values()],
    async listInbox() {
      const items = await snapshot(
        ROUTES.events,
        getSnapshot(fetchFn, url(ROUTES.inbox), isInboxResponse),
      );
      for (const i of items) learn([i.owner, ...(i.assignees ?? [])]);
      return items.map((item) => ({
        ...toInboxItem(item),
        ...(item.disposition === "routine" || item.disposition === "escalation"
          ? { disposition: item.disposition }
          : {}),
      }));
    },
    async listRuns() {
      const runs = await snapshot(
        ROUTES.events,
        getSnapshot(fetchFn, url(ROUTES.runs), isRunsResponse),
      );
      for (const r of runs) learn(principalsOf(r));
      return runs.map(toRunSummary);
    },
    async getRun(id): Promise<ReviewedRun | null> {
      try {
        const res = await snapshot(
          withId(ROUTES.runEvents, id),
          getSnapshot(fetchFn, url(withId(ROUTES.run, id)), isRunDetailResponse),
        );
        learn(principalsOfDetail(res));
        const run: ReviewedRun = toRunDetail(res, people);
        if ("reviewProof" in res && validProof(res.reviewProof, res))
          run.reviewProof = res.reviewProof;
        return run;
      } catch (e) {
        if (e instanceof ApiFailure && e.status === 404) return null;
        throw e;
      }
    },
    listLedger: (query) =>
      snapshot(
        ROUTES.events,
        getSnapshot(fetchFn, url(`${ROUTES.ledger}${ledgerQuery(query)}`), isLedgerResponse),
      ),
    watchSession(runId, handlers) {
      // Its own stream, outside the app's live state: it ends with the attempt, not the app
      if (lost) return () => {};
      const stream = openEventStream({
        url: url(withId(ROUTES.runSession, runId)),
        terminal: { event: "end", onEnd: () => handlers.onState?.("ended") },
        EventSource: opts.EventSource,
        ...(opts.timers ? { timers: opts.timers } : {}),
        ...(opts.backoff ? { backoff: opts.backoff } : {}),
        onMessage: (m) => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(m.data);
          } catch {
            return;
          }
          const e = asSessionEvent(parsed);
          // Another run's event is never shown here, whatever the server sent
          if (!e || e.runId !== runId) return;
          handlers.onEvent(e);
        },
        onState: (state) => handlers.onState?.(state),
      });
      handlers.onState?.(stream.state());
      return () => stream.close();
    },
    subscribe: (listener) => follow(ROUTES.events, "", ROUTES.runs, listener),
    subscribeRun: (runId, listener) =>
      follow(withId(ROUTES.runEvents, runId), runId, withId(ROUTES.run, runId), listener),
    async recordDiffViewed(runId, hash) {
      // Kept in this tab only: v0 has no route for it, and nothing in v0 depends on it
      const set = diffViews.get(runId) ?? new Set();
      set.add(hash);
      diffViews.set(runId, set);
    },
    diffViewed: async (runId) => [...(diffViews.get(runId) ?? [])],
    async decide(input): Promise<Result> {
      if (!capabilities.decide) return { ok: false, error: NOT_AVAILABLE };
      const mapped = toDecideRequest(input);
      if (!mapped.ok) return mapped;
      if (mapped.request.kind === "decide" && input.diffComments)
        mapped.request.diffComments = input.diffComments;
      return sendAction(input.runId, mapped.request);
    },
    // No route: every decision carries its own approval id and bindings
    bulkApprove: async () => ({ ok: false, error: NOT_AVAILABLE }),
    async act(runId, action): Promise<Result> {
      if (!capabilities.actions.has(action.kind))
        return {
          ok: false,
          error:
            capabilities.decide && UNSUPPORTED_BY_API.has(action.kind)
              ? `The factory server has no "${action.kind}" action yet`
              : NOT_AVAILABLE,
        };
      const mapped = toActionRequest(action);
      if (!mapped.ok) return mapped;
      if (mapped.request.kind === "guide" && action.kind === "guide" && action.diffComments)
        mapped.request.diffComments = action.diffComments;
      return sendAction(runId, mapped.request);
    },
    async listWorkItems() {
      if (!capabilities.workItems) return [];
      const rows = await snapshot(
        ROUTES.events,
        getSnapshot(fetchFn, url(ROUTES.workItems), isWorkItemsResponse),
      );
      learn(rows.map((r) => r.workItem.requester).filter((p) => isObject(p)));
      return rows;
    },
    async createWorkItem(request) {
      if (!capabilities.workItems) return { ok: false, error: NOT_AVAILABLE };
      try {
        const res = await post(ROUTES.workItems, request, newKey());
        if (res.ok && isWorkItemCreated(res.body))
          return {
            ok: true,
            value: {
              workItemId: res.body.workItemId,
              runId: res.body.runId,
              duplicate: res.body.duplicate === true,
            },
          };
        return { ok: false, error: errorText(res.body, res.status) };
      } catch (e) {
        return failure(e);
      }
    },
    async estimate(request) {
      if (!capabilities.workItems) return { ok: false, error: NOT_AVAILABLE };
      try {
        const res = await post(ROUTES.estimate, request);
        if (res.ok && isEstimate(res.body)) return { ok: true, value: res.body };
        return {
          ok: false,
          error: res.ok
            ? `Unexpected response from ${ROUTES.estimate}`
            : errorText(res.body, res.status),
        };
      } catch (e) {
        return failure(e);
      }
    },
    async listWorkflows() {
      if (!capabilities.workflows) return [];
      return getJson(fetchFn, url(ROUTES.workflows), isWorkflowsResponse);
    },
    async getBlobBytes(hash, signal) {
      if (!isSha256(hash)) return { ok: false, error: "Invalid image digest" };
      try {
        const res = await fetchFn(url(withHash(ROUTES.blobRaw, hash)), {
          cache: "no-store",
          redirect: "error",
          ...(signal && { signal }),
        });
        if (!res.ok)
          return {
            ok: false,
            status: res.status,
            error: errorText(await readJson(res).catch(() => undefined), res.status),
          };
        if (res.headers.get("content-type") !== "image/png")
          return { ok: false, error: "PNG evidence required" };
        const bytes = await res.arrayBuffer();
        const signature = new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 8));
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
        if (
          signal?.aborted ||
          `sha256:${Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")}` !==
            hash ||
          ![137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => signature[i] === b)
        )
          return { ok: false, error: "Invalid screenshot evidence" };
        return { ok: true, value: { hash, mediaType: "image/png", bytes } };
      } catch (e) {
        return failure(e);
      }
    },
    getFindingFeedback: (runId) => feedback(runId),
    submitFindingFeedback: feedback,
    async saveRepoRule(req): Promise<SaveRepoRuleResponse> {
      const res = await jsonRequest<unknown>(ROUTES.configRules, "POST", req);
      if (!res.ok) return res;
      const v = res.value;
      if (isObject(v) && v.ok === true) {
        if (v.mode === "direct" && req.mode === "direct" && isSha256(v.digest))
          return { ok: true, mode: "direct", digest: v.digest };
        if (
          v.mode === "pr" &&
          isObject(v.proposal) &&
          v.proposal.targetFile === req.targetFile &&
          v.proposal.ruleText === req.ruleText.trim()
        )
          return {
            ok: true,
            mode: "pr",
            proposal: { targetFile: req.targetFile, ruleText: req.ruleText.trim() },
          };
      }
      return { ok: false, error: "Unexpected rule response" };
    },
    async getBlob(hash): Promise<Result<BlobText>> {
      if (!capabilities.blobs) return { ok: false, error: NOT_AVAILABLE };
      // Content-addressed: a blob never changes, so one fetch per hash is enough
      const known = blobs.get(hash);
      if (known) return { ok: true, value: known };
      try {
        const res = await fetchFn(url(withHash(ROUTES.blob, hash)));
        if (!res.ok) {
          const body = await readJson(res).catch(() => undefined);
          return {
            ok: false,
            error:
              res.status === 404
                ? "This content isn't stored (it was deleted, or no run refers to it)"
                : errorText(body, res.status),
          };
        }
        const mediaType = (res.headers.get("content-type") ?? "application/octet-stream")
          .split(";")[0]
          ?.trim() as string;
        const blob: BlobText = { hash, mediaType, text: await res.text() };
        blobs.set(hash, blob);
        return { ok: true, value: blob };
      } catch (e) {
        return failure(e);
      }
    },
    viewer: () => viewer,
    async node() {
      try {
        const health = await getJson(fetchFn, url(ROUTES.health), isHealthResponse);
        lastNode = isNodeView(health.node) ? health.node : undefined;
      } catch {
        // Keep the last answer: a replica that can't be asked is no fresher than it was
      }
      return lastNode;
    },
    async getDirectory(): Promise<Result<DirectoryResponse>> {
      if (viewer.mode !== "team") return { ok: false, error: NO_TEAM };
      try {
        return {
          ok: true,
          value: await getJson(fetchFn, url(ROUTES.users), isDirectoryResponse),
        };
      } catch (e) {
        if (e instanceof ApiFailure && e.status === 404) return { ok: false, error: NO_TEAM };
        return failure(e);
      }
    },
    async listNodes(): Promise<Result<NodeSummary[]>> {
      if (viewer.mode !== "team") return { ok: false, error: NO_TEAM };
      try {
        const body = await getJson(fetchFn, url(ROUTES.nodes), isNodesResponse);
        return { ok: true, value: body.nodes };
      } catch (e) {
        return failure(e);
      }
    },
    close: closeFeeds,
    refusal: () => lost,
    subscribeRefusal(listener) {
      refusalListeners.add(listener);
      return () => refusalListeners.delete(listener);
    },
    getPatchDiff: (id) => jsonRequest(withId(ROUTES.patchSelection, id)),
    async patchSelection(request) {
      const result = await jsonRequest<PatchSelectionResult>(
        withId(ROUTES.patchSelection, request.reviewed.runId),
        "POST",
        request,
      );
      return result.ok ? result.value : result;
    },
    getCiSteward: (id) => jsonRequest(withId(ROUTES.ciSteward, id)),
    actCiSteward: (id, request) => jsonRequest(withId(ROUTES.ciSteward, id), "POST", request),
    getAwayMode: (repo) => jsonRequest(ROUTES.awayMode + "?repo=" + encodeURIComponent(repo)),
    putAwayMode: (policy) => jsonRequest(ROUTES.awayMode, "PUT", policy),
    resolveSources: (request) => jsonRequest(ROUTES.sourceResolve, "POST", request),
    configStudio: {
      getWorktreeConfig: () => jsonRequest(ROUTES.worktreeConfig),
      putWorktreeConfig: (request) => jsonRequest(ROUTES.worktreeConfig, "PUT", request),
      init: () => jsonRequest(API_PREFIX + "/config/init", "POST", {}),
      importSymphony: (workflowMarkdown) =>
        jsonRequest(API_PREFIX + "/config/import-symphony", "POST", { workflowMarkdown }),
      async tree() {
        try {
          const res = await fetchFn(url(ROUTES.configTree), {
            headers: { accept: "application/json" },
          });
          if (!res.ok) return { ok: false, error: await readHttpErr(res) };
          return { ok: true, value: (await res.json()) as ConfigTreeWithRevision };
        } catch (e) {
          return failure(e);
        }
      },
      async readFile(path: string) {
        try {
          const res = await fetchFn(`${url(ROUTES.configFile)}?path=${encodeURIComponent(path)}`, {
            headers: { accept: "application/json" },
          });
          if (!res.ok) return { ok: false, error: await readHttpErr(res) };
          return { ok: true, value: (await res.json()) as ConfigFileResponse };
        } catch (e) {
          return failure(e);
        }
      },
      async validate(req: ConfigValidateRequest) {
        try {
          const res = await fetchFn(url(ROUTES.configValidate), {
            method: "POST",
            headers: { accept: "application/json", "content-type": "application/json" },
            body: JSON.stringify(req),
          });
          if (!res.ok) return { ok: false, error: await readHttpErr(res) };
          return { ok: true, value: (await res.json()) as ConfigValidateResponse };
        } catch (e) {
          return failure(e);
        }
      },
      async testFilter(req: ConfigTestFilterRequest) {
        try {
          const res = await fetchFn(url(ROUTES.configTestFilter), {
            method: "POST",
            headers: { accept: "application/json", "content-type": "application/json" },
            body: JSON.stringify(req),
          });
          if (!res.ok) return { ok: false, error: await readHttpErr(res) };
          return { ok: true, value: (await res.json()) as ConfigTestFilterResponse };
        } catch (e) {
          return failure(e);
        }
      },
      apply: (req: ConfigApplyRequest) =>
        jsonRequest<ConfigApplyResponse>(ROUTES.configApply, "POST", req),
      async rehearse(req: ConfigRehearseRequest) {
        try {
          const res = await fetchFn(url(CONFIG_REHEARSE_ROUTE), {
            method: "POST",
            headers: { accept: "application/json", "content-type": "application/json" },
            body: JSON.stringify(req),
          });
          if (!res.ok) return { ok: false, error: await readHttpErr(res) };
          return { ok: true, value: (await res.json()) as ConfigRehearseResponse };
        } catch (e) {
          return failure(e);
        }
      },
    },
    benchmarks: {
      async list() {
        try {
          const res = await fetchFn(url(ROUTES.benchmarks), {
            headers: { accept: "application/json" },
          });
          if (!res.ok) return { ok: false, error: await readHttpErr(res) };
          return { ok: true, value: (await res.json()) as BenchmarkListResponse };
        } catch (e) {
          return failure(e);
        }
      },
      async get(suite: string) {
        try {
          const res = await fetchFn(
            url(ROUTES.benchmarkSuite.replace(":suite", encodeURIComponent(suite))),
            { headers: { accept: "application/json" } },
          );
          if (!res.ok) return { ok: false, error: await readHttpErr(res) };
          return { ok: true, value: (await res.json()) as BenchmarkDetailResponse };
        } catch (e) {
          return failure(e);
        }
      },
      async run(suite: string) {
        try {
          const res = await fetchFn(
            url(ROUTES.benchmarkRun.replace(":suite", encodeURIComponent(suite))),
            {
              method: "POST",
              headers: { accept: "application/json", "content-type": "application/json" },
              body: "{}",
            },
          );
          if (!res.ok) return { ok: false, error: await readHttpErr(res) };
          return { ok: true, value: (await res.json()) as BenchmarkReportView };
        } catch (e) {
          return failure(e);
        }
      },
      async addCase(suite: string, req: AddBenchmarkCaseRequest) {
        try {
          const res = await fetchFn(
            url(ROUTES.benchmarkCases.replace(":suite", encodeURIComponent(suite))),
            {
              method: "POST",
              headers: { accept: "application/json", "content-type": "application/json" },
              body: JSON.stringify(req),
            },
          );
          if (!res.ok) return { ok: false, error: await readHttpErr(res) };
          return { ok: true, value: (await res.json()) as BenchmarkDetailResponse };
        } catch (e) {
          return failure(e);
        }
      },
    },
    resources: {
      async get() {
        try {
          const res = await fetchFn(url(ROUTES.resources), {
            headers: { accept: "application/json" },
          });
          if (!res.ok) return { ok: false, error: await readHttpErr(res) };
          return { ok: true, value: (await res.json()) as ResourcesResponse };
        } catch (e) {
          return failure(e);
        }
      },
      async prune(req: PruneResourcesRequest = {}) {
        try {
          const res = await fetchFn(url(ROUTES.resourcesPrune), {
            method: "POST",
            headers: { accept: "application/json", "content-type": "application/json" },
            body: JSON.stringify(req),
          });
          if (!res.ok) return { ok: false, error: await readHttpErr(res) };
          return { ok: true, value: (await res.json()) as PruneResourcesResponse };
        } catch (e) {
          return failure(e);
        }
      },
    },
    async listQuickCommands() {
      try {
        const res = await fetchFn(url(ROUTES.quickCommands), {
          headers: { accept: "application/json" },
        });
        if (!res.ok) return { ok: false, error: await readHttpErr(res) };
        return { ok: true, value: (await res.json()) as QuickCommandsResponse };
      } catch (e) {
        return failure(e);
      }
    },
  };
}

async function readHttpErr(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { error?: unknown };
    if (typeof data?.error === "string" && data.error) return data.error;
  } catch {
    // ignore non-json error bodies
  }
  return `HTTP ${res.status}`;
}

/** `Idempotency-Key` values: a UUID where the runtime has one, random hex otherwise. */
function randomKey(): string {
  const c = globalThis.crypto as { randomUUID?: () => string } | undefined;
  if (typeof c?.randomUUID === "function") return c.randomUUID();
  let out = "";
  for (let i = 0; i < 32; i++) out += Math.floor(Math.random() * 16).toString(16);
  return out;
}

/**
 * Which server is this, when its /health has no capability list (a server from before Wave 8)?
 * The client asks the two Milestone 1b GET routes: a server that lists work items runs agents
 * (and takes decisions and every action kind); a verify-only server answers 404 or 501. Never
 * throws. A server that sends `HealthResponse.capabilities` is never probed.
 */
export async function probeCapabilities(
  fetchFn: FetchLike,
  base: string,
  init?: RequestInit,
): Promise<Capabilities> {
  const answers = async (route: string, guard: (v: unknown) => boolean): Promise<boolean> => {
    try {
      const res = await fetchFn(`${base}${route}`, {
        headers: { accept: "application/json" },
        ...init,
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return false;
      }
      return guard(await readJson(res));
    } catch {
      return false;
    }
  };
  const [workItems, workflows] = await Promise.all([
    answers(ROUTES.workItems, isWorkItemsResponse),
    answers(ROUTES.workflows, isWorkflowsResponse),
  ]);
  if (!workItems) return { ...V0_CAPABILITIES, workflows };
  return { ...AGENT_CAPABILITIES, workflows };
}

export type ConnectOptions = Omit<HttpClientOptions, "me" | "capabilities"> & {
  /** How long to wait for /health before deciding nothing is there */
  timeoutMs?: number;
};

export type Connected =
  | { ok: true; client: HttpClient; health: HealthResponse }
  | {
      ok: false;
      error: string;
      /**
       * The server is there but refused who we are (ADR-0015, ADR-0013): no session (401), a
       * worker node (403), or a replica still copying its baseline (503 `replica_syncing`).
       * `health` is absent when GET health itself was refused: the first request, not the second.
       */
      refused?: { health?: HealthResponse; access: AccessError };
    };

/** Keep the tab's original selection even when a different tab changes the shared cookie. */
export function connectHostedWorkspace(
  workspaceId: string,
  opts: ConnectOptions,
): Promise<Connected> {
  return connectHttpClient({
    ...opts,
    fetch(input, init) {
      const headers = new Headers(init?.headers);
      headers.set(MOBILE_WORKSPACE_HEADER, workspaceId);
      return opts.fetch(input, { ...init, headers });
    },
    // Native EventSource accepts no request headers. Preserve the resume cursor on reconnect.
    EventSource: class extends opts.EventSource {
      constructor(url: string) {
        super(
          `${url}${url.includes("?") ? "&" : "?"}expectedWorkspace=${encodeURIComponent(workspaceId)}`,
        );
      }
    },
  });
}

/**
 * Asks /health and /me, then builds the client. What the server can do comes from /health's
 * `capabilities`; only a server that doesn't send them is probed. Never throws.
 */
export async function connectHttpClient(opts: ConnectOptions): Promise<Connected> {
  const base = opts.baseUrl ?? "";
  const timers = opts.timers;
  const timeoutMs = opts.timeoutMs ?? 1500;
  const controller = typeof AbortController === "function" ? new AbortController() : undefined;
  const set = timers?.setTimeout ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  const clear = timers?.clearTimeout ?? ((h: unknown) => globalThis.clearTimeout(h as number));
  let timedOut = false;
  const handle = set(() => {
    timedOut = true;
    controller?.abort();
  }, timeoutMs);
  try {
    const init: RequestInit = controller ? { signal: controller.signal } : {};
    let health: HealthResponse;
    try {
      health = await getJson(opts.fetch, `${base}${ROUTES.health}`, isHealthResponse, init);
    } catch (e) {
      // Refused at the very first request: a server that wants a session before it says anything
      const access = refusalIn(e);
      if (access) return { ok: false, error: accessMessage(access), refused: { access } };
      throw e;
    }
    let me: MeResponse;
    try {
      me = await getJson(opts.fetch, `${base}${ROUTES.me}`, isPrincipal, init);
    } catch (e) {
      const access = refusalIn(e);
      if (access) return { ok: false, error: accessMessage(access), refused: { health, access } };
      throw e;
    }
    const capabilities =
      capabilitiesFromHealth(health) ?? (await probeCapabilities(opts.fetch, base, init));
    return { ok: true, health, client: createHttpClient({ ...opts, me, health, capabilities }) };
  } catch (e) {
    if (timedOut) return { ok: false, error: `No answer from ${ROUTES.health} in ${timeoutMs} ms` };
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  } finally {
    clear(handle);
  }
}

/**
 * A page refused because a replica is still copying history asks this every few seconds: is it
 * still copying? `true` while GET health says so (a copying node, or 503 `replica_syncing`);
 * `false` once the answer changed (the baseline is complete, or the node now refuses for another
 * reason, such as no session), so the page reloads and shows what is true now; `undefined` when
 * nothing answered, to ask again later. Never throws.
 */
export async function stillCopying(fetchFn: FetchLike, base = ""): Promise<boolean | undefined> {
  try {
    const res = await fetchFn(`${base}${ROUTES.health}`, {
      headers: { accept: "application/json" },
    });
    const body = await readJson(res).catch(() => undefined);
    if (res.ok && isHealthResponse(body)) return body.node?.baseline === "copying";
    const access = refusalOf(res.status, body);
    if (access) return access.code === "replica_syncing";
    return undefined;
  } catch {
    return undefined;
  }
}
