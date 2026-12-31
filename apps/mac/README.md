# Agentrail Factory for macOS

The [Electron shell](../../docs/decisions/0030-desktop-daemon-and-electron-shell.md) runs the same web app as the CLI. It supervises the engine (`factory up`) and starts or reattaches to the local workspace daemon (`factory daemon`, also called `factoryd`). The daemon owns terminals and worktrees.

## Run from a checkout

Use Node 24, Bun 1.4.5 or newer and Go with automatic toolchain downloads for `factory-net`. Run these commands from the repository root. The first launch fetches Electron 45.4.1 using `bunx`. Packaging also fetches electron-builder 26.18.0.

```sh
bun install --frozen-lockfile
bun run web:build
bun run --cwd apps/mac dev --demo
# Or use a local Git project
bun run --cwd apps/mac dev --project-dir "$PWD"
```

`dev` and `electron:dev` bundle the shell and start Electron. They build the web app when its output is missing. Rerun `bun run web:build` after web edits. `electron:build` only creates the bundles in `electron/dist`. To isolate a dev run, set `AGENTRAIL_DESKTOP_SUPPORT` to a fresh directory before launching.

## Repositories and connections

Choose **File → Add Repository…** or **Add repository** in the local workspace. Paste an absolute path or a path starting with `~/`, drop a folder, select a recent worktree under `~/.t3/worktrees`, or use **Browse…** to see hidden folders. Confirm the folder in the sheet. The main process resolves symlinks, checks for a `.git` directory or file, and registers the canonical root once. Suggestions alone grant no access.

- **Solo** runs `factory up --agents --local` in the initialized checkout. It needs a commit at HEAD and configuration from `factory init`. An explicit `--project-dir` takes priority. Otherwise the first initialized repository becomes active. Adding more repositories makes them available in the workspace and leaves running agents alone. To change the active checkout, restart with `--project-dir`. On a first interactive launch without an initialized project, the picker opens over the existing Solo store. A login launch or restored layout skips the picker. Adding the first initialized checkout restarts the engine with local agents enabled. Check for `agents` in `GET /api/v0/health` at the engine URL in `status.json`.
- **Demo** uses `factory up --demo` with an in-memory engine. Select **Use Demo Data** in the tray menu or pass `--demo`.
- **Coordinator** runs `factory up --agents --serve-workers` with the project's team state. **Replica** attaches to a running read-only replica. The shell uses the private owner socket for both. Without a mode flag, state containing replica or coordinator metadata selects the corresponding mode.
- **Remote** attaches to the team coordinator. Its inbox, runs and quick launch remain remote. **Open Workspace** loads the bundled UI from a separate local loopback engine with its own store. The workspace talks to this Mac's daemon. The coordinator's pages cannot call the daemon or add repositories. Use HTTPS outside loopback and private Tailscale addresses.
- **Hosted** uses **Sign In to Hosted…** and a device session. It requires HTTPS except on loopback. Select a workspace in the popover or choose **Switch to Local Solo** to return. Hosted pages have no local terminal access.

```sh
bun run --cwd apps/mac dev --mode coordinator --project-dir "$PWD" --state-dir "$PWD/.factory-local"
bun run --cwd apps/mac dev --replica --state-dir /path/to/replica
bun run --cwd apps/mac dev --mode remote --coordinator-url https://factory.example.com
bun run --cwd apps/mac dev --hosted-url http://127.0.0.1:8787
```

For an installed app, put the same arguments in the `connectionArgs` array in `settings.json` and restart. Use absolute paths.

New repositories start with `directLocal: false`. The bridge defaults new sessions to `sandbox`. An OS-isolated local subscription session needs no Direct Local grant. Only choose **Allow Direct Local** for intentionally unsandboxed execution as your account. The warning applies per repository. The menu bar uses the daemon's reported trust tier. See [dogfooding](../../docs/dogfooding.md) for how subscription and API-key runs differ.

### Existing Solo history

Solo uses the existing `state/factory.sqlite` before and after agents start. An explicit `--state-dir` overrides that directory in both cases. Once a local engine binds a store to a checkout, start a different project with both `--project-dir` and a separate `--state-dir`. If initialization fails, the app reports the error and reopens the same store without agents. You can still use the workspace. Check that the checkout has a commit and a valid `.factory/factory.yaml`, then choose **Restart Engine** from the tray.

