import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const script = "scripts/affectui-check.ts";
const ui = "src/components/ui/";
const host = "https://www.affectui.com";
const registry = `${host}/r/`;
const button = { path: `${ui}button.tsx`, sha256: createHash("sha256").update("").digest("hex") };
let root: string;

function write(path: string, text = "") {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function check() {
  return spawnSync(process.execPath, [join(root, script)], { encoding: "utf8" });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sf-ui-inventory-"));
  mkdirSync(join(root, "scripts"));
  copyFileSync(fileURLToPath(new URL(`../${script}`, import.meta.url)), join(root, script));
  write("affectui.json", JSON.stringify({ registry: `${registry}{name}.json`, free: ["button"] }));
  write(
    "affectui.lock.json",
    JSON.stringify({
      button: { tier: "free", files: [button] },
    }),
  );
  write(`${ui}button.tsx`);
  write(`${ui}agent-ledger.tsx`);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

it("accepts locked files, exact legacy paths, original components and free registry URLs", () => {
  write("src/components/factory/new.tsx", `${registry}button.json?revision=1`);
  const result = check();
  expect(result.status, result.stderr).toBe(0);
});

it("scans source, tests, scripts, hidden files and public assets without echoing their contents", () => {
  const paths = {
    "src/feature.ts": ["affectUI", "Pro"].join(" "),
    "test/sample.ts": `${host}/license`,
    "scripts/helper.ts": `${host}/pro`,
    "public/index.html": ["AFFECTUI", "TOKEN"].join("_"),
    ".hidden": `${registry}unlisted`,
    "README.md": `${registry}button-extra.json`,
    "subdomain.txt": ["pro", "affectui", "com"].join("."),
    "components.txt": `${host}/components/pro/`,
    "slashes.txt": `${host}//pro`,
    "encoded.txt": `${host}/%70ro`,
    "hyphen.txt": ["affectUI", "Pro"].join("-"),
    "joined.txt": ["affectUI", "Pro"].join(""),
    "package.txt": ["@affectui", "unlisted"].join("/"),
    "dynamic.txt": `"${registry}" + "unlisted.json"`,
  };
  for (const [name, text] of Object.entries(paths)) write(name, text);
  const result = check();
  expect(result.status).toBe(1);
  for (const [name, text] of Object.entries(paths)) {
    expect(result.stderr).toContain(`${name}:`);
    expect(result.stderr).not.toContain(text);
  }
});

it("rejects all undeclared files, even below nested folders with a legacy or locked basename", () => {
  const names = ["new.tsx", ".hidden", "nested/agent-ledger.tsx", "nested/button.tsx"];
  for (const name of names) write(ui + name);
  const result = check();
  expect(result.status).toBe(1);
  for (const name of names) expect(result.stderr).toContain(`${ui}${name}:`);
});

it("checks both sides of the inventory and still detects missing locked files", () => {
  write("affectui.json", JSON.stringify({ free: ["button", "badge", "card"], pro: ["extra"] }));
  write(
    "affectui.lock.json",
    JSON.stringify({
      button: { tier: "paid", files: [button] },
      card: { tier: "free", files: [{ ...button, path: `${ui}card.tsx` }] },
      unknown: { tier: "free", files: [button] },
    }),
  );
  const result = check();
  expect(result.status).toBe(1);
  for (const reason of [
    "only free",
    "missing lock entry",
    "unexpected item button",
    "unknown",
    "missing src/components/ui/card.tsx",
  ])
    expect(result.stderr).toContain(reason);
});

it("detects a modified locked file even without a registry marker", () => {
  write(button.path, "changed");
  const result = check();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("does not match locked sha256");
});

it("rejects new slugs even when declared as free in both inventories", () => {
  write("affectui.json", JSON.stringify({ free: ["button", "unlisted"] }));
  write(
    "affectui.lock.json",
    JSON.stringify({
      button: { tier: "free", files: [button] },
      unlisted: { tier: "free", files: [{ ...button, path: `${ui}unlisted.tsx` }] },
    }),
  );
  write(`${ui}unlisted.tsx`);
  const result = check();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("unapproved item unlisted");
});

it("rejects multiple files or a substituted path under an approved slug", () => {
  write("affectui.json", JSON.stringify({ free: ["button", "badge"] }));
  const other = { ...button, path: `${ui}other.tsx` };
  write(other.path);
  write(
    "affectui.lock.json",
    JSON.stringify({
      button: { tier: "free", files: [button, other] },
      badge: { tier: "free", files: [other] },
    }),
  );
  const result = check();
  expect(result.status).toBe(1);
  for (const slug of ["button", "badge"])
    expect(result.stderr).toContain(`${slug} must own exactly`);
});
