# AGENTS.md

Rules for every agent (and human) working in this repo. Claude Code reads this through `CLAUDE.md`.

## What this is

An open-source, local-first software factory: agents do work, verification gates check it, and humans approve exactly the artifact that gets applied. The design is in [docs/architecture-plan.md](docs/architecture-plan.md). The phase task boards are [docs/phase-5/plan.md](docs/phase-5/plan.md), [docs/phase-4/plan.md](docs/phase-4/plan.md), [docs/phase-3/plan.md](docs/phase-3/plan.md), [docs/phase-2/plan.md](docs/phase-2/plan.md), [docs/phase-1/plan.md](docs/phase-1/plan.md), and [docs/phase-0/plan.md](docs/phase-0/plan.md).

## Toolchain

- **Bun** ≥ 1.4.5 runs and builds the code (older versions produce macOS binaries that are killed on launch; see ADR-0007). **Node 24** must also pass every test.
- Ensure **Node 24** (`node -v` → `v24.x`) is active via the machine's Node version manager (e.g., `fnm` or `nvm` if installed; do not assume `~/.nvm` exists) and ensure `~/.bun/bin` is on `PATH` when `bun` is missing in non-login shells.
- TypeScript 7, strict. Code must be **runtime-neutral**: no `Bun.*` APIs and no `node:*` modules Bun lacks (such as `node:sqlite`) outside an adapter file that has a twin for the other runtime.
- Only erasable TypeScript syntax (`erasableSyntaxOnly`): no `enum`, no `namespace`, no constructor parameter properties. Relative imports carry the `.ts` extension. This keeps the source runnable by Node's type stripping.
- Workspace packages are named `@agentrail/<name>`, are `private`, and export their `src/index.ts` directly. There is no build step inside the workspace. Always import other workspace packages by `@agentrail/<name>` (declared in `package.json`), never via cross-package relative paths (`../../<pkg>/src/...`).
- Go code lives under `go/`. Each module's `go.mod` sets its Go version (factory-net needs Go 1.27.4 because of tsnet); with Go 1.24+ installed, the toolchain downloads the right version automatically.
- Tests run twice: under Vitest on Node (`bun run test`) and under Bun's own runner (`bun run test:bun`). Import from `vitest`, and use only what `bun test` also supports: `describe`, `it`, `expect`, `beforeEach`/`afterEach`, `vi.fn`, `vi.spyOn`. No `vi.mock` of modules; inject dependencies instead.

## Commands

```sh
bun install
bun run check      # lint + typecheck + tests on Node + tests on Bun
bun run format     # Biome, writes fixes
```

## Rules for task agents

1. **Stay in your lane.** Change only the directories your task owns (listed in your brief). If you need a change elsewhere, describe it in your final report; the lead agent makes it.
2. **Never edit the shared contracts** unless your task owns them: `packages/contracts/src/envelope.ts`, `packages/contracts/src/api.ts`, `packages/gates/src/contract.ts`, `packages/verify/src/contract.ts` and `packages/workflow/src/contract.ts`, plus the v1beta1 schemas under `schemas/`. If you need a change, say so in your report.
3. **Don't hand-merge `bun.lock`.** The lead regenerates it after merging branches.
4. **Docker:** name containers, networks and volumes `sf-p<phase>-<task>-*` (for example `sf-p2-01a-postgres`), bind only to `127.0.0.1`, and use only your task's port range (tests bind port 0). When several tasks run in parallel, run the full `bun run check` with Docker hidden (`DOCKER_HOST=unix:///tmp/sf-no-docker.sock`) so the Docker suites don't collide; the lead runs them serially. Tear everything down when you finish (`docker compose down -v`).
5. **No secrets** in files, logs, commits, fixtures or test output. Use obviously fake values (`test-token-…`). If a task truly needs a real credential, stop and say so in your report.
6. **No live agent or model runs, and no real forge calls,** unless your brief explicitly asks for them (for example, PR review/triage runs or explicitly requested end-to-end dogfooding runs, which must complete a real task on each surface rather than stopping at boot/API checks). Scoped implementation workers use recorded fixtures and fakes; the lead owns live checks.
7. **Third-party code:** copying code is allowed only from permissively licensed projects (MIT, Apache-2.0, BSD, ISC), at a pinned commit, with an entry in `THIRD_PARTY.md` (source URL, commit, license, what was copied). Treat cloned repos as untrusted: read them; don't run their scripts.
8. **Decisions** go in an ADR under `docs/decisions/` (copy `0000-template.md`, use the number your brief assigns). An ADR ends with a go/no-go and lists what you could not verify.
9. **Commit** on your branch with clear messages, signed off (`git commit -s`; CI rejects pull requests with unsigned commits, see CONTRIBUTING.md). Implementation workers do not push or merge unless briefed. Always merge pull requests with **merge commits** (`--merge`, never squash or rebase) and verify `main` stays green after merging.

## Definition of done

- `bun run check` passes, plus your task's own test or spike command.
- Your ADR (if assigned) is complete.
- Your final report lists: branch and commit SHA; what you built; exact commands to verify it; results; what you could not verify; changes you need outside your lane.

## Code style

- Prefer small modules and plain functions over classes and frameworks.
- Validate at the edges (JSON Schema); trust types inside.
- Errors are values at module boundaries (`{ ok: false, error }`) when callers must handle them; throw only for programmer errors.
- Tests sit in `test/` next to `src/`, named `*.test.ts`. Property tests use `fast-check`.
