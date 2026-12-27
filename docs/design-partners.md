# Team pilot guide

A four-week plan for a team of 3–15 engineers to try the factory on their own machines, with a coordinator and laptop workers. Use a real repository where you can start with small, low-risk issues and review every change.

## Set up

Follow the [team quickstart](team-quickstart.md) to set up an always-on coordinator, laptop workers and maintainer or admin replicas. It covers the tailnet and Slack setup. Keep the [operator runbooks](runbooks/) handy for coordinator restart, worker loss, upgrades and backup limits. Choose a coordinator operator and decide who will request work and who will approve it.

## Four weeks on peers

| Week | What to try |
| --- | --- |
| 1 | Start with a small documentation or test change. Run it on a laptop worker, follow the gates and review the exact change before approving. Record where a person had to step in and whether the Inbox explained the next action. |
| 2 | Use your configured intake, such as Slack, for another low-risk issue. Have a second person handle the approval. On a disposable run, follow the worker-offline runbook and record how the run resumed. Have a maintainer or admin browse their replica offline and look for the stale copy banner. |
| 3 | Fan out a small task and compare the branches. Try a partitioned change with distinct paths, and check the gates on the integrated result. Try spawn with a dependency and check that the dependent task waits. For a workflow with a preview, open it from a second machine using the run’s Sandbox tab, join the live session and send guidance. Record whether the preview opened, whether the guidance reached the attempt and what happened when the lease ended. |
| 4 | Set a small group budget on the pilot workflows. Start two runs close together when the budget can admit only one, then check the budget window and the blocked run. Compare the week's findings with your notes and decide which observations to share. |

### Before week 3

1. On each Docker Desktop worker, pull the pinned preview gateway image. The worker names this image at startup if it is missing.

   ```sh
   docker pull node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
   ```

2. In the runner your workflow uses, set `spec.preview.port` to the app’s port in the sandbox (for example 5173). Set `spec.preview.command` if the runner should start the app after setup. Otherwise have the agent start it. Bind the app to loopback inside the sandbox and set `spec.preview.ready_path` if the preview should wait for an HTTP path to answer. For Vite, list the workers’ tailnet hostnames used in the preview URLs in `server.allowedHosts`. The [team quickstart](team-quickstart.md#2-set-up-the-tailnet-about-10-minutes-est) shows the tailnet preview-port grant.
3. Use [dev.split-feature.yaml](../examples/workflows/dev.split-feature.yaml) for partitioned fanout and [sre.investigate.yaml](../examples/workflows/sre.investigate.yaml) for a spawn stage. Adapt the templates, runners and gates to your repository. To try a dependency, give the spawn stage a `from` field naming a `factory/tasks` artifact produced by a planner. In the task list, give the second task a `dependsOn` list containing the first task’s ID. The [dependency test](../packages/workflow/test/spawn.test.ts) shows both the parent workflow and the task list. Run `factory validate` and `factory plan` after each edit.

## What to watch

- **Inbox.** Look here for work that needs a decision or attention. Open the run and review its evidence before acting. Note when a card leaves you unsure who should act or what to do.
- **Insights.** Review acceptance and cost trends. Use the group filter to compare the runs attributed to your group. Keep the cost estimates and the number of runs in view when interpreting a change.
- **Budgets.** Check the spend and reservations for the current budget windows. A run blocked as `budget_exceeded` failed admission. Its details tell you which limit to address. An authorized budget-window owner can approve an over-budget start with a reason.
- **Blocked runs.** The run is waiting on a condition or decision. Open its details for the reason. `needs_connection` calls for a connection before work can continue. `policy_denied` calls for resolving the policy or pool issue shown. `outcome_unknown` means an external write may already have happened. Look up the named effect in the provider before deciding whether to retry.
- **Stalled runs.** A run marked `stalled` is waiting for an eligible worker to run its attempt again.

## Weekly findings report

The coordinator reads the run ledger for the last complete week, Monday to Monday in UTC, and records one report per window. It checks at startup and then hourly while running. Maintainers and admins see **Weekly findings** in the team Inbox and can select **Read the report**. The report lists the runs behind recurring problems such as flaky tests or repeated gate failures. It is for discussion and asks for no approval.

## Share feedback

The factory is local-first and sends nothing home to the project team. Your configured providers still handle the work and notifications you route to them. Each week, share whatever you choose as a [GitHub issue](https://github.com/agentrail-co/software-factory/issues/new/choose). That could be the weekly findings report, an exported run you’ve reviewed, or notes. Include what you tried, the run state or reason you saw, and what you expected to happen. Review what you share for private repository, team or credential details.

## Current limits

These are the baseline team-pilot limits (originally documented for 0.3.0; see [CHANGELOG.md](../CHANGELOG.md) for newer experimental additions).

- One coordinator runs the team. If its machine goes away, the team waits for it to return with its store. Replicas serve stale copies. There is no standby or promotion, and restoring a coordinator from backup is unsupported.
- A provider can still create a duplicate pull request or comment if it commits the original request more than two minutes after the factory lost track of it. An unresolved outcome waits for a person. Notifications may be repeated.
- Full offline replicas are for maintainers and admins on their own machines. Other roles browse the coordinator while online. Slack and Linear requesters need directory accounts, and privileged GitHub and tailnet bindings need stable provider IDs. An unbound GitHub requester's approvals that exclude the requester must be decided on GitHub.
- The relay can read what it carries. Self-host it or use a hosted relay under its terms. Deliveries evicted before the coordinator pulls them are lost.
- Workers use factory-net or a Unix socket (HTTPS worker relays remain experimental). Preview access requires tailnet policy that permits the worker's preview ports, and lasts only while the attempt's lease lives. Joining lets you watch and guide an attempt. Taking control of the sandbox, and previews during review, aren't supported yet.

## Stop the pilot

Stop submitting work. Let active runs finish or cancel them from the coordinator. Stop the foreground worker and replica processes with Ctrl+C, then stop the coordinator the same way and let it finish shutting down. Stop the factory-net processes you started for the pilot after the factory processes have exited.

Stopping preserves the coordinator's run store and evidence, the workers' local state, and the replicas' read-only copies in their configured state directories. By default the coordinator uses `.factory-local/` beside the factory configuration, with `worker/` and `replica/` under the corresponding state root on each peer. The coordinator installation ID and saved credentials live separately and are retained. Keep state and installation identity if you plan to restart on the same coordinator. Existing pull requests and provider activity are still visible in those services. A replica is a browsing copy and cannot take over as coordinator.

Embedded nodes keep tailnet keys in their configured `.factory-net/<node>/` directories. A replica using the system backend uses the device and keys managed by the system’s tailnet client. Devices remain enrolled after the processes stop. When retiring the pilot, remove its dedicated devices and grants from the tailnet and revoke the OAuth client or pre-auth keys you created for it.

On the coordinator, the integration secrets for Slack, Linear, the relay and signed intake live in the macOS Keychain (service `agentrail-factory`) or in `~/.config/agentrail/secrets/` on Linux (under an absolute `$XDG_CONFIG_HOME/agentrail/` if set). GitHub App metadata remains under `~/.config/agentrail/github-apps/` (or its XDG equivalent). The App secrets are in the same files on Linux and in the Keychain on macOS. Uninstall pilot-only GitHub and Slack apps and revoke any other credentials created just for the pilot when you are done. Docker images stay on the coordinator and workers until you remove them.
