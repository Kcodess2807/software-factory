import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  API_ROUTES,
  isPlainClosedRecord,
  isRepositoryRelativePath,
  isSha256,
  type WorktreeConfigView,
  type WorktreeHookConfig,
} from "@agentrail/contracts";
import { hashBytes } from "@agentrail/workflow";
import type { Hono } from "hono";
import { isScalar, parseDocument, visit } from "yaml";
import type { jsonBody as bodyFn, error as errorFn } from "./app.ts";
import { mayWriteConfig } from "./config-routes.ts";
import type { ServerEnv } from "./team.ts";

// Match the daemon's closed hook schema. In particular .git must never be a copy destination.
function safePath(value: unknown): value is string {
  return (
    isRepositoryRelativePath(value) &&
    !!value.trim() &&
    !/[\r\n]/.test(value) &&
    !/^\.git(?:\/|$)/i.test(value)
  );
}
function paths(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 64 && value.every(safePath);
}

function parseHooks(text: string): WorktreeHookConfig | undefined {
  const doc = parseDocument(text, { schema: "failsafe" });
  if (doc.errors.length || doc.warnings.length) return;
  let unsupported = false;
  visit(doc, (_key, node) => {
    // Do not turn previously unsupported multiline YAML into executable commands.
    if (
      isScalar(node) &&
      (node.type === "BLOCK_FOLDED" ||
        node.type === "BLOCK_LITERAL" ||
        (node.range && /[\r\n]/.test(text.slice(node.range[0], node.range[1]))))
    )
      unsupported = true;
    if (
      node &&
      typeof node === "object" &&
      (("tag" in node && node.tag) || ("anchor" in node && node.anchor))
    )
      unsupported = true;
  });
  if (unsupported) return;
  const raw: unknown = text.trimStart().startsWith("{")
    ? JSON.parse(text)
    : (doc.toJS({ maxAliasCount: 0 }) ?? {});
  if (!isPlainClosedRecord(raw, [], ["postCreate", "preRemove", "envCopy", "sharedCaches"])) return;
  const config: WorktreeHookConfig = {};
  for (const key of ["postCreate", "preRemove"] as const) {
    const commands = raw[key];
    if (commands === undefined) continue;
    if (
      !Array.isArray(commands) ||
      commands.length > 64 ||
      commands.some(
        (v) => typeof v !== "string" || !v.trim() || v.length > 4096 || v.includes("\0"),
      )
    )
      return;
    config[key] = commands;
  }
  if (raw.envCopy !== undefined) {
    if (!paths(raw.envCopy)) return;
    config.envCopy = raw.envCopy;
  }
  if (raw.sharedCaches !== undefined) {
    if (!Array.isArray(raw.sharedCaches) || raw.sharedCaches.length > 64) return;
    config.sharedCaches = [];
    for (const entry of raw.sharedCaches) {
      const cache: unknown = typeof entry === "string" ? { path: entry } : entry;
      if (!isPlainClosedRecord(cache, ["path"], ["strategy"]) || !safePath(cache.path)) return;
      const { strategy } = cache;
      if (
        strategy !== undefined &&
        strategy !== "cow" &&
        strategy !== "symlink" &&
        strategy !== "copy"
      )
        return;
      config.sharedCaches.push({ path: cache.path, ...(strategy ? { strategy } : {}) });
    }
  }
  return config;
}

function read(root: string): WorktreeConfigView | undefined {
  const dir = lstatSync(root, { throwIfNoEntry: false });
  if (dir && !dir.isDirectory()) return;
  const file = join(root, "worktree.yaml");
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return { config: {}, digest: null };
  if (!info.isFile()) return;
  try {
    const bytes = readFileSync(file);
    const config = parseHooks(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (config) return { config, digest: hashBytes(bytes) };
  } catch {
    return;
  }
}

export function worktreeRoutes(
  app: Hono<ServerEnv>,
  {
    factoryRoot: root,
    writable,
    replica,
    error,
    jsonBody,
  }: {
    factoryRoot: string | undefined;
    writable: boolean;
    replica: boolean;
    error: typeof errorFn;
    jsonBody: typeof bodyFn;
  },
) {
  app.get(API_ROUTES.worktreeConfig, (c) => {
    if (!root) return error(c, 404, "worktree config unavailable");
    const view = read(root);
    return view ? c.json(view) : error(c, 422, "invalid worktree config");
  });
  app.put(API_ROUTES.worktreeConfig, async (c) => {
    const refusal = mayWriteConfig(c, replica);
    if (refusal) return refusal;
    if (!writable || !root) return error(c, 403, "configuration studio is read-only");
    const body = await jsonBody(c, 512 * 1024);
    if (!body.ok) return body.response;
    const value = body.value;
    if (
      !isPlainClosedRecord(value, ["envCopy", "expectedDigest"]) ||
      !paths(value.envCopy) ||
      (value.expectedDigest !== null && !isSha256(value.expectedDigest))
    )
      return error(c, 400, "invalid envCopy or expectedDigest");
    const conflict = () => error(c, 409, "worktree config changed, reload before saving");
    if (existsSync(join(dirname(root), ".factory-write-lock"))) return conflict();
    const view = read(root);
    if (!view) return error(c, 422, "invalid worktree config");
    if (view.digest !== value.expectedDigest) return conflict();
    const config = { ...view.config, envCopy: value.envCopy };
    // JSON is also YAML, and preserves quoted shell commands exactly in the daemon's reader.
    const content = JSON.stringify(config, null, 2) + "\n";
    mkdirSync(root, { recursive: true });
    const temp = join(root, `.worktree-${randomUUID()}`);
    try {
      writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
      if (read(root)?.digest !== view.digest) return conflict();
      renameSync(temp, join(root, "worktree.yaml"));
    } finally {
      rmSync(temp, { force: true });
    }
    return c.json({ config, digest: hashBytes(content) } satisfies WorktreeConfigView);
  });
}
