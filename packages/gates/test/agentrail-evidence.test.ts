import type { EvidenceLink } from "@agentrail/contracts";
import { expect, it } from "vitest";
import {
  agentrailExecutionId,
  EVAL_SCORECARD_LABEL,
  evidenceLinks,
  HOLDOUT_REPORT_PREFIX,
} from "../src/evidence-summary.ts";

it("keeps a holdout recoverable and its scorecard addressable without making a trace link", () => {
  const id = "40000000-0000-4000-8000-000000000004";
  const url = `https://app.agentrail.co/executions/${id}`;
  const ref: EvidenceLink = {
    kind: "report",
    hash: `sha256:${"a".repeat(64)}`,
    mediaType: "application/json",
    label: HOLDOUT_REPORT_PREFIX + id,
  };
  const card = { ...ref, label: EVAL_SCORECARD_LABEL, hash: `sha256:${"b".repeat(64)}` };
  expect(agentrailExecutionId(ref)).toBe(id);
  expect(agentrailExecutionId(card)).toBeUndefined();
  expect(
    evidenceLinks("builtin.agentrail_simulation", [
      { ...ref, url },
      { ...card, url },
    ]),
  ).toEqual([ref, card]);
  expect(evidenceLinks("builtin.agentrail_simulation", [{ ...ref, label: url }, card])).toEqual([
    { ...ref, label: "View execution in Agentrail", url },
    card,
  ]);
});
