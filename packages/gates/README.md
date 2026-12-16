# @agentrail/gates

The gate engine and the static built-in gates (architecture plan §2.2 and §5.5).

One call, `runGatePass`, checks one artifact version (a `Change`) against a list of gates and returns the pass outcome, whether the run may be auto-approved, and the evidence-card rows. It emits the `gate.pass_started`, `gate.result_recorded` and `gate.pass_completed` catalog events. The start event includes each planned gate's kind, enforcement and tier in the order the engine considers them.

The engine has no Docker, forge or model code. Those gates live in other packages and plug in through one interface:

| Package | Gates | Tier |
|---|---|---|
| this one | `builtin.protected_paths`, `builtin.diff_limits`, `builtin.dedupe`, `builtin.changed_files_match_intent`, `policy` | static |
| `@agentrail/verifier` | `command`, `builtin.fail_to_pass`, `builtin.secret_scan` | execution |
| `@agentrail/github` | `builtin.required_checks`, `external_check` | external |
| `@agentrail/judge` | `llm_judge` | judge |

## Writing a gate

A gate is a `GateEvaluator` (`src/contract.ts`, owned by the lead):

```ts
import type { GateEvaluator } from "@agentrail/gates";

export const noTodo: GateEvaluator = {
  kinds: ["builtin.no_todo"],
  tier: "static",
  async evaluate({ change, reader, signal }) {
    const patch = await reader.patch();
    signal.throwIfAborted();
    const added = patch.split("\n").filter((l) => l.startsWith("+") && l.includes("TODO"));
    return added.length === 0
      ? { result: "pass", summary: "No new TODOs" }
      : { result: "fail", summary: `${added.length} new TODO(s)`, fingerprint: "no_todo" };
  },
};
```

Rules for evaluators:

- **Return a result; don't throw.** `pass`, `fail`, `inconclusive` or `error`. Never `waived`: only a person waives, through `gate.waived`. A throw is treated as a bug in the evaluator and recorded as `error`.
- **`fail` means the artifact is wrong; `error` means the gate broke** (a dependency download timed out, the sandbox died). The engine retries an `error` once, without using up the agent's retries.
- **Stop when `signal` aborts.** It fires on the gate's timeout and on cancellation. A timeout counts as `fail`.
- **Set `fingerprint` on failures**, from the stable part of the failure (gate plus failing tests or paths), so "the same failure twice in a row" can stop a run early.
- **Pick the cheapest honest tier.** `static` needs only the change; `execution` gets a verifier sandbox in `ctx.workspace`; `external` waits on something outside; `judge` is a model.
- **Caching.** Results are cached by (gate definition digest, artifact hash, base SHA) and, for a gate that can read the change's mutable metadata, `changeInputsDigest(change)`: the pull request's title, body and draft flag, the work item, the author and the labels, which the artifact hash doesn't cover. So a policy that failed on a title runs again when the title is corrected (P1-R1a GATE-01). Execution-tier gates see only the checkouts, so their key leaves the metadata out; an evaluator says otherwise with `cacheInputs: "change" | "artifact"`. Their key holds the environment instead: a verifier that carries an `environmentDigest(runner)` function (`EnvironmentAwareVerifier`; `createVerifierProvider` does) has its digest of the gate's resolved runner spec and isolation added, so a changed runner image, setup or isolation runs the gate again. Static and execution results always cache; external results cache only when they pass (a check can be re-run upstream on the same commit). An evaluator can override this with a `cache` property: `"always"`, `"pass_only"` or `"never"` (`CacheAwareEvaluator`). The definition digest is computed synchronously (`digestOfSync`, a small SHA-256 checked against WebCrypto), so it adds no await before a gate starts; an execution gate's environment digest is awaited, raced against the pass's abort.

Register the evaluator by passing it to `runGatePass` in `deps.evaluators`. One evaluator per kind.

## How a pass runs

