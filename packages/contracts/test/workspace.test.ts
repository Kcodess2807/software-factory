import { expect, it } from "vitest";
import {
  type AwayModePolicy,
  type CiStewardActionRequest,
  type CiStewardStatus,
  type ConfigApplyRequest,
  type ConfigRehearseRequest,
  type ConfigRehearseResponse,
  type DaemonTrustTier,
  type IsolationTier,
  isDaemonTrustTier,
  isSha256,
  type LaunchConfig,
  type PatchSelectionRequest,
  type PatchSelectionResult,
  parsePatchSelectionRequest,
  parseWorktreeCommitRequest,
  type SourceResolveRequest,
  type SourceResolveResponse,
  validate,
  validateRef,
  type WorkItemCreateRequest,
  type WorktreeCommitRequest,
  type WorktreeConfigUpdateRequest,
  type WorktreeConfigView,
} from "../src/index.ts";

it("validates existing and OS-isolated providers through the Pool schema", () => {
  const pool = (isolation: unknown) => ({
    apiVersion: "factory/v1beta1",
    kind: "Pool",
    metadata: { name: "local" },
    spec: { providers: [{ type: "local", isolation }] },
  });
  const tiers: IsolationTier[] = ["microvm", "container", "vm", "direct", "os_sandbox"];
  for (const tier of tiers) expect(validate("Pool", pool(tier)).ok).toBe(true);
  for (const tier of ["sandbox", "local_isolated_subscription", "", null, 1]) {
    const result = validate("Pool", pool(tier));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.pointer).toBe("/spec/providers/0/isolation");
  }
});

it("distinguishes the requested execution tier from daemon modes and isolation mechanisms", () => {
  const legacy: WorkItemCreateRequest = { title: "Review changes" };
  const tiers: DaemonTrustTier[] = [
    "governed",
    "local_isolated_subscription",
    "direct_local",
    "cloud_microvm",
  ];
  expect(legacy.mode).toBeUndefined();
  for (const mode of tiers) {
    const launch: LaunchConfig = {
      mode,
      providerId: "local",
      worktreePath: "/repo",
      sources: ["https://example.com/issues/1"],
    };
    const request: WorkItemCreateRequest = { ...legacy, ...launch };
    expect(isDaemonTrustTier(request.mode)).toBe(true);
  }
  for (const mode of ["sandbox", "ssh", "local_byos", "os_sandbox", null, undefined, {}])
    expect(isDaemonTrustTier(mode)).toBe(false);
});

it("accepts legacy and signed-off commits without accepting hook consent from the client", () => {
  const old: WorktreeCommitRequest = { path: "/repo", message: "Record changes" };
  for (const request of [
    old,
    { ...old, all: true },
    { ...old, all: false, signoff: true },
    { ...old, signoff: false },
  ])
    expect(parseWorktreeCommitRequest(request)).toEqual(request);
  for (const fields of [
    { path: "" },
    { message: " " },
    { message: "a\0b" },
    { all: 1 },
    { signoff: "true" },
    { signoff: undefined },
    { allowHooks: true },
  ])
    expect(parseWorktreeCommitRequest({ ...old, ...fields })).toBeUndefined();
});

const reviewed = {
  runId: "r_1",
  hash: `sha256:${"a".repeat(64)}`,
  baseSha: "b".repeat(40),
  headSha: "c".repeat(40),
};

it("binds hunk selections to the reviewed artifact and allows unstaging or rejecting all", () => {
  const request: PatchSelectionRequest = {
    reviewed,
    acceptedIds: ["one", "two"],
    includedIds: ["two"],
  };
  for (const valid of [
    request,
    { ...request, includedIds: [] },
    { reviewed, acceptedIds: [], includedIds: [] },
    { ...request, reviewed: { ...reviewed, baseSha: "d".repeat(64), headSha: "e".repeat(64) } },
  ])
    expect(parsePatchSelectionRequest(valid)).toEqual(valid);
  for (const bad of [
    { runId: "1" },
    { hash: "a".repeat(64) },
    { baseSha: "deadbee" },
    { headSha: undefined },
    { headSha: "g".repeat(40) },
    { extra: true },
  ])
    expect(
      parsePatchSelectionRequest({ ...request, reviewed: { ...reviewed, ...bad } }),
    ).toBeUndefined();
  for (const bad of [
    { reviewed: null },
    { includedIds: ["other"] },
    { includedIds: ["two", "two"] },
    { acceptedIds: ["two", "two"] },
    { acceptedIds: [" ", "two"] },
    { acceptedIds: Array(1) },
    { includedIds: [1] },
    { patch: "untrusted bytes" },
  ])
    expect(parsePatchSelectionRequest({ ...request, ...bad })).toBeUndefined();
});

