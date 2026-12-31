# ADR-0033 — OS-isolated local subscription terminals

- **Status** — Accepted with conditions
- **Date** — 2026-12-31
- **Related** — [Desktop daemon](0030-desktop-daemon-and-electron-shell.md), [security model](../security-model.md)

## Question

How can an owner use a locally installed subscription CLI in a worktree while limiting which host files it can reach? The CLI and its children can see a login. **The Rule of Two does not hold for this tier.**

## Options considered

| Option | Benefit | Cost |
| --- | --- | --- |
| Direct Local | Full host compatibility | The command inherits the owner's privileges and environment |
| Governed execution | Independent credentials and network controls for untrusted work | Requires the governed model gateway |
| Local OS isolation | Uses a local login and limits filesystem access without a token broker | The CLI, its descendants, the checkout and the owner prompt must be trusted |

## Decision

**Opt in only.** The default stays off. Enable `enableLocalOsSandbox` only after the owner confirms the vendor terms for each CLI as required by [ADR-0030](0030-desktop-daemon-and-electron-shell.md), the transport can identify local owner actions and all clients can display the tier. A version check does not establish vendor permission.

The daemon records `local_isolated_subscription` for its OS spawner and `direct_local` for Direct Local. A client must display **Local isolated subscription · outside Rule of Two** on every session surface, including the tab, run, menu bar and phone. Read the recorded `trustTier` on launch, attach and restore. Neither `mode: "sandbox"` nor a missing tier on an old record proves governance.

Only a local owner may start the session and supply prompts. Issue, webhook, workflow, deep-link, remote and other untrusted inputs must use the **Governed** path. Never retry a failed governed or isolated launch as Direct Local. The authenticated daemon route checks the repo and worktree grants and rejects extra request fields. The trusted transport must set `origin: "owner"` explicitly on creation. The manager refuses missing or other origins, automation metadata and environment overrides. The stock HTTP server cannot supply this authority and keeps refusing subscription launches, including attempts to post an owner field. This relies on the trusted caller to preserve provenance. A bearer token cannot prove a human typed a string.

A shared terminal connection can watch the session. Mutating input requires a transport that identifies itself to the manager as the local owner. Until the local HTTP frame handler supplies that context, it and paired devices cannot type into the session. The initial command and arguments are available at launch.

### Files and credentials

[The OS spawner](../../packages/daemon/src/os-sandbox.ts) invokes a fixed OS launcher inside the PTY. A missing launcher fails the request. A launcher that cannot install its policy exits without running the command. There is no unsandboxed retry.

- On macOS, Seatbelt starts with a default denial and Apple's system profile for runtime loading. The profile grants reads of OS tools, libraries, Homebrew, developer tools and selected runtime files. Parent directories receive metadata access for path resolution. The CLI can list the device directory so it can find its terminal. Device reads are limited to null, zero, random, urandom, tty, ptmx, the file descriptor directory and the session's own slave terminal. A fixed launcher obtains the slave path from the new PTY. Only that device and the controlling terminal receive terminal control operations. The profile permits signals within the same sandbox. Paths enter the profile as parameters. On Linux, bubblewrap starts with an empty root, binds system tools, libraries and selected configuration read-only, and provides a private process view and device tree.
- The command can edit worktree contents and a new private directory under the system temp root. The checkout root cannot be renamed or unlinked. macOS also allows writes to `/dev/null`, `/dev/zero`, `/dev/tty` and the session's slave terminal. Neither the entire temp root nor sibling repositories are shared. Keep repositories outside system tool directories. Avoid checkouts with hard links to sensitive host files.
- **Git metadata is read-only.** This includes the checkout's `.git` file or directory, any nested `.git` path component (such as submodules or nested worktrees, including in private temp storage on macOS; on Linux, bubblewrap binds existing nested `.git` paths outside `node_modules` and existing uninitialized `.gitmodules` mount points read-only and refuses symlinked `.git` or non-regular `.gitmodules` entries, but cannot intercept newly created nested `.git` paths or concurrent path swaps between check and mount), the linked checkout's administrative directory and the common Git directory. The spawner checks the link in both directions against the granted repository. The CLI can run `git status` and `git diff` with optional index locking disabled. Staging, committing, writing objects, replacing hooks and changing config or pointers are outside the grant. Trusted host status checks use `--ignore-submodules=dirty` so submodule working trees are not scanned while staged submodule commit updates remain visible; host staging (`git add`) still reads committed submodule metadata and therefore relies on read-only `.git` enforcement.
- The child gets a fixed environment, a disposable home and private temporary storage. SSH, AWS, GnuPG, Kubernetes, Docker configuration, user Keychain databases and unrelated CLI state are outside the grants. The daemon removes temporary state on observed exit, on a best-effort basis.
- Only a directly launched, installed `codex` or `claude` gets its own local login. Lookup uses fixed system directories and `~/.local/bin`, checks the resolved installation and runs that target. The only file exception is a regular, non-symlinked `~/.codex/auth.json` or `~/.claude/.credentials.json`, respectively. The CLI reads it through a link on macOS or a read-only file bind on Linux. Writes to CLI state and caches stay in the disposable config directory. A refresh requiring a write to the original login can fail. A replacement in disposable state is lost on exit and a rotated token can require a new sign-in on the host. Claude on macOS can request the system security service. The OS controls which Keychain items it may access. Denial of database file reads does not isolate the service to one vendor. A CLI that keys its lookup on the config path may miss the existing login or need a user prompt.
- **Zero subscription tokens exported to cloud VMs.** The daemon never reads the login contents, copies credentials, substitutes a token or runs a subscription proxy. Governed and cloud backends receive no owner environment, login mounts or local CLI setup. Reject checkout roots that overlap credential directories. Existing governed execution and its gateway stay separate.
- General commands have no outbound network. Installed subscription CLIs need provider access. Seatbelt permits outbound TCP port 443 and resolver services. Linux shares the host network for these CLIs. Neither rule is a provider hostname allowlist. A malicious CLI or tool operating with its rights could transmit credentials. Do not admit untrusted material or imply governed egress protection.

