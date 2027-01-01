/**
 * The data seam between the UI and the factory.
 *
 * Two implementations: createFixtureClient() over seeded demo data, and createHttpClient() over
 * HTTP API v0 (`factory up`), with subscribe() and subscribeRun() fed by server-sent events.
 * Screens only ever talk to this interface, and ask `capabilities` before offering a control the
 * current client can't carry out.
 */

import type {
  ActionRefusal,
  AddBenchmarkCaseRequest,
  AwayModePolicy,
  BenchmarkDetailResponse,
  BenchmarkListResponse,
  BenchmarkReportView,
  Binding,
  BudgetsResponse,
  CiStewardActionRequest,
  CiStewardStatus,
  CognitiveTourView,
  ConfigApplyRequest,
  ConfigApplyResponse,
  ConfigFileResponse,
  ConfigRehearseRequest,
  ConfigRehearseResponse,
  ConfigTestFilterRequest,
  ConfigTestFilterResponse,
  ConfigTreeResponse,
  ConfigValidateRequest,
  ConfigValidateResponse,
  ConnectionsResponse,
  ContextRecordChange,
  ContextRecordCreate,
  ContextRecordKind,
  ContextRecordResponse,
  ContextScope,
  ContextSearchResponse,
  ContextWriteResponse,
  CostEstimate,
  DiffLineComment,
  DirectoryCommand,
  DirectoryResponse,
  FindingFeedbackRequest,
  FindingFeedbackResponse,
  FindingsReportsResponse,
  LedgerEntry,
  NodeSummary,
  NodeTokenRequest,
  NodeTokenResponse,
  NodeView,
  PatchSelectionRequest,
  PatchSelectionResult,
  PlanComment,
  PruneResourcesRequest,
  PruneResourcesResponse,
  PushKeyResponse,
  PushRegistrationResponse,
  PushSubscriptionRequest,
  PyramidSummaryView,
  QuickCommandsResponse,
  ResourcesResponse,
  RunPreviewsResponse,
  SaveRepoRuleRequest,
  SaveRepoRuleResponse,
  SessionEvent,
  Sha256,
  SourceResolveRequest,
  SourceResolveResponse,
  TeamPolicyDryRunResponse,
  TeamPolicyPut,
  TeamPolicyResponse,
  WorkflowsResponse,
  WorkItem,
  WorkItemCreateRequest,
  WorktreeConfigUpdateRequest,
  WorktreeConfigView,
} from "@agentrail/contracts";
import type { Viewer } from "../model/access.ts";
import type { ApprovalBlocker, Channel } from "../model/approval.ts";
import type { RunEvent } from "../model/events.ts";
import type {
  McpSaveFailure,
  McpSaveResult,
  McpServerPut,
  McpSetup,
  McpTestRequest,
  McpTestResult,
} from "../model/mcp-setup.ts";
import type { SessionState } from "../model/session.ts";
import type { Decision, InboxItem, Principal, RunDetail, RunSummary } from "../model/types.ts";
import type { ConfigTreeWithRevision } from "./config-rehearse.ts";

export type Result<T = undefined> =
  | { ok: true; value: T }
  | {
      ok: false;
      error: string;
      blockers?: ApprovalBlocker[];
      /** Why the server refused the action (HTTP 409), when it said */
      code?: ActionRefusal;
      status?: number;
    };

export type Unsubscribe = () => void;

export type DecideInput = {
  runId: string;
  decision: Decision;
  /** The artifact hash the person saw; the server refuses if it is no longer current */
  artifactHash: string;
  reason?: string;
  channel?: Channel;
  /**
   * The approval being decided and the exact bindings the person was shown (agent runs). The
   * server refuses the decision with `stale_binding` when they are no longer current.
   */
  approvalId?: string;
  bindsTo?: Binding[];
  /** Plan review: comments anchored to lines of the plan */
  comments?: PlanComment[];
  diffComments?: DiffLineComment[];
};

