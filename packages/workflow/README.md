# @agentrail/workflow

The workflow engine of Milestone 1b (P1-18): it compiles `.factory/` workflows, decides what happens next in a run, and records it as catalog events (`schemas/v1beta1/events.schema.json`) through the durable core engine (`@agentrail/core`). It never does the work itself: agent stages, gate passes, approvals, effects and budgets go through the interfaces in [src/contract.ts](src/contract.ts), each implemented by its own task. The task board is [docs/phase-1/plan.md](../../docs/phase-1/plan.md).

## Compile

`compileFactory(documents, { loadAgent, effectors? })` turns a `.factory/` directory's parsed documents (`readFactoryDir(path)` reads them) into `CompiledWorkflow`s:

- `extends:` is resolved with the shared merge in [src/overlay.ts](src/overlay.ts) (moved here from `packages/cli`, which imports it back): maps merge by key, `spec.stages` by stage `id`, a stage's list fields take `{ add, remove }`.
- Each workflow is self-contained: its effective definition plus every gate (`spec.gates`, then `.factory/gates/`), approval policy (`spec.approvals`, then `.factory/approvals/`), agent (`loadAgent(stage.agent ?? stage.id)`; P1-19 writes the loader), task profile, runner and pool its stages use, and the factory's routing and defaults. An agent stage's inline `approval:` becomes an approval stage `<id>_approval` right after it.
- A workflow's `params` take the CEL type their defaults are written as, `3` an `int` and `3.0` a `double`, as `factory validate` types them. JSON can't tell the two apart, so a document carries its typed twin (`FactoryDocument.typed`: `readFactoryDir` and `parseTypedYaml` keep integers written as integers as `bigint`), and the compiled configuration keeps the declared shape for runs (`RunConfig.paramShape`, absent when no default is an integer). A run's own params must fit it: a fraction for an integer param is `invalid_params`.
- `pin` is the `TemplatePin`: name, version and the digest of the canonical JSON of the effective definition. `configDigest` is the SHA-256 of the canonical JSON of everything a run reads (`RunConfig`); `run.created` records both. The coordinator stores those bytes in the `BlobStore`, so the blob's hash *is* the digest, and a run reloads its own configuration after a restart or a config change.
- Errors are values that name the file and the JSON Pointer: schema errors, unknown gates, approvals, agents, runners, profiles, pools, artifacts and effectors, CEL that doesn't type-check, unresolved `extends:`, stage kinds the engine doesn't run yet (`loop`, `wait`; `fanout` and `spawn` run, see below), a second `fanout` in one workflow (`one-fanout`), a `spawn` stage with `inputs` (`unsupported-spawn-inputs`), a `verify_live` gate that isn't `builtin.required_checks` or `external_check` (`unsupported-live-gate`), and a `verify_live` stage with no effect stage before it (`verify-live-first`).
- The built-in templates are bases (and workflows) unless the repository defines the same name and version.

## The built-in `dev.issue-to-pr@1`

[templates/dev.issue-to-pr.yaml](templates/dev.issue-to-pr.yaml) is the source; `templates/dev.issue-to-pr.json` is generated from it (`bun packages/workflow/scripts/templates.ts`, `--check` in a test) and embedded as a JSON module, so a compiled binary needs no YAML parser or file read.

