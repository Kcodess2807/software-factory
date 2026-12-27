# Contributor roadmap

Our first priority is making it easy to verify a change locally and understand the result. You can help with that using only fixtures. No model account, GitHub App, or cloud sandbox is required.

[Good first issues](https://github.com/agentrail-co/software-factory/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22) · [All help wanted](https://github.com/agentrail-co/software-factory/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22help%20wanted%22) · [Open pull requests](https://github.com/agentrail-co/software-factory/pulls)

## Start with one change

Check the issue for current status, linked PRs and test commands. If someone is already working on it, offer to reproduce the problem or review the fix. Otherwise, comment with your approach so others know what you are picking up.

| If you like… | Start here | What improves |
| --- | --- | --- |
| TypeScript and CLI output | [Show validation hints](https://github.com/agentrail-co/software-factory/issues/81) | A mistyped stage name comes with a suggested fix in the terminal. |
| CLI ergonomics | [Shell completions](https://github.com/agentrail-co/software-factory/issues/102) | `factory completion <bash\|zsh\|fish>` completes commands and flags. |
| Project setup | [Rust (Cargo) stack detection](https://github.com/agentrail-co/software-factory/issues/99) | `factory init` writes working gates for a Cargo project. |
| Verifier images | [Starter Dockerfiles for Rust, Java, and Ruby](https://github.com/agentrail-co/software-factory/issues/95) | More stacks get a digest-pinned offline verifier image to start from. |
| Gate examples | [Semgrep, Trivy, and license-check gates](https://github.com/agentrail-co/software-factory/issues/96) | Teams can copy a ready gate definition for common scanners. |
| CI integrations | [GitLab CI template for verify-only mode](https://github.com/agentrail-co/software-factory/issues/104) | GitLab users can run `factory gate run` on merge requests. |
| Migration tooling | [`factory import-symphony`](https://github.com/agentrail-co/software-factory/issues/93) | A Symphony `WORKFLOW.md` converts into `.factory/` config. This one takes a little more experience. |

## What to explore next

These are proposals for discussion. Open a [feature request](https://github.com/agentrail-co/software-factory/issues/new?template=feature_request.yml) with a concrete example before starting a larger change.

- **Make the first run easier.** Try the [demo](../README.md#quickstart-3-steps) on a clean machine. Report the first confusing step with your OS, architecture, version, command and redacted output. A useful follow-up is a small regression test for that step.
- **Make gate failures easier to reproduce.** Pick one [built-in gate](../packages/gates/README.md) and compare a failing fixture with its evidence card. Can a reviewer identify what failed and rerun it locally? Propose one missing detail with sample output.
- **Test more agent and sandbox combinations.** Start with a sanitized event fixture for an [existing driver](../packages/harness/README.md) or a failing case in the [sandbox conformance suite](../packages/sandbox/README.md). Agree on the expected behavior before adding a provider or changing a shared interface.

## Getting a PR reviewed

Follow the [contributor guide](../CONTRIBUTING.md) and [workspace rules](../AGENTS.md). Keep one change per PR, run the issue’s focused checks and `bun run check`, and sign off each commit with `git commit -s`. Target `main`, link the issue, and include the commands and results in the [PR template](../.github/PULL_REQUEST_TEMPLATE.md).

Report vulnerabilities [privately](../SECURITY.md). Keep tokens, personal data and private repository URLs out of issues, fixtures and logs.