/** Actions on blocked runs and questions (§5.5 "Retries used up"). */
export type RunAction =
  | { kind: "answer"; text: string; questionId?: string }
  /**
   * Guidance for the agent. With `live` (ADR-0020), for the attempt running now: `interrupt` stops
   * its turn first, `next_turn` waits for it to end. Without, as before (a blocked run's guidance).
   */
  | {
      kind: "guide";
      text: string;
      diffComments?: DiffLineComment[];
      live?: "interrupt" | "next_turn";
    }
  | { kind: "take_over" }
  | { kind: "rerun_gate"; gate?: string }
  | { kind: "reroute"; pool: string }
  | { kind: "connect"; connection: string }
  | { kind: "waive"; gate: string; reason: string; artifactHash?: string }
  /** Settle an inconclusive gate on the version the person saw */
  | { kind: "resolve_gate"; gate: string; artifactHash: string; pass: boolean; reason: string }
  /** Open a revert pull request for the merged change */
  | { kind: "revert"; reason: string }
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "cancel"; reason?: string }
  /**
   * Try again. With `effect` (a run blocked as `outcome_unknown`, ADR-0018): re-request that
   * effect under its own idempotency key, after a lookup. A provider that records the first call
   * only after the factory stopped waiting is missed, so a duplicate stays possible.
   */
  | {
      kind: "retry";
      effect?: string;
      /**
       * ADR-0019: a run refused at admission (`budget_exceeded` with `blocked.budget`), admitted
       * past that one window by its owner, with a reason of at least 10 characters.
       */
      overBudget?: { reason: string };
    };

/** Where the data comes from: the demo fixtures or a running `factory up`. */
export type DataSource = "fixtures" | "api";

/** What this client can do. A verify-only server reads and re-runs gates; an agent-run server (Milestone 1b) also takes decisions. */
export type Capabilities = {
  /** Approve, request changes, reject */
  decide: boolean;
  bulkApprove: boolean;
  /** Run actions this client accepts */
  actions: ReadonlySet<RunAction["kind"]>;
  /** Everyone in the factory, for names and the approver lists */
  people: boolean;
  /** The run ledger, for Insights (API v0: GET ledger) */
  ledger: boolean;
  /** Screens that have no read model yet: review queue, runners, connections */
  catalog: boolean;
  /** Work items, the New work item form and its cost estimate (Milestone 1b) */
  workItems: boolean;
  /** The read-only Workflows view (Milestone 1b) */
  workflows: boolean;
  /** Stored blobs by hash: plans, triage results, transcripts (Milestone 1b) */
  blobs: boolean;
  /**
   * Agent runs (Milestone 1b): plan review, decisions, questions and every agent action. False on
   * a verify-only server, which shows no agent screens or actions.
   */
  agents: boolean;
  /**
   * Phase 2: why deciding or acting is missing for this viewer when the reason is theirs, not the
   * server's: their role, or a read-only replica (`model/access.ts`, `narrow`). Absent in solo
   * mode. Screens say it instead of `NOT_AVAILABLE`.
   */
  why?: { decide?: string; act?: string };
};

export const ALL_ACTIONS: ReadonlySet<RunAction["kind"]> = new Set<RunAction["kind"]>([
  "answer",
  "guide",
  "take_over",
  "rerun_gate",
  "reroute",
  "connect",
  "waive",
  "pause",
  "resume",
  "cancel",
  "retry",
  "resolve_gate",
  "revert",
]);

export const FULL_CAPABILITIES: Capabilities = {
  decide: true,
  bulkApprove: true,
  actions: ALL_ACTIONS,
  people: true,
  ledger: true,
  catalog: true,
  workItems: true,
  workflows: true,
  blobs: true,
  agents: true,
};

/** The live stream's health, for the "live · synced" footer and the shell. */
export type ConnectionState = "connecting" | "live" | "reconnecting" | "offline";

/** The error text of everything a verify-only server can't do. */
export const NOT_AVAILABLE =
  "Not available here: this factory server only verifies pull requests (it runs no agents)";

/** A work item with the runs it started, newest first (GET work-items). */
export type WorkItemRow = { workItem: WorkItem; runIds: string[] };

export type WorkItemCreated = { workItemId: string; runId: string; duplicate: boolean };

/** A stored blob as text: a plan (Markdown), a triage result (JSON), a transcript (JSON lines). */
export type BlobText = { hash: string; mediaType: string; text: string };

