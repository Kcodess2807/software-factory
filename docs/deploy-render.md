# Deploy Software Factory on Render

`apps/hosted` is the multi-tenant hosted server: accounts, workspaces, the web app, and approvals. It boots with the **simulated executor**, which produces a placeholder change so you can walk through runs, review and approval without running an agent. The hosted binary (`apps/hosted/src/bin.ts`) does not wire a `poolDriver`, so selecting `HOSTED_EXECUTOR=e2b` or `vercel` (or setting `E2B_API_KEY` or `VERCEL_TOKEN`, which select those modes when `HOSTED_EXECUTOR` is unset) leaves the workspace without an executor until a pool driver is wired in code: runs then stop with "Missing executor adapter". See [Enable live execution and storage](#enable-live-execution-and-storage).

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/agentrail-co/software-factory)

The button creates the services in [`render.yaml`](../render.yaml) from the repository's default branch. To deploy another branch, append `/tree/<branch>` to the `repo` parameter.

## Try it locally first

Use Bun 1.4.5 or later. From the repository root on a branch with the hosted app and web UI, run:

```sh
bun install --frozen-lockfile
bun run web:build
bun apps/hosted/src/bin.ts
```

Open [http://127.0.0.1:7347](http://127.0.0.1:7347) and follow the browser walkthrough below.

## Deploy the Blueprint

1. In the [Render Dashboard](https://dashboard.render.com/blueprints), choose **New → Blueprint**, connect your repository, and select the branch containing `render.yaml` and the hosted app.
2. Click **Deploy Blueprint**. Render builds the Starter web service from `Dockerfile`, attaches a 10 GB disk at `/var/data`, and provisions a Postgres 16 database for optional use. Render generates the session secret and KMS master key.
3. The default `HOSTED_STORAGE=sqlite` keeps SQLite data and the relay spool on `/var/data`. Start with the simulated executor and skip optional database and provider credentials. If you use a custom domain, set `HOSTED_PUBLIC_ORIGIN` to its exact HTTPS origin. Once `/healthz` is healthy, open the service's HTTPS URL.

Starter keeps the service running so Server-Sent Events (SSE) and background runs can continue between requests. The persistent disk requires a brief service interruption during redeploys. See [Render persistent disks](https://render.com/docs/disks).

## Optional PostHog session replay

To enable replay, set `HOSTED_POSTHOG_PROJECT_TOKEN` in the hosted service environment
to the public project token beginning with `phc_`. For EU Cloud, also set
`HOSTED_POSTHOG_REGION=eu`. The default region is `us`. Restart the service and
enable [session replay](https://posthog.com/docs/session-replay/installation) in the
same PostHog project. Sign in, navigate between screens, then check **Replay** in
PostHog. Remove the token and restart to disable replay for new page loads.

The browser loads the bundled recorder for signed-in hosted users, excluding the
runner approval page. It records interactions and pageviews with screen names.
Text and inputs are masked, including button labels. Console logs, network bodies,
query strings, and run IDs are excluded. The SDK uses in-memory identifiers, so
full page reloads start new recordings. Review your notice and consent requirements
before enabling this for users.

Local `factory up`, browser fixtures, and servers with regional placement controls
do not enable replay. Only configured hosted HTML allows connections to the selected
PostHog region. Scripts still load from the app's own origin.

## Optional Sentry error reporting

Reporting is off until you set a DSN. Create a [Sentry](https://sentry.io) project for the
server and another for the browser, set these in the hosted service environment, then
restart:

| Variable | Value |
| --- | --- |
| `HOSTED_SENTRY_DSN` | DSN of the server project. Reports server errors, traces and warnings. |
| `HOSTED_SENTRY_WEB_DSN` | DSN of the browser project. Signed-out pages report too. |
| `HOSTED_SENTRY_ENVIRONMENT` | Optional. Defaults to `NODE_ENV`. |
| `HOSTED_SENTRY_RELEASE` | Optional. Defaults to Render's `RENDER_GIT_COMMIT`. |

Production records one trace in ten. Other environments record every trace. Reports leave out
names, email addresses, cookies, headers, request and response bodies, and query strings. They can include
workspace and run IDs, and server messages pass through the same credential redaction as run logs.
Browser replay stays with PostHog.

Sentry adds a city and country to each report, worked out from the connection's IP address. No server
setting turns that off. To remove it, add this rule in Sentry under **Settings → Security & Privacy →
Advanced Data Scrubbing**: `[Remove] [Anything] from [$user.geo.**]`.

Servers with regional placement controls never report from the browser. `HOSTED_SENTRY_DSN` still
applies there, so leave it unset if error data must stay in the region.

**Readable browser stack traces.** The build uploads source maps when it has all three of these:

1. `SENTRY_ORG` and `SENTRY_WEB_PROJECT` as environment variables, using the slugs from Sentry.
2. A [secret file](https://render.com/docs/docker-secrets) named `sentry-auth-token` containing an
   [organization auth token](https://docs.sentry.io/account/auth-tokens/). Don't use an environment
   variable for the token: Render passes those to the build as arguments, which image history can
   reveal.

The maps are deleted from the build after the upload and are never served. Outside Docker, set
`SENTRY_AUTH_TOKEN` next to the two variables when running `bun run web:build`.

The mobile app has its own settings. See the
[mobile release runbook](mobile/release-runbook.md#optional-sentry-error-reporting).

## Browser walkthrough

The host provides infrastructure and never stores shared LLM keys. Each user brings their own Anthropic, OpenAI, or Gemini API key or supported subscription inside their workspace. Credentials are KMS-sealed and model usage has $0 platform markup. Providers bill users directly.

1. Create an account and sign in.
2. Create a workspace.
3. Add a model API key or connect a supported subscription in the workspace.
4. Connect a test repository.
5. Create a **New work item** and open its run. Watch for live status updates.
6. Open the review, inspect the proposed result and verification evidence, and approve it. The simulated executor exercises the approval flow with a simulated result.

### Working with teammates

- Inviting a teammate returns a one-time link and leaves the invitation pending, whether or not the address already has an account. The server sends no email and does not verify the address someone registers with, so send the link to the person over a channel you trust. They open it, sign in or sign up with the invited address, and accept. Links expire after 7 days. Invite the same email again to replace the link, including for invitations created before links existed.
- If someone else has already registered the invited address, that account cannot join without the link. Invite the person at another address they control.
- When a reviewer joins, reviews waiting for a first independent reviewer receive a fresh approval ID for the same artifacts. Refresh the review before deciding.
- Each tab checks its workspace on reads, writes and event streams. If another tab changes the selection, switch back there before retrying an unsent draft.
- For multiple repositories, update both the hosted server and the local runners. Use `--repo-dir` with a matching Git origin or populate the runner's workspace cache. Work stays queued until a matching runner polls. Older runners can claim work in single-repository workspaces only.
- Hosted attempts read instructions when they start. Once an attempt is running, request changes during review to send feedback for its next revision. Direct questions between agents are available to [opted-in Factory MCP sessions](../packages/factory-mcp/README.md#questions-between-teammates-agents) on the team coordinator.

## Limits

The server refuses new work items that arrive too fast, before it stores anything, with `429` and a `Retry-After` header. Each request counts against three allowances:

| Allowance | At once | Then per minute |
| --- | --- | --- |
| Per person, across their workspaces | 5 | 10 |
| Per workspace | 10 | 30 |
| Whole server | 50 | 300 |

A workspace runs up to 4 runs at once and the server up to 16. The rest wait their turn. A workspace with 100 queued or running runs must finish or cancel some before it can start more. Runs waiting for review don't count. To change a limit, pass `limits` to `createHostedApp`. The server doesn't start with a limit of zero or one that isn't a number. The counters are in memory, so they apply to one server process and reset when it restarts.

Servers can share a Postgres database, for example during a deploy: a run executes on one of them. If that server dies without shutting down, its runs are free for another to take after about two minutes. A server takes them when it first opens the workspace, for example after a restart. One that already had the workspace open doesn't look for them.

A request that can't reach the database in time gets `503` with `Retry-After`. In Postgres mode the server opens up to 11 connections as `sf_app` (10 for workspaces and 1 reserved for accounts and sign-in) and up to 10 as `sf_provision`.

## Enable live execution and storage

- **Cloud sandboxes.** Wire a hosted pool driver that prepares and applies changes, then set `HOSTED_EXECUTOR=e2b` with `E2B_API_KEY`, or `HOSTED_EXECUTOR=vercel` with `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, and `VERCEL_PROJECT_ID`. Enter the token and both IDs in the Render service environment and select the executor in `render.yaml` so the next Blueprint sync preserves it.
- **Object storage.** Set `BLOB_BUCKET`, `BLOB_ACCESS_KEY_ID`, and `BLOB_SECRET_ACCESS_KEY` in Render. For Cloudflare R2, set `R2_ACCOUNT_ID` to the Cloudflare account ID. For AWS S3, leave `R2_ACCOUNT_ID` unset and set `AWS_REGION` to the bucket region. The service derives the endpoint from the account ID or region. Set `BLOB_ENDPOINT` only to override that default.
- **KMS.** The generated `HOSTED_KMS_MASTER_KEY` backs the default KMS. For AWS KMS, set `AWS_KMS_KEY_ID`, `AWS_REGION` (the key region, required even when using R2 for object storage), `AWS_ACCESS_KEY_ID`, and `AWS_SECRET_ACCESS_KEY` for an identity with encrypt and decrypt access to the key. For Google Cloud KMS, set `HOSTED_GCP_KMS_KEY` to the key resource name and supply a current `GOOGLE_ACCESS_TOKEN` from an identity authorized to use the key. Keep the original key available when migrating existing sealed credentials.
- **Your own worker.** Wire a hosted executor to the worker transport and enroll a trusted local `factory worker` before selecting `HOSTED_EXECUTOR=byo_worker`. Run Docker on the worker machine. Render's managed runtime lacks the privileged container access needed for Docker-in-Docker.

### Enable Postgres with forced row-level security

1. Use the Blueprint's `ADMIN_DATABASE_URL` as the database owner connection. From a machine outside Render, use the corresponding external URL while bootstrapping.
2. Connect to the new database as the owner with `psql`. From the repository root, print the release's SQL with `bun -e 'import { hostedRoleDdl, hostedSchemaDdl } from "@agentrail/store"; console.log(hostedRoleDdl, hostedSchemaDdl)'` and apply it in order. `hostedRoleDdl` creates the restricted roles, including `sf_app` and `sf_provision`. `hostedSchemaDdl` installs the tables, grants, and forced row-level security policies.
3. Use `\password sf_app` and `\password sf_provision` in `psql` to set separate passwords. In Render, set `HOSTED_DATABASE_URL` to the internal connection URL for `sf_app` and `HOSTED_PROVISION_DATABASE_URL` to the internal URL for `sf_provision`. The app checks RLS at startup using the restricted app role.
4. Set `HOSTED_STORAGE=postgres` in the Blueprint and redeploy. This starts with the provisioned Postgres database. Existing SQLite workspace data requires a separate migration.

For an existing Postgres installation, install the generated session columns and their index before deploying the session inventory. Allow a maintenance window for PostgreSQL to rewrite the state table. Print the idempotent SQL with `bun -e 'import { hostedSessionIndexDdl } from "@agentrail/store"; console.log(hostedSessionIndexDdl)'` and run it as the database owner. The index covers existing session records and updates automatically during mixed-version deployments.
