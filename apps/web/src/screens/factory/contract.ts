/**
 * The demo's runs in the API's own shapes. The factory views read contract types and nothing else;
 * the demo client only hands out the older view models, so this turns them back.
 *
 * It is never used with a server: `reads.ts` takes those answers as they were sent. What a view
 * model has dropped stays unknown here. Nothing is filled in that the model doesn't say.
 */
import type {
  ApprovalView,
  ArtifactView,
  BoundArtifact,
  EvidenceCard,
  FactoryEvent,
  GateRow,
  GateSummary,
  InboxItem,
  Principal,
  QuestionView,
  RunDetailResponse,
  RunSummary,
  Sha256,
} from "@agentrail/contracts";
import type {
  GateEvidence,
  InboxItem as ViewInboxItem,
  RunDetail as ViewRun,
  RunSummary as ViewSummary,
} from "../../model/types.ts";

const iso = (ms: number): string => new Date(Number.isFinite(ms) ? ms : 0).toISOString();
export type People = ReadonlyMap<string, { name: string; kind: "user" | "agent" }>;
const person = (people: People, id: string): Principal => {
  const p = people.get(id);
  return { kind: p?.kind === "agent" ? "bot" : "user", id, ...(p ? { displayName: p.name } : {}) };
};

const summaryOf = (rows: readonly GateRow[]): GateSummary => {
  const n = (f: (r: GateRow) => boolean) => rows.filter(f).length;
  // An advisory check that found something is counted as that, whatever its result
  const warns = (r: GateRow) =>
    (r.enforcement === "advisory" || r.enforcement === "shadow") &&
    (r.result === "fail" || Boolean(r.findings?.length));
  const done = (result: GateRow["result"]) => n((r) => !warns(r) && r.result === result);
  return {
    total: rows.length,
    passed: done("pass"),
    failed: done("fail"),
    advisory: n(warns),
    inconclusive: done("inconclusive"),
    error: done("error"),
    waived: done("waived"),
    pending: n((r) => r.state !== "done"),
  };
};

function gateRow(g: GateEvidence, people: People): GateRow {
  const waiting = g.result === "pending" || g.result === "running" || g.result === "not_run";
  return {
    name: g.gate,
    kind: g.kind,
    enforcement: g.enforcement,
    state: g.result === "running" ? "running" : waiting ? "pending" : "done",
    ...(g.result === "pending" || g.result === "running" || g.result === "not_run"
      ? {}
      : { result: g.result }),
    artifactHash: g.artifactHash as Sha256,
    summary: g.summary,
    ...(g.detail ? { detail: g.detail } : {}),
    ...(g.reproduce ? { reproduce: g.reproduce } : {}),
    ...(g.durationMs === undefined ? {} : { durationMs: g.durationMs }),
    ...(g.cached ? { cached: true } : {}),
    ...(g.flaky ? { flaky: true } : {}),
    ...(g.findings ? { findings: g.findings } : {}),
    ...(g.evidence ? { evidence: g.evidence } : {}),
    ...(g.judge ? { judge: g.judge } : {}),
    ...(g.waiver
      ? { waiver: { by: person(people, g.waiver.by), reason: g.waiver.reason, at: iso(0) } }
      : {}),
  };
}

/** The run's current artifact under the name its approvals and artifacts use for it. */
function boundOf(run: ViewRun): BoundArtifact | undefined {
  const a = run.artifact;
  if (!a) return undefined;
  const view = run.artifactViews?.find((x) => x.hash === a.hash);
  const version = run.versions?.find((v) => v.hash === a.hash);
  const commit = a.pr?.headSha ?? view?.git?.headSha ?? version?.headSha;
  const base = a.base ?? version?.base;
  const repo = a.repo ?? view?.git?.repo ?? run.workItem.repo;
  return {
    name: view?.name ?? "change",
    type: view?.type ?? a.type,
    hash: a.hash as Sha256,
    version: a.version,
    ...(a.label ? { label: a.label } : {}),
    ...(a.url ? { url: a.url } : {}),
    ...(commit
      ? {
          git: {
            commit,
            ...(repo ? { repo } : {}),
            ...(base ? { baseRef: base.ref, baseCommit: base.sha } : {}),
            ...(a.patchId ? { patchId: a.patchId } : {}),
            ...(a.pr
              ? { pullRequest: { number: a.pr.number, ...(a.pr.url ? { url: a.pr.url } : {}) } }
              : {}),
          },
        }
      : {}),
  };
}