export interface WorkspaceClient {
  getPatchDiff(
    runId: string,
  ): Promise<Result<{ revision: PatchSelectionRequest["reviewed"]; diff: string }>>;
  patchSelection(request: PatchSelectionRequest): Promise<PatchSelectionResult>;
  getCiSteward(runId: string): Promise<Result<CiStewardStatus>>;
  actCiSteward(runId: string, request: CiStewardActionRequest): Promise<Result<CiStewardStatus>>;
  getAwayMode(repo: string): Promise<Result<AwayModePolicy>>;
  putAwayMode(policy: AwayModePolicy): Promise<Result<AwayModePolicy>>;
  resolveSources(request: SourceResolveRequest): Promise<Result<SourceResolveResponse>>;
}
export type ReviewProof = { pyramid: PyramidSummaryView; tour: CognitiveTourView };
export type ReviewedRun = RunDetail & { reviewProof?: ReviewProof };
export type ReviewInboxItem = InboxItem & { disposition?: "routine" | "escalation" };
export type BlobBytes = { hash: Sha256; mediaType: "image/png"; bytes: ArrayBuffer };

export interface FactoryClient extends Partial<WorkspaceClient> {
  readonly source: DataSource;
  operatorRequest?: import("../phase4/client.ts").OperatorRequest;
  readonly capabilities: Capabilities;
  /**
   * The factory's owner. The engine lets the owner answer an agent's question on anyone's run
   * (and steer it), not only the person the question asks. Over the API the signed-in person is
   * the owner (GET me: "the local owner in solo mode").
   */
  readonly ownerId: string;
  /** The live stream's health; fixtures are always live */
  connection(): ConnectionState;
  subscribeConnection(listener: (state: ConnectionState) => void): Unsubscribe;
  /** The signed-in person */
  me(): Principal;
  listPeople(): Promise<Principal[]>;
  listInbox(): Promise<ReviewInboxItem[]>;
  listRuns(): Promise<RunSummary[]>;
  getRun(id: string): Promise<ReviewedRun | null>;
  /**
   * Run ledger entries, sorted by id, as GET /api/v0/ledger serves them. Wave 4: with `group`, only
   * the entries whose run's repository one of those directory groups owned when it finished.
   */
  listLedger(query?: LedgerQuery): Promise<LedgerEntry[]>;
  /** Every run event, for the Inbox, the board and the running-now pill */
  subscribe(listener: (event: RunEvent) => void): Unsubscribe;
  /** Events of one run, for the run detail screen */
  subscribeRun(runId: string, listener: (event: RunEvent) => void): Unsubscribe;
  /** Records that this person opened the diff of this exact artifact version (medium/high friction) */
  recordDiffViewed(runId: string, artifactHash: string): Promise<void>;
  diffViewed(runId: string): Promise<string[]>;
  decide(input: DecideInput): Promise<Result>;
  /** Guarded bulk approve; the server re-checks the same rules as the UI */
  bulkApprove(
    items: { runId: string; artifactHash: string }[],
  ): Promise<Result<{ approved: string[] }>>;
  act(runId: string, action: RunAction): Promise<Result>;
  /** Work items, newest first, with the runs each one started */
  listWorkItems(): Promise<WorkItemRow[]>;
  /** The New work item form: starts a run (or names the one an identical open item already has) */
  createWorkItem(request: WorkItemCreateRequest): Promise<Result<WorkItemCreated>>;
  /** What a work item is expected to cost, before it starts */
  estimate(request: WorkItemCreateRequest): Promise<Result<CostEstimate>>;
  /** The effective workflows, read-only */
  listWorkflows(): Promise<WorkflowsResponse>;
  /** One stored blob by `sha256:<hex>`; only blobs a run's events reference are served */
  getBlob(hash: string): Promise<Result<BlobText>>;
  getBlobBytes(hash: Sha256, signal?: AbortSignal): Promise<Result<BlobBytes>>;
  getFindingFeedback(runId: string): Promise<FindingFeedbackResponse>;
  submitFindingFeedback(
    runId: string,
    req: FindingFeedbackRequest,
  ): Promise<FindingFeedbackResponse>;
  saveRepoRule(req: SaveRepoRuleRequest): Promise<SaveRepoRuleResponse>;

  // Phase 2: people, roles and nodes (ADR-0015, ADR-0013). Solo mode has none of them.

