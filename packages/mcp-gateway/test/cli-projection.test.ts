import { expect, it, vi } from "vitest";
import { projectToolsAsCli } from "../src/index.ts";

const search = {
  name: "docs.search",
  description: "ignored",
  inputSchema: {
    type: "object",
    properties: {
      q: { type: "string" },
      limit: { type: "integer" },
      archived: { type: "boolean" },
      sort: { type: "string", enum: ["date", "name"] },
      tags: { type: "array", items: { type: "string" } },
      scope: { type: "object", properties: { repo: { type: "string" } }, required: ["repo"] },
    },
    required: ["q"],
    additionalProperties: false,
  },
};

it("projects compact typed flags and passes literal data only through the gateway", () => {
  const cli = projectToolsAsCli([search]);
  expect(cli.commands[0]?.flags[0]).toEqual({ name: "q", type: "string", required: true });
  expect(JSON.stringify(cli.commands)).not.toContain("properties");
  const q = "$(echo test); $HOME";
  const gateway = vi.fn(() => "[redacted]");
  expect(
    cli.invoke(
      [
        search.name,
        "--q",
        q,
        "--archived",
        "false",
        "--limit",
        "5",
        "--tags",
        '["new"]',
        "--scope",
        '{"repo":"example"}',
      ],
      gateway,
    ),
  ).toBe("[redacted]");
  expect(gateway).toHaveBeenCalledWith({
    name: search.name,
    arguments: { q, archived: false, limit: 5, tags: ["new"], scope: { repo: "example" } },
  });
});

it("keeps the grant independent of the public index and rejects invalid argv before transport", () => {
  const cli = projectToolsAsCli([search, { name: "ping" }]);
  cli.commands.splice(0, 1, { name: "write", flags: [] });
  const gateway = vi.fn();
  for (const args of [
    [],
    ["write"],
    ["ping", "--flag", "1"],
    [search.name],
    ...[
      ["--unknown", "a"],
      ["--q", "again"],
      ["--limit", "1.1"],
      ["--archived", "1"],
      ["--sort", "title"],
      ["--scope", '{"repo":"r","extra":true}'],
      ["--tags", "[1]"],
      ["--__proto__", "x"],
      ["extra"],
      ["--limit"],
    ].map((rest) => [search.name, "--q", "ok", ...rest]),
  ])
    expect(() => cli.invoke(args, gateway)).toThrow();
  expect(gateway).not.toHaveBeenCalled();
  expect(cli.validate(["ping"]).arguments).toEqual({});
});
it("refuses collisions, unsafe identifiers and unsupported constraints", () => {
  expect(() => projectToolsAsCli([search, search])).toThrow();
  expect(() => projectToolsAsCli([{ name: "x;echo" }])).toThrow();
  expect(() =>
    projectToolsAsCli([{ name: "x", inputSchema: { type: "object", oneOf: [] } }]),
  ).toThrow();
});