export function contractRun(run: ViewSummary | ViewRun, people: People): RunSummary {
  const full = "evidence" in run ? run : undefined;
  const artifact = full && boundOf(full);
  const { passed, total, failing, advisoryFindings } = run.gates;
  const rows = full?.evidence.filter((g) => g.artifactHash === artifact?.hash) ?? [];
  const last = full?.stageRuns?.findLast((s) => s.branch === undefined);
  const isolation = last?.isolation ?? full?.sandbox?.isolation;
  const pool = last?.pool ?? full?.sandbox?.pool;
  const open = full?.approvalViews?.findLast((a) => a.status === "open");
  return {
    id: run.id,
    workItem: {
      id: run.workItem.id,
      title: run.title,
      ...(run.workItem.source ? { sourceType: run.workItem.source } : {}),
      externalId: run.workItem.ref,
      domain: run.domain,
    },
    workflow: run.template,
    status: run.state,
    ...(run.statusReason ? { reason: run.statusReason } : {}),
    ...(run.statusDetail ? { detail: run.statusDetail } : {}),
    ...(run.blocked
      ? {
          blocked: {
            reason: run.blocked.reason,
            ...(run.blocked.connection ? { connection: run.blocked.connection } : {}),
            ...(run.blocked.dependsOn ? { dependsOn: run.blocked.dependsOn } : {}),
            ...(run.blocked.budget ? { budget: run.blocked.budget } : {}),
          },
        }
      : {}),
    ...(run.risk ? { riskTier: run.risk } : {}),
    autonomyMode: run.autonomy,
    requester: person(people, run.requesterId),
    initiator: person(people, run.startedById),
    ...(run.lastPusherId ? { lastPusher: person(people, run.lastPusherId) } : {}),
    stages: run.stages,
    gates:
      rows.length > 0
        ? summaryOf(rows.map((g) => gateRow(g, people)))
        : {
            total,
            passed,
            failed: failing,
            advisory: advisoryFindings,
            inconclusive: 0,
            error: 0,
            waived: 0,
            pending: Math.max(0, total - passed - failing - advisoryFindings),
          },
    ...(open
      ? {
          approvals: {
            required: open.quorum.reduce((n, q) => n + q.required, 0),
            received: open.quorum.reduce((n, q) => n + q.approvals, 0),
          },
        }
      : {}),
    ...(artifact ? { artifact } : {}),
    cost: { usd: run.costUsd },
    time: { activeMs: run.agentMinutes * 60_000, wallMs: run.wallMinutes * 60_000 },
    ...(isolation ? { isolation } : {}),
    ...(pool ? { pool } : {}),
    ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
    ...(run.childRunIds ? { childRunIds: run.childRunIds } : {}),
    createdAt: iso(run.startedAt),
    updatedAt: iso(run.updatedAt),
  };
}

