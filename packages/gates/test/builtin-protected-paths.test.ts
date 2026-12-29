import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  createProtectedPathsEvaluator,
  DEFAULT_PROTECTED_PATHS,
  parseGlob,
  parsePathsFile,
} from "../src/index.ts";
import { BASE_SHA, contextFor, fakeReader, file, gate, HEAD_SHA, makeChange } from "./support.ts";

const evaluator = createProtectedPathsEvaluator();
const spec = (fields: Record<string, unknown> = {}) =>
  gate("protected_paths", {
    kind: "builtin.protected_paths",
    enforcement: "hard_mandatory",
    ...fields,
  });
const changing = (...paths: string[]) => makeChange({ files: paths.map((p) => file(p)) });

describe("builtin.protected_paths", () => {
  it("is a static-tier evaluator for its kind", () => {
    expect(evaluator.kinds).toEqual(["builtin.protected_paths"]);
    expect(evaluator.tier).toBe("static");
  });

  it("passes when no changed file matches", async () => {
    const outcome = await evaluator.evaluate(
      contextFor(spec({ paths: ["auth/**", ".factory/**"] }), changing("src/export.ts")),
    );
    expect(outcome).toEqual({
      result: "pass",
      summary: "No protected files touched",
      metrics: { protected_files: 0, patterns: 2 },
    });
  });

  it("protects a folder with brackets in its name", async () => {
    const outcome = await evaluator.evaluate(
      contextFor(
        spec({ paths: ["app/api/checkout/[id]/**"] }),
        changing("app/api/checkout/[id]/route.ts"),
      ),
    );
    expect(outcome.result).toBe("fail");
  });

  it("fails with one finding per protected file, naming the glob that matched", async () => {
    const outcome = await evaluator.evaluate(
      contextFor(
        spec({ paths: ["auth/**", ".github/workflows/**"] }),
        changing("auth/session.ts", "src/export.ts", ".github/workflows/ci.yml"),
      ),
    );
    expect(outcome).toMatchObject({
      result: "fail",
      summary: "2 protected paths changed",
      detail:
        "auth/session.ts  (matches auth/**)\n.github/workflows/ci.yml  (matches .github/workflows/**)",
      reproduce: `git diff --name-only ${BASE_SHA}...${HEAD_SHA}`,
      findings: [
        {
          severity: "high",
          message: "Protected path changed (matches auth/**)",
          path: "auth/session.ts",
        },
        {
          severity: "high",
          message: "Protected path changed (matches .github/workflows/**)",
          path: ".github/workflows/ci.yml",
        },
      ],
      metrics: { protected_files: 2, patterns: 2 },
    });
    expect(outcome.fingerprint).toMatch(/^[a-f0-9]{32}$/);
  });

  it("counts a deleted file, and both sides of a rename", async () => {
    const change = makeChange({
      files: [
        file("billing/old.ts", 0, 40, { status: "removed" }),
        file("src/moved.ts", 0, 0, { status: "renamed", previousPath: "auth/moved.ts" }),
      ],
    });
    const outcome = await evaluator.evaluate(
      contextFor(spec({ paths: ["auth/**", "billing/**"] }), change),
    );
    expect(outcome.result).toBe("fail");
    expect(outcome.findings?.map((f) => f.path)).toEqual(["billing/old.ts", "auth/moved.ts"]);
  });

  it("has the same fingerprint for the same protected files, whatever else changed", async () => {
    const paths = { paths: ["auth/**"] };
    const a = await evaluator.evaluate(contextFor(spec(paths), changing("auth/a.ts", "src/x.ts")));
    const b = await evaluator.evaluate(contextFor(spec(paths), changing("src/y.ts", "auth/a.ts")));
    const c = await evaluator.evaluate(contextFor(spec(paths), changing("auth/b.ts")));
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.fingerprint).not.toBe(c.fingerprint);
  });

  describe("the default set (§5.5)", () => {
    const protectedByDefault = [
      "auth/session.ts",
      "services/api/auth/session.ts",
      "billing/invoice.ts",
      "db/migrations/0042_add_index.sql",
      "infra/prod/main.tf",
      ".github/workflows/ci.yml",
      ".github/actions/setup/action.yml",
      ".gitlab-ci.yml",
      ".circleci/config.yml",
      "Jenkinsfile",
      ".factory/factory.yaml",
      ".factory/gates/protected_paths.yaml",
    ];
    for (const path of protectedByDefault) {
      it(`protects ${path}`, async () => {
        const outcome = await evaluator.evaluate(contextFor(spec(), changing(path)));
        expect(outcome.result).toBe("fail");
      });
    }
    it("leaves ordinary source alone", async () => {
      const outcome = await evaluator.evaluate(
        contextFor(
          spec(),
          changing("src/export.ts", "docs/authentication.md", "README.md", "src/authz.ts"),
        ),
      );
      expect(outcome).toMatchObject({
        result: "pass",
        metrics: { patterns: DEFAULT_PROTECTED_PATHS.length },
      });
    });
    it("covers the paths in examples/policy/protected-paths.txt", () => {
      const example = readFileSync(
        fileURLToPath(new URL("../../../examples/policy/protected-paths.txt", import.meta.url)),
        "utf8",
      );
      const defaults = DEFAULT_PROTECTED_PATHS.map((p) => {
        const parsed = parseGlob(p);
        if (!parsed.ok) throw new Error(parsed.error);
        return parsed.glob;
      });
      for (const pattern of parsePathsFile(example)) {
        const sample = pattern.replace("**", "some/file.txt");
        expect([pattern, defaults.some((g) => g.matches(sample))]).toEqual([pattern, true]);
      }
    });
    it("is not added when the gate names its own paths", async () => {
      // meta.improve protects only part of .factory/, because its proposals edit the rest.
      const outcome = await evaluator.evaluate(
        contextFor(
          spec({ paths: [".factory/mining/**", ".factory/evals/**"] }),
          changing(".factory/workflows/dev.issue-to-pr.yaml"),
        ),
      );
      expect(outcome.result).toBe("pass");
    });
  });

  describe("paths_file", () => {
    const pathsFile = "# One glob per line.\nauth/**\n\n  billing/**  \n# infra/**\n.factory/**\n";
    const reader = fakeReader({
      "base:.factory/policy/protected-paths.txt": pathsFile,
      // The head version unprotects everything. It must not be read.
      "head:.factory/policy/protected-paths.txt": "# nothing is protected any more\n",
    });

    it("reads globs from the file, skipping blank lines and comments", () => {
      expect(parsePathsFile(pathsFile)).toEqual(["auth/**", "billing/**", ".factory/**"]);
    });

    it("reads the file at the base revision, so a change can't unprotect a path it edits", async () => {
      const outcome = await evaluator.evaluate(
        contextFor(
          spec({ paths_file: "policy/protected-paths.txt" }),
          changing("billing/invoice.ts", ".factory/policy/protected-paths.txt", "infra/main.tf"),
          { reader },
        ),
      );
      expect(outcome.result).toBe("fail");
      expect(outcome.findings?.map((f) => f.path)).toEqual([
        "billing/invoice.ts",
        ".factory/policy/protected-paths.txt",
      ]);
    });

    it("adds to `paths` when both are given, as in examples/gates/protected_paths.yaml", async () => {
      const outcome = await evaluator.evaluate(
        contextFor(
          spec({
            paths: [".factory/**", ".github/workflows/**"],
            paths_file: "policy/protected-paths.txt",
          }),
          changing(".github/workflows/ci.yml", "auth/a.ts", "src/a.ts"),
          { reader },
        ),
      );
      expect(outcome.findings?.map((f) => f.path)).toEqual([
        ".github/workflows/ci.yml",
        "auth/a.ts",
      ]);
      expect(outcome.metrics).toEqual({ protected_files: 2, patterns: 4 });
    });

    it("is an error when the file is missing at the base: the gate fails closed", async () => {
      const outcome = await evaluator.evaluate(
        contextFor(spec({ paths_file: "policy/missing.txt" }), changing("src/a.ts"), { reader }),
      );
      expect(outcome).toEqual({
        result: "error",
        summary: ".factory/policy/missing.txt does not exist at the base revision (main)",
      });
    });

    it("is an error when the file lists nothing", async () => {
      const outcome = await evaluator.evaluate(
        contextFor(spec({ paths_file: "policy/empty.txt" }), changing("src/a.ts"), {
          reader: fakeReader({ "base:.factory/policy/empty.txt": "# nothing yet\n" }),
        }),
      );
      expect(outcome).toEqual({ result: "error", summary: "No protected paths are configured" });
    });

    it("refuses a path that leaves .factory/", async () => {
      for (const bad of ["../secrets.txt", "policy/../../x", "/etc/passwd", ""]) {
        const outcome = await evaluator.evaluate(
          contextFor(spec({ paths_file: bad }), changing("src/a.ts"), { reader }),
        );
        expect(outcome.result).toBe("error");
      }
    });
  });

  it("is an error when a glob can't be read, instead of silently not protecting it", async () => {
    const outcome = await evaluator.evaluate(
      contextFor(spec({ paths: ["auth/**", "my secrets/**"] }), changing("src/a.ts")),
    );
    expect(outcome).toEqual({
      result: "error",
      summary: "1 protected-path glob could not be read",
      detail: "my secrets/**: a path glob can't contain whitespace",
    });
  });

  it("is an error when `paths` is not a list of strings", async () => {
    const outcome = await evaluator.evaluate(
      contextFor(spec({ paths: "auth/**" }), changing("auth/a.ts")),
    );
    expect(outcome.result).toBe("error");
  });

  it("caps the findings but keeps every file in the detail and the count", async () => {
    const many = Array.from({ length: 80 }, (_, i) => `auth/file${i}.ts`);
    const outcome = await evaluator.evaluate(
      contextFor(spec({ paths: ["auth/**"] }), changing(...many)),
    );
    expect(outcome.summary).toBe("80 protected paths changed");
    expect(outcome.findings?.length).toBe(50);
    expect(outcome.detail?.split("\n").length).toBe(80);
  });
});