### Limits and apply

[The manager](../../packages/daemon/src/pty-manager.ts) defaults to two simultaneous subscriptions, 30 minutes per session and 50 terminal submissions. Configure these with `subscriptionLimits`. Output and input cannot extend the deadline. A slot remains occupied until exit. Excess concurrency is refused. Expiry or an attempted excess submission kills the session and drops queued input. A queued prompt reserves a submission immediately, plus one per embedded newline. Raw carriage returns, newlines, end-of-file keystrokes and recognized extended Enter sequences each count. These are PTY turns after launch. The daemon cannot count autonomous model calls inside an arbitrary executable or enforce a provider spending budget.

On forced termination the backend signals the visible process tree and the wrapper's process group. On Linux, bubblewrap also creates a PID namespace, which isolates the process tree. On macOS, a detached process can change groups and be reparented. The Seatbelt profile therefore carries a unique pair of unused Mach service names with opposite lookup permissions. No service is registered. After the wrapper exits, even on a normal exit, an isolated system Python helper enumerates processes owned by the user and checks this pair with `sandbox_check`. It kills matching processes and requires two clear scans before reporting exit and releasing the slot. The helper reads no other process's environment or arguments. Its work per scan grows with the user's process count. A failed preflight blocks launch. A failed exit scan holds the slot and retries, which can also delay daemon shutdown. This depends on `/usr/bin/python3` and private macOS interfaces. It does not provide atomic process containment or cleanup after a daemon crash.

A local session can only propose a change. **Before factory apply or merge**, check out the proposed commit in a **fresh offline verifier with `--network=none`**, use trusted base-branch gate definitions, require every mandatory gate to pass and bind human approval to the exact commit. A changed commit needs new evidence and approval. A local test result or an exited terminal grants no apply authority.

## Evidence

Exercise the [daemon tests](../../packages/daemon/test/os-sandbox.test.ts) and [red-team probe](../../packages/redteam/test/local-subscription.test.ts) with both commands.

```sh
bun run test packages/daemon/test/os-sandbox.test.ts packages/redteam/test/local-subscription.test.ts
bun test packages/daemon/test/os-sandbox.test.ts packages/redteam/test/local-subscription.test.ts
```

On macOS the real launcher allowed checkout edits and private temp writes while denying sibling writes, symlink escapes, Git metadata changes, root removal, reads of another terminal and credential reads. The installed Codex and Claude version commands ran. Node could switch terminal modes and Git could inspect a linked checkout. A detached writer stopped before slot reuse. The stock HTTP probe checks refusal. The opt-in fixture uses a fake CLI, fake credentials and a loopback receiver to check login access and denial of a transfer to a disallowed port.

## Consequences and limits of verification

Seatbelt cannot be applied inside an existing restrictive sandbox on the test Mac. The tests must run where the OS can install the profile. Apple's Git launcher can warn when its cache path lies outside the private temp grant. The application must handle launch or runtime failure explicitly.

Linux namespace availability, real provider authentication, login refresh, nested CLI sandboxes, detached descendants after a PTY host crash, client badges and the apply pipeline were not verified here. The probe does not establish domain filtering. **Go for explicit owner testing. No-go for default enablement pending vendor confirmation, trusted transport and correct badges. No-go for untrusted launches or apply based on local evidence.**