/** Recorded stage attempts and questions, as the events the views read them from. */
function eventsOf(run: ViewRun): FactoryEvent[] {
  const out: { at: number; type: string; payload: object; actor?: object }[] = [];
  for (const s of run.stageRuns ?? []) {
    const stage = {
      id: s.stageId,
      attempt: s.attempt,
      ...(s.branch ? { branch: s.branch } : {}),
    };
    const { kind, harness, model, runner, pool, isolation, leaseId, worker } = s;
    out.push({
      at: s.startedAt,
      type: "stage.started",
      payload: { stage, kind, harness, model, runner, pool, isolation, leaseId },
    });
    if (leaseId && worker)
      out.push({
        at: s.startedAt,
        type: "lease.granted",
        payload: { stage, leaseId, worker, pool: pool ?? "" },
      });
    if (leaseId && s.leaseExpiredAt !== undefined)
      out.push({ at: s.leaseExpiredAt, type: "lease.expired", payload: { leaseId } });
    if (s.state !== "running" && s.endedAt !== undefined)
      out.push({
        at: s.endedAt,
        type: "stage.completed",
        payload: { stage, outcome: s.state, ...(s.error ? { error: { message: s.error } } : {}) },
      });
  }
  for (const e of run.timeline) {
    if (e.event === "run.input_received" && e.detail)
      out.push({
        at: e.at,
        type: "run.input_received",
        payload: { questionId: e.id, answer: e.detail },
        actor: { kind: "user", id: e.actor },
      });
    if (e.event === "run.input_requested" && e.detail)
      out.push({
        at: e.at,
        type: "run.input_requested",
        payload: { questionId: e.id, question: e.detail, stage: { id: "agent", attempt: 1 } },
      });
  }
  return out
    .sort((a, b) => a.at - b.at)
    .map(
      (e, i) =>
        ({
          id: `${run.id}:${i + 1}`,
          node: "demo",
          seq: i + 1,
          type: e.type,
          typeVersion: 1,
          stream: `run:${run.id}`,
          actor: e.actor ?? { kind: "system", component: "demo" },
          occurredAt: iso(e.at),
          payload: { runId: run.id, ...e.payload },
        }) as unknown as FactoryEvent,
    );
}

/** The older demo runs have a policy and decisions, but no approval of their own. */
const DEMO_APPROVAL = "demo-approval";
function approvalsOf(run: ViewRun, people: People, me: string): ApprovalView[] {
  if (run.approvalViews) return run.approvalViews;
  const { policy, artifact } = run;
  if (!policy || !artifact) return [];
  const mine = run.approvals.filter(
    (a) => a.decision === "approve" && a.artifactHash === artifact.hash,
  );
  const excluded = [run.requesterId, run.startedById, run.lastPusherId ?? ""];
  const canDecide = policy.eligible.includes(me) && !excluded.includes(me);
  return [
    {
      approvalId: DEMO_APPROVAL,
      stage: { id: "review", attempt: 1 },
      policy: policy.groupLabel,
      bindsTo: [{ name: boundOf(run)?.name ?? "change", hash: artifact.hash as Sha256 }],
      status: run.state === "awaiting_approval" ? "open" : "satisfied",
      quorum: [
        {
          group: policy.groupLabel,
          required: policy.required,
          approvals: mine.length,
          eligible: policy.eligible.map((id) => person(people, id)),
        },
      ],
      excluded: [...new Set(excluded.filter(Boolean))].map((id) => person(people, id)),
      decisions: run.approvals
        .filter((a) => a.artifactHash === artifact.hash)
        .map((a) => ({
          actor: person(people, a.approverId),
          decision: a.decision,
          channel: "web",
          ...(a.reason ? { comment: a.reason } : {}),
          at: iso(a.at),
        })),
      ...(policy.expireAt ? { expiresAt: iso(policy.expireAt) } : {}),
      viewer: canDecide
        ? { canDecide }
        : {
            canDecide,
            refusal: excluded.includes(me) ? "separation_of_duties" : "not_eligible",
          },
    },
  ];
}

