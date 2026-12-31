# Third-party code

Code copied or adapted from other projects. Entries identify upstream revisions or registry content hashes. Release archives include `share/factory/DEPENDENCY_NOTICES.txt` for the CLI, CEL and network helper, and `share/factory/web/THIRD_PARTY_WEB.md` for the web bundle.

| What | Source | Commit | License | Where it lives here |
| ---- | ------ | ------ | ------- | ------------------- |
| affectUI free items (22 components) | https://www.affectui.com/r/{name}.json | hashes in `apps/web/affectui.lock.json` | MIT | `apps/web/src/components/ui/` |
| Bun 1.4.5 runtime notices | https://github.com/oven-sh/bun/blob/bun-v1.4.5/LICENSE.md | `a7733435cf40429e3b35c36072769df2052b80f1` | MIT and linked library licenses including JavaScriptCore | `scripts/release/licenses/bun-1.4.5.txt` |
| saxes 6.0.0 license omitted from the npm tarball | https://github.com/lddubeau/saxes/blob/v6.0.0/LICENSE | `211fa0ebec9b628affc09219199639887174bfc3` | ISC | `scripts/release/licenses/saxes-6.0.0.txt` |
| Go 1.24.1 | https://github.com/golang/go | `339c903a75c3fe936fb4ed6c355d15e6081d6af3` | BSD-3-Clause, IANA zone data public domain | Runtime, standard library and zone data linked into `packages/cel/src/cel.wasm.gz`. Notices in `packages/cel/licenses/`. |
| cel-go v0.32.0 | https://github.com/cel-expr/cel-go | `f2039bc647bca407d882d90436fc8b91bab1ae62` | Apache-2.0 | Parser, checker and evaluator linked into `packages/cel/src/cel.wasm.gz`. License in `packages/cel/licenses/`. |
| CEL spec Go bindings v0.25.1 | https://github.com/cel-expr/cel-spec | `7f3c4c513b42d471d0be9439bf5bde38f45f8404` | Apache-2.0 | Protobuf bindings linked into `packages/cel/src/cel.wasm.gz`. License in `packages/cel/licenses/`. The spike downloads the v0.26.0 suite at `21ec6f4e52e8d694687ff9ed7408d3eccbb955d7` through its Go module. |
| ANTLR Go v4.13.1 | https://github.com/antlr4-go/antlr | `4d7e18847d8881a176db3d7cca909e3f3942a05f` | BSD-3-Clause | Parser runtime linked into `packages/cel/src/cel.wasm.gz`. License in `packages/cel/licenses/`. |
| Go YAML v3.0.4 | https://github.com/yaml/go-yaml | `c3552c15f996075a7634df5159d9161c67bf3d76` | MIT and Apache-2.0 | Dependency of cel-go linked into `packages/cel/src/cel.wasm.gz`. Notices in `packages/cel/licenses/`. |
| Go experimental packages | https://go.googlesource.com/exp | `9b4947da3948bdd8d6ae728bc4ba72b93f61e841` | BSD-3-Clause | Dependency of ANTLR linked into `packages/cel/src/cel.wasm.gz`. Notices in `packages/cel/licenses/`. |
| Google Go API and RPC types | https://github.com/googleapis/go-genproto | `f6391c0de4c7faa7ff952a3e47cf1dd2cdb18aaf` | Apache-2.0 | Protobuf bindings linked into `packages/cel/src/cel.wasm.gz`. License in `packages/cel/licenses/`. |
| Protobuf for Go v1.36.10 | https://go.googlesource.com/protobuf | `f9fa50e26c0ffec610c509850484a5fdecdb26ec` | BSD-3-Clause | Protobuf runtime linked into `packages/cel/src/cel.wasm.gz`. Notices in `packages/cel/licenses/`. |
| Headscale example config (adapted: values trimmed and changed for a local spike) | https://github.com/juanfont/headscale/blob/v0.29.7/config-example.yaml | `c9cf210b8bc84d13177e18b91f555788a44b47b6` (v0.29.7) | BSD-3-Clause, © 2020 Juan Font | `spikes/net/headscale/config.yaml` |
| tsnet test harness: in-process `testcontrol` + DERP setup (about 15 lines, adapted from `startControl`) | https://github.com/tailscale/tailscale/blob/v1.104.7/tsnet/tsnet_test.go | `cbc74fe48ef1b1649f69a4d9a602319427e25102` (v1.104.7) | BSD-3-Clause, © 2020 Tailscale Inc & contributors | `go/factory-net/internal/node/node_integration_test.go` |
| T3 Code recorded Claude Code transcripts (8 scenarios: `simple`, `tool_call_read_only`, `tool_call_denied_write`, `command_output_streaming`, `multi_turn`, `claude_result_is_error`, `usage_limit`, `turn_interrupt`). Only the `emit_inbound` frames were copied, which are Claude Code stream-json stdout lines. They are re-serialized one per line and split per turn, and one recorder-only `permission.request` frame was dropped | https://github.com/pingdotgg/t3code/tree/f9b19a7f855b7e10f057cab6b4bc17ea43188623/apps/server/src/orchestration-v2/testkit/fixtures | f9b19a7f855b7e10f057cab6b4bc17ea43188623 | MIT (notice kept in `packages/harness/fixtures/claude/LICENSE.t3code`) | `packages/harness/fixtures/claude/*.jsonl` (marked `recorded` in `fixtures/manifest.json`) |
| T3 Code `ProviderAdapterV2` interface and `OrchestrationV2ProviderCapabilities` matrix: design adapted, no code copied (rewritten in plain TypeScript, cut down) | https://github.com/pingdotgg/t3code/blob/f9b19a7f855b7e10f057cab6b4bc17ea43188623/packages/provider-core/src/server/ProviderAdapter.ts and .../packages/contracts/src/orchestrationV2.ts | f9b19a7f855b7e10f057cab6b4bc17ea43188623 | MIT | `packages/harness/src/driver.ts`, `packages/harness/src/capabilities.ts` |
| gitleaks (container image, run by the `builtin.secret_scan` gate; not copied into the repo) | https://github.com/gitleaks/gitleaks, image `zricethezav/gitleaks` | pinned by image digest and binary SHA-256 in `packages/verifier/src/gitleaks.ts` | MIT | Pulled at run time into the verifier sandbox |
| Electrobun 2.0.7 (the Mac app shell: launcher, core dylibs, `bspatch`, `zig-zstd`) and the Bun 1.4.4 it bundles; built by Hutch 0.30.0. Downloaded at build time with SHA-256 checks, not copied into the repo | https://github.com/blackboardsh/electrobun | release 2.0.7 (versions pinned in `apps/mac/shell/hutch.config.ts`) | MIT for the npm package and for Bun. Prebuilt Mac app bundles are not distributed yet; the downloaded release archives carry no license file, so upstream binary licensing is gated on confirmation before any Mac DMG release (ADR-0010, condition 5) | Local `apps/mac` source builds only (not committed or distributed) |
| Electron 45.4.1 (the v2 desktop shell runtime; ADR-0030) and the Chromium/Node.js runtime it bundles. Fetched at build/package time by `bunx`, not copied into the repo | https://github.com/electron/electron (tag `v45.4.1`) and Chromium third-party notices (`LICENSES.chromium.html` shipped in Electron release artifacts) | release `45.4.1` (pinned in `apps/mac/scripts/electron-build.ts`) | MIT (Electron); BSD-3-Clause and component licenses listed in `LICENSES.chromium.html` (Chromium, V8, Blink, Skia, BoringSSL, Node.js) | Packaged `apps/mac/electron/` desktop builds only (not committed to git); release packages must ship Electron's `LICENSE` and `LICENSES.chromium.html` alongside the app bundle |

## Headscale

```text
BSD 3-Clause License

Copyright (c) 2020, Juan Font
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its
   contributors may be used to endorse or promote products derived from
   this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## Tailscale

```text
BSD 3-Clause License

Copyright (c) 2020 Tailscale Inc & contributors.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its
   contributors may be used to endorse or promote products derived from
   this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## affectUI free registry components (MIT)

```text
MIT License

Copyright (c) affectUI (https://www.affectui.com)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Electron (MIT) and Chromium third-party notices

Packaged v2 desktop builds (`apps/mac/electron/`, per [ADR-0030](docs/decisions/0030-desktop-daemon-and-electron-shell.md)) bundle Electron 45.4.1 along with its upstream Chromium and Node.js components. Every distributed desktop package retains Electron's `LICENSE` and `LICENSES.chromium.html` files in the application resources directory.

```text
MIT License

Copyright (c) Electron contributors
Copyright (c) 2013-2020 GitHub Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Chromium third-party license notices (BSD-3-Clause and upstream component licenses) are provided in `LICENSES.chromium.html`, distributed in Electron release artifacts at https://github.com/electron/electron/releases/tag/v45.4.1 and https://chromium.googlesource.com/chromium/src/+/main/LICENSE.
