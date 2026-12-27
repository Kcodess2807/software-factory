# Quickstart: from `factory init` to a merged pull request

This guide takes you from nothing to a pull request that an agent wrote and the factory merged. Plan on about 30 minutes. Most of that time goes on building your runner image and waiting for the agent.

Times marked *(est.)* are estimates. The others were measured on an M-series Mac.

## What you'll have at the end

You label a GitHub issue `factory`. An agent triages it. For a medium- or high-risk issue it also writes a plan, and you approve the plan in the web app. Then the agent changes the code in a sandbox that can reach only the model and your repository. Verification gates run your tests, type check and lint on that change in a second, offline sandbox. You approve the exact change in the web app, and the factory opens the pull request and merges it.

How it works inside is in the [architecture plan](architecture-plan.md). You don't need it to follow this guide.

## 1. Before you start

- [ ] **macOS or Linux,** on x64 or arm64.
- [ ] **Docker,** running (`docker info` succeeds). The agent and the gates run in containers.
- [ ] **git.**
- [ ] **A GitHub account that can create a GitHub App** where your repository lives: your personal account, or an organization you own (or are an App manager of).
- [ ] **A small repository** in Node, Python or Go, with an issue that is easy to fix. Choose something like a typo, a missing check or a small bug.
- [ ] **An Anthropic API key.** You pass it to `factory up` in its environment. The factory keeps it in memory and never writes it to a file or gives it to a sandbox.
- [ ] **A spending cap you're comfortable with.** `factory init` writes a per-run cap into `.factory/workflows/dev.issue-to-pr.yaml`, and a daily cap into `.factory/factory.yaml` (enforced at run admission). Lower the per-run cap before your first run if you like:
  ```yaml
  # .factory/workflows/dev.issue-to-pr.yaml
  defaults:
    limits: { max_cost_usd: 15, max_minutes: 60, max_gate_retries: 2 }  # per run
  # .factory/factory.yaml
  budgets:
    daily: { max_cost_usd: 50 }                                         # per day, all runs
  ```
  A small fix usually costs well under the per-run cap *(est.)*. When a run reaches its cap (or admission exceeds the daily cap), it stops and is marked blocked (`budget_exceeded`). The model proxy enforces the dollar cap only for models it has a price for, so pass a price table with `--prices <file>` (step 7); without one, a run keeps only its 50-million-token cap, and `factory up` warns you at startup.

## 2. Install (about 2 minutes, est.)

