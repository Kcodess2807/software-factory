# Factory release packaging

Each release ships one archive per target, named `factory-<version>-<target>` with a matching top-level directory. There are eight targets:

| Target | Archive | Notes |
| --- | --- | --- |
| `darwin-arm64`, `darwin-x64` | `.tar.gz` | macOS, signed ad hoc until notarization lands |
| `linux-x64`, `linux-arm64` | `.tar.gz` | glibc distributions |
| `linux-x64-musl`, `linux-arm64-musl` | `.tar.gz` | musl distributions such as Alpine |
| `windows-x64`, `windows-arm64` | `.zip` | executables carry `.exe` |

| Archive path | Contents |
| --- | --- |
| `bin/factory` (`bin/factory.exe`) | Standalone CLI |
| `bin/factory-net` (`bin/factory-net.exe`) | Go git proxy |
| `share/factory/web/` | Built web app served by `factory up` |
| `share/factory/gateway/` | Docker context for the egress gateway image |
| `share/factory/DEPENDENCY_NOTICES.txt`, `share/factory/web/THIRD_PARTY_WEB.md` | Bundled dependency licenses |
| `LICENSE`, `NOTICE`, `THIRD_PARTY.md`, `README.md`, `CHANGELOG.md` | License, attribution and release documentation |

`factory` finds `factory-net` and `share/factory/` relative to its own resolved path, so keep the archive layout intact. A symlink to `bin/factory` works; a copy of the binary on its own does not.

## Install