The workspace Git operations require a matching daemon with the repository, diff, stage, unstage, signed-off commit, gates, push and draft PR routes. If an older daemon survives an upgrade, finish its sessions and choose **Stop AgentRail and All Sessions…** before relaunching. A missing route or rejected sign-off must be resolved by updating the daemon. Do not retry a commit without its requested sign-off.

## Windows, sessions and files

The menu bar shows the inbox count. Click it or press Option+Space to open the popover. Open restores the primary window's route. Selecting a notification, run or session opens its own target. Right-click the tray for **Open Workspace**, **Restart Engine** or **Show Log**. Closing a window leaves the app running.

Installed settings live in `~/Library/Application Support/co.agentrail.factory/` (development uses `co.agentrail.factory.dev`). The shell saves layout in `windows.json`, engine and daemon status in `status.json`, and repository grants in `repos.json`. Logs live under `~/Library/Logs/Agentrail Factory/`. The preload exposes a fixed list of operations to isolated pages. The main process checks each caller, supplies the daemon token and stores credentials using Keychain-backed `safeStorage`.

By default, quitting stops the engine and leaves reattachable daemon sessions running. Set `"keepSessions": false` or choose **Stop AgentRail and All Sessions…** to end them. On an installed signed app, `"launchAtLogin": true` requests registration through Electron's main app login item. Set it to false to unregister. Omitting it leaves login items alone. Check **System Settings → General → Login Items** for pending approval.

## Package, sign and verify

The Mac target is Apple silicon, macOS 14 or later. With all signing and update variables unset, the following commands create an ad-hoc build for local testing. Do not distribute it.

```sh
bun run --cwd apps/mac build --dir    # app only
bun run --cwd apps/mac build          # app, DMG and updater ZIP
```

`electron:package` is an alias for `build`. Output is under `apps/mac/build/electron/`. The app includes the compiled CLI, its `factory-net` Git proxy, web assets and release settings. Packaging never publishes artifacts.

For a release, install the Developer ID Application certificate and store notarization credentials in Keychain with `xcrun notarytool store-credentials`. Set both variables. Remove legacy signing variables, including `ELECTROBUN_DEVELOPER_ID` and `MAC_NOTARY_PROFILE`. Blank or incomplete signing settings fail the build. Omit the certificate type prefix from `CSC_NAME`.

```sh
export CSC_NAME="Example Organization (TEAMID)"
export APPLE_KEYCHAIN_PROFILE="factory-notary"
bun run --cwd apps/mac build
out="apps/mac/build/electron"
app="$out/mac-arm64/Agentrail Factory.app"
codesign --verify --deep --strict "$app"
xcrun stapler validate "$app"
spctl --assess --type execute --verbose "$app"
xcrun stapler validate "$out/Agentrail Factory.dmg"
```

The release script requires signing, checks the app's ticket and Gatekeeper assessment, and submits and staples the signed DMG. Before publishing, test a quarantined download on another Mac with Gatekeeper enabled. Install in Applications and check notification clicks, launch at login, and `agentrail://inbox`. Development uses `agentrail-dev://`.

Updates are off unless the signed build sets both `AGENTRAIL_UPDATE_MANIFEST_URL` (HTTPS) and `AGENTRAIL_UPDATE_PUBLIC_KEY` (Ed25519 public PEM). Never bundle a private key. The updater verifies the manifest signature and ZIP digest before handing the ZIP to the macOS updater. The app checks at startup, every six hours, and on **Check for Updates…**. Validate update installation on a signed build before enabling the feed.

## Check the shell

```sh
bun run test apps/mac/test
bun test apps/mac/test
bun run --cwd apps/mac electron:typecheck
```

The local shim covers the Electron APIs used here. To also check against Electron's published types without downloading the binary, run from the repository root.

```sh
dir=$(mktemp -d) && npm install --prefix "$dir" --ignore-scripts electron@45.4.1
cat > "$dir/tsconfig.json" <<EOF_TYPES
{ "extends": "$PWD/apps/mac/electron/tsconfig.json",
  "compilerOptions": { "typeRoots": ["$PWD/node_modules/@types"],
    "paths": { "electron": ["$dir/node_modules/electron/electron.d.ts"] } },
  "include": ["$PWD/apps/mac/electron/*.ts"], "exclude": ["$PWD/apps/mac/electron/electron-shim.d.ts"] }
EOF_TYPES
bunx tsc -p "$dir/tsconfig.json"
```
