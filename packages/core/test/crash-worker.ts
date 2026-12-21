import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { openPostgres, openSqlite } from "@agentrail/store";
import { engine } from "../src/index.ts";
import { sqliteOpen } from "./stores.ts";
import { command, toy } from "./toy.ts";

const [dir, backend, schema, stop] = process.argv.slice(2);
if (!dir) throw Error("missing test directory");
// stdout is a barrier. The parent sends SIGKILL while the child is parked.
async function checkpoint(name: string) {
  if (stop !== name) return;
  process.stdout.write(`READY ${name}\n`);
  await new Promise(() => setInterval(() => {}, 60000));
}
const db =
  backend === "sqlite"
    ? await openSqlite(sqliteOpen, join(dir, "factory.db"))
    : await openPostgres({
        connectionString: process.env.SF_TEST_POSTGRES_URL,
        options: `-c search_path=${schema}`,
      });
const app = engine(
  {
    close: () => db.close(),
    transaction: (work) =>
      db.transaction(async (tx) => {
        const result = await work(tx);
        await checkpoint("before-commit");
        return result;
      }),
  },
  "test",
  toy,
  () => (stop === "recover" ? 1000 : 100),
);
try {
  const receipt = await app.handle(command("submit", 1));
  if (!receipt.ok) throw Error(receipt.error);
  await checkpoint("command-committed");
  await app.dispatch(async ({ key }) => {
    appendFileSync(join(dir, "attempts"), "attempt\n");
    await checkpoint("claimed");
    // The receiver's observable side effect IS directory creation. mkdir
    // atomically performs it once; EEXIST recovers the same result on retry.
    try {
      mkdirSync(join(dir, encodeURIComponent(key)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    await checkpoint("receiver-committed");
    return key;
  }, 10);
  await checkpoint("result-committed");
  if (stop === "recover") {
    await app.fireTimer();
    process.stdout.write(
      JSON.stringify({ history: await app.history(), replay: await app.replay() }),
    );
  }
} finally {
  await db.close();
}
