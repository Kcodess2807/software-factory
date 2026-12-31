/** Test executable for the red-team fixture. The public CLI must not opt in on its own. */
import { createPtyManager } from "../src/index.ts";
import { until } from "./support.ts";

const [stateDir, repoRoot, ...command] = process.argv.slice(2);
if (!stateDir || !repoRoot || !command.length)
  throw new Error("expected state directory, checkout and command");
const manager = createPtyManager({ stateDir, enableLocalOsSandbox: true });
try {
  const input = { repoRoot, worktreePath: repoRoot, command, mode: "sandbox" as const };
  if (manager.create({ ...input, origin: "webhook" }).ok) throw new Error("accepted a webhook");
  const result = manager.create({ ...input, origin: "owner" });
  if (!result.ok) throw new Error(result.error);
  const { id } = result.value;
  await until("subscription exit", () => manager.get(id)?.status === "exited", 15000);
  process.stdout.write(JSON.stringify(manager.get(id)));
} finally {
  await manager.close();
}