1. Download the archive for your machine and `SHA256SUMS` from [GitHub Releases](https://github.com/agentrail-co/software-factory/releases). Archives are named `factory-<version>-<os>-<arch>.tar.gz`, where `os` is `darwin` or `linux` and `arch` is `arm64` or `x64`.
2. Check the download and extract it only after the checksum passes. This example uses Apple Silicon. Substitute your archive name throughout and use `sha256sum -c -` on Linux.
   ```sh
   grep '  factory-0.5.0-darwin-arm64.tar.gz$' SHA256SUMS | shasum -a 256 -c - && tar -xzf factory-0.5.0-darwin-arm64.tar.gz
   ```
   Success: `factory-0.5.0-darwin-arm64.tar.gz: OK`.
3. **macOS only:** the binaries are signed ad hoc but not notarized, so Gatekeeper blocks a downloaded copy. Clear the quarantine flag:
   ```sh
   xattr -d com.apple.quarantine factory-0.5.0-darwin-arm64/bin/*
   ```
4. Put `bin/` on your PATH, then check it works:
   ```sh
   export FACTORY_HOME="$PWD/factory-0.5.0-darwin-arm64"
   export PATH="$FACTORY_HOME/bin:$PATH"
   factory --version
   ```
   Success: it prints `0.5.0`. Add both `export` lines to your shell profile to keep them. A symlink to `bin/factory` from a directory already on PATH also works.

The archive also holds `bin/factory-net` (the git proxy), `share/factory/web/` (the web app) and `share/factory/gateway/` (the egress gateway's Docker build context). `factory` finds them by following its own path, so keep them together.

### From source

Alternatively, run `factory` from a checkout of this repository.

<details>
<summary>Build from source</summary>

You need [Bun](https://bun.sh) 1.4.5 or later, and Go 1.24 or later. Go downloads the exact toolchain factory-net needs on its own.

```sh
git clone https://github.com/agentrail-co/software-factory.git
cd software-factory
bun install --frozen-lockfile
bun run web:build
(cd go/factory-net && go build -o bin/factory-net ./cmd/factory-net)
export FACTORY_CHECKOUT_DIR="$PWD"
alias factory="bun $PWD/packages/cli/src/bin.ts"
```

`factory` then finds the web app in `apps/web/dist` and factory-net in `go/factory-net/bin/`. In step 4, build the gateway from the checkout instead:

```sh
docker build -f "$FACTORY_CHECKOUT_DIR/go/factory-net/Dockerfile.gateway" -t agentrail-egress-gateway:local "$FACTORY_CHECKOUT_DIR/go/factory-net"
```

A checkout prints the version it was built from (`0.5.0` for this release).

</details>

## 3. Set up your repository (about 1 minute)

Run these in a clone of your repository, on its default branch.

1. See what `factory init` would write. It reads your project and writes nothing:
   ```sh
   factory init --dry-run
   ```
   Success: it names your toolchain and the commands it found, then lists the files it would create:
   ```
   detected: node (npm)
     package-lock.json (npm)
     package.json scripts.test
     ...
   commands: test: npm run test; lint: npm run lint; typecheck: npm run typecheck
   ```
   If a command is missing (for example, there's no lint script), `init` leaves that gate out and tells you so.
2. Write the files:
   ```sh
   factory init
   ```
   Success: the list of created files, then `factory validate: ok. 0 errors, 0 warnings in 14 files.`, then a short "Next:" list. This guide covers that list.

   | File | What it is |
   |---|---|
   | `.factory/factory.yaml` | Which events start work (an issue labelled `factory`), who may start it, where sandboxes run (Docker on this machine), and the daily budget. |
   | `.factory/workflows/dev.issue-to-pr.yaml` | The issue-to-PR workflow, as a small overlay on the built-in one. It sets the per-run limits, lists the gates your change must pass, and turns on solo mode, so you can approve your own issue's change. |
   | `.factory/workflows/verify.pull-request.yaml` | Verify-only mode: the same gates on pull requests that other agents or people open. |
   | `.factory/agents/` | `triage.md`, `plan.md` and `implement.md`: what each agent is told. Edit them like any Markdown file. |
   | `.factory/gates/` | One file per gate: `protected_paths`, `diff_limits`, `secret_scan`, and `tests`, `typecheck` and `lint` when those commands exist, plus `fail_to_pass` when the test runner can name the tests a change adds (Vitest, Jest, `bun test` or pytest). |
   | `.factory/policy/protected-paths.txt` | Extra paths no agent may change. `.factory/**` and `.github/workflows/**` are always protected. |
   | `.factory/runners/default.yaml` | The sandbox image and the commands the gates run. You build that image in step 4. |
   | `.factory/.schemas/`, `.vscode/settings.json` | JSON Schemas so your editor completes and checks the files above. |

3. Check the result at any time:
   ```sh
   factory validate
   ```
   Success: `factory validate: ok. 0 errors, 0 warnings in 14 files.` When something is wrong, it gives the file, line and what to change.

Measured: each of these commands takes under a second.

## 4. Build the images (once per machine; 5 to 10 minutes, est.)

The factory needs two images: the **egress gateway**, the same for everyone, and an **agent runner** built for your repository.

### The egress gateway

The agent's sandbox has no network of its own. The gateway is its only way out, and it reaches just the factory's model proxy and git proxy.

```sh
docker build -t agentrail-egress-gateway:local "$FACTORY_HOME/share/factory/gateway"
```

Success: `naming to docker.io/library/agentrail-egress-gateway:local`. Measured: 4 seconds once the base images were pulled. Allow a minute or two for the first pull *(est.)*.

### The agent runner

Both the agents and the gates run in this image. The sandbox has no network, so the image must already contain:

- your toolchain, and your dependencies, already installed;
- git;
- Python 3.12 or later (the sandbox's process wrapper and egress relay need it);
- the `claude` CLI, at a pinned version;
- a non-root user.

A minimal Dockerfile for a Node project with npm. Save it as `.factory/runner.Dockerfile`:

```dockerfile
FROM node:24-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4
# git for the checkout; Python 3.12+ for the sandbox (Debian trixie ships 3.13).
RUN apt-get update \
 && apt-get install -y --no-install-recommends git python3 ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# The agent CLI, at a pinned version.
RUN npm install -g @anthropic-ai/claude-code@2.1.332
# Your dependencies, installed here because the sandbox can't download them.
WORKDIR /opt/deps
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts && mkdir -p node_modules
# The node image's non-root user.
USER node
```

`factory init` already named the image in `.factory/runners/default.yaml` (`environment.image`, for example `my-app-factory-runner:latest`). Build it with that tag, from your repository's root:

```sh
docker build -f .factory/runner.Dockerfile -t my-app-factory-runner:latest .
```

If you use a different tag, set `environment.image` to match. The dependencies live in `/opt/deps`, so add a `setup` step to the same runner file. It copies them into each checkout before the gates run:

```yaml
spec:
  environment: { image: "my-app-factory-runner:latest" }
  setup:
    - cp -R /opt/deps/node_modules ./node_modules
```

Then run `factory validate` again. Measured: this image took 17 seconds for a project with no dependencies, with the base image already pulled. Your dependencies set the real time.

Then check that the image can run your gates, and that they pass on your default branch before any change touches it:

```sh
factory baseline
```

Success: every command gate passes, for example `✓ tests  pass: Command exited with code 0`, and the last line says a failure on a change will be the change's own. `factory baseline` runs the command gates (tests, lint, type-check, build) once on your current commit, in the same sandbox and image the verifier uses. A gate that already fails here would fail on every change too, so fix it, or its command in the runner file, first. Exit code 3 means a gate couldn't run at all: usually Docker isn't running or the image is missing something. The commit is checked out fresh, so uncommitted changes aren't included. Gates that need a change (fail-to-pass, diff limits, protected paths) are listed, not run.

The base image is pinned by digest, so a rebuild uses the same Node image; update the digest deliberately when you upgrade. For Python or Go, start from an image with Python 3.12+ and your toolchain, and install your dependencies the same way. For a fuller example, see [`action/runner/Dockerfile.agent`](../action/runner/Dockerfile.agent) in this repository: it pins its base images by digest. When `package-lock.json` (or your lockfile) changes, rebuild the image.

If you only need gates (`factory baseline`, `factory gate run`) and not live agent runs, start from a gates-only verifier Dockerfile instead: [Node/TypeScript](../action/runner/Dockerfile.node), [Python](../action/runner/Dockerfile.python), [Go](../action/runner/Dockerfile.go), [Rust](../action/runner/Dockerfile.rust), [Java](../action/runner/Dockerfile.java) or [Ruby](../action/runner/Dockerfile.ruby). Coming from Symphony, Attractor or a custom agent loop? [Moving from Symphony](from-symphony.md) maps those concepts to `.factory/` and shows the quickest path to gates on an existing repository.

Commit `.factory/` and `.vscode/settings.json`, and push them to your default branch. `factory up` reads `.factory/` from your clone when it starts. After you edit it, restart `factory up`.

## 5. Try it offline first (about 1 minute)

`factory simulate` walks the workflow for a made-up issue. Nothing runs, and nothing is written or sent.

```sh
factory simulate --title "Fix the typo in the README"
```

Success: the stages in order, who must act, and the result.

```
Stages:
   1. triage#1         agent
   2. (plan)           skipped: when_false
   3. (plan_review)    skipped: when_false
   4. implement#1      agent
   5. open_pr#1        effect
   6. review#1         approval
   7. mark_ready#1     effect
   8. merge#1          effect
   9. verify_live#1    verify_live

People:
  approve at review

Result: succeeded (completed)
```

With no scenario, triage says low risk, every gate passes and you approve everything. To try other outcomes, write a small scenario file and pass it with `--scenario`:

| Save as | Contents | What you'll see |
|---|---|---|
| `medium-risk.yaml` | `triage: { risk: medium }` | `plan` and `plan_review` run: you approve a plan before any code is written. |
| `gate-fails.yaml` | `gates: [failed, satisfied]` | `implement#2`: the first gate pass fails, and the agent gets a second attempt with what failed. |
| `gates-keep-failing.yaml` | `gates: [failed, failed, failed]` | `Result: blocked (gate_failed)` after three attempts. |
| `question.yaml` | `agents: { implement: [{ question: "Which section?" }, submit] }` | `answer at implement`: the agent asks you a question and waits. |

```sh
factory simulate --title "Fix the typo in the README" --scenario medium-risk.yaml
factory simulate --title "Fix the typo in the README" --scenario gate-fails.yaml
```

`factory simulate --help` lists everything a scenario can contain. Measured: under a second per run.

## 6. Connect GitHub (3 to 5 minutes, est.)

The factory acts on GitHub as its own GitHub App, with its own bot identity. Create one:

```sh
factory github-app create --preset 1b
```

For a repository owned by an organization, add `--org`:

```sh
factory github-app create --preset 1b --org <org>
```

**Use `--preset 1b`.** The default, `1a`, is for verify-only mode. It can't push branches or open pull requests.

What happens:

1. Your browser opens a local page (`http://127.0.0.1:<port>/…`) that hands GitHub the App's settings. If no browser opens, the terminal prints the link.
2. GitHub shows **Create GitHub App**, with the name (`agentrail-factory-<8 hex>`) and permissions filled in. You can rename it. Press **Create GitHub App**.
3. GitHub sends you back to the local page. The terminal prints `Install <slug>: https://github.com/apps/<slug>/installations/new`.
4. Open that link and install the App on **only** your repository. The command waits until it sees the installation, then prints `Saved installation <id>.`

The App asks for write access to checks, pull requests, contents and issues (it comments on the issue to report the run's status), and read access to metadata and statuses. It's private, so only your account can install it, and it uses no webhook: the factory polls GitHub.

**Where it's stored.** The App's metadata goes in `~/.config/agentrail/github-apps/<slug>@github.com.json` (or under `$XDG_CONFIG_HOME`), and that file is readable only by you. On macOS, the private key, client secret and webhook secret go into the Keychain (service `agentrail-github-app:github.com/<slug>`). On Linux, they stay in that file. To check what's stored:

```sh
factory github-app list
```

**Branch protection.** Once you approve in the web app, the factory merges with the App's token, using squash merge. GitHub has to allow that:

- If your default branch requires an approving review, approve the pull request on GitHub as well, or let the App bypass that rule. If you pass `--owner` in the next step, the factory also counts your GitHub review as your approval.
- If it requires status checks, you can approve while they are still running. The coordinator retries the merge once a minute for up to 60 minutes. Each attempt targets exactly the head you approved.

The run stops at `merge` if a required check fails, the wait expires, or the head or base moves. A new head requires a new approval.

## 7. Start the factory (under a minute)

First save a price table as `.factory-local/prices.json`, so the model proxy can enforce each run's dollar cap. Prices are USD per million tokens. These are Anthropic's list prices as of November 2026; check them against Anthropic's pricing page. The `"*"` entry prices any model the table doesn't name, which covers stages that don't set a model:

```json
{
  "anthropic/claude-sonnet-5-5": { "inputPerMTok": 2, "outputPerMTok": 10 },
  "*": { "inputPerMTok": 4, "outputPerMTok": 20 }
}
```

Then, from your repository's clone, put your Anthropic API key in this terminal's environment and start the factory:

```sh
read -rs ANTHROPIC_API_KEY && export ANTHROPIC_API_KEY
factory up --agents --owner <your-login> --prices .factory-local/prices.json
```

The first line waits for you to paste the key and press Enter. It shows nothing as you paste, and the key never appears on a command line, so it stays out of your shell history. It lasts until you close this terminal. If your password manager has a run command that puts a secret in one process's environment, you can start `factory up` through that instead. Never type the key inline (`ANTHROPIC_API_KEY=sk-… factory up …`): that line lands in your shell history.

Replace `<your-login>` with your GitHub login. `--owner` makes your labels and reviews on GitHub, and your clicks in the web app, count as one person. Without `--prices`, runs keep only the token cap, and `factory up` says so at startup. Success looks like:

```
factory up: serving http://127.0.0.1:7347
  store:   /path/to/your-repo/.factory-local/factory.sqlite
  agents:  dev.issue-to-pr@2, verify.pull-request@1; model proxy http://127.0.0.1:<port> (anthropic)
  web app: /path/to/factory-0.5.0-darwin-arm64/share/factory/web
Press Ctrl+C to stop.
```

Open **http://127.0.0.1:7347**. The web app and the factory's API listen only on this machine. The factory keeps its state in `.factory-local/` in your clone. That directory ignores itself in git, so it's never committed.

Leave this terminal open. Warnings and problems appear here, prefixed `factory up:`. Ctrl+C stops the factory. When you start it again, it picks up where it stopped.

## 8. Run it (10 to 20 minutes, est., mostly waiting for the agent)

1. **Label an issue.** On GitHub, create a label named exactly `factory` (**Issues → Labels → New label**). Then add it to your small issue. You must have write access to the repository.
2. **Triage** *(1 to 3 minutes, est.)*. Within about 30 seconds the factory sees the label, and a run appears under **Runs** in the web app. The triage agent reads the issue and sets its risk: low, medium or high. The label `factory:high-risk` always makes it high.
3. **Approve the plan** (medium and high risk only). The plan agent writes a short plan. It appears in **Needs you**, the web app's inbox. Choose **Review plan**, read it, then **Approve** or **Request changes**. Your approval binds to that exact plan: if a revision comes in, you approve the new version. A low-risk issue skips this step.
4. **Implement and gates** *(5 to 15 minutes, est.)*. The implement agent changes the code in its sandbox and commits on a `factory/<run>/…` branch. Then the gates check out that exact commit in a separate offline sandbox and run `protected_paths`, `diff_limits`, `secret_scan`, `tests`, `typecheck` and `lint`. Follow along in the run's **Timeline** and **Gates** tabs. If a gate fails, the agent gets what failed and tries again, at most twice. Then the factory opens a **draft** pull request, with the gates' evidence card as its **Factory gates** check run.
5. **Approve the change.** The run appears in **Needs you**. Open it, and the **Decision** tab shows:
   - the change's hash, against your default branch;
   - the gate results for that hash, above the agent's own summary (which is marked unverified);
   - the diff.

   The reviewers are the people your `CODEOWNERS` file names for the changed files. Without a `CODEOWNERS` file, the reviewer is you. For a low-risk change, you can approve straight from the inbox. For medium and high risk, open the diff first; for high risk you also type a reason. **Approve binds to that hash.** If the agent pushes anything after you looked, your approval no longer applies, and you are asked again.
6. **Merge** *(about a minute, est.)*. The factory marks the pull request ready, merges it, then watches your CI on the default branch for a while (`verify_live`). The run ends as **succeeded**.

**If the agent asks a question,** the run waits and the question appears in **Needs you**. Choose **Answer the agent**, type your answer, and send it. The run resumes. Triage may also ask a question when the issue is unclear.

## 9. If something goes wrong

Most messages appear in the `factory up` terminal or in the run's **Timeline** tab.

| What you see | Why | What to do |
|---|---|---|
| `factory up: Docker isn't running, or this user can't reach it` at startup, or a stage fails with it | The Docker daemon isn't answering. | Start Docker. A run whose gates couldn't run is **blocked (gate_error)**: open it and choose **Try again**. An agent stage that couldn't start is retried once, then the run **fails**, and a failed run can't be resumed: open a new issue for the work. |
| `factory up: the Docker egress gateway image agentrail-egress-gateway:local isn't built on this machine. Run: docker build …` at startup, or a stage fails with it | The gateway image is missing. | Run the `docker build` command the message gives (step 4). Then open the run and choose **Try again**. |
| `factory up: factory-net was not found. Build it …, put it on PATH, or set FACTORY_NET_BIN.` | `factory` can't find the git proxy next to itself. | Keep `bin/factory-net` beside `bin/factory`, or set `FACTORY_NET_BIN=/path/to/factory-net`. From source, build it (see [From source](#from-source)). |
| `factory up: no model API key in the environment (ANTHROPIC_API_KEY or OPENAI_API_KEY): agent stages will fail at their first model call`, and the `agents:` line ends `(no keys)` | The key wasn't in `factory up`'s environment. | Stop the factory, set the key with `read -rs ANTHROPIC_API_KEY && export ANTHROPIC_API_KEY` in the same terminal (step 7), and start it again. |
| `factory up: No GitHub App is stored on this machine` | You haven't created the App on this machine. | Run `factory github-app create --preset 1b` (step 6). |
| `factory up: The GitHub App <slug> isn't installed yet` | The App exists but isn't installed. | Open the link the message gives and install the App on your repository. |
| `factory up: Could not list issues for <owner>/<repo>` (repeated) | The App can't read the repository: it's installed elsewhere, or `filter.repos` in `factory.yaml` names the wrong repository. | Install the App on that repository, or fix `filter.repos`. |
| You labelled an issue, and no run appears after a minute | The issue wasn't admitted. The label must be exactly `factory`, and the issue must be open. Whoever adds the label needs write access or more. A label added by a bot is ignored. | Check those, then remove the label and add it again. When the requester lacks write access, the factory comments on the issue to say so. |
| `--agents needs a .factory/ directory at or above …` | `factory up` ran outside your clone. | `cd` into the clone that holds `.factory/`. |
| The run is **blocked (gate_failed)** | A gate kept failing after the agent's two retries. | Open the **Gates** tab: it shows the failing command and its output. **Try again** isn't offered here; the factory refuses it, because the same change would fail the same way. Instead: **Guide the agent**, which sends your message to the agent as one more attempt. Or fix what the gate needs outside the change (often the runner image: a missing dependency or tool), then use **Re-run** on the gate in the **Gates** tab, which checks the same change again. Or **Waive** a failed gate: only a `soft_mandatory` one, with a written reason, and only by the factory's owner (`--owner`) on an issue someone else labelled. Or **Cancel the run**. |
| The run is waiting with **fail_to_pass: inconclusive** | The change has no new or changed test that fails before it and passes after it, as a docs-only change never does. `fail_to_pass` is `soft_mandatory`, so a person has to settle it. | Only the factory's owner (`--owner`) can settle it, on an issue someone else labelled, through the API's `resolve_gate` action. The web app has no button for that yet, and its **Re-run gate** gives the same result. If you labelled the issue yourself, cancel the run: its branch stays, so you can open a pull request from it yourself. Give the agent work that comes with a regression test. |
| The run is **blocked (budget_exceeded)** | An agent stage stopped at the run's `max_minutes` (agent time) or `max_cost_usd`. | Over time: choose **Try again**, which gives the agents a fresh time allowance. Over cost: the run can't go on, and **Try again** is refused, because money spent stays spent. A run keeps the limits it started with, so raising `max_cost_usd` in `.factory/workflows/dev.issue-to-pr.yaml` and restarting `factory up` doesn't change a run in progress. Cancel it, then open a new issue for the work: that run starts with the new limit. Labelling the same issue again doesn't start a second run. |
| `port 7347 on 127.0.0.1 is already in use` | Another program, or another `factory up`, is using the port. | Stop it, or pass `--port <n>` (`--port 0` picks a free one). |
| `the event store … is in use by another process` | Another `factory up` is running from the same clone. | Stop the other one. |

**Try again** applies to a **blocked** run, once what blocked it is fixed (except after a gate failure, above). A run that **failed** has ended and can't be resumed; start the work again with a new issue.

**A run keeps the configuration it started with.** Its workflow, gates and limits are pinned when it starts. After you change `.factory/` and restart `factory up`, the change applies to new runs only.

For any problem in `.factory/`, run `factory validate`: it names the file and line and says what to change.

## 10. Next

- **Verify-only mode.** Check pull requests that other agents (Claude, Copilot, Codex) or people open, without the factory writing code. Run `factory init --verify-only` in a repository, then either `factory up --verify`, or run the gates in GitHub Actions with the action in [`action/`](../action/README.md):
  ```sh
  factory init --verify-only
  factory up --verify
  ```
- **Review changes to `.factory/`.** `factory plan` shows what a change to `.factory/` changes in the effective configuration, compared with your default branch:
  ```sh
  factory plan
  ```
- **See where every value comes from.** `factory explain` prints the effective workflow, with the file and line that set each value:
  ```sh
  factory explain dev.issue-to-pr
  ```
- **Change the gates and approvals.** Edit `.factory/workflows/dev.issue-to-pr.yaml`. The `gates:` list under `implement` sets which gates run. The `approvals:` block is solo mode: on a team, delete it, and approvals then exclude the requester, and high risk needs two people. Run `factory validate` and `factory plan` after each edit.
- **Change what the agents do.** Edit `.factory/agents/*.md`.
- **The design.** See the [architecture plan](architecture-plan.md).

Setting up a team? Follow the [team quickstart](team-quickstart.md).