export function contractDetail(run: ViewRun, people: People, me: string): RunDetailResponse {
  const summary = contractRun(run, people);
  const bound = summary.artifact;
  const git = bound?.git;
  const artifacts: ArtifactView[] =
    run.artifactViews ??
    (bound && git?.repo && git.baseCommit
      ? [
          {
            name: bound.name,
            type: bound.type,
            hash: bound.hash,
            stage: { id: "implement", attempt: 1 },
            createdAt: summary.updatedAt,
            git: {
              repo: git.repo,
              ref: `refs/heads/factory/${run.id}`,
              baseSha: git.baseCommit,
              headSha: git.commit,
            },
            ...(git.pullRequest?.url
              ? { pullRequest: { number: git.pullRequest.number, url: git.pullRequest.url } }
              : {}),
          },
        ]
      : []);
  const cards = [
    ...new Set([...(bound ? [bound.hash] : []), ...run.evidence.map((g) => g.artifactHash)]),
  ]
    .map((hash): EvidenceCard | undefined => {
      const current = hash === bound?.hash;
      const view = artifacts.find((a) => a.hash === hash);
      const gates = run.evidence.filter((g) => g.artifactHash === hash);
      if (gates.length === 0) return undefined;
      const rows = gates.map((g) => gateRow(g, people));
      return {
        runId: run.id,
        workItem: summary.workItem,
        workflow: summary.workflow,
        ...(run.risk ? { riskTier: run.risk } : {}),
        approving: [
          current && bound
            ? bound
            : {
                name: view?.name ?? "change",
                type: view?.type ?? "git/change",
                hash: hash as Sha256,
              },
        ],
        evidenceHash: (current && run.evidenceHash ? run.evidenceHash : hash) as Sha256,
        ...(current && run.verifier ? { verifier: run.verifier } : {}),
        ...(current && run.verifiedAt ? { verifiedAt: iso(run.verifiedAt) } : {}),
        gates: rows,
        gateSummary: summaryOf(rows),
        ...(current && run.readiness ? { readiness: run.readiness } : {}),
        claims: current ? run.claims.map((c) => ({ text: c.text, verified: false as const })) : [],
        ...(current ? { files: run.files.map(({ diff: _, ...f }) => f) } : {}),
        ...(current && run.diffStat ? { diffStat: run.diffStat } : {}),
        cost: summary.cost,
        time: summary.time,
      };
    })
    .filter((c) => c !== undefined);
  const question: QuestionView | undefined = run.question && {
    questionId: run.question.questionId ?? `${run.id}:question`,
    stage: { id: run.question.askedBy, attempt: 1 },
    question: run.question.text,
    ...(run.question.options ? { options: run.question.options } : {}),
    askedAt: iso(run.question.askedAt),
    owner: person(people, run.question.ownerId ?? run.requesterId),
  };
  return {
    run: summary,
    evidence: cards,
    events: eventsOf(run),
    ...(run.request ? { workItem: run.request } : {}),
    artifacts,
    approvals: approvalsOf(run, people, me),
    ...(question ? { question } : {}),
    ...(run.estimate ? { estimate: run.estimate } : {}),
    ...(run.limits ? { limits: run.limits } : {}),
    ...(run.sandbox?.commandControl
      ? {
          sandbox: {
            leaseId: run.sandbox.lease,
            commandControl: true as const,
            ...(run.sandbox.control ? { control: run.sandbox.control } : {}),
          },
        }
      : {}),
  };
}

/** The buttons of an older demo row, which its view model leaves to the screen. */
const DEMO_ACTIONS: Record<ViewInboxItem["section"], InboxItem["actions"]> = {
  approvals: [
    { id: "approve", label: "Approve" },
    { id: "request_changes", label: "Request changes" },
    { id: "reject", label: "Reject" },
  ],
  stale: [{ id: "review_interdiff", label: "Review what changed" }],
  questions: [{ id: "answer", label: "Answer" }],
  overrides: [{ id: "waive", label: "Waive" }],
  inconclusive: [{ id: "resolve", label: "Settle" }],
  blocked: [
    { id: "guide", label: "Guide" },
    { id: "cancel", label: "Cancel" },
  ],
};