  /**
   * Who the signed-in person is to the factory: solo (Phase 1: may do everything) or a team
   * member with roles and the actions they permit (`MeResponse.can`).
   */
  viewer(): Viewer;
  /**
   * The node that answered (`HealthResponse.node`), asked again on each call so a replica's
   * staleness stays current. Undefined: a solo or Phase 1 server.
   */
  node(): Promise<NodeView | undefined>;
  /** Team mode: the directory. `view: "full"` (with identities) only for those who may see them */
  getDirectory(): Promise<Result<DirectoryResponse>>;
  changeDirectory?(command: DirectoryCommand): Promise<Result>;
  /** Team mode, maintainers: the workers and replicas the coordinator knows, live */
  listNodes(): Promise<Result<NodeSummary[]>>;
  mintNodeToken?(grant: NodeTokenRequest): Promise<Result<NodeTokenResponse>>;
  forgetNode?(id: string): Promise<Result>;

  // Phase 2 Wave 3: connections, web push and context records. Push and context are team mode
  // only: solo mode answers `NO_TEAM` and shows none of them. Connections work in solo mode too
  // (Wave 3b, P2-F57), where the owner on loopback connects for this machine's runs.

  /**
   * The MCP servers this factory can connect, and the viewer's and the team's connections.
   * `NO_MCP` when the factory has none configured (404).
   */
  listConnections(): Promise<Result<ConnectionsResponse>>;
  /**
   * Connects `server` for the viewer (`own`) or the team (`team`), in the browser or with a
   * device code. `onPrompt` gets the link to open (and the code to enter) as soon as the server
   * sends it; the promise settles when the flow ends: connected, refused, failed or aborted.
   */
  connect(
    request: ConnectRequest,
    onPrompt: (prompt: ConnectPrompt) => void,
    signal?: AbortSignal,
  ): Promise<Result>;
  /**
   * MCP server setup: the servers factory.yaml declares, each profile's tool allowlists, and
   * whether this viewer may add servers or test here. Absent: this client has no setup.
   */
  getMcpSetup?(): Promise<Result<McpSetup>>;
  /** Adds or replaces one MCP server and its per-profile tools; a failure may name fields */
  saveMcpServer?(
    server: string,
    body: McpServerPut,
  ): Promise<{ ok: true; value: McpSaveResult } | ({ ok: false } & McpSaveFailure)>;
  /** The live scoped tool listing through the running gateway */
  testMcpConnection?(server: string, request: McpTestRequest): Promise<Result<McpTestResult>>;
  /** The coordinator's VAPID public key; fails with `PUSH_OFF` when web push is off */
  pushKey(): Promise<Result<PushKeyResponse>>;
  /** Registers this browser's push subscription for the viewer */
  registerPush(subscription: PushSubscriptionRequest): Promise<Result<PushRegistrationResponse>>;
  /** Removes one of the viewer's push registrations; one already gone counts as removed */
  unregisterPush(registrationId: string): Promise<Result>;
  searchContext(query: ContextQuery): Promise<Result<ContextSearchResponse>>;
  /** One record with its revisions; `ok: false` with `NOT_FOUND` when there is none */
  getContextRecord(id: string): Promise<Result<ContextRecordResponse>>;
  createContextRecord(request: ContextRecordCreate): Promise<ContextWrite>;
  /** Revise or retire, naming the digest the person read; `stale` when it is no longer current */
  changeContextRecord(id: string, change: ContextRecordChange): Promise<ContextWrite>;

  // Phase 2 Wave 4 (ADR-0019, ADR-0020, P2-44): the team policy, spend windows, a run's previews
  // and live session, and the findings reports. The policy is team mode only (`NO_TEAM` in solo
  // mode, where the server answers 404); the others ask the server in either mode.

