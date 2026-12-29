# Config Studio: Edit and Validate `.factory/` in the Browser

Config Studio is the web app's editor for a repository's `.factory/` directory. It lists the configuration files, validates edits against the `factory/v1beta1` JSON Schemas before anything is written, shows a line diff of what would change, simulates which intake sources and model routers a sample work item would hit, and saves YAML edits through the same all-or-nothing apply the CLI uses.

Open it from **Config Studio** in the web app's navigation (`/config`). The screen is [`apps/web/src/screens/ConfigStudioScreen.tsx`](../apps/web/src/screens/ConfigStudioScreen.tsx); the server routes are [`packages/server/src/config-routes.ts`](../packages/server/src/config-routes.ts).

## When it can save

| Where the web app is served from | What Config Studio does |
| --- | --- |
| `factory up` in a repository that has `.factory/` | Reads and writes that `.factory/` |
| `factory up` where there is no `.factory/` next to the state directory | Read-only, with an empty file list |
| `factory up --demo` | Read-only |
| A team replica (`factory replica`) | Read-only; any save answers `403 read_only_replica` |
| The hosted app (`apps/hosted`) | Read-only, with an empty file list |

When saving is off, the tree response has `writable: false` and the save controls are disabled. Validation and simulation still work, because they write nothing.

In team mode, saving also needs the directory permission `team_policy.manage` or `nodes.manage`. On a solo `factory up`, the local owner may save.

## The editor

The left panel groups files by category: `factory.yaml`, `routers/`, `workflows/`, `agents/`, `benchmarks/`, `gates/`, `approvals/`, `runners/`, `profiles/`, `pools/`, and other. Only `.yaml`, `.yml`, `.md` and `.json` files are listed; `.git`, `.schemas`, `resources`, `skills` and `rubrics` are skipped.

Paths are confined to `.factory/`: traversal (`..`), absolute paths, hidden segments and other extensions are rejected (`normalizeConfigRelPath`). Request bodies are limited to 512 KiB.

The editor has three tabs:

- **Code**: a plain text editor for the selected file. **+ Router**, **+ Agent** and **+ Benchmark** start a new file from a template.
- **Router form**: a form for a `ModelRouter` (name, strategy `rules` or `classifier`, default model and harness, and rules with CEL `when` conditions). It shows the router that's open. A change edits only that field in the file's YAML and keeps the rest, comments included. Fallbacks and the classifier's model, prompt and routes are edited in the Code tab, and so is any router in JSON or with YAML aliases or merge keys. Applying goes by the router's name: after a rename it writes the file that already holds the new name, or a new file, and leaves the one you opened. The page says which.
- **Simulator**: the filter and router simulation described below.

## Validation

**Validate & plan diff** sends the edited file to `POST /api/v0/config/validate`. The server overlays it on the current `.factory/` and checks, without writing anything:

1. YAML or JSON syntax.
2. Each document against its `factory/v1beta1` schema (by `kind`), agent Markdown front matter against the `Agent` schema, and a document with `kind: TeamPolicy` against the team-policy schema.
3. Every `ModelRouter`'s CEL expressions, compiled against a sample work item (`router-cel`).
4. Cross-file references: an agent that names a router that does not exist (`unknown-router`), or sets both `model` and `router` (`model-and-router`).
5. Optionally, each router against the team policy's model allow-list (`policyImpacts`; the web app always asks for this check, and the server runs it when it has a team policy).

The response lists diagnostics (`severity`, `path`, JSON `pointer`, `code`, `message`) and, for every file, the action (`create`, `update`, `unchanged`) with a line diff.

Example response (labelled example, not captured):

```json
{
  "ok": false,
  "diagnostics": [
    {
      "severity": "error",
      "path": "agents/implement.md",
      "pointer": "/router",
      "code": "unknown-router",
      "message": "Unknown model router \"coding-tier\"."
    }
  ],
  "changes": [{ "path": "agents/implement.md", "action": "update", "diff": "…" }]
}
```

