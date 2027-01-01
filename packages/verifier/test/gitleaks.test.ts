import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GITLEAKS_DOCKER_IMAGE, scannerBinary } from "../src/gitleaks.ts";

const original = {
  PATH: process.env.PATH,
  FACTORY_GITLEAKS_PATH: process.env.FACTORY_GITLEAKS_PATH,
};
const dirs: string[] = [];
function paths() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "sf-p1-04-scanner-"));
  dirs.push(dir);
  process.env.PATH = dir;
  delete process.env.FACTORY_GITLEAKS_PATH;
  writeFileSync(join(dir, "gitleaks"), "#!/bin/sh\ntouch ran-unpinned\n", { mode: 0o755 });
  return dir;
}
afterEach(() => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

describe("local gitleaks", () => {
  it("fails closed on an invalid explicit path before considering Docker", async () => {
    const dir = paths();
    process.env.FACTORY_GITLEAKS_PATH = join(dir, "gitleaks");
    await expect(scannerBinary("local", new AbortController().signal)).rejects.toThrow(
      /checksum.*scripts\/ci\/install-gitleaks.sh/,
    );
  });

  it("skips unpinned PATH tools and gives the pinned installer when Docker is absent", async () => {
    paths();
    await expect(scannerBinary("local", new AbortController().signal)).rejects.toThrow(
      /scripts\/ci\/install-gitleaks.sh/,
    );
  });

  it("runs inside the pinned image with only the staged inputs and no network", async () => {
    const dir = paths();
    writeFileSync(
      join(dir, "docker"),
      `#!/bin/sh
if [ "$1" = info ]; then exit 0; fi
printf '%s\\n' "$@" > args
echo '[]'
`,
      { mode: 0o755 },
    );
    const launcher = await scannerBinary(
      "local",
      new AbortController().signal,
      undefined,
      "sf-p1-04",
    );
    const control = join(dir, "control");
    mkdirSync(control);
    const path = join(control, "gitleaks");
    writeFileSync(path, launcher, { mode: 0o700 });
    execFileSync(
      path,
      [
        "dir",
        join(dir, "input"),
        "--config",
        join(control, "rules.toml"),
        "--report-path",
        join(control, "raw.json"),
      ],
      { cwd: control, env: { PATH: "/usr/bin:/bin" } },
    );
    const args = readFileSync(join(control, "args"), "utf8").trim().split("\n");
    expect(args.slice(0, 4)).toEqual(["run", "--rm", "--network", "none"]);
    expect(args).toContain(`${dir}:/repo:ro`);
    expect(args.slice(-7)).toEqual([
      GITLEAKS_DOCKER_IMAGE,
      "dir",
      "input",
      "--config",
      "control/rules.toml",
      "--report-path",
      "-",
    ]);
    expect(readFileSync(join(control, "raw.json"), "utf8")).toBe("[]\n");
    expect(existsSync(join(control, "ran-unpinned"))).toBe(false);
  });
});
