// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import {
  type AgentrailSimulationParams,
  API_VERSION,
  type EvidenceCard,
  type RunnerService,
  type StageAccessMode,
  validate,
  validateRef,
} from "../src/index.ts";
import { examplesDir, readYaml } from "./support.ts";

const metadata = { name: "review" };
const hash = `sha256:${"a".repeat(64)}`;
const runner = (services: unknown) =>
  validate("Runner", { apiVersion: API_VERSION, kind: "Runner", metadata, spec: { services } });
const gate = (spec: unknown) =>
  validate("Gate", { apiVersion: API_VERSION, kind: "Gate", metadata, spec });

describe("runner and stage policy", () => {
  const db: RunnerService = {
    image: "postgres:16.4-alpine",
    env: { POSTGRES_DB: "example" },
    ports: [5432],
    healthcheck: { cmd: ["pg_isready", "-q"], interval: "5s", timeout: "1s", retries: 3 },
  };

  it("permits version tags and registry images pinned by digest", () => {
    const cache = { image: `registry.example.com:5000/team/cache@${hash}` };
    expect(runner({ db, cache, mock: { image: "mock:v1.2.3" } }).ok).toBe(true);
    expect(runner({}).ok).toBe(true);
  });

  it("rejects unpinned images, invalid aliases and host options with a service pointer", () => {
    for (const image of [
      "db",
      "db:latest",
      "db:stable",
      "db@sha256:abcd",
      "--privileged:1",
      "db:1 -v /:/host",
    ]) {
      expect(runner({ db: { image } }).ok, image).toBe(false);
    }
    expect(runner({ "../db": db }).ok).toBe(false);
    expect(runner({ db: {} }).ok).toBe(false);
    expect(runner([]).ok).toBe(false);
    for (const key of ["privileged", "network_mode", "network", "volumes", "binds", "mounts"]) {
      const result = runner({ db: { ...db, [key]: true } });
      expect(result).toMatchObject({
        ok: false,
        errors: [{ pointer: "/spec/services/db", params: { additionalProperty: key } }],
      });
    }
  });

  it("rejects malformed environment, port and healthcheck data", () => {
    for (const bad of [
      { env: { PORT: 5432 } },
      { env: { "BAD=KEY": "x" } },
      { ports: [0] },
      { ports: [65536] },
      { ports: [1.5] },
      { ports: [80, 80] },
      { ports: ["80:80"] },
      ...[
        {},
        { cmd: [] },
        { cmd: [" "] },
        { cmd: "true" },
        { cmd: ["true"], shell: true },
        { cmd: ["true"], interval: "0s" },
        { cmd: ["true"], timeout: "none" },
        { cmd: ["true"], retries: 0 },
      ].map((healthcheck) => ({ healthcheck })),
    ])
      expect(runner({ db: { ...db, ...bad } }).ok, JSON.stringify(bad)).toBe(false);
  });

  it("uses the existing permissions field for stage access defaults", () => {
    const modes: StageAccessMode[] = ["read_only", "workspace_write"];
    for (const permissions of modes) {
      expect(validateRef("common.schema.json#/$defs/Defaults", { permissions }).ok).toBe(true);
    }
    expect(validateRef("common.schema.json#/$defs/Defaults", { permissions: "admin" }).ok).toBe(
      false,
    );
  });
});