  /** The team policy now (`version` 0 before the first) */
  getTeamPolicy(): Promise<Result<TeamPolicyResponse>>;
  /** Sets the team policy (admins), naming the version read; `stale` when another replaced it */
  putTeamPolicy(put: TeamPolicyPut): Promise<PolicyWrite>;
  previewTeamPolicy?(put: TeamPolicyPut): Promise<Result<TeamPolicyDryRunResponse>>;
  /** Every spend window with a limit, today's and this month's */
  listBudgets(): Promise<Result<BudgetsResponse>>;
  /** A run's open previews */
  listPreviews(runId: string): Promise<Result<RunPreviewsResponse>>;
  /**
   * Watches a run's running attempt live (`runSession`, SSE): its harness events as they come,
   * reconnecting as the run's event streams do. Close it when the attempt ends: the stream has no
   * resume, so a reconnect sends the last events again (`model/session.ts` drops repeats).
   */
  watchSession(runId: string, handlers: SessionHandlers): Unsubscribe;
  /** The findings reports, newest first */
  listFindingsReports(): Promise<Result<FindingsReportsResponse>>;
  /** ADR-0028: Turnkey Web Config Studio over `.factory/`. */
  configStudio?: ConfigStudioClient;
  /** ADR-0028: Multi-variant Benchmark Suites & Pareto Frontier API. */
  benchmarks?: BenchmarksClient;
  /** Worktree & Disk Resource Manager API (CoW shared caches + stale worktree pruner). */
  resources?: ResourcesClient;
  /** Repo-scoped quick-launch presets (`FactorySpec.quick_commands`). */
  listQuickCommands?(): Promise<Result<QuickCommandsResponse>>;
}

export interface ResourcesClient {
  get(): Promise<Result<ResourcesResponse>>;
  prune(request?: PruneResourcesRequest): Promise<Result<PruneResourcesResponse>>;
}

export type ConfigDraft = { files: ConfigValidateRequest["files"]; warnings: string[] };
export interface ConfigStudioClient {
  getWorktreeConfig?(): Promise<Result<WorktreeConfigView>>;
  putWorktreeConfig?(request: WorktreeConfigUpdateRequest): Promise<Result<WorktreeConfigView>>;
  init?(): Promise<Result<ConfigDraft>>;
  importSymphony?(workflowMarkdown: string): Promise<Result<ConfigDraft>>;
  /** The tree, with the running-versus-saved revision when the server has a `.factory/`. */
  tree(): Promise<Result<ConfigTreeWithRevision>>;
  readFile(path: string): Promise<Result<ConfigFileResponse>>;
  validate(request: ConfigValidateRequest): Promise<Result<ConfigValidateResponse>>;
  testFilter(request: ConfigTestFilterRequest): Promise<Result<ConfigTestFilterResponse>>;
  apply(request: ConfigApplyRequest): Promise<Result<ConfigApplyResponse>>;
  /** Walk a sample work item through the unsaved draft with the real workflow simulator. */
  rehearse(request: ConfigRehearseRequest): Promise<Result<ConfigRehearseResponse>>;
}

export interface BenchmarksClient {
  list(): Promise<Result<BenchmarkListResponse>>;
  get(suite: string): Promise<Result<BenchmarkDetailResponse>>;
  run(suite: string): Promise<Result<BenchmarkReportView>>;
  addCase(
    suite: string,
    request: AddBenchmarkCaseRequest,
  ): Promise<Result<BenchmarkDetailResponse>>;
}

/** The ledger's query (`group`: directory group ids, any of which owned the run's repository). */
export type LedgerQuery = { group?: string[] };

export type SessionHandlers = {
  onEvent: (event: SessionEvent) => void;
  onState?: (state: SessionState) => void;
};

/**
 * A team policy write's answer. `stale` carries the policy as it stands when another admin set a
 * version since (409 `stale_policy`); `problems` what the schema refused (422 `invalid_policy`).
 * Nothing was saved in either case.
 */
export type PolicyWrite =
  | { ok: true; value: TeamPolicyResponse }
  | {
      ok: false;
      error: string;
      stale?: TeamPolicyResponse;
      problems?: { pointer: string; message: string }[];
    };

/** What a connect call asks for (`TEAM_API_ROUTES.connect`'s `:server`, `:scope` and `:flow`). */
export type ConnectRequest = {
  server: string;
  /** The viewer's own connection, or the team's (`connections.manage`) */
  scope: "own" | "team";
  /** A link to open here, or a code to enter on any device */
  flow: "browser" | "device";
};

/** Open `url`; with the device flow, enter `userCode` there. */
export type ConnectPrompt = { url: string; userCode?: string };

