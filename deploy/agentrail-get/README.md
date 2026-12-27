# get.agentrail.co and schemas.agentrail.co

[vercel.json](vercel.json) configures the Vercel project behind both hostnames. Both hostnames serve a static snapshot built from a reviewed commit. This works with a private source repository. The installer still needs public release archives and checksums, or a configured mirror.

| URL | File in this repository |
| --- | --- |
| `https://get.agentrail.co/` | [install/install.sh](../../install/install.sh) |
| `https://get.agentrail.co/install.ps1` | [install/install.ps1](../../install/install.ps1) |
| `https://schemas.agentrail.co/factory/v1beta1/<file>` | [schemas/v1beta1/](../../schemas/v1beta1/)`<file>` |
| `https://schemas.agentrail.co/packs/perf/v1/<file>` | [packs/perf/skills/perf/schemas/](../../packs/perf/skills/perf/schemas/)`<file>` |
| `https://schemas.agentrail.co/packs/design/<file>` | [packs/design/skills/design/schemas/](../../packs/design/skills/design/schemas/)`<file>` |

Only the two scripts and the top-level JSON schemas are staged. Both domains can serve the static paths directly. Only `get.agentrail.co` rewrites its root to `/install.sh`. Every `.json` file is served as `application/schema+json; charset=utf-8` with `Access-Control-Allow-Origin: *`, so editors and browser-based validators can fetch the schemas from other origins. Changes take effect on redeployment.

## Deploy

The project is `agentrail-get` in the Vercel team `agentrail`. Check out the approved release commit in a clean checkout. From the repository root, stage with Node 24 and inspect the output before deploying. The script reads Git objects from `HEAD` and recreates this project's ignored `dist/` directory.

The staged installers are pinned to a release version so a plain `curl | sh` or `irm | iex` installs that exact, provenance-verified release rather than a mutable `latest`. `stage.ts` pins to `FACTORY_PIN_VERSION` when set, otherwise the newest release tag reachable from `HEAD`; set it explicitly when staging a tag that is not yet the newest. It prints `Pinned installers to v<version>` (or a warning that it found none and left `latest`) — confirm that before deploying.

```sh
FACTORY_PIN_VERSION=v0.5.0 node deploy/agentrail-get/stage.ts   # or omit to pin the newest reachable tag
cd deploy/agentrail-get
find dist -type f
```

For an authorized deployment, run these commands in the same directory. Repeat staging and deployment for installer and schema updates.

```sh
vercel link --yes --project agentrail-get --scope agentrail   # first time only
vercel deploy --prod --scope agentrail
```

`vercel link` writes `.vercel/` and `.env.local`. Git ignores both; don't commit them.

Both hostnames are CNAME records in the `agentrail.co` zone on AWS Route 53. They point at the target that `vercel domains verify get.agentrail.co --scope agentrail` prints for this project.