describe("simulation and judge gates", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const candidate: AgentrailSimulationParams = {
    target: "candidate",
    scenario_id: id,
    holdout: true,
    preview_port: 3000,
    baseline_ref: "main",
    min_score: 95,
  };
  const simulation = (params: unknown, enforcement = "advisory") =>
    gate({ kind: "builtin.agentrail_simulation", enforcement, with: params });

  it("allows mandatory candidate holdouts and preserves deployed plans and other packs", () => {
    for (const enforcement of ["shadow", "advisory", "soft_mandatory", "hard_mandatory"]) {
      expect(simulation(candidate, enforcement).ok).toBe(true);
      expect(simulation({ target: "deployed", scenario_id: id }, enforcement).ok).toBe(
        enforcement === "shadow" || enforcement === "advisory",
      );
    }
    expect(
      simulation({
        target: "deployed",
        workflow_id: id,
        ask: "Open",
        judge_instructions: "Check",
        agent_model_id: id,
        allow_alternate_route: true,
      }).ok,
    ).toBe(true);
    expect(
      simulation({
        target: "deployed",
        job: "Open",
        surface: "web_app",
        outcome: "Loaded",
        product_key: "site",
      }).ok,
    ).toBe(true);
    expect(
      gate({ kind: "builtin.custom", enforcement: "advisory", with: { target: "other" } }).ok,
    ).toBe(true);
  });

  it("rejects mixed modes, inline holdouts and unknown or malformed fields", () => {
    expect(gate({ kind: "builtin.agentrail_simulation", enforcement: "advisory" }).ok).toBe(false);
    for (const params of [
      { target: "candidate" },
      { target: "candidate", workflow_id: id, ask: "Open", holdout: true },
      { target: "candidate", job: "Open", surface: "api", holdout: true },
      { target: "deployed", workflow_id: id },
      { target: "deployed", job: " ", surface: "web_app" },
      { target: "deployed", job: "Open", surface: "invalid" },
      ...[
        { target: "local_replay" },
        { scenario_id: "invalid" },
        { agent_model_id: "bad" },
        { holdout: "true" },
        { ask: "hidden" },
        { judge_instructions: "hidden" },
        { workflow_id: id },
        { job: "Open", surface: "api" },
        { preview_port: 0 },
        { preview_port: 65536 },
        { preview_port: 3000.5 },
        { baseline_ref: " " },
        { min_score: -1 },
        { min_score: 101 },
        { min_score: "80" },
        { extra: true },
      ].map((patch) => ({ ...candidate, ...patch })),
    ])
      expect(simulation(params).ok, JSON.stringify(params)).toBe(false);
  });

  it("limits veto retries to one through three attempts on judge gates only", () => {
    const judge = { kind: "llm_judge", enforcement: "advisory", rubric: "rubrics/test.md" };
    expect(gate(judge).ok).toBe(true);
    for (const max_attempts of [1, 2, 3]) {
      expect(gate({ ...judge, veto_retry: { max_attempts, pass_findings: true } }).ok).toBe(true);
    }
    for (const veto_retry of [
      {},
      { max_attempts: 0 },
      { max_attempts: 4 },
      { max_attempts: 1.5 },
      { max_attempts: 1, pass_findings: 1 },
      { max_attempts: 1, unknown: true },
    ]) {
      expect(gate({ ...judge, veto_retry }).ok).toBe(false);
    }
    expect(
      gate({
        kind: "command",
        run: "true",
        enforcement: "advisory",
        veto_retry: { max_attempts: 1 },
      }).ok,
    ).toBe(false);
  });
});

describe("review evidence and inbox", () => {
  const capture = {
    viewport: "desktop",
    side: "before",
    sha256: hash,
    capturedAt: "2026-12-31T00:00:00Z",
  };
  const link = (capture: unknown, kind = "screenshot") =>
    validateRef("evidence-card.schema.json#/$defs/EvidenceLink", { hash, kind, capture });

  it("keeps old cards readable and accepts screenshot metadata with stable finding IDs", () => {
    const [card] = readYaml(`${examplesDir}/read-models/evidence-card.yaml`) as EvidenceCard[];
    if (!card) throw new Error("Missing example card");
    expect(validate("EvidenceCard", card).ok).toBe(true);
    const findings = [{ severity: "high", message: "Missing test", findingId: "tests.1" }];
    expect(
      validate("EvidenceCard", {
        ...card,
        attachments: [{ hash, kind: "screenshot", capture }],
        gates: card.gates.map((row) => ({ ...row, findings })),
      }).ok,
    ).toBe(true);
    for (const side of ["before", "after", "single"])
      expect(link({ ...capture, side }).ok).toBe(true);
    expect(link({ viewport: "mobile", sha256: hash, capturedAt: capture.capturedAt }).ok).toBe(
      true,
    );
  });

  it("rejects invalid finding identity, wrong link kinds and incomplete capture data", () => {
    for (const findingId of ["", " ", 42])
      expect(
        validateRef("evidence-card.schema.json#/$defs/GateFinding", {
          severity: "info",
          message: "Note",
          findingId,
        }).ok,
      ).toBe(false);
    expect(link(capture, "report").ok).toBe(false);
    for (const bad of [
      {},
      { ...capture, viewport: " " },
      { ...capture, sha256: "bad" },
      { ...capture, side: "both" },
      { ...capture, capturedAt: "yesterday" },
      { ...capture, extra: true },
    ])
      expect(link(bad).ok).toBe(false);
  });

  it("permits only routine and escalation on every existing inbox example", () => {
    for (const row of readYaml(`${examplesDir}/read-models/inbox-items.yaml`) as object[]) {
      expect(validate("InboxItem", row).ok).toBe(true);
      for (const disposition of ["routine", "escalation", "unknown"]) {
        expect(validate("InboxItem", { ...row, disposition }).ok).toBe(disposition !== "unknown");
      }
    }
  });
});