/** A context search (`TEAM_API_ROUTES.context`'s query). */
export type ContextQuery = {
  kind?: ContextRecordKind[];
  path?: string[];
  tag?: string[];
  repo?: string;
  level?: ContextScope["level"];
  run?: string;
  /** Words */
  q?: string;
  /** Include retired records */
  retired?: boolean;
  /** Include superseded records */
  superseded?: boolean;
  limit?: number;
  cursor?: string;
};

/**
 * A context write's answer. `stale` carries the current digest when the record changed since the
 * person read it (409 `stale_revision`): nothing was written.
 */
export type ContextWrite =
  | { ok: true; value: ContextWriteResponse }
  | { ok: false; error: string; stale?: { current: Sha256 } };

/**
 * Why a browser sign-in was refused (403 on `connect`'s `browser` flow, Wave 3b): the sign-in
 * returns to the coordinator's own loopback, so only a caller on the factory's machine may use it.
 * Everyone else uses the device flow.
 */
export const BROWSER_FLOW_REFUSED =
  "Signing in in this browser works only on the factory's own machine: the sign-in returns to an address only that machine can reach. Use a code instead: open the link on any device and enter the code.";

/** Why there is no web push here: the server has it off (404 on `pushKey`). */
export const PUSH_OFF = "Web push is off on this factory: its operator hasn't given it a VAPID key";

export const NOT_FOUND = "Not found";

/**
 * Why there are no connections here: the factory has no MCP servers configured (404 on
 * `connections`), so its broker isn't running.
 */
export const NO_MCP = "This factory has no MCP servers configured";

/** What the team calls answer in solo mode, where there is no team. */
export const NO_TEAM = "This factory runs solo: it has no team. `factory team init` starts one.";

/** Why there is nothing here: the server doesn't serve this Wave 4 route (404). */
export const NOT_SERVED = "This factory doesn't serve this yet";

/** Web Crypto is unavailable on plain HTTP team origins. Always check the same digest. */
export async function byteDigest(bytes: ArrayBuffer): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return sha256Bytes(new Uint8Array(bytes));
  const hash = await subtle.digest("SHA-256", bytes);
  return (
    "sha256:" +
    Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("")
  );
}

// FIPS 180-4 SHA-256 round constants.
const roundConstants = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const;

function rotate(value: number, distance: number) {
  return (value >>> distance) | (value << (32 - distance));
}

/** Byte-oriented variant of the mobile SHA-256 fallback. Process complete blocks
 * in place so even large screenshots need only a schedule and a padded tail. */
export function sha256Bytes(input: Uint8Array): string {
  const state: [number, number, number, number, number, number, number, number] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const schedule = new DataView(new ArrayBuffer(64 * 4));
  const word = (i: number) => schedule.getUint32(i * 4);
  function compress(view: DataView, offset: number) {
    for (let i = 0; i < 16; i++) schedule.setUint32(i * 4, view.getUint32(offset + i * 4));
    for (let i = 16; i < 64; i++) {
      const x = word(i - 15);
      const y = word(i - 2);
      const small0 = rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3);
      const small1 = rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10);
      schedule.setUint32(i * 4, word(i - 16) + small0 + word(i - 7) + small1);
    }

    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i++) {
      const constant = roundConstants[i] as number;
      const big1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25);
      const choice = (e & f) ^ (~e & g);
      const temp1 = h + big1 + choice + constant + word(i);
      const big0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + big0 + majority) | 0;
    }
    state[0] = (state[0] + a) >>> 0;
    state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0;
    state[3] = (state[3] + d) >>> 0;
    state[4] = (state[4] + e) >>> 0;
    state[5] = (state[5] + f) >>> 0;
    state[6] = (state[6] + g) >>> 0;
    state[7] = (state[7] + h) >>> 0;
  }
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const remaining = input.length % 64;
  const end = input.length - remaining;
  for (let offset = 0; offset < end; offset += 64) compress(view, offset);
  const tail = new Uint8Array(remaining < 56 ? 64 : 128);
  tail.set(input.subarray(end));
  tail[remaining] = 0x80;
  const padding = new DataView(tail.buffer);
  padding.setUint32(tail.length - 8, Math.floor(input.length / 0x20000000));
  padding.setUint32(tail.length - 4, input.length * 8);
  for (let offset = 0; offset < tail.length; offset += 64) compress(padding, offset);
  return `sha256:${state.map((n) => n.toString(16).padStart(8, "0")).join("")}`;
}
