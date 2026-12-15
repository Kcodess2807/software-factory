# Verify-Only Mode: Offline Gates for Any Pull Request

Verify-only mode runs the factory's verification gates on a change that someone else wrote: a pull request opened by Claude Code, Codex, Copilot, Cursor or a person, or a local branch. The factory writes no code in this mode. It reads your gate definitions from `.factory/`, runs them, and reports the result as an exit code, a terminal summary, and (for pull requests) a GitHub check run called **Factory gates**.

There are three ways to run it:

| Where | Command | Needs GitHub credentials | Result goes to |
| --- | --- | --- | --- |
| Your machine, two git revisions | `factory gate run --base <rev> [--head <rev>]` | No | Terminal (or `--json`), exit code |
| Your machine, a GitHub pull request | `factory gate run --pr <n>` | Yes (`GITHUB_TOKEN` or a stored GitHub App) | Terminal, exit code, "Factory gates" check run, optional ledger file |
| GitHub Actions | The composite action in [`action/`](../action/README.md) | The workflow's `github.token` | "Factory gates" check run, job summary, ledger artifact, `exit-code` output |

`factory up --verify` also verifies pull requests continuously from a long-running process; see the [Solo Quickstart](quickstart.md).

## Set up a repository

From a software-factory checkout (until release archives are published, define the shell function as the [README](../README.md) shows):

```sh
factory_root="$PWD"
factory() { bun "$factory_root/packages/cli/src/bin.ts" "$@"; }
cd /path/to/your-repo
factory init --verify-only     # writes .factory/ with a verify workflow and gates
factory baseline               # runs the command gates once on your current commit
```

The verify workflow is a `WorkflowTemplate` with exactly one stage, of kind `gate`. The reference is [`examples/workflows/verify.pull-request.yaml`](../examples/workflows/verify.pull-request.yaml): protected paths, diff limits, secret scan, tests, fail-to-pass, required checks, and an advisory LLM judge.

For pull-request mode, `.factory/factory.yaml` also needs an intake source that says which pull requests to verify:

```yaml
intake:
  sources:
    - id: verify_prs
      type: github.pull_request
      filter:
        labels: ["factory:verify"]
        authors: ["claude[bot]", "copilot-swe-agent[bot]"]
      admission: { ignore_bots: false }   # bots are ignored by default
      workflow: verify.pull-request
```

A pull request matches on any listed label (case-insensitive) or any author glob. A source with neither list matches every pull request. The full matching rules are in [`packages/verify/README.md`](../packages/verify/README.md).

## Local mode: `factory gate run --base`

