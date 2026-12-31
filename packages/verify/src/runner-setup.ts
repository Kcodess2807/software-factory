import type { RunnerSpec } from "@agentrail/contracts";

/**
 * Copies every node_modules tree under `dir` (the root's and each workspace's) into the checkout
 * at the same paths. It does nothing when `dir` is missing or holds no node_modules, and never
 * overwrites a file the checkout already has (GNU tar's --skip-old-files: the runner images are
 * Debian). bash's errexit and pipefail make a failing find or either tar fail the step.
 */
export function copyNodeModules(dir: "/opt/factory-ci" | "/opt/deps"): string {
  return `if [ -d ${dir} ]; then bash -euo pipefail -c 'dirs=$(cd ${dir} && find . -name node_modules -prune -type d); [ -z "$dirs" ] || (cd ${dir} && printf "%s\\n" "$dirs" | tar -cf - -T -) | tar -xf - --skip-old-files'; fi`;
}

// The repository's original factory-ci runner predates the generated setup.
const legacyBunSetup =
  "(cd /opt/factory-ci && find . -name node_modules -prune -type d | tar -cf - -T -) | tar -xf -";

const bunInstall =
  "if [ -f bun.lock ] || [ -f bun.lockb ]; then bun install --frozen-lockfile --ignore-scripts; fi";
// Match init's packageManager precedence. A stale lockfile from an earlier
// package manager must not switch the installer for a declared project.
const nodeInstall = `pm=""
if [ -f package.json ]; then
  pm=$(node -p 'String(JSON.parse(require("node:fs").readFileSync("package.json", "utf8")).packageManager || "").match(/^(npm|pnpm|yarn)@[0-9]/)?.[1] || ""') || exit 1
fi
if [ "\${pm:-pnpm}" = pnpm ] && [ -f pnpm-lock.yaml ]; then
  pnpm install --frozen-lockfile --ignore-scripts
elif [ "\${pm:-yarn}" = yarn ] && [ -f yarn.lock ]; then
  if grep -q '^__metadata:' yarn.lock; then
    YARN_ENABLE_SCRIPTS=false yarn install --immutable --mode=skip-build
  else
    yarn install --frozen-lockfile --ignore-scripts
  fi
elif [ "\${pm:-npm}" = npm ] && { [ -f package-lock.json ] || [ -f npm-shrinkwrap.json ]; }; then
  npm ci --ignore-scripts --no-audit --no-fund
fi`;

// Only substitute known image-copy steps. Keep custom setup intact and install
// from the verified checkout, never the operator's working tree or node_modules.
export function localRunner(spec: RunnerSpec): RunnerSpec {
  if (!spec.setup?.length) return spec;
  return {
    ...spec,
    setup: spec.setup.map((step) => {
      if (step === legacyBunSetup || step === copyNodeModules("/opt/factory-ci")) return bunInstall;
      if (step === copyNodeModules("/opt/deps")) return nodeInstall;
      return step;
    }),
  };
}
