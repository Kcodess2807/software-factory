import { type RunDetailResponse, validate } from "@agentrail/contracts";
import { expect, it } from "vitest";
import type { Catalog } from "../src/model.ts";
import { openStorage } from "../src/storage.ts";
import { type Fixture, fixture, model, repo } from "./fixture.ts";

type Client = ReturnType<Fixture["client"]>;
const email = "reviewer@example.test";
const invite = { email, role: "reviewer" };

async function setup(f: Fixture) {
  const owner = f.client();
  await owner.register();
  const { id } = await owner.workspace();
  const root = "/api/hosted/workspaces/" + id;
  await owner.json("PUT", root + "/model-keys", model);
  await owner.json("POST", root + "/repos", repo, 201);
  return { owner, id, root, members: root + "/members" };
}

async function submit(owner: Client) {
  const { runId } = await owner.json<{ runId: string }>(
    "POST",
    "/api/v0/work-items",
    { title: "Review README" },
    202,
  );
  const path = "/api/v0/runs/" + runId;
  for (let i = 0; i < 150; i++) {
    const detail = await owner.json<RunDetailResponse>("GET", path);
    if (detail.run.status === "awaiting_approval")
      return { path, approval: detail.approvals!.at(-1)! };
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw Error("Run did not reach review");
}

it("waits for an independent registered reviewer and replaces the unassigned approval on accepting", async () => {
  const f = await fixture();
  try {
    const { owner, id, root, members } = await setup(f);
    const pending = await owner.json<{ member: { userId: string; pending: boolean } }>(
      "POST",
      members,
      invite,
      201,
    );
    expect(pending.member.pending).toBe(true);
    const { path, approval } = await submit(owner);
    expect(approval.quorum[0]?.eligible).toEqual([]);
    expect(approval.viewer).toMatchObject({ canDecide: false, refusal: "separation_of_duties" });
    const decision = {
      kind: "decide",
      decision: "approve",
      approvalId: approval.approvalId,
      bindsTo: approval.bindsTo,
    };
    await owner.json("POST", path + "/actions", decision, 409);
    const reviewer = f.client();
    await reviewer.register(email);
    await reviewer.json("POST", root + "/select", {}, 404);
    await owner.addMember(id, reviewer, invite);
    const list = await owner.json<{ members: unknown[] }>("GET", members);
    expect(list.members).toHaveLength(2);
    expect(JSON.stringify(list)).not.toContain(pending.member.userId);
    await reviewer.json("POST", root + "/select", {});
    const detail = await reviewer.json<RunDetailResponse>("GET", path);
    for (const e of detail.events) expect(validate("Event", e).ok).toBe(true);
    expect(detail.approvals?.[0]?.status).toBe("invalidated");
    const fresh = detail.approvals!.at(-1)!;
    expect(fresh.viewer.canDecide).toBe(true);
    expect(fresh.approvalId).not.toBe(approval.approvalId);
    expect(fresh.excluded).toEqual(approval.excluded);
    expect(fresh.bindsTo).toEqual(approval.bindsTo);
    expect(JSON.stringify(await reviewer.json("GET", "/api/v0/inbox"))).toContain(fresh.approvalId);
    await reviewer.json("POST", path + "/actions", decision, 409);
    const updated = { ...decision, approvalId: fresh.approvalId };
    await owner.json("POST", path + "/actions", updated, 409);
    await reviewer.json("POST", path + "/actions", updated, 202);
  } finally {
    await f.close();
  }
}, 15000);

it("keeps an existing reviewer’s open approval pinned when a pending teammate joins", async () => {
  const f = await fixture();
  try {
    const { owner, id, members } = await setup(f);
    const peer = f.client();
    const peerEmail = "active@example.test";
    const { user } = await peer.register(peerEmail);
    await owner.addMember(id, peer, { email: peerEmail, role: "reviewer" });
    await owner.json("POST", members, invite, 201);
    const { path, approval } = await submit(owner);
    expect(approval.quorum[0]?.eligible.map((p) => p.id)).toEqual([user.id]);
    const teammate = f.client();
    await teammate.register(email);
    await owner.addMember(id, teammate, invite);
    const detail = await owner.json<RunDetailResponse>("GET", path);
    expect(detail.approvals).toHaveLength(1);
    expect(detail.approvals?.[0]?.approvalId).toBe(approval.approvalId);
  } finally {
    await f.close();
  }
}, 15000);

it("recovers an older catalog's placeholder and orphaned approval on a cold start", async () => {
  const f = await fixture();
  let restarted: Fixture | undefined;
  try {
    const { owner, id, root, members } = await setup(f);
    const linked = f.client();
    const { user } = await linked.register(email);
    await owner.addMember(id, linked, invite);
    const { path, approval } = await submit(owner);
    expect(approval.quorum[0]?.eligible.map((p) => p.id)).toEqual([user.id]);
    await f.stop();

    // Recreate the pre-migration catalog shape with the real review pointing
    // at a passwordless invite. No event or approval history is rewritten.
    const storage = await openStorage(f.dir);
    try {
      await storage.catalog.transaction(async (tx) => {
        const state: Catalog = JSON.parse((await tx.get("checkpoint", "hosted-catalog"))!);
        const placeholder = state.users.find((u) => u.id === user.id)!;
        delete placeholder.passwordHash;
        await tx.put("checkpoint", "hosted-catalog", JSON.stringify(state));
      });
    } finally {
      await storage.catalog.close();
      await storage.close();
    }

    restarted = await fixture({ dataDir: f.dir });
    const admin = restarted.client(),
      reviewer = restarted.client();
    await admin.json("POST", "/api/hosted/auth/login", {
      email: "owner@example.test",
      password: "test-password",
    });
    expect(await admin.json("GET", members)).toMatchObject({
      members: [{ role: "owner" }, { email, pending: true, role: "reviewer" }],
    });
    await reviewer.register(email);
    await admin.addMember(id, reviewer, invite);
    await reviewer.json("POST", root + "/select", {});
    const detail = await reviewer.json<RunDetailResponse>("GET", path);
    expect(detail.approvals).toHaveLength(2);
    expect(detail.approvals?.[0]?.status).toBe("invalidated");
    expect(detail.approvals?.[1]).toMatchObject({
      bindsTo: approval.bindsTo,
      excluded: approval.excluded,
      viewer: { canDecide: true },
    });
  } finally {
    await restarted?.close();
    await f.close();
  }
}, 15000);
