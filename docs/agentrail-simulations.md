# Use an Agentrail simulation as a Factory gate

A workflow describes a job. A scenario gives an agent the task and judging instructions.
Factory launches one execution of that scenario and turns the verdict for that attempt into
a gate result. The **Gates** tab shows the outcome, any recognized failure category, the
attempt and the reported cost when available. For non-holdouts, use **View execution in Agentrail** to
inspect the full trace, refine the scenario or compare other models.

**Scope** — A deployed simulation checks the product configured in your Agentrail
workspace. A candidate simulation checks an authenticated preview of the exact PR
head. Only a candidate simulation can be mandatory.

## Try the UI offline

Run `factory up --demo`, open **Trim whitespace from invite emails**, then open
**Gates** and find **invite_teammate**. The example uses fixture data. It requires no
key, makes no Agentrail request and says nothing about your own deployment.

## Enable a live gate

1. Choose a workspace with Brand Vault configured, a deployed product and a test account
   suitable for the job. Use a non-destructive task. The simulated agent can interact
   with the real product.
2. Have the workspace admin create a [workspace API key](https://app.agentrail.co/account/api-keys).
   Choose **Full workspace API** to create workflows or scenarios. For an existing
   scenario, **Run executions** suffices. Supply it as `AGENTRAIL_API_KEY` to the
   Factory process through your secret manager. Keep credentials out of YAML, prompts
   and source control. Review the [permissions](https://www.agentrail.co/docs/api-reference/authentication).
3. For a new project, generate the gate offline. The default surface is `web_app`.

```sh
factory init --verify-only --agentrail-job "Find the trial signup form and confirm it shows the plan price"
factory validate
```

Without `--verify-only`, new projects also get the gate in the issue-to-PR workflow.
For configured projects, preserve your workflows. Add `agentrail` to the relevant
gate list and save this file as `.factory/gates/agentrail.yaml`.

```yaml
apiVersion: factory/v1beta1
kind: Gate
metadata: { name: agentrail }
spec:
  kind: builtin.agentrail_simulation
  enforcement: advisory
  timeout: 15m
  with:
    target: deployed
    surface: web_app
    job: Find the trial signup form and confirm it shows the plan price
    judge_instructions: Require the displayed price and billing period. Stop before submitting.
```

Review and commit the gate on the trusted base branch. Run `factory up --verify`
using the [verify-only setup](verify-only.md) and open a matching PR in Factory.
The simulation runs when the pass reaches the external checks. Use **Re-run simulation**
on an eligible run for a new execution. From a trusted local checkout with a working
verifier runner, `factory gate run --base main --head HEAD` uses the policy committed
at the base commit (`main`), not the working tree. The command prints the verdict and execution link. `factory baseline` and
`factory simulate` do not launch Agentrail executions.

## Choose one setup under `with`

Choose `target: deployed` for the live product with `advisory` or `shadow` enforcement.
Use `target: candidate` for a PR preview. It also supports `soft_mandatory` and
`hard_mandatory`. The coordinator must supply a public HTTPS preview and a valid
short-lived grant for this run, Git head and port. A missing or stale preview
cannot pass. Keep the preview address and bearer token out of YAML.

`factory up` does not publish that preview yet, so a live candidate gate reports an error
and a mandatory one blocks the change. Use `target: deployed` until it does.

For a holdout, set `holdout: true` and use the saved scenario mode only. Factory
omits the prompt, rubric, behavior labels and trace link from gate evidence and
agent feedback. For example, a candidate holdout can use this configuration.

```yaml
with:
  target: candidate
  preview_port: 3000
  holdout: true
  scenario_id: 20000000-0000-4000-8000-000000000002
```

Without a holdout, choose any of these modes.

- **New job or matching workflow** — Give `job` and `surface`. Optionally set
  `product_key`, `outcome`, `ask` and `judge_instructions`. Factory uses the workspace's
  default product and the job as the ask when omitted. Agentrail's
  [create workflow API](https://www.agentrail.co/docs/api-reference/workflows/create-workflow)
  resolves the job. Factory waits for readiness and checks any explicit outcome.
- **Existing workflow** — Give `workflow_id` and `ask`, optionally `judge_instructions`.
  Both workflow modes search the workflow's scenarios for a named, active, persona-free
  match with the same ask and rubric. If absent, Factory creates one. It leaves existing
  scenarios unchanged. A paused match requires review.
- **Saved scenario** — Give only `scenario_id` to reuse a linked scenario as configured
  in Agentrail. This is the simplest option when a team already manages its scenarios
  there. IDs are lowercase UUIDs. Use this mode to avoid concurrent first-time creates
  from different coordinators.

All three modes support `agent_model_id` to pin a model. Otherwise Factory uses the
first available linked model. For an unassigned scenario it uses the sole available
model or the first Agentrail default. If no model matches, select one explicitly. One gate launches
one scenario on one model. Set `allow_alternate_route: true` only if a different route
to the same goal is acceptable.

## Interpret the result

| Factory result | Agentrail evidence |
| --- | --- |
| Pass | A complete, valid, judged job with a positive expected-route completion, or a permitted alternate route |
| Fail | A complete, valid, judged job with a negative job-completion verdict |
| Inconclusive | Incomplete evidence, assistance, a disallowed alternate route, expired test credentials, or an unknown outcome |
| Error | Missing access, API or judging failure, a skipped launch, or mismatched execution identities |

The gate never promotes a successful HTTP request into a pass. Advisory findings
stay visible without blocking the change. The engine's hard timeout still applies.
An aborted Factory pass stops polling and may leave the remote execution running.

**Usage** — Live passes use workspace quota. Factory reuses a completed PR pass on
ordinary polling. An automatic retry within a pass reuses the launch key and resumes
the known execution. With persistent state (`factory up` or PR mode with `--state-dir`),
Factory stores the launch key and selected IDs in the state directory's `agentrail/`
folder before submitting the request. When the coordinator and CLI share a state
directory, they take turns verifying the same PR. The second caller reads the first
pass before deciding whether to launch. This requires a filesystem that supports
SQLite locking and hard links. Separate state directories cannot coordinate launches.

Factory saves the execution ID as soon as Agentrail acknowledges it. If the write
fails, the automatic retry tries to save the ID again without another launch. If only
the execution link reached the pass log, a rerun with the same inputs uses that ID
to resume polling. If the response was lost or Factory could save neither the ID nor
a link, the replacement pass replays the saved request and key. If the preview grant
changes before an execution ID is known, Factory starts a new request with a new
key. This may incur another charge if the original request reached Agentrail.
Factory refuses to resume a known execution against a different preview grant.
Keep this state available across restarts. Local runs without persistent state can only
recover within the same process.

A new pass that reaches this gate can incur a new charge, including
a manual rerun of another gate. Agentrail receives the configured job, scenario settings
and identifiers. For candidates it also receives the preview URL, Git head and
short-lived authorization header. Factory omits the PR diff and checkout from the launch request.
The local report excludes raw transcripts and free-form judge output.
