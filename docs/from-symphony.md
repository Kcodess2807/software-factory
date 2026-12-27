# Moving from Symphony, Attractor, or Custom Agent Loops

Start with the [README](../README.md) and [Solo Quickstart](quickstart.md). Install the CLI with `curl -fsSL https://get.agentrail.co | sh` (macOS and Linux), `irm https://get.agentrail.co/install.ps1 | iex` (Windows), or try the demo with `factory up --demo` (or `npx agentrail-factory@0.2.1 up --demo` via npm).

If you have experimented with **OpenAI Symphony**, **StrongDM Attractor**, **Mastra's factory template**, **Vercel Eve**, or custom Claude Code / Codex scripts, you already know the outer loop: turn issues into isolated agent runs and pull requests.

When you move from a single-developer experiment to a team, four problems show up immediately:
- **Security:** agents shouldn't hold your GitHub token, `~/.ssh`, or raw LLM API keys.
- **Verification:** "tests passed inside the agent's own container" is not independent proof.
- **Team governance & context:** teams need a shared approval inbox, versioned team policies, CODEOWNERS & separation-of-duties approvals, and versioned context records scoped to team, repo, or paths.
- **Cost & auditability:** autonomous retries need per-run and daily budget controls plus an append-only event log.

See [`CHANGELOG.md`](../CHANGELOG.md) for what is verified live today vs. code-complete on fixtures.

---

## Import a `WORKFLOW.md`

From the repository you want to set up:

```sh
factory import-symphony path/to/WORKFLOW.md --dry-run   # show the files and warnings
factory import-symphony path/to/WORKFLOW.md             # write .factory/ and validate it
```

The command carries over the prompt, the intake label, the concurrency and turn limits, and the Codex model. It prints a warning for every other setting, so you can decide what to do with it. Issues come from GitHub after the import; Linear needs [team mode](team-quickstart.md). The [CLI reference](../packages/cli/README.md#factory-import-symphony) lists the mapping.

## Concept mapping (`WORKFLOW.md` → `.factory/`)

| Symphony / DIY Loop Concept | Software Factory Equivalent | Where it lives |
| --- | --- | --- |
| `WORKFLOW.md` prompt + rules | Declarative YAML `WorkflowTemplate` + Markdown agent files (`triage.md`, `plan.md`, `implement.md`) | `.factory/workflows/*.yaml`, `.factory/agents/*.md` |
| Linear / GitHub polling daemon | Declarative `intake.sources` (GitHub in solo mode; plus Slack, Linear, Sentry, PagerDuty in team mode) with admission rules & event audit trail | `.factory/factory.yaml` |
| Per-issue git worktree | Isolated Docker or SSH sandbox with deny-by-default egress + out-of-sandbox git, model, and MCP proxies | `spec.pools` in `.factory/factory.yaml` + `.factory/runners/*.yaml` |
| Manual test command inside agent | Fresh **offline (`--network=none`) verifier container** running `tests`, `lint`, `typecheck`, `fail_to_pass`, `secret_scan`, `diff_limits`, `protected_paths` | `.factory/gates/*.yaml` |
| PR review on GitHub | **Exact-commit-SHA human approval** across Web Inbox, Slack cards, or GitHub Reviews — with separation of duties (`exclude: [agent, last_pusher]`) | `approvals:` in workflow + Team Policy |
| Ad-hoc repo notes / tribal knowledge | **Team Context** records on the team coordinator (replicated read-only), scoped to team, repository, or paths and packed into agent prompts | Web UI → **Context** (team mode; `packages/context`) |
| Hand-edited config files | **Config Studio**: browser YAML editor for `.factory/` with schema validation, a form for model routers, a filter simulator, and atomic apply | Web UI → **Config Studio** |

---

## Example workflows included in this repo

All examples under [`examples/workflows/`](../examples/workflows/) are validated in CI (`factory validate examples`):

| Workflow | Use case | Key primitives demonstrated |
| --- | --- | --- |
| [`dev.issue-to-pr.yaml`](../examples/workflows/dev.issue-to-pr.yaml) | Issue → triage → risk-gated plan review → sandboxed implementation → offline gates → exact-SHA approval → merge | `agent`, `gate`, `approval`, `effect`, `verify_live`, CEL risk rules |
| [`dev.split-feature.yaml`](../examples/workflows/dev.split-feature.yaml) | Large feature split across parallel agent partitions, then integrated and verified as one change | `fanout` with `partitions` + `integrate` |
| [`perf.optimize.yaml`](../examples/workflows/perf.optimize.yaml) | Iterative performance / algorithm optimization across multiple generations with deterministic benchmark selection | `loop` + `fanout` + Pareto selection + measurement runner |
| [`sre.investigate.yaml`](../examples/workflows/sre.investigate.yaml) | Read-only incident investigation from alerts, producing cited hypotheses and spawning follow-up fixes | Non-code domain, read-only `sre` profile, `spawn` |
| [`devops.plan-apply.yaml`](../examples/workflows/devops.plan-apply.yaml) | Infrastructure plan → OPA/Checkov policy gates → multi-team quorum approval → guarded apply | Policy gates, quorum approval, `wait` stage |
| [`meta.improve.yaml`](../examples/workflows/meta.improve.yaml) | Self-improvement loop driven by the run ledger (`builtin.ledger_mine`) | Ledger-driven `meta` workflow |
| [`verify.pull-request.yaml`](../examples/workflows/verify.pull-request.yaml) | Verify-only: run offline gates and check runs on PRs opened by *any* agent (Claude Code, Codex, Copilot, Cursor) or human | Single `gate` stage + [GitHub Action](../action/README.md) |

---

## Quickest way to try gates on an existing repo

1. **Run gates locally (no sandbox — trusted code only, no GitHub App needed):**
   ```sh
   # From your software-factory checkout:
   alias factory="bun $PWD/packages/cli/src/bin.ts"

   cd /path/to/your-repo
   factory init --verify-only
   factory baseline --isolation local
   factory gate run --base main --head HEAD --isolation local
   ```
2. **Run gates inside an offline (`--network=none`) Docker verifier:**
   Start from one of the verifier (gates-only) Dockerfiles and layer your project's dependencies before building:
   - Node/TypeScript: [`action/runner/Dockerfile.node`](../action/runner/Dockerfile.node)
   - Python: [`action/runner/Dockerfile.python`](../action/runner/Dockerfile.python)
   - Go: [`action/runner/Dockerfile.go`](../action/runner/Dockerfile.go)
   - Rust: [`action/runner/Dockerfile.rust`](../action/runner/Dockerfile.rust)
   - Java: [`action/runner/Dockerfile.java`](../action/runner/Dockerfile.java)
   - Ruby: [`action/runner/Dockerfile.ruby`](../action/runner/Dockerfile.ruby)
   - Live agent runs (needs `claude` CLI too): [`action/runner/Dockerfile.agent`](../action/runner/Dockerfile.agent)
3. **Move to team mode** when ready: follow [Team Quickstart](team-quickstart.md) for peer workers over Tailscale/Headscale, Slack/Linear/Sentry/PagerDuty intake, team directory, and policies.
