import { relative } from "node:path";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

// Native four-way sharding grouped the longest CLI recovery and worker files
// on 2 and 4. Move only these outliers, preserving Vitest's normal sort order.
const destinations = new Map([
  ["packages/cli/test/exit-recovery-github.test.ts", 1],
  ["packages/cli/test/exit-recovery-adjuncts.test.ts", 1],
  ["packages/cli/test/serve-workers.test.ts", 3],
]);

class BalancedSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const native = await super.shard(files);
    const shard = this.ctx.config.shard;
    if (shard?.count !== 4) return native;

    const selected = new Set(native);
    for (const file of files) {
      const destination = destinations.get(
        relative(this.ctx.config.root, file.moduleId).replaceAll("\\", "/"),
      );
      if (destination === undefined) continue;
      if (destination === shard.index) selected.add(file);
      else selected.delete(file);
    }
    return [...selected];
  }
}

export default defineConfig({
  test: {
    sequence: { sequencer: BalancedSequencer },
    include: [
      "packages/*/test/**/*.test.ts",
      "packages/*/src/**/*.test.ts",
      "apps/*/test/**/*.test.ts",
      "spikes/*/test/**/*.test.ts",
      "scripts/ci/*.test.ts",
      "scripts/release/version-sync.test.ts",
    ],
    // Spikes whose tests need their own Docker stack run from their run.sh, not here.
    exclude: ["**/node_modules/**", "spikes/gateway/**"],
    passWithNoTests: false,
  },
});
