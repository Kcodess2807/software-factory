import type {
  EvidenceCard,
  FindingFeedbackRecord,
  FindingFeedbackRequest,
  FindingFeedbackResponse,
  Principal,
  SaveRepoRuleRequest,
  SaveRepoRuleResponse,
} from "@agentrail/contracts";
import { byteDigest, type ReviewProof, sha256Bytes } from "../client.ts";
import { canonical } from "./canonical.ts";
import { inviteCaptures } from "./invite-captures.ts";

export const inviteRun = "r_a05";
export const inviteFinding = "invite-address-case";
export const inviteDiff = `diff --git a/src/invites/send.ts b/src/invites/send.ts
--- a/src/invites/send.ts
+++ b/src/invites/send.ts
@@ -26,2 +26,4 @@
-  validate(email);
+  const address = email.trim();
+  validate(address);
+  email = address;
   return sendInvite(email);
diff --git a/test/invites/send.test.ts b/test/invites/send.test.ts
--- a/test/invites/send.test.ts
+++ b/test/invites/send.test.ts
@@ -8,1 +8,19 @@
 describe("sendInvite", () => {
+  it("trims leading whitespace", async () => {
+    const address = " ana@example.com";
+    await invite(address);
+    expect(lastInvite()).toBe(address.trim());
+  });
+
+  it("trims trailing whitespace", async () => {
+    const address = "ana@example.com ";
+    await invite(address);
+    expect(lastInvite()).toBe(address.trim());
+  });
+
+  it("preserves case", async () => {
+    const address = "Ana@example.com";
+    await invite(address);
+    expect(lastInvite()).toBe(address);
+  });
+
`;

export function attachInviteProof(card: EvidenceCard) {
  const capturedAt = card.verifiedAt;
  if (!capturedAt) throw Error("Missing capture time");
  card.attachments = inviteCaptures.map(({ hash, side }) => ({
    hash,
    kind: "screenshot",
    label: `Invite form · ${side}`,
    mediaType: "image/png",
    capture: { side, viewport: "520x188", sha256: hash, capturedAt },
  }));
  const tests = card.gates.find((g) => g.name === "tests");
  if (tests) tests.metrics = { passed: 418, failed: 0, skipped: 0, total: 418 };
  const finding = card.gates.find((g) => g.name === "ai_review")?.findings?.[0];
  if (finding) finding.findingId = inviteFinding;
}

export function inviteProof(card: EvidenceCard): ReviewProof {
  const artifactHash = card.approving[0]?.hash;
  if (!artifactHash || !card.readiness) throw Error("Missing invitation evidence");
  const { evidenceHash } = card;
  const key = { artifactHash, evidenceHash };
  const affected = ["src/invites/send.ts", "test/invites/send.test.ts"];
  const passed = new Set(
    card.gates.filter((g) => g.state === "done" && g.result === "pass").map((g) => g.name),
  );
  const running = card.gates.some((g) => g.state === "running");
  const pyramid: ReviewProof["pyramid"] = {
    evidenceHash,
    affected,
    rationale: [
      { source: "verifier", text: running ? "Checks are running." : card.readiness.headline },
      { source: "policy", text: "Low risk · two invite paths" },
    ],
    facts: [
      { ...key, kind: "tests", gate: "tests", passed: 418, failed: 0, skipped: 0, total: 418 },
      {
        ...key,
        kind: "agentrail_eval",
        gate: "invite_teammate",
        score: 96,
        unit: "/100",
        target: "candidate",
      },
      { ...key, kind: "judge", gate: "ai_review", outcome: "pass", attempt: 1 },
    ],
  };
  pyramid.facts = pyramid.facts.filter((f) => passed.has(f.gate));
  const stops: ReviewProof["tour"]["stops"] = [
    {
      id: "intent",
      kind: "intent",
      title: card.workItem.title,
      summary: "Accept pasted addresses with surrounding whitespace.",
      source: "agent",
    },
    ...affected.map((path, i) => ({
      id: `h${i + 1}`,
      kind: "hunk" as const,
      title: path,
      summary:
        i === 0
          ? "Trim before validation."
          : "Cover leading and trailing whitespace and preserve case.",
      source: "verifier" as const,
      target: { artifactHash, path, hunkId: `h${i + 1}` },
    })),
    {
      id: "tests",
      kind: "proof",
      title: "Invite tests",
      summary: "418 tests passed.",
      source: "verifier",
      gate: "tests",
    },
    {
      id: "invite",
      kind: "proof",
      title: "Candidate invite",
      summary: "The invited user appeared in Pending invites.",
      source: "verifier",
      gate: "invite_teammate",
    },
    {
      id: "risk",
      kind: "risk",
      title: "Low risk",
      summary: passed.has("ai_review")
        ? "The reviewer flagged email case handling."
        : "Check email case handling.",
      source: "verifier",
    },
  ];
  const body = { ...key, stops: stops.filter((s) => !s.gate || passed.has(s.gate)) };
  const hash = sha256Bytes(
    new TextEncoder().encode(canonical({ runId: card.runId, pyramid, ...body })),
  );
  return { pyramid, tour: { ...body, hash } };
}