it("carries the server revision and artifact together on success", () => {
  const revision = { ...reviewed, hash: `sha256:${"d".repeat(64)}`, headSha: "e".repeat(40) };
  const result: PatchSelectionResult = {
    ok: true,
    revision,
    artifact: {
      name: "patch",
      type: "git/change",
      hash: revision.hash,
      stage: { id: "edit", attempt: 1 },
      createdAt: "2026-12-01T00:00:00Z",
    },
  };
  expect(validateRef("common.schema.json#/$defs/Sha256", result.revision.hash).ok).toBe(true);
  expect(result.artifact.hash).toBe(result.revision.hash);
});

it("keeps the apply digest optional and checks full digests against the schema", () => {
  const legacy: ConfigApplyRequest = {
    files: [{ path: "factory.yaml", content: "kind: Factory" }],
  };
  const guarded: ConfigApplyRequest = { ...legacy, expectedDigest: reviewed.hash };
  expect(legacy.expectedDigest).toBeUndefined();
  for (const digest of [guarded.expectedDigest, "", "sha256:abc", "A".repeat(64), null]) {
    expect(isSha256(digest)).toBe(validateRef("common.schema.json#/$defs/Sha256", digest).ok);
  }
  const view: WorktreeConfigView = {
    config: { envCopy: [".env.example"], postCreate: ["make"] },
    digest: reviewed.hash,
  };
  const update: WorktreeConfigUpdateRequest = { expectedDigest: view.digest, envCopy: [] };
  expect(update).not.toHaveProperty("postCreate");
});

// Pin additive API shapes at compile time, including refusals that would otherwise widen to string.
type Accepts<T, U extends T> = U;
type Rejects<T extends false> = T;
export type WorkspaceWireChecks = [
  Accepts<ConfigRehearseRequest, { title: string }>,
  Accepts<ConfigRehearseResponse, { ok: false; diagnostics: []; changes: []; draft: false }>,
  Accepts<SourceResolveRequest, { repo: string; urls: string[] }>,
  Accepts<SourceResolveResponse["sources"][number]["service"], "github" | "linear" | "sentry">,
  Accepts<
    AwayModePolicy,
    {
      version: string;
      repo: string;
      until: null;
      rules: [{ label: string; effect: "hold"; recipient: null; locked: true }];
      summary: [{ label: string; count: 1; runIds: ["r_1"] }];
      enabled: false;
      notifyChannels: ["mobile_push"];
      allowAutoProceedTiers: ["low"];
      holdProtectedPaths: true;
    }
  >,
  Accepts<
    CiStewardStatus,
    {
      scopeId: string;
      generation: string;
      enabled: false;
      canStop: true;
      canEnable: true;
      state: "paused";
      attempt: 1;
      maxAttempts: 3;
      lastCommitSha: string;
      lastFailureReason: null;
      attempts: [
        {
          number: 1;
          headSha: string;
          artifactHash: null;
          outcome: string;
          summary: string;
          startedAt: string;
          finishedAt: null;
        },
      ];
    }
  >,
  Accepts<CiStewardActionRequest["action"], "pause" | "resume" | "stop">,
  Accepts<CiStewardActionRequest, { scopeId: string; expectedGeneration: string; action: "stop" }>,
  Rejects<{ scopeId: string; action: "resume" } extends CiStewardActionRequest ? true : false>,
  Rejects<"retry" extends CiStewardActionRequest["action"] ? true : false>,
  Rejects<{ title: string; mode: "sandbox" } extends WorkItemCreateRequest ? true : false>,
];