## Filter and router simulator

`POST /api/v0/config/test-filter` takes an inbound source (for example `github.issue`), a sample payload (title and labels), a risk tier, a retry count, and a sample diff. With unsaved edits, the edited file is overlaid first. The server then:

- Evaluates **every** intake source in `factory.yaml` and returns each one, matched or not, with the reasons: a type mismatch, or which filter key matched or failed and why. No source is dropped silently.
- Resolves **every** `ModelRouter` against the simulated work item, stage and diff, applying the team policy's model allow-list when there is one, and returns the matched route, the resolved model and the reason, or the refusal.

## Saving: atomic apply

**Apply atomically** sends `POST /api/v0/config/apply` with `mode: "atomic"`:

1. The edits are validated again. Any error returns `422` with the diagnostics, and nothing is written.
2. YAML and JSON documents are staged in a temporary directory and applied with `applyConfig` from [`packages/config`](../packages/config/src/documents.ts), the same function the CLI's apply uses. It takes a write lock (`.factory-write-lock`), copies `.factory/` into a staging directory, writes the documents there, and validates the whole staged tree. If any file in `.factory/` changed during validation (an editor or `git` writing at the same time), it stops with ".factory changed during validation. Retry the operation." Otherwise it swaps the staged directory in with a rename and restores the previous directory if the rename fails ([`packages/config/src/transaction.ts`](../packages/config/src/transaction.ts)).
3. Agent Markdown files (`.md`) are written directly into `.factory/` after that step, not through the staged swap.

The apply does not compare the file digest the editor loaded with the file on disk, so a save replaces whatever is there now. `factory up` reads `.factory/` when it starts: restart it after saving for running services to pick up the change.

## Saving: propose as a pull request

The save menu also lists **Propose as Git PR** (`mode: "pr"`). The server opens a pull request only if it was started with a PR proposer (`ConfigStudioOptions.proposePr`). No server in this repository (`factory up`, replicas, the hosted app) configures one today: such servers advertise only `atomic` in `supportedModes`, and a `pr` request answers `status: "prepared"` with a branch name and title, writes nothing and opens nothing.

## Promoting a benchmark winner

Benchmark reports show **Simulated** for the built-in executor. It compiles the selected workflow for each variant and uses the recorded work item when a case names a source run. Gate results replay matching evidence from that run. Gates without matching evidence use the simulator's scripted outcome and are marked **assumed**. The expected gates score those outcomes.

Latency measures the time spent in the simulator. Token estimates use the budget estimator's per-agent-stage assumptions, and cost estimates use the configured model price table. Variants with missing prices are left off the cost frontier. A server can inject an external executor and mark its reports **Live**.

The Benchmarks screen links to Config Studio with a `promote` parameter. Config Studio then opens a `ModelRouter` draft under `routers/`, marked unsaved: for a winning model, a new `promoted-<variant>` router whose default model is the winner; for a winning router, a default router draft at that router's path, which replaces the existing file if you apply it unchanged. Review it, validate, and apply.

## API summary

| Route | Method | Purpose |
| --- | --- | --- |
| `/api/v0/config/tree` | GET | File list, `writable`, `supportedModes`, `defaultMode` |
| `/api/v0/config/file?path=…` | GET | One file's content, format, `kind`, category and SHA-256 digest |
| `/api/v0/config/validate` | POST | Schema, CEL and cross-file validation of an overlay, with line diffs |
| `/api/v0/config/test-filter` | POST | Intake filter and model-router simulation |
| `/api/v0/config/apply` | POST | Atomic apply (or `pr` when a proposer is configured) |

## Related

- [CLI reference](../packages/cli/README.md): `factory validate` and `factory plan --base --head`, the offline equivalents.
- [GitHub Action](../action/README.md): the **Factory config** check that validates and diffs `.factory/` changes on pull requests.
- [Config examples](../examples/README.md): validated `factory/v1beta1` documents to start from.
- [Team Context](team-context.md): task profiles set the context budget that agents get.