Use [GitHub Releases](https://github.com/agentrail-co/software-factory/releases) for the CLI and bundled web app. Choose the archive for your platform above and download `SHA256SUMS`. [Verify the download](#verify-downloaded-archives), extract it, and keep the entire directory together. See [Quickstart](../README.md#quickstart-3-steps) or [Install](../README.md#install).

### Optional distribution channels

These are separate publishing steps. The GitHub release alone does not enable the following channels. Check availability before using them.

| Channel | Command |
| --- | --- |
| macOS and Linux installer | `curl -fsSL https://get.agentrail.co \| sh` |
| Windows installer | `irm https://get.agentrail.co/install.ps1 \| iex` |
| npm (Node 18 or later) | `npm install -g agentrail-factory` |
| Homebrew (macOS, glibc Linux) | `brew install agentrail-co/tap/factory` |
| Winget | `winget install Agentrail.Factory` |
| Runner image | `docker pull ghcr.io/agentrail-co/factory-runner:<version>` |

`get.agentrail.co` serves [install/install.sh](../install/install.sh) at `/` and [install/install.ps1](../install/install.ps1) at `/install.ps1`, from a reviewed snapshot of the installers and schemas. [deploy/agentrail-get](../deploy/agentrail-get/README.md) has the Vercel config, which also serves the JSON Schemas at `schemas.agentrail.co`.

`install.sh` is POSIX `sh`. It detects the OS, architecture (an x64 shell under Rosetta gets the arm64 build) and, on Linux, musl versus glibc. It downloads the archive and `SHA256SUMS` with `curl` or `wget`, verifies the archive with `sha256sum`, `shasum -a 256` or `openssl`, then verifies the build provenance GitHub attests for the release with `gh attestation verify`. Both checks have to pass before it touches the install directories: `SHA256SUMS` comes from the same origin as the archive, so on its own it catches a corrupted download but not a substituted one. Without `gh` it stops and asks for it, unless you pass `--allow-unverified`. It unpacks to `$FACTORY_PREFIX_DIR/versions/<archive directory>`, points `$FACTORY_PREFIX_DIR/current` at it and links `factory` and `factory-net` into `$FACTORY_INSTALL_DIR`, then prints the `PATH` line to add if that directory is not on `PATH`.

| Setting | Default |
| --- | --- |
| `--version <v>` or `FACTORY_VERSION` | the release the installer was staged for (`deploy/agentrail-get/stage.ts` pins it); a source checkout falls back to `latest`, resolved from the GitHub Releases redirect |
| `FACTORY_RELEASE_BASE_URL` | `https://github.com/agentrail-co/software-factory/releases/download` (HTTPS only, except a server on `127.0.0.1` or `localhost`) |
| `FACTORY_INSTALL_DIR` | `$HOME/.local/bin` |
| `FACTORY_PREFIX_DIR` | `$HOME/.local/share/agentrail` |
| `FACTORY_ENROLL_URL` and `FACTORY_ENROLL_TOKEN` (preferred), or `--enroll <url> <token>` | After installing, run `factory runner enroll --url <url> --token <token>`. Prefer the environment variables so the single-use token stays out of shell history and the process list. |
| `--service` | After installing (and enrolling), run `factory runner service install` |
| `--allow-unverified` | Install without the provenance check when `gh` is not installed |

```sh
FACTORY_ENROLL_URL=https://factory.example.com \
  FACTORY_ENROLL_TOKEN="$(cat enroll.token)" \
  sh -c "$(curl -fsSL https://get.agentrail.co)" -- --service
```

The token is read from a file into the environment before the installer runs, so it never lands in shell history or a parent process's argv. The installer passes it to `factory runner enroll` through the environment as well, keeping it off the child's `/proc/<pid>/cmdline`. `--enroll <url> <token>` still works for non-interactive automation.

`install.ps1` runs on Windows PowerShell 5.1 and PowerShell 7. It detects x64 or arm64, verifies `factory-<version>-windows-<arch>.zip` with `Get-FileHash -Algorithm SHA256` and its build provenance with `gh attestation verify`, extracts it to `%LOCALAPPDATA%\Agentrail\current` and adds `current\bin` to the user `PATH` if it is missing. It takes `-Version`, `-ReleaseBaseUrl`, `-EnrollUrl`, `-Token`, `-InstallService` and `-AllowUnverified` (or the `FACTORY_*` variables above, plus `FACTORY_PREFIX_DIR`). To pass parameters through `irm`, build a script block:

```powershell
$env:FACTORY_ENROLL_URL = 'https://factory.example.com'
$env:FACTORY_ENROLL_TOKEN = (Get-Content enroll.token -Raw).Trim()
try {
  & ([scriptblock]::Create((irm https://get.agentrail.co/install.ps1))) -InstallService
} finally {
  Remove-Item Env:\FACTORY_ENROLL_URL, Env:\FACTORY_ENROLL_TOKEN -ErrorAction SilentlyContinue
}
```

The `finally` clears both variables from the session even if the download or install fails before enrollment: the token so a later process started from that session can't inherit a still-usable one, and the URL with it, since the installer requires the pair and a leftover URL alone would fail a later plain install instead of letting it proceed without enrolling. (The POSIX example above already scopes both to the installer process, so neither enters the calling shell.)

Enrollment tokens are single use and short lived, but argv is visible in shell history and in `/proc/<pid>/cmdline` while the installer runs. Prefer `FACTORY_ENROLL_TOKEN` (kept in a file the shell reads, not pasted inline); `-Token <value>` and `--enroll <url> <token>` remain available for scripted non-interactive installs.

The Docker gateway image is built once per machine from the installed release:

```sh
docker build -t agentrail-egress-gateway:local ./share/factory/gateway
```

Each repository supplies its own agent runner image with its installed toolchain, git, Python 3.12 or newer, a pinned `claude` CLI, and a non-root user.

## Build and smoke-test locally

Use Bun 1.4.5 or later, Node 24, Go (with toolchain auto-download enabled), git, tar, bash, curl and jq. macOS and its `codesign` are required for Darwin builds.

```sh
source ~/.nvm/nvm.sh && nvm use
bun install --frozen-lockfile
bun test scripts/release/packaging.test.ts scripts/release/installer.test.ts
bun scripts/release/build.ts
bun scripts/release/smoke.ts
```

The default build and smoke test use the host target. On macOS, use `bun scripts/release/build.ts --all` for all eight targets. Use `--targets linux-x64,linux-arm64` to select targets and `--out <dir>` to change the output directory. Pass an explicit host archive path to smoke-test from a custom output directory. Each build writes `SHA256SUMS` for the targets it built. Archive mtimes come from the Git commit time or an explicit `SOURCE_DATE_EPOCH`.

The smoke test extracts the archive into a fresh directory outside the checkout. Docker adds a gateway build and, if the Linux arm64 archive is next to the host archive, a run in a digest-pinned Debian container. The container installs git, curl and jq from the Debian package mirror. Set `FACTORY_SMOKE_SKIP_DOCKER=1` for the host-only checks used in CI.

## Verify downloaded archives

Download `SHA256SUMS` alongside the archives. From that directory, run `sha256sum -c SHA256SUMS` on Linux or `shasum -a 256 -c SHA256SUMS` on macOS. If you downloaded a single archive, check just its line.

```sh
grep '  factory-0.5.0-darwin-arm64.tar.gz$' SHA256SUMS | shasum -a 256 -c -
```

On Windows, compare the line for your archive with `(Get-FileHash -Algorithm SHA256 factory-0.5.0-windows-x64.zip).Hash`. The installers do this check for you.

Each archive also has a build provenance attestation. With the GitHub CLI, run `gh attestation verify factory-0.5.0-linux-x64.tar.gz --repo agentrail-co/software-factory`.

Darwin builds are signed ad hoc. After verifying a downloaded archive, clear its quarantine attribute before extraction with `xattr -d com.apple.quarantine factory-0.5.0-darwin-arm64.tar.gz`.

## Runtime sources and rebuilding

The standalone CLI includes Bun. See the [Bun 1.4.5 license and relinking instructions](../scripts/release/licenses/bun-1.4.5.txt), the [Bun source at the release commit](https://github.com/oven-sh/bun/tree/a7733435cf40429e3b35c36072769df2052b80f1) and its [pinned WebKit source](https://github.com/oven-sh/WebKit/tree/d6375c72affe0f70222cdcb45012b10f0bf3a9d5). To rebuild with a modified runtime, follow those instructions in the Bun checkout, check out the matching Software Factory tag, and add `"--compile-executable-path=/absolute/path/to/rebuilt/bun"` to the `bun build --compile` arguments in the [build script](../scripts/release/build.ts). Use a rebuilt binary for your host platform and run the host build and smoke test above. Review the bundled dependency notices in the extracted archive.

## Cut a release

Before tagging, review `share/factory/DEPENDENCY_NOTICES.txt` and `share/factory/web/THIRD_PARTY_WEB.md` in the built archives. The build reads the Bun compiler graph and the target-specific Go dependencies. New Bun releases require a matching upstream license file in `scripts/release/licenses/`. Confirm the corresponding sources and relinking instructions for [Bun and its linked libraries](https://bun.com/docs/project/license) are available with the release. Keep the Mac app distribution gate in ADR-0010 separate.

The release workflow is [.github/workflows/release.yml](../.github/workflows/release.yml). A `v<version>` tag builds and drafts; publishing the draft runs the opt-in distribution jobs.

1. **Owner.** Bump the version across `packages/cli/package.json`, `README.md`, `docs/`, `action/`, and `deploy/` in one command:
   ```sh
   bun scripts/release/bump-version.ts <version>
   ```
   Regenerate `bun.lock` with `bun install` when the workspace version changes.
2. **Owner.** Date the `## <version> — YYYY-MM-DD` entry in `CHANGELOG.md` and confirm it describes what actually ships. Audit `README.md` and `docs/` for any new user-facing features or changed behavior since the last tag.
3. **Owner.** Verify `bun run version:check`, `bun run ui:check`, and `bun run license:check` pass, and confirm the archive includes `LICENSE`, `NOTICE`, and `THIRD_PARTY.md` attribution for bundled UI components, npm dependencies, Bun runtime and Go dependencies. See [NOTICE](../NOTICE) and [THIRD_PARTY.md](../THIRD_PARTY.md).
4. **Owner, once.** Verify both active `v*` tag rulesets before the first tag. Only repository admins may create release tags. Block updates and deletions in a separate ruleset with no bypass actors. The workflow is active as soon as it is on `main`.
5. **Owner.** Push the matching `v<version>` tag on a commit in the history of `main`. The workflow verifies `node scripts/release/version-check.ts`, builds all eight archives on `macos-15` (Darwin), `ubuntu-latest` (glibc and musl Linux) and `windows-latest` (Windows), runs the packaging and installer tests and the host smoke test on each, attests provenance for every `.tar.gz` and `.zip`, and creates a draft release. The draft carries the archives, one combined `SHA256SUMS`, the Homebrew formula `factory.rb` and the three Winget manifests (also kept as the `factory-package-manifests` workflow artifact). A manual run must target the same existing tag.
6. **Owner.** Review the draft, verify all eight archives, their checksum file and attestations, then publish the draft.
7. **Automatic, opt-in.** Publishing the draft triggers the jobs below. Each runs only when its repository variable is `true`, so forks and unconfigured repositories skip it.

| Variable | Job | Setup it needs |
| --- | --- | --- |
| `ENABLE_GHCR_PUBLISH` | Builds `Dockerfile.runner` natively on amd64 and arm64 runners, pushes `ghcr.io/agentrail-co/factory-runner:<version>-<arch>`, then combines them into `:<version>` and, for a full release, `:latest` | Allow the workflow's `GITHUB_TOKEN` to write the `factory-runner` package |
| `ENABLE_NPM_PUBLISH` | Downloads and re-verifies the published archives, stages them with `scripts/release/npm-stage.ts` and publishes `agentrail-factory` and its eight platform packages with `scripts/release/npm-publish.ts --provenance` (dist-tag `next` for a prerelease) | Verify ownership of all nine names and configure npm Trusted Publishing for each package with this repository and `release.yml` |
| `ENABLE_HOMEBREW_PUBLISH` | Opens a pull request on `agentrail-co/homebrew-tap` that writes `Formula/factory.rb` (full releases only) | Secret `HOMEBREW_TAP_TOKEN`: a fine-grained token with contents and pull request write access to the tap only |

8. **Owner.** Winget submissions are manual for now. Copy the three manifests from the release into a fork of `microsoft/winget-pkgs` under `manifests/a/Agentrail/Factory/<version>/`, validate them with `winget validate`, and open the pull request.
9. **Owner.** Deploy the [reviewed installer and schema snapshot](../deploy/agentrail-get/README.md). Check that `https://get.agentrail.co` and `https://get.agentrail.co/install.ps1` serve the installers from the tagged commit, and that they install the release you just published. Also update post-release channel pins once published: `FACTORY_VERSION` and `FACTORY_SHA256` in `docs/examples/gitlab-ci/.gitlab-ci.yml` from `SHA256SUMS`, `ghcr.io/agentrail-co/factory-runner:<version>` (both the `image:` lines and the `docker buildx imagetools inspect` comments) in `deploy/runner/docker-compose.yml` and `deploy/runner/kubernetes/deployment.yaml` (when `ENABLE_GHCR_PUBLISH` publishes the runner image), and the Mac `.dmg` links in `README.md` or npm version note if those channels were updated.

> **Automated release prep & post-release safety net:** Maintainers can run a scheduled release-prep agent (Mon/Thu) that checks commits since the last `v*` tag, runs `bump-version.ts`, updates `CHANGELOG.md`, audits docs, runs `bun run lint`, `bun run version:check`, `bun run ui:check`, `bun run license:check`, and `bun test scripts/release`, and opens a Draft PR (never merging, tagging, or publishing). Post-release and `Release` workflow-failure webhooks can independently verify published checksums/docs and open fix PRs if anything is missed.

## Mac app DMG

The macOS desktop app (`apps/mac`) is packaged separately from the CLI archives and is currently **Apple Silicon (`arm64`) only**. With all signing and notarization variables unset, the build is **ad-hoc signed** for local testing only:

```sh
bun install --frozen-lockfile
bun run --cwd apps/mac build
```

This writes `apps/mac/build/electron/mac-arm64/Agentrail Factory.app`, `apps/mac/build/electron/Agentrail Factory.dmg`, and the updater ZIP. When attaching an ad-hoc DMG to a GitHub Release, include the quarantine command in the release notes so Gatekeeper allows launching it after download:

```sh
xattr -dr com.apple.quarantine "/Applications/Agentrail Factory.app"
```

## macOS notarization

A signed and notarized DMG needs an Apple Developer membership, a **Developer ID Application** certificate in the login Keychain (only the Account Holder can create one), and notarization credentials. Store the credentials in the Keychain once, with an App Store Connect team API key:

```sh
xcrun notarytool store-credentials factory-notary --key AuthKey_XXXX.p8 --key-id XXXX --issuer <issuer ID>
```

Then build with both Electron signing variables set (omit the `Developer ID Application:` prefix from `CSC_NAME`, and make sure legacy `ELECTROBUN_DEVELOPER_ID` / `MAC_NOTARY_PROFILE` are unset — `apps/mac/scripts/sign.ts` fails closed if legacy or incomplete signing variables are present):

```sh
export CSC_NAME="Name (TEAMID)"   # security find-identity -v -p codesigning
export APPLE_KEYCHAIN_PROFILE=factory-notary
bun run --cwd apps/mac build
```

`apps/mac/scripts/sign.ts` verifies the signed app bundle, its notarization ticket, and Gatekeeper assessment, then submits and staples the signed DMG ([ADR-0030](decisions/0030-desktop-daemon-and-electron-shell.md)). Check the result before publishing it, then open a downloaded copy on another Mac and click a notification:

```sh
out="apps/mac/build/electron"
app="$out/mac-arm64/Agentrail Factory.app"
codesign --verify --deep --strict "$app"
xcrun stapler validate "$app"
spctl --assess --type execute --verbose "$app"
xcrun stapler validate "$out/Agentrail Factory.dmg"
```
