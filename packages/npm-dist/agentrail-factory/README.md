# agentrail-factory: Software Factory CLI

Verify AI-generated pull requests offline. Whether Claude Code, Codex, Copilot, Cursor,
Gemini CLI, OpenCode, Pi or an ACP agent wrote the change, `factory` re-checks it in a fresh
network-isolated container against the gate policy from the trusted base commit. It can also
run the agents for you, in sandboxes that hold no upstream model keys, forge write tokens or
SSH keys, and wait for a person to approve the exact commit before anything merges.

[Live demo in your browser](https://factory.agentrail.co/runs/r_v913?data=fixtures&tab=gates) ·
[GitHub](https://github.com/agentrail-co/software-factory) ·
[Documentation](https://github.com/agentrail-co/software-factory/blob/main/docs/README.md)

## Try it without installing

Requires Node.js 18 or newer.

```sh
npx agentrail-factory@0.2.1 up --demo
```

Open http://127.0.0.1:7347 to browse sample runs, their gate evidence and approvals. Nothing
is written to disk. Press `Ctrl+C` to stop. Pass `--port <n>` if 7347 is busy.

## Install

```sh
npm i -g agentrail-factory
factory --help
```

## Verify a change in your repository

```sh
cd /path/to/your-repo
factory doctor --verify-only            # checks this machine and repository
factory init --verify-only              # writes .factory/ with a verify workflow and gates
factory baseline                        # runs the command gates once on your current commit
git add .factory && git commit -m "Configure Factory verification"

git switch -c my-change                 # commit a change, then:
factory gate run --base main --head HEAD
```

`factory gate run` reads `.factory/` at the base commit, so commit it on the base branch
first. By default the gates run in a Docker container with no network; `--isolation local`
runs them directly on your machine, for trusted code only. To verify a GitHub pull request,
use `factory gate run --pr <number>`, or the
[GitHub Action](https://github.com/agentrail-co/software-factory/blob/main/action/README.md).

Next steps:

- [Verify-only mode](https://github.com/agentrail-co/software-factory/blob/main/docs/verify-only.md): exit codes, verifier images and pull-request checks.
- [Solo Quickstart](https://github.com/agentrail-co/software-factory/blob/main/docs/quickstart.md): run agents from issues to approved pull requests with `factory up --agents`.
- [Security model](https://github.com/agentrail-co/software-factory/blob/main/docs/security-model.md): what the sandboxes can and cannot reach.

## How this package installs

This package installs only the `factory` command. It uses optional dependencies to install
the matching native binary for x64 and arm64 on macOS, Linux (glibc or musl) and Windows.
Installation works with npm lifecycle scripts disabled.

If npm skipped the platform package, reinstall with
`npm install -g agentrail-factory --include=optional`. The launcher reports the package name
it needs. For a standalone install without npm, use the installer:

```sh
curl -fsSL https://get.agentrail.co | sh                 # macOS and Linux
irm https://get.agentrail.co/install.ps1 | iex           # Windows PowerShell
```

Maintainers: release packaging and publishing are described in
[docs/release.md](https://github.com/agentrail-co/software-factory/blob/main/docs/release.md).

## License

Apache License 2.0. See [NOTICE](https://github.com/agentrail-co/software-factory/blob/main/NOTICE)
for the parts licensed differently.