1. **Resolve.** Each gate's evaluator is found by kind. A gate whose kind has no evaluator fails closed straight away, as an `error` in the static tier. So does a missing verifier for an execution gate.
2. **Order.** Tiers run in order: static → execution → external → judge. Gates inside a tier run in parallel, and the whole tier finishes even when one of its gates blocks, so the agent hears about every failure of that tier at once.
3. **Stop.** After the first tier in which a mandatory gate didn't pass, later tiers don't run. Their gates are reported as not run, with the reason. The judge tier runs only when every mandatory gate has passed or was waived, so failing work doesn't pay for a review.
4. **Verifier sandbox.** The engine starts a pass workspace lazily for each runner. If the provider implements `forGate`, each execution-gate attempt gets its own workspace, passed directly to the evaluator and disposed when the attempt ends. The verifier start timeout includes the time spent waiting for both workspaces. A startup error gets one retry. Providers without `forGate` share the workspace among gates using the same runner and release it when the execution tier ends or the pass aborts.
5. **Enforce** (`src/enforce.ts`):

   | Enforcement | pass | fail, error or inconclusive |
   |---|---|---|
   | `shadow` | passed | recorded only; left out of every count |
   | `advisory` | passed | shown; blocks auto-approval |
   | `soft_mandatory` | passed | blocks, unless a person waived it for this artifact |
   | `hard_mandatory` | passed | blocks; no waiver |

   A person's answer to an inconclusive result (`gate.inconclusive_resolved`) replaces it before the table is read. Waivers and answers for another artifact hash are ignored.
6. **Outcome.** `failed` if a blocking gate failed (or timed out), else `error` if one kept erroring (the run blocks as `gate_error`, owned by the workflow maintainer), else `inconclusive` if one needs a person, else `satisfied`. `stoppedAt` names the gate that decided it.
7. **Auto-approval** is allowed only when the pass is satisfied and no gate blocks it: an advisory gate that didn't pass or reported a finding above `info`, a waived gate (a person overrode a check, so a person approves), or a non-shadow gate that didn't run.

Every event goes through `deps.emit` in order. If `emit` rejects, the pass stops and returns `emit_failed`, because a result that isn't in the log doesn't count.

`buildFeedback(summary)` turns a failed pass into the structured artifact an agent gets back (§5.5 "Feedback to the agent"): the failing gates, failing tests, a capped log excerpt and the command that reproduces each failure.

## Built-in gates (static tier)

`createStaticBuiltins(options)` returns all of them. Fields follow `schemas/v1beta1/gate.schema.json`.

- **`builtin.protected_paths`.** Fails when the change touches a protected path. With neither `paths` nor `paths_file` set, the default set applies: `**/auth/**`, `**/billing/**`, `**/migrations/**` and `**/infra/**` at any depth; CI configuration at the root (`.github/workflows/**`, `.github/actions/**`, `.gitlab-ci.yml`, `.circleci/**`, `.buildkite/**`, `Jenkinsfile`, `azure-pipelines.yml`); and `.factory/**` itself. A `paths_file` must stay inside `.factory/` and is read at the base revision, so a change can't edit its own protection.
- **`builtin.diff_limits`.** Fails when the change exceeds `max_files` or `max_lines` (added plus removed; a binary file counts as a file with no lines).
- **`builtin.dedupe`.** Fails when another open run or pull request exists for the same work item. Needs a lookup (`options.dedupe`); without one the kind has no evaluator, so a mandatory dedupe gate fails closed instead of passing unchecked.
- **`builtin.changed_files_match_intent`.** A CEL check comparing the declared scope with the files changed.
- **`policy`.** A CEL expression over the work item, the change and the run (Rego runs as a `command` gate through `conftest`). Open schema fields are `dyn` (see `@agentrail/cel`).

## Tests

```sh
bunx vitest run packages/gates
bun test packages/gates
```

The engine tests use fake evaluators for every enforcement × result combination, timeouts, throws, missing evaluators, early stops, judge gating, caching and verifier disposal on success, failure and abort. Properties (fast-check): the engine agrees with the rules restated as a model; a pass is never satisfied while a mandatory gate didn't pass and wasn't waived; no later tier starts before an earlier one ends; the judge never runs unless every mandatory gate passed or was waived; the same evaluator outcomes give the same summary whatever finishes first; and shadow and advisory results never change the outcome.