`triage` (agent, `factory/triage`) → `plan` (agent, `text/spec`, when risk isn't low) → `plan_review` (approval bound to `spec`, the requester approves) → `implement` (agent, `git/change`, the 1a gates, failures fed back at most twice) → `open_pr` (`github.open_pull_request`, draft) → `review` (approval bound to `change`; `review_high` with two approvers, the web only and a written reason for high risk) → `mark_ready` (`github.mark_ready`: GitHub merges no draft) → `merge` (`github.merge_pull_request`, through the merge queue when the base has one) → `verify_live` (`post_merge_ci` on the merge commit for a 30-minute window, `on_fail: rollback`).

`post_merge_ci` is `builtin.required_checks`, **advisory**, with no `checks`: it waits for whatever checks run on the merge commit (none at all passes after a short grace), and a failure is shown but doesn't roll back. A repository names its checks and raises the enforcement in its overlay (`gates: { post_merge_ci: { kind: builtin.required_checks, checks: [ci], enforcement: hard_mandatory } }`) to make a failure open a revert pull request.

## Risk

`risk.classify` rules are CEL over the run (`cel.ts` builds the same declarations as the CLI's scopes: `work` from the WorkItem schema, `change`, `risk`, `run`, `params`, and each artifact that declares a `schema`). Every rule is evaluated and the highest matching tier wins; a rule that fails to evaluate counts as matching (classification fails closed). A `null` field of an artifact counts as absent (`has()` is false), since an artifact `schema` can't declare a nullable field. JSON content CEL can't bind as its `schema` describes is refused when the agent submits it, in CEL's words (`hypotheses.needs_code_fix: expected bool`); content that gets in another way stays unbound, so it fails only the expressions that read it, never the rest of the run.

- After triage: the rules see the work item and the triage result; the triage agent's own tier is a floor (it can only raise). `work_item.classified` and `run.risk_classified` are recorded.
- After a stage submits a `git/change`: the rules see the change's paths and size (`describeChange`), with the earlier tier as a floor; `run.risk_classified` carries `previousTier`.
- A tier that rises adds what the higher tier needs before the run goes on: stages skipped earlier whose `when` now holds run first (the template's `plan` and `plan_review`), and templates evaluated later (the review policy) see the new tier.

`rule` is the index of the rule that set the tier, `default`, or `triage` when the triage agent's own tier (the floor) set it. After implement, a tier nothing raised keeps the rule that set it before.

## The run domain

One stream per run, `run:<runId>`. Ids are derived, so retries land on the same records:

| Id | Value |
|---|---|
| work item, run | `w_`/`r_` + 32 hex of SHA-256 of the dedupe key (`work_item:<key>`, `run:<key>`) |
| gate pass | `<run>:<stage>:<attempt>:pass<n>` |
| approval | `<run>:<stage>:<attempt>:approval` |
| effect (idempotency key) | `<run>:<stage>:<attempt>:<effector>`; a revert (a person's or a rollback's) is `<run>:revert:1:github.revert` |
| lease | `<run>:<stage>:<attempt>:lease<epoch>` |
| live pass | `<run>:<stage>:<attempt>:pass<n>`, like a gate pass |
| timer | `<run>:t<n>` for waits, `<approval>:<purpose>:<n>`, `<effect key>:retry:<n>`, `<live pass>:window`, `<run>:queue:<attempt>` (a queued merge's deadline), `<run>:rollback:<attempt>`, `<run>:revert_watch:<n>` |

**State.** [src/state.ts](src/state.ts) folds a run's catalog events into one row (`RunView`) and nothing else, so `replay` rebuilds it exactly. **Decisions.** [src/decide.ts](src/decide.ts) is pure: `(command, run, now) → facts | refusal`, deciding *through* the fold (each fact is folded into a working copy before the next is chosen). **Domain.** [src/domain.ts](src/domain.ts) wires it into core: `timer.set`/`timer.canceled` enqueue and cancel core timers; `effect.requested` enqueues an outbox row; an effect's result and a fired timer come back as commands decided in the transaction that records them.

Commands: `submit` (intake), `lease_granted`/`lease_released`/`lease_expired`/`agent_outcome` (scheduler; the outcome only through the fenced worker path), `gate_events` and `gate_pass_finished` (the gate pass runner), `open_approval`, `effect_started`/`effect_result`, `observed` and `live_result` (the scheduler, from the forge observer), `revert_watch_result` (the outbox), `timer_fired`, and `action` (every `RunActionRequest` kind).

Events written: `work_item.created`, `work_item.classified`, `run.created` (with `limits`), `run.status_changed`, `run.risk_classified`, `run.input_requested` (with `resume`)/`received`, `stage.started`/`skipped`/`submitted`/`completed` (with `resume`)/`retry_scheduled`, `artifact.recorded`, `gate.waived`, `gate.inconclusive_resolved` (and the runner's `gate.*`; `verify_live` writes its own), `approval.requested`/`decided` (with `comments`)/`auto_approved`/`satisfied`/`invalidated`/`reminder_sent`/`escalated`/`expired`, `effect.requested`/`started`/`succeeded`/`failed`, `lease.granted`/`released`/`expired`, `timer.set`/`fired`/`canceled`, `change.resolved`, `change.reverted`, `intake.event_received`. Every one validates against the catalog (the domain's `accepts`), and they fold into the server's read models as 1a's do (`test/flow.test.ts`, `test/fields.test.ts`, `test/after-merge.test.ts`).

Choices the catalog left open:

- The work item's `work_item.created` is in the run's stream, in the same transaction as `run.created`, so dedupe and creation are atomic and the run's decisions see the work item.
- A question ends the attempt (`stage.completed` succeeded); the answer starts the next attempt with `answer` (with the question it answers) and `resume`.
- An agent stage's `stage.completed` is recorded when it submits (its usage is known then); the gate pass's outcome follows, then a retry or the next stage.
- A harness session to resume is stored in the blob store; its hash is `stage.completed.resume` (and `run.input_requested.resume` for a question). Logs from before Wave 8 recorded it as an `artifact.recorded` of type `harness/resume` named `session`; the fold still reads those (`test/fields.test.ts` replays one), and they are never one of the run's named artifacts.
- An attempt's transcript is recorded as an `artifact.recorded` of type `harness/transcript` named `transcript`, restricted (the catalog has no transcript field on `stage.completed`). It isn't a named artifact either; the server lists it as the stage's transcript.
- `run.created.limits` are the workflow's defaults over the factory's; the decider and the scheduler read them back (a run from before Wave 8 reads its pinned configuration).
- Change requests record the review body in `approval.decided.comment` and inline remarks in `comments`. For GitHub reviews the line is numeric and the quote carries the file path prefixed by `File: `. The agent sees the location as `path:line`. Comment-only reviews by eligible people contribute guidance on the same head. The bridge collects the remarks before starting one new attempt.
- GitHub issue runs request an outbox comment for triage, pending plans, questions, gate blocks, pull requests and final outcomes. Each transition has its own idempotency key and a revision of the same bot-owned comment. A failed status write records an effect failure and the workflow continues.
- Effect outcomes for effector-kind effects carry the effector's actor, as the catalog requires; outbox effects the system's.

### Guards

Ported from the retired `packages/runs` (Phase 0's machine) onto catalog events, with the tests that apply (`test/guards.test.ts`, `test/flow.test.ts`):

- Separation of duties: the requester, the initiator, the agent and the last pusher never approve a change bound to them (the workflow's own `exclude` list is a floor, whatever the approval implementation returns), waive a gate or settle an inconclusive one. Parties compare as forge accounts: a person and a bot with one login are one account, so the factory acting with a person's token (`bot:<login>`) can't review as `user:<login>`. The agent is always excluded. The requester may withdraw with a `reject` (at least 10 characters of reason), which can satisfy nothing. Waivers and resolutions need an override actor (default: the owner).
- A decision is checked against the approval as the pinned policy opened it: the quorum and exclusions `approval.requested` recorded (plus any escalation's people), and the policy's channels, offered decisions, quorum order and `require.reason`, rebuilt from the run's configuration for every decision and preview, so a decision after a restart is checked like one before it. The engine enforces channels, decisions and a required reason itself too (`invalid_decision`, `reason_required`).
- Earned autonomy reaches the policy: `open` gets the workflow's `autonomy` mode and scope and the work as it stands (risk tier, class). An escalation goes to the policy's `timeout.escalate_to`, resolved by the policy implementation's `escalation` (with the same exclusions), else to the current roster; the escalated people may then decide.
- Bindings: a decision names the hashes the person saw; a waiver or resolution the artifact hash. Anything stale is refused (`stale_binding`). A new artifact version invalidates open and satisfied approvals bound to the old one (`approval.invalidated`).
- Gate failures go back to `on_gate_fail.feedback_to` at most `max_gate_retries` times (default 2) with the structured feedback; the same fingerprints from every blocking gate twice in a row block at once (`gate_failed`, owned by the requester). Guidance reopens the stage without replenishing the automatic retries.
- A gate `error` blocks as `gate_error` (owned by the workflow maintainer, the owner in solo mode); `retry` re-runs the pass without an agent retry. A verifier that doesn't start counts as an error.
- Only `soft_mandatory` gates can be waived, with a reason of at least 10 characters. After a waiver the run goes on, or a new pass runs the gates the stopped pass never reached.
- An effector that requires approval runs only with a satisfied approval bound to the current hash of the artifact it applies; only the effector presenting that approval starts it (`approved → applying`). `applying` can't be canceled, and a final run changes only by recording effects (a revert).
- Every waiting status names an owner and a deadline, and a timer ends it (`expired`) unless the wait ends first (the timer is canceled, so it never fires).
- Budgets: a stage doesn't start once the run reached a limit (`budget_exceeded`, owned by the requester), and an attempt that stops at its budget blocks the same way. Time is the agents' active time (`Usage.activeMs`), never waits for people. `retry` on a run over its time budget grants a fresh allowance (`run.status_changed` reason `time_budget_renewed`, whose actor granted it; the time budget counts from there); a run over its cost budget stays blocked.
- Risk after implement: a change whose paths and size couldn't be read is not an empty diff. Every risk rule that reads `change` counts as matching (CEL sees no `change`; `classify` fails closed), so the run gets the stricter review.
- The same holds for every CEL expression over the run (Wave 3b, P2-R3a H8): the run's change, when it has one whose paths and size this process can't read, is unknown, never `NO_CHANGE`. A stage whose `when` reads it blocks (`policy_denied`, saying the change's paths and size couldn't be read) instead of being skipped as if nothing changed; `retry` reads them again. A run with no change yet sees an empty one, as before.
- Cancel waits for an outward write whose outcome isn't recorded (an effect `started`): it is refused until the effect finishes, and an ended run can still publish its issue status and deliver its revert.
- A gate pass whose `gate.pass_completed` is already in the log (the worker stopped before reporting) settles from that record, never from a second evaluation under the same pass id. `rerun_gate` without a gate re-runs every gate fresh (`rerun: []`); the named gate must be one of the pass's.
- A question's options are trimmed, blanks and repeats dropped, and kept only when at least two remain.

Not ported, because 1b has no such stages or they moved elsewhere: loops, take-over, pause/resume, gate tier ordering (the 1a gate engine orders tiers) and the v1 replay compatibility. Live verification and rollback are built on catalog events instead (see "After the merge"). Fanout came later, on this engine (see "Fanout").

## After the merge

**The merge queue.** When `github.merge_pull_request` answers `{ status: "queued" }`, the merge stage doesn't end: the run stays `applying` (it can't be canceled), with a deadline (`mergeQueueMs`, default 24 h). The scheduler reads the pull request through the `ForgeObserver` (observe.ts) every `observeMs`:

- merged at the approved head: `change.resolved` (merged, with the merge commit and the change's hash, `observedVia: poll`), the stage completes, the run goes on;
- merged at another head: `change.resolved` without a hash (the ledger counts an edit), then `blocked` (`policy_denied`);
- closed: `change.resolved` (closed), then `blocked` (`policy_denied`);
- out of the queue on two looks in a row (a failing merge-group check, a conflict): `blocked` (`policy_denied`; the catalog's `conflict` names another run). `retry` queues it again;
- still queued at the deadline: `blocked` (`policy_denied`).

The ledger doesn't count a queued merge's `effect.succeeded` as applied; the queue's `change.resolved` decides.

**`verify_live`.** The stage needs a change that landed (a merge effect's `mergeSha`, or the queue's). It moves the run to `verifying_live`, opens a pass over the merged change (`gate.pass_started` with trigger `post_effect`, a `plan` of `external` gates) and sets the window's timer (`verify_live_window`, the stage's `window`, default 30 m). The scheduler asks the observer about each gate on the merge commit and records the first final result (`gate.result_recorded`, `baseSha` = the merge commit); `pending` isn't recorded. When the window closes, a gate still without a result is recorded as a `fail`. Once every gate has one (`gate.pass_completed`):

- no mandatory failure: the stage completes and the run goes on (advisory failures show on the card);
- a mandatory `fail`: `on_fail: rollback` (the default) or `block` (`gate_failed`, the requester's);
- a mandatory `error` (the check couldn't be read): `blocked` as `gate_error`, the owner's, whatever `on_fail` says. A broken check never reverts a merge.

From a blocked `verify_live`, `retry` or `rerun_gate` watches again with a new pass and window; a `soft_mandatory` gate can be waived.

**Rollback.** `rolling_back`: the run's one revert is requested (`github.revert`, key `<run>:revert:1:github.revert`, the same as a person's `revert`), which opens a draft revert pull request. That pull request is a new review: people review and merge it on the forge like any other; the factory never merges its own revert. The scheduler watches it:

- merged: `change.reverted` (`detectedBy: observer`, the revert's merge commit, `reason: verify_live_failed`), then `rolled_back`;
- closed without merging, the revert couldn't be opened, or nobody merged it before the wait's deadline (`waitMs`): `blocked` (`gate_failed`), with the live gate that failed.

**The revert watch.** When a run that landed its change ends (any final status but `rolled_back`), a `revert_watch` timer is set for 14 days after the merge (`revertWatchMs`). When it fires, its search goes through the outbox (an `ObserveJob`, not an effect: nothing is applied, so no `effect.*` is recorded; it works on a run that ended, which the scheduler no longer walks). A revert on the base inside the window is recorded as `change.reverted` (`detectedBy: revert_watch`); the run's status doesn't change, and the ledger's outcome becomes `reverted`. Nothing found records nothing more. A failed search is tried again (hourly backoff, five searches in all), always over the same window. The search runs once, when the window closes: a revert on day 2 shows in the ledger on day 14.

**`stalled`.** An agent attempt whose lease expired (its worker stopped renewing it: a crash, a suspended laptop) is `stalled` once a scheduler's sweep sees it: the sweep claims the run's stream (which succeeds only after the old lease has expired), records `lease.expired` with `stalled` (reason `lease_expired`, the owner's, with the usual wait deadline), gives the stream back and revokes the old lease's access. The next worker with a free slot runs the attempt again (`running`, reason `lease_reclaimed`, with the last resume bundle). While the old lease is still live the run shows `running`: it may be another process's attempt.

## Fanout (P2-37)

A `fanout` stage ([src/fanout.ts](src/fanout.ts)) runs copies of one agent stage in parallel. Each copy is a branch, `b<n>`, with its own sandbox, git branch (`factory/<run>/b<n>`), lease (`run:<id>/b<n>`, so its own fence, git session and model token) and attempts; every event stays on the run's stream and names its branch in `stage.branch`. Two shapes:

- **`width` attempts, then `select`.** Each branch's pass runs the fanout's gates (and the judge, for `judge`). A branch whose pass isn't satisfied is disqualified and stays visible with the gate that disqualified it. Only the candidates, the branches that passed, are eligible: `best_by` ranks them by one metric, `pareto` keeps the non-dominated set, `judge` ranks them by the judge's verdict then its confidence, and `human` asks a person. Ties go to the lower branch number. `fanout.selected` records the kept branches, and the first kept branch's outputs become the run's, recorded again under the fanout's own stage, so approvals and effects bind to them as to any stage's.
- **`partitions`, then `integrate`.** Each branch gets its slice of the paths; once every branch is a candidate, the branches are merged with git (`BranchIntegrator`, through the outbox) onto `refs/heads/factory/<run>/<fanout>`, and the merge's gates (`integrate.gates`, else the fanout's) run on the merged change.

**What a selection judge's ranking means** (P2-R3a L3). The architecture plan calls the judge advisory: it never blocks a run, and it never makes an ineligible branch eligible. Within the eligible branches, though, its ranking *is* the choice: the run keeps the branch the judge rates best (a `pass` over an `inconclusive` over anything else, then the higher confidence) and goes on with it, without asking anyone. A branch a mandatory gate failed is never kept, whatever the judge says of it. To have a person choose with the judge's view in front of them, use `human` with the judge among the fanout's gates: its confidence is then among each option's metrics.

**A person keeps one branch** (P2-R3a M4). With `strategy: human` the question names the eligible branches, and the answer names one; a disqualified branch can't be picked. `keep` is 1 for a person's pick: the compiler refuses any other value (`select-keep`), since only one answer is taken and only the first kept branch's outputs become the run's.

**A path belongs to one partition** (P2-R3a H7).
- At compile time, a partition's glob that may match a path an earlier partition's glob matches is refused (`partition-overlap`, at the later glob). "May": `globsMayOverlap` ([src/partition-overlap.ts](src/partition-overlap.ts)) passes only globs that provably match no common path, by the gates' own glob rules (a glob that matches a directory claims what is inside it, so `a/**/z.ts` and `a/**/y.ts` overlap at `a/z.ts/y.ts`). A property test checks it against the matcher.
- At run time, a branch is disqualified (`partition_paths`) when it changed a path outside its partition, or a path another partition's globs match too: a run pinned to a configuration compiled before the check may still have overlapping partitions, and a path two partitions claim is neither's. A change whose paths couldn't be read is disqualified as well.

**The merge's statistics** (P2-R3a H8, P2-R3d M1). The scheduler reads the merged change's paths and size (`describeChange`) before the merge's answer is decided, and sends them with it (`integrate_result.result.stats`, or `unknown`). The decider records them with the merge (`fanout.integrated.stats`; a merge touching more than 10,000 paths records `unknown`), classifies the merge's risk from them and decides any `when` that follows from them, in the same decision, so a nonempty merge is never taken for an empty one. Every later decision (a guard after the merge's gates, the approval resolvers' `changedPaths`, an escalation, profile and routing `when`s) reads them from the run's row (`RunView.mergeStats`, `changeStats`), never from a process's cache, so a coordinator restarted between the merge and its gates' result decides as the first one would have, even when it can't describe the change. A merge whose statistics couldn't be read is unknown (see Risk): the risk rules fail closed, and a guard that reads it blocks. It stays unknown to every decision but one: a person's `retry` of that block reads the change again (what it decides is recorded), so the run can move on once the change can be described.

**Branch leases are checked where the work is recorded** (P2-R3a H9, P2-R3d H3). A branch's lease has a key of its own (`run:<id>/b<n>`) while its report and blackboard note are recorded on the run's stream. The run domain names that key to core (`fencedBy`), so core admits them as it admits a run's own report (`engine.handleBranch`, `core.handleWorker`): in the transaction that records them, the receipt first, then the branch lease's row, its exact fence (holder, epoch, generation) and its current expiry, which a renewal made meanwhile has moved later. The decider records them only while the run's branch still holds that lease there. A report or note that no longer holds its lease (it ran out, it was released or given to another worker, the branch or its run was canceled while it was prepared) records nothing, and its transaction is undone (`LeaseLapsed`): no receipt says it was decided, a report's pending head is dropped, never accepted, and the worker is told `stale_fence`. An identical retry of what was recorded still gets its first answer first (a report's `{ duplicate: true }`, a note's first answer), even after the lease ended. The receipt names the worker. A blackboard read checks the lease and that the branch is still running under it in one store transaction.

**The blackboard** (`share: blackboard`). Branches read and append run-scoped notes of at most 2,000 characters, each written over the revision its writer read, so no sibling's note is lost unseen. A read returns at most `BLACKBOARD_PAGE` (50) notes, or `limit` up to `BLACKBOARD_PAGE_MAX` (200), from the first note or after the revision `after` names (a note's `digest`), with the board's head revision and `next` when more follow (P2-R3a L1). Notes are append-only, so every one stays readable a page at a time. A branch's request carries the board as it stands when the branch starts (`fanout_blackboard`), bounded to its newest page, with the board's revision, and, when older notes came before them, how many and the revision they end at (P2-R3d L1): a read from the start pages through them, and a read after that revision gives the notes shown.

**For the gate planner** (P2-R3a M5): `effectiveStage(workflow, stage)` is the stage a pass runs as, a branch's own agent stage (its runner the one nested in the fanout's `stage`), the fanout's own definition for the merge's pass; `passRunner(workflow, stage)` is that stage's runner, else the workflow's default, else the factory's.

**Path reservations** (P2-40b, [src/reservations.ts](src/reservations.ts)). A partitioned fanout's branch takes its partition's paths in the team context domain (`PathReservations`, `contextReservations` over the context service; `factory up` gives it to the dispatcher with `reserveThrough`) once its lease is claimed and before the lease is recorded, holds them with the lease, and gives them back where the lease ends. Paths another holder has (another run's branch, a person) block the run as `conflict`, with `blocked.paths` and `blocked.conflictsWith`, while its other branches go on; the branch is offered again when the reservation in its way ends, or at once on a person's `retry`. Plain stages and unpartitioned fanouts reserve nothing.

## Spawn (P2-40b)

A `spawn` stage ([src/spawn.ts](src/spawn.ts)) creates child work items, each handled by its own run of another workflow (`template`): one child, or one per task of an earlier agent stage's `factory/tasks` output (`from`). An agent writes that list as JSON (`SpawnTaskList`: `{"tasks": [{ id, title, body?, dependsOn?, params?, labels? }]}`), and its executor checks it before it submits (`checkTasks`).

- The list is checked whole before any child exists, in the transaction that plans the stage: its schema, ids, `dependsOn` naming tasks of the list, no cycle, the stage's cap (`max_children`, 10 unless set, at most 50), each task's params against the child workflow's, and the lineage's depth (at most three runs above). A list that fails creates nothing and blocks the stage.
- `spawn.planned` records the plan once; each child is created through the coordinator by an outbox job, its ids derived from the parent, the stage and the task, so a restart between two children creates nothing twice. A child takes its requester and risk floor from the parent's row.
- A child with `dependsOn` waits (`waiting_on_dependency`) until each dependency's run recorded its merge; the wait has the usual 7-day deadline.
- The parent doesn't wait for its children, or cancel them.

`simulate` plans a spawn stage's children from the scripted executor's list (`ScriptedExecutorOptions.tasks`, else one task after the work item).

## The scheduler

`createScheduler(...)` is the coordinator's loop. Each `tick()`: fire due timers; dispatch outbox effects (`effect_started` under the effector's actor once per delivery attempt, then `Effector.apply`, the result decided as it is recorded; retryable failures retry with a backoff, three tries in all) and the revert watch's searches; sweep the leases (below); then walk the active runs, looking at the forge after the merge (above) at most once per `observeMs` per subject, in the background; then let the in-process worker claim attempts. Gate passes run through the `GatePassRunner`; approval stages open with `resolverInputs` (and the change's paths). Work for an attempt or a pass the run moved past is aborted. `run(signal)` loops until the signal aborts, then stops every attempt and hands its lease back (`lease.released`, `handed_over`) so the next start runs it at once. A store this engine may not write (a replica's, a copied store, a clock ahead of the log) leaves each round without dispatching, firing or granting anything.

### Workers (ADR-0014)

Every agent attempt goes through `WorkerService`, implemented by the dispatcher ([src/dispatch.ts](src/dispatch.ts), `scheduler.workers`). A worker in this process ([src/worker.ts](src/worker.ts), `scheduler.localWorker`) and `factory worker` on another machine (the same runner over `@agentrail/sync`'s client) run the same code; `localWorker: false` leaves every attempt to remote workers.

- **Claims.** A ready attempt goes to a worker whose grant allows its pool, whose grant's tags cover the pool's `worker_tags`, and which offers the pool's provider and the stage's harness, within the pool's `max_concurrent_runs` across all workers. The grant claims core's lease (holder = the worker's node id), records `lease.granted` with `leaseId = <run>:<stage>:<attempt>:g<generation>e<epoch>`, builds the request as Phase 1 did (renewing the lease meanwhile, and checking it before anything is handed out), and opens the lease's access (`SchedulerOptions.access`): a git session, a model token, and a data-plane grant for a worker behind the relay. If any of that fails it revokes what it opened and releases the lease. A claim retried by the same worker with the same id gets the same assignment while the lease is live, with the time left; after a coordinator restart the reply is gone, and a retried claim whose lease was never renewed releases it. A claim id answers one scope, one run's attempts (`claimRun`) or any run's, and the lease's record keeps the scope the claim asked for (P2-R3a M2): a retry with the other scope is refused (`not_allowed`) before anything is handed back, after a restart too. An attempt whose task profile names MCP servers (`profile.spec.mcp`) goes only to a worker whose hello says `mcp: true` (its sandboxes reach the coordinator's MCP gateway) or to the coordinator's own local worker; for any other it waits as any attempt no worker fits does. MCP runs only in a Docker sandbox behind the egress gateway (P2-R3d M6), so the pool must offer `docker` and so must the worker (`*` for the local worker): a machine offering Docker and SSH is never given an MCP attempt of an SSH-only pool. An MCP attempt routed to a pool that offers no Docker provider can't run anywhere, so the run blocks when the attempt (or the fanout) starts, `policy_denied` with `blocked.pool`, saying what to change. It isn't refused at compile time: the profile and the pool are resolved per run (a profile's `match`, routing's `when`).
- **Held runs** (P2-R3e N1). `SchedulerOptions.heldFor(runId)` names the worker a run is held for (a Factory MCP session issued for it). A held run's attempts, its agent attempt and each fanout branch, go only to that worker's `claimRun` for that run: the in-process worker, every other worker and any unrestricted `claim` (the held worker's own included) pass it over. It is asked when a claim picks its candidates, and again, with the transaction (`heldFor(runId, tx)`), in the final commit that admits the lease: a hold placed while a claim was prepared still wins, and that claim hands its lease back (the attempt is offered again at once) and gets no assignment. A hold that ends frees the run at once; a lookup that throws holds the run for nobody, and is reported.
- **Access.** The git session expires one TTL after the lease, the data-plane grant and the model token with it; every renewal moves them later, never past the hard cap (the attempt's time limit plus ten minutes, or six hours). With the coordinator stopped each lapses on its own enforcer's clock. The sweep revokes the access of every lease that is no longer live; run it at startup (`scheduler.workers.sweep()`) before the data plane opens.
- **Reports.** Answered from the receipt first: the same bytes get `{ duplicate: true }` even after the lease ended (the receipt holds the digest of `{ worker, fence, report }`), other bytes are `invalid_report`. A new report needs a live fence. The dispatcher freezes the session, snapshots its push records, checks a remote worker's upload receipts for every blob the outcome names, and rebuilds a `git/change` from the request and the snapshot's last accepted push, or the run's accepted head when the session pushed nothing (Phase 1's resume path). A report under a lease that ended while another lease was granted for the attempt records `lease.conflict_detected` naming both, once.
- **The worker's own deadline** runs on the wall and monotonic clocks, from the first send of its claim id ([src/worker-deadline.ts](src/worker-deadline.ts)); the one-process worker has none (its clocks are the coordinator's). Reports wait in a local outbox while the coordinator is unreachable ([src/worker-outbox.ts](src/worker-outbox.ts)).
- **Git.** The runner's `gitProxy` is the executor's: it returns the lease's session (its URL rewritten for the relay), reads its push records through `WorkerService.pushes`, and leaves closing to the coordinator. The composition root binds it late (`scheduler.localWorker.gitProxy`) when the coordinator holds the git proxy; without `access.git` the executor opens its own sessions, as in Phase 1, and no push evidence is checked.

### Effect guarantees (ADR-0018)

An effector declares `guarantee` (undeclared means `lookup`, except an effector that requires approval, which must be `idempotent`). A `lookup` effect's outbox row carries `redeliverAfterMs: EffectAmbiguityMs`, so core redelivers it only after two minutes on its own monotonic clock (`core.monotonic` in `WorkflowEngineOptions`). Its retryable failures are retried as before; once its tries are spent it fails with `outcome_unknown` instead of failing the run: a current effect (and a rollback's revert) blocks the run with `blocked.effect` naming its key, any other is recorded for the Inbox. `retry` with `effect` requests it again under the same key, with three more tries. The scheduler refuses at startup an approval effector declared anything but `idempotent`.

Agent stages wait in `queued` with reason `waiting_for_agent_slot` until the scheduler grants a lease. A pool's `max_concurrent_runs` and the scheduler-wide `factory up --agents --max-agents <n>` limit both apply. The global default is two. Only active agent time consumes the run's time budget.

## The coordinator

`createCoordinator(...)` implements `Coordinator`: `submitWorkItem` (the request's workflow, else the intake mapping for the source type, else `dev.issue-to-pr`; params checked against the workflow's; dedupe by key; a retried delivery is the same command), `recordIntake`, `act` (refusals come back as errors whose `code` is an `ActionRefusal`; a retried key lands once) and `estimate` (the workflow's stages and the ledger history to the `CostEstimator`).

## simulate and replay

`simulate(workflow, workItem, scenario)` runs the real engine, scheduler and coordinator over an in-memory store with a fake clock and scripted stand-ins ([src/scripted.ts](src/scripted.ts), `scriptedObserver` in [src/observe.ts](src/observe.ts)): what triage says, how each gate pass ends, each reviewer's decision, each effect (`queued` for a merge queue), what the forge shows after the merge. It returns the stage path, the events and whether the log replays. The scenario's `policies` and `budget` default to the stand-ins in `simple.ts`; pass @agentrail/approvals' `approvalPolicies()` and @agentrail/budgets' `budgetPolicy()` to simulate what the live engine enforces (this package can't import them: they depend on it). `replayStore(engine)` refolds the store's whole history and compares it with the stored projections; `foldLog(events)` folds an exported log with no store.

## Wiring it up (Wave 7)

```ts
const engine = workflowEngine({ store, node, blobs, approvals, budget, effectors, identity: { owner, agent }, describeChange });
const scheduler = createScheduler({ engine, executor, gates, effectors, observer, resolveRepo, resolverInputs, workerId });
const coordinator = createCoordinator({ engine, factory, estimator, history, scheduler });
scheduler.run(signal);
```

- The `GatePassRunner` records its `gate.*` events through `engine.recordGateEvents(runId, facts)` (each fact `{ key, type, payload }`), so the engine sees each gate's result, enforcement and fingerprint. Without it the engine still works from the pass outcome, with coarser fingerprints. The runner should honour `gate.waived` and `gate.inconclusive_resolved` from the run's log, as 1a's pipeline does.
- The blob store holds pinned configurations (by `configDigest`), resume bundles, gate feedback text and the triage JSON (the executor stores content artifacts before it returns).
- `simple.ts` has stand-ins for the approval and budget policies, and `memoryStore()` an in-memory `EventStore`; production passes P1-22's and P1-24's.

## Known limits

- Lease renewals aren't recorded (`lease.renewed` would be one event per heartbeat). A run whose worker died shows `running` until its lease expires and a scheduler sees it (then `stalled`, see above).
- The revert watch searches once, when its 14 days end; `rolling_back` has the wait deadline but isn't a waiting status in the catalog, so it has no owner.
- `AgentStageOutcome.notes` aren't recorded: no catalog event carries them yet.
- A named `rerun_gate` list lives in the scheduler's memory until the pass runs; after a restart the pass's trigger (`rerun_gate`, in the log) re-runs every gate fresh instead.
- The dispatcher renews an attempt's lease while it prepares the request and checks it once more before it hands the assignment out; a lease lost meanwhile hands out nothing. A worker that lost its lease reports what it has; the report is refused, quietly.
- A domain retry of a `lookup` effect after an answered failure (a 502, a timeout) is a new outbox row, so it isn't held by the ambiguity wait: only redeliveries of a row are. Its backoff (30 s first) is shorter than `EffectAmbiguityMs`.
- `outcome_unknown` for an effect the run doesn't wait on is recorded as its `effect.failed`; the Inbox item for it needs an Inbox kind and the server's projection (outside this package).
- A revert's retry timer on a run that already ended needs no configuration, so it works after a restart; a final run's other timers are canceled when it ends.
- A run's own report, after a cancel while its lease was still live, is still recorded with no events (a success receipt); a fanout branch's is refused (P2-R3d H3). A run's head taken so is harmless today: a canceled run merges nothing.

## Verification

```sh
source ~/.nvm/nvm.sh && nvm use
bun run test packages/workflow packages/core packages/cli
bun test packages/workflow packages/core packages/cli
bun packages/workflow/scripts/templates.ts --check
```