Commit the generated `.factory/` on the base branch before testing a change. The default Docker verifier uses its pinned Gitleaks image. For trusted local commands, [install the pinned scanner and export `FACTORY_GITLEAKS_PATH`](../README.md#option-b-run-gates-locally-on-your-own-repo-no-github-app-needed). The verifier rejects unrecognized executable checksums.

Local mode checks the diff between two commits of the repository you are in. It needs no GitHub App, no token and no pull request.

```sh
factory gate run --base main                         # main..HEAD, Docker verifier
factory gate run --base main --head feature/cache    # main..feature/cache
factory gate run --base main --isolation local       # no container: trusted code only
factory gate run --base main --workflow verify.pull-request --json
```

What it does (`runLocalGatePass` in [`packages/cli/src/gate.ts`](../packages/cli/src/gate.ts)):

1. Resolves `--base` and `--head` (default `HEAD`) to commits with `git rev-parse`. Only committed changes are verified.
2. Loads `.factory/` as it is at the `--base` commit, with the same loader as `factory validate`, the way `--pr` mode does. A change can't weaken the gates it is checked against: edits to `.factory/` in the head or the working tree take effect once they are on the base branch, and the run prints a note when `.factory/` differs between the two commits. A base commit with a missing or invalid `.factory/` stops the run with exit code 2.
3. Picks the workflow: `--workflow`, else the `workflow` of the first `github.pull_request` intake source, else `verify.pull-request`.
4. Runs every gate that does not need GitHub or a model: `builtin.protected_paths`, `builtin.diff_limits`, `builtin.dedupe`, `builtin.changed_files_match_intent`, `policy`, `command` (tests, lint, type-check), `builtin.fail_to_pass` and `builtin.secret_scan`.
5. Lists `builtin.required_checks`, `external_check` and `llm_judge` gates as `skipped` with the reason "requires a GitHub PR or judge model".

Local mode records nothing: there is no event store, no ledger entry and no check run.

Example terminal output (format from the source; values illustrative):

```text
factory gate run: 3f2a9c1..8be04d7 satisfied (verify.pull-request@1, docker)
  pass         protected_paths (hard_mandatory): No protected files touched
  pass         diff_limits (hard_mandatory): +111 −20 in 3 files
  pass         secret_scan (hard_mandatory)
  pass         tests (hard_mandatory)
  skipped      required_checks (hard_mandatory): requires a GitHub PR or judge model
  skipped      ai_review (advisory): requires a GitHub PR or judge model
```

With `--json`, the same result is one JSON object: `{ ok, mode: "local", repo, workflow, isolation, baseSha, headSha, outcome, gates: [{ gate, kind, enforcement, result, summary }] }`.

## Pull-request mode: `factory gate run --pr`

```sh
factory gate run --pr 913 [--repo acme/web] [--ledger-out ledger.jsonl] [--state-dir .factory-local] \
  [--isolation docker|local] [--head <sha>] [--rerun] [--app <slug>] [--json]
```

- `--repo` defaults to the `origin` remote of the repository you are in.
- Credentials: `GITHUB_TOKEN`, else a GitHub App stored by `factory github-app create` (`--app` picks one when several are stored). The token is used by the host-side git fetch and the REST client. It never enters the verifier sandbox.
- `.factory/` is read at the pull request's **base** commit, never the head. A pull request that edits `.factory/` to remove a gate is still verified with the base's gates.
- The gates run in a Docker container with no network (`--network none`) and no git metadata, on a tar of the tracked tree.
- The result is published as the "Factory gates" check run on the head commit. If GitHub refuses (no `checks: write`, a fork's read-only token), the verification continues and prints a warning.
- `--ledger-out` writes the run's ledger entry as JSONL for `factory ledger import`. `--state-dir` records the run in the `factory up` event store.
- `--head <sha>` verifies only if the pull request's head is still that commit (`skipped: head_moved` otherwise).
- With `--state-dir`, a head that was already verified with the same configuration and metadata is not re-run (`already_verified`) unless you pass `--rerun`.

The full pipeline (ids, reopen periods, pass reuse, check-run conclusions, the evidence card) is documented step by step in [`packages/verify/README.md`](../packages/verify/README.md).

## Exit codes

The same codes apply to both modes and to the action's `exit-code` output (`GATE_EXIT` in [`packages/cli/src/gate-args.ts`](../packages/cli/src/gate-args.ts)):

| Code | Meaning |
| --- | --- |
| 0 | Every mandatory gate passed, or the pull request was skipped (no matching intake source, admission rejected, draft, closed, head moved) |
| 1 | A mandatory gate failed: the change is wrong |
| 2 | Usage: a bad command line, not a git repository, an unknown revision, no credentials, or (local mode) a missing or invalid `.factory/` or an unknown workflow |
| 3 | A gate kept erroring, a mandatory gate is inconclusive, or verification itself failed |

With `--state-dir`, a head that was already verified (`already_verified`) exits with its earlier outcome's code, so re-running does not turn a red result green. Without a state directory (the GitHub Action's case), each run starts with an empty in-memory store and verifies again.

## GitHub Action

The composite action in [`action/action.yml`](../action/action.yml) sets up Bun 1.4.5, installs the factory CLI from the software-factory checkout, optionally builds a verifier runner image, runs `factory gate run --pr <the triggering PR>`, exposes the exit code as `outputs.exit-code`, and uploads the ledger entry as the artifact `factory-ledger-<pr>-<run id>-<attempt>`.

The workflow to copy, its inputs, and how to reference the action from another repository are in [`action/README.md`](../action/README.md). The workflow uses `pull_request_target`, so the workflow file, the checkout and the action come from the base branch, and a pull request cannot edit the job that judges it. Do not add steps that check out or run the pull request's head, and do not use `isolation: local` with that trigger.

## Verifier images

Execution gates (`command`, `fail_to_pass`) run inside your runner image, which must already contain your toolchain, your dependencies, git, and Python 3.12 or later (the sandbox's process wrapper needs it). Starter Dockerfiles with digest-pinned base images:

- Node/TypeScript: [`action/runner/Dockerfile.node`](../action/runner/Dockerfile.node)
- Python: [`action/runner/Dockerfile.python`](../action/runner/Dockerfile.python)
- Go: [`action/runner/Dockerfile.go`](../action/runner/Dockerfile.go)
- This repository's own CI image (Bun 1.4.5 and Node 24): [`action/runner/Dockerfile`](../action/runner/Dockerfile)

## In the web app

`factory up` shows verify-only runs with a `verify-only` badge. The Gates tab has the evidence card and one card per gate with its findings, cached and flaky flags, and evidence links. A satisfied run waits in `awaiting_approval`: the approval is a person merging the pull request on GitHub.

These screenshots are of the web app's demo fixtures (run `r_v913`), not a live repository:

![Gates tab of a verify-only run, light theme](ui/screens/verify-only-gates-light.png)

![Gates tab of a verify-only run, dark theme](ui/screens/verify-only-gates-dark.png)

![Artifact tab of a verify-only run](ui/screens/verify-only-artifact-light.png)

![Decision tab of a verify-only run](ui/screens/verify-only-decision-dark.png)

![Timeline tab of a verify-only run](ui/screens/verify-only-timeline-light.png)

## Related

- [Security Model](security-model.md): why the verifier is a separate offline sandbox.
- [Approvals](approvals.md): how agent runs (not verify-only runs) bind human approval to an exact artifact.
- [Moving from Symphony or custom loops](from-symphony.md): the quickest path to gates on an existing repository.
