# Factory gates: a GitHub Action that verifies AI-generated pull requests offline

This action runs Software Factory's verification gates on a pull request, whoever opened it: Claude Code, Codex, Copilot, Cursor, or a person. It reads your gate definitions from `.factory/` at the pull request's **base** commit, runs them in a Docker container with no network and no credentials, and publishes the result as a check run named **Factory gates**. The run's ledger entry is uploaded as a workflow artifact so you can import it later with `factory ledger import`.

Under the hood it runs `factory gate run --pr <the triggering PR>`. The full verify-only guide, including local runs without GitHub, is [docs/verify-only.md](../docs/verify-only.md).

## Before you start

Your repository needs a `.factory/` directory on its default branch with:

- an intake source of `type: github.pull_request` that says which pull requests to verify (by label or author);
- a verify workflow with one `gate` stage, such as [`examples/workflows/verify.pull-request.yaml`](../examples/workflows/verify.pull-request.yaml);
- a runner whose `environment.image` contains your toolchain, your dependencies, git, and Python 3.12 or later.

`factory init --verify-only` writes all three. See [docs/verify-only.md](../docs/verify-only.md#set-up-a-repository).

## Add the workflow

Save this as `.github/workflows/factory-gates.yml` in your repository. Point `runner-dockerfile` at the Dockerfile for your runner image (or remove it if the image already exists on the runner). The action is pinned to the `v0.5.0` release; to pin an immutable commit instead, use `agentrail-co/software-factory/action@<commit-sha> # v0.5.0`, taking the full commit SHA of the `v0.5.0` release from [GitHub Releases](https://github.com/agentrail-co/software-factory/releases/tag/v0.5.0).

```yaml
name: Factory gates

on:
  pull_request_target:
    types: [opened, synchronize, reopened, labeled, ready_for_review]

permissions:
  contents: read
  pull-requests: read
  checks: write
  statuses: read

concurrency:
  group: factory-gates-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  gates:
    name: Factory gates
    runs-on: ubuntu-latest
    timeout-minutes: 60
    steps:
      - name: Check out the base revision
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - name: Run the factory's gates
        uses: agentrail-co/software-factory/action@v0.5.0
        with:
          # Built from the base checkout. The tag must match your runner's environment.image.
          runner-dockerfile: .factory/runner.Dockerfile
          runner-image: my-app-factory-runner:latest
```

[`examples/factory-gates.yml`](examples/factory-gates.yml) is the same workflow as a file you can copy. It still names `runner-dockerfile: action/runner/Dockerfile`, Software Factory's own runner image, so replace that path with your runner's Dockerfile. This repository's own CI (`.github/workflows/`) does not run this workflow.

**Why `pull_request_target`:** the workflow file, the checkout and the action all come from the base branch, so a pull request cannot edit the job that judges it. The pull request's code never runs on the Actions runner. The verifier fetches the head commit into a Docker container with no network and no credentials. Do not add steps that check out or run the pull request's head, and do not use `isolation: local` with this trigger (the action refuses that combination and exits 2).

### Starter runner images

Digest-pinned Dockerfiles to start your runner image from:

- Node/TypeScript: [`runner/Dockerfile.node`](runner/Dockerfile.node)
- Python: [`runner/Dockerfile.python`](runner/Dockerfile.python)
- Go: [`runner/Dockerfile.go`](runner/Dockerfile.go)
- Rust: [`runner/Dockerfile.rust`](runner/Dockerfile.rust)
- Java: [`runner/Dockerfile.java`](runner/Dockerfile.java)
- Ruby: [`runner/Dockerfile.ruby`](runner/Dockerfile.ruby)
- This repository's own image (Bun 1.4.5 and Node 24): [`runner/Dockerfile`](runner/Dockerfile)

## Inputs

| Input | Default | What it does |
| --- | --- | --- |
| `pr` | The triggering pull request | The pull request number to verify |
| `token` | `github.token` | Reads the pull request and its contents, and writes check runs (`checks: write`) |
| `isolation` | `docker` | `docker`, or `local` for trusted code on a throwaway runner only |
| `runner-dockerfile` | empty | A Dockerfile, relative to the workspace, to build the runner image from before verifying. Dependencies are downloaded here, outside the sandbox |
| `runner-image` | `agentrail-factory-ci:bun1.4.5-node24` | The tag to build `runner-dockerfile` as; must match the runner's `environment.image` |
| `ledger-artifact` | `factory-ledger` | Prefix of the uploaded artifact, named `<prefix>-<pr>-<run id>-<attempt>` |

## Output and exit codes

`exit-code` is also the step's exit code:

| Code | Meaning |
| --- | --- |
| 0 | Every mandatory gate passed, or the pull request was skipped (no matching intake source, admission rejected, draft, closed, head moved) |
| 1 | A mandatory gate failed |
| 2 | Usage: no pull request number, no credentials |
| 3 | A gate kept erroring, a mandatory gate is inconclusive, or verification itself failed |

Each job starts with an empty in-memory event store, so re-running a job verifies the head again.

The pipeline, the configuration a repository adds, and the security rules are in [`packages/verify/README.md`](../packages/verify/README.md).

## Factory config check

A second action, in [`config/`](config/action.yml), reviews pull requests that change `.factory/`. It checks out the base revision, installs that trusted CLI, fetches the proposed commit as git objects, validates the proposed configuration, compares it with the base, and posts the diff and validation annotations as a **Factory config** check on the proposed commit. The report is also in the job summary.

Save this as `.github/workflows/factory-config.yml`, replacing `<full commit SHA>`:

```yaml
name: Review factory configuration
on:
  pull_request_target:
    types: [opened, synchronize, reopened, edited]
    paths: [".factory/**"]

permissions:
  contents: read
  checks: write

jobs:
  config:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - name: Check out the trusted base revision
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ref: ${{ github.event.pull_request.base.sha }}
          # No persisted credential: the config action hands its token
          # ephemerally to the single git fetch (private repos included).
          persist-credentials: false

      - uses: agentrail-co/software-factory/action/config@<full commit SHA>
```

Keep the base checkout for the whole job. To reproduce the check offline with both commits available locally, run `factory plan --base <base-sha> --head <head-sha>`.

## Lint

```sh
actionlint action/examples/factory-gates.yml action/examples/factory-config.yml
```

actionlint also checks the `with:` inputs against `action.yml` for local actions.

## Publishing to GitHub Marketplace

`action.yml` carries Marketplace `branding` (`icon: shield`, `color: blue`), but GitHub Marketplace lists only an action whose `action.yml` is at the root of a public repository; metadata files in subdirectories, like this one, can be used with `uses: owner/repo/action@<sha>` but are not listed. Publishing also requires a unique action `name`, two-factor authentication on the publishing account, and acceptance of the GitHub Marketplace Developer Agreement ([GitHub docs](https://docs.github.com/en/actions/sharing-automations/creating-actions/publishing-actions-in-github-marketplace)).

This action is not self-contained: it installs and runs the CLI from the workspace one directory above it (`working-directory: ${{ github.action_path }}/..` and `bun "$GITHUB_ACTION_PATH/../packages/cli/src/bin.ts"`). To list it, mirror it into a separate public repository:

1. Copy this repository's tree at a release tag into the mirror repository's root. The action runs `bun install --frozen-lockfile` against the root `package.json` and `bun.lock`, so the workspace must match the lockfile.
2. Put this `action.yml` at the mirror's root and change the two `..` paths to the root (`${{ github.action_path }}` and `$GITHUB_ACTION_PATH/packages/cli/src/bin.ts`).
3. Run the copied workflow against a test repository from the mirror, then create a release and tick **Publish this Action to the GitHub Marketplace**.

Rebuild the mirror from a tagged commit of this repository for each release, so the action and the CLI it runs come from the same commit.