export function contractInbox(
  item: ViewInboxItem,
  run: ViewRun,
  people: People,
  me: string,
): InboxItem {
  const [owner = run.requesterId] = item.assigneeIds;
  const deadline = item.escalateAt
    ? { at: iso(item.escalateAt), action: "escalates" as const }
    : item.expireAt
      ? { at: iso(item.expireAt), action: "expires" as const }
      : undefined;
  const base = {
    id: item.id,
    title: item.title,
    run: { id: item.runId, status: item.state },
    workItem: contractRun(run, people).workItem,
    workflow: item.template,
    ...(item.risk ? { riskTier: item.risk } : {}),
    owner: person(people, owner),
    assignees: item.assigneeIds.map((id) => person(people, id)),
    mine: item.mine ?? item.assigneeIds.includes(me),
    why: item.why ?? item.blocked?.detail ?? run.statusDetail ?? "Waits for a person",
    since: iso(item.since),
    ...(deadline ? { deadline } : {}),
    stages: item.stages,
    cost: { usd: item.costUsd },
    actions: item.actions ?? DEMO_ACTIONS[item.section],
  };
  const bound = boundOf(run);
  const hash = (item.artifactHash ?? bound?.hash) as Sha256;
  const approval = approvalsOf(run, people, me).findLast(
    (a) => !item.approval || a.approvalId === item.approval.approvalId,
  );
  switch (item.section) {
    case "approvals":
      return {
        ...base,
        kind: "approval",
        approval: {
          approvalId: item.approval?.approvalId ?? DEMO_APPROVAL,
          policy: item.approval?.policy ?? item.quorum?.group ?? "review",
          approving: (item.approval?.bindsTo ?? approval?.bindsTo ?? []).map((b) => ({
            ...b,
            type:
              b.hash === bound?.hash
                ? bound.type
                : item.approval?.plan
                  ? "text/spec"
                  : "git/change",
          })),
          quorum: { required: item.quorum?.need ?? 1, received: item.quorum?.have ?? 0 },
          friction: item.approval?.friction ?? {
            viewArtifact: item.risk !== "low",
            reason: item.risk === "high",
            channels: ["web"],
          },
        },
      };
    case "stale":
      return {
        ...base,
        kind: "stale_approval",
        stale: {
          approvalId: item.approval?.approvalId ?? approval?.approvalId ?? DEMO_APPROVAL,
          cause: "new_artifact_version",
          previousHash: (item.interdiff?.fromHash ?? hash) as Sha256,
          currentHash: (item.interdiff?.toHash ?? hash) as Sha256,
          ...(item.interdiff
            ? {
                interdiff: {
                  files: item.interdiff.files,
                  added: item.interdiff.added,
                  removed: item.interdiff.removed,
                },
              }
            : {}),
        },
      };
    case "questions":
      return {
        ...base,
        kind: "question",
        question: {
          questionId: item.question?.questionId ?? `${item.runId}:question`,
          text: item.question?.text ?? base.why,
          ...(item.question?.options ? { options: item.question.options } : {}),
          askedAt: iso(item.question?.askedAt ?? item.since),
          ...(item.question ? { stageId: item.question.askedBy } : {}),
        },
      };
    case "overrides":
    case "inconclusive": {
      const result = item.gate?.result;
      const settled = result === "pass" || result === "fail" || result === "error" ? result : null;
      return {
        ...base,
        kind: item.section === "overrides" ? "override_request" : "inconclusive",
        gate: {
          name: item.gate?.name ?? "check",
          enforcement: item.gate?.enforcement ?? "hard_mandatory",
          result: settled ?? (item.section === "overrides" ? "fail" : "inconclusive"),
          summary: item.gate?.summary ?? base.why,
          artifactHash: (item.gate?.artifactHash ?? hash) as Sha256,
        },
      } as InboxItem;
    }
    case "blocked":
      return {
        ...base,
        kind: "blocked",
        blocked: {
          reason: item.blocked?.reason ?? "gate_failed",
          ...(item.blocked?.connection ? { connection: item.blocked.connection } : {}),
          ...(item.blocked?.budget ? { budget: item.blocked.budget } : {}),
        },
      };
  }
}