export function demoCalibration() {
  const entries = new Map<
    string,
    { key: string; aliases?: string[]; record: FindingFeedbackRecord }[]
  >();
  const rules = new Map<string, { text: string; digest: string }>();
  const saved = new Map<string, { request: string; response: SaveRepoRuleResponse }>();
  return {
    feedback(
      runId: string,
      actor: Principal,
      card: EvidenceCard | undefined,
      now: number,
      req?: FindingFeedbackRequest,
    ): FindingFeedbackResponse {
      const scope = JSON.stringify([runId, actor.id]);
      const rows = entries.get(scope) ?? [];
      const artifactHash = card?.approving[0]?.hash;
      if (!entries.has(scope) && actor.id === "u_priya" && runId === inviteRun && artifactHash) {
        rows.push({
          key: "invite-review",
          record: {
            actor,
            id: "invite-feedback",
            runId,
            artifactHash,
            findingId: inviteFinding,
            value: "not_useful",
            reason: "wrong_scope",
            note: "Trimming and case normalization are separate changes.",
            at: new Date(now).toISOString(),
          },
        });
      }
      if (req) {
        if (!req.idempotencyKey.trim() || (req.reason === "other" && !req.note?.trim()))
          return { ok: false, error: "Invalid feedback" };
        const { idempotencyKey, ...fields } = req;
        const keyed = rows.find(
          (e) => e.key === idempotencyKey || e.aliases?.includes(idempotencyKey),
        );
        const old = rows.find(
          (e) => e.record.findingId === req.findingId && e.record.artifactHash === req.artifactHash,
        );
        if (
          (keyed && keyed !== old) ||
          (old &&
            (old.record.value !== fields.value ||
              old.record.reason !== fields.reason ||
              old.record.note !== fields.note))
        )
          return { ok: false, error: "Conflicting feedback" };
        if (old && !keyed) old.aliases = [...(old.aliases ?? []), idempotencyKey];
        if (!old) {
          if (
            !card ||
            artifactHash !== req.artifactHash ||
            !card.gates.some(
              (g) =>
                g.artifactHash === artifactHash &&
                g.findings?.some((f) => f.findingId === req.findingId),
            )
          )
            return { ok: false, error: "Finding or artifact changed" };
          rows.push({
            key: idempotencyKey,
            record: {
              ...fields,
              runId,
              actor,
              id: `feedback-${rows.length + 1}`,
              at: new Date(now).toISOString(),
            },
          });
        }
      }
      entries.set(scope, rows);
      const records = structuredClone(rows.map((e) => e.record));
      const useful = records.filter((r) => r.value === "useful").length;
      return { ok: true, records, counts: { useful, not_useful: records.length - useful } };
    },
    async save(actor: Principal, req: SaveRepoRuleRequest): Promise<SaveRepoRuleResponse> {
      const key = JSON.stringify([actor.id, req.idempotencyKey]);
      const request = canonical(req);
      const old = saved.get(key);
      if (old)
        return old.request === request
          ? structuredClone(old.response)
          : { ok: false, error: "Conflicting request" };
      const { targetFile } = req;
      const ruleText = req.ruleText.trim();
      if (
        !ruleText ||
        req.ruleText.length > 500 ||
        /(?:^|[\s/\\])\.\.(?:[/\\]|$)/.test(req.ruleText) ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(req.ruleText) ||
        (targetFile !== "AGENTS.md" &&
          (!/^\.factory\/policy\/[A-Za-z0-9][A-Za-z0-9_.-]*\.txt$/.test(targetFile) ||
            targetFile.includes("..")))
      )
        return { ok: false, error: "Invalid rule request" };
      const prior = rules.get(targetFile);
      if ((prior?.digest ?? null) !== req.expectedDigest)
        return { ok: false, error: "Rule changed" };
      let response: SaveRepoRuleResponse;
      if (req.mode === "pr" || targetFile.toLowerCase() === ".factory/policy/protected-paths.txt")
        response = { ok: true, mode: "pr", proposal: { targetFile, ruleText } };
      else {
        const text = `${prior?.text ?? ""}${ruleText}\n`;
        const digest = await byteDigest(new TextEncoder().encode(text).buffer);
        const replay = saved.get(key);
        if (replay?.request === request) return structuredClone(replay.response);
        if (replay || rules.get(targetFile) !== prior) return { ok: false, error: "Rule changed" };
        rules.set(targetFile, { text, digest });
        response = { ok: true, mode: "direct", digest };
      }
      saved.set(key, { request, response });
      return structuredClone(response);
    },
  };
}
