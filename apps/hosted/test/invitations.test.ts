import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type Fixture, fixture } from "./fixture.ts";

let f: Fixture;
beforeEach(async () => {
  f = await fixture();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

const accept = "/api/hosted/invitations/accept";
const email = "invitee@example.test";
type Invited = {
  member: { userId: string; pending?: boolean; joinedAt?: string; expiresAt: string };
  inviteUrl: string;
};
type Session = { workspaces: { id: string; role: string }[] };
const tokenOf = ({ inviteUrl }: Invited) => new URL(inviteUrl).hash.slice(1);

async function setup() {
  const owner = f.client();
  await owner.register();
  const { id } = await owner.workspace();
  const members = `/api/hosted/workspaces/${id}/members`;
  const invite = (role = "viewer", to = email) =>
    owner.json<Invited>("POST", members, { email: to, role }, 201);
  return { owner, id, members, invite };
}
const workspacesOf = async (c: ReturnType<Fixture["client"]>) =>
  (await c.json<Session>("GET", "/api/hosted/session")).workspaces;

it("gives a pre-registered account nothing when its unverified address is invited", async () => {
  const attacker = f.client();
  const { user } = await attacker.register(email);
  const { owner, id, members, invite } = await setup();
  // Repeating the invitation used to link the account too.
  for (let i = 0; i < 2; i++) {
    const { member } = await invite("admin");
    expect(member).toMatchObject({ email, role: "admin", pending: true });
    expect(member.joinedAt).toBeUndefined();
    expect(JSON.stringify(member)).not.toContain(user.id);
  }
  expect(await workspacesOf(attacker)).toEqual([]);
  await attacker.json("POST", `/api/hosted/workspaces/${id}/select`, {}, 404);
  const list = await owner.json<{ members: { pending?: boolean }[] }>("GET", members);
  expect(list.members.map((m) => !!m.pending)).toEqual([false, true]);
});

it("joins the invited account with its single-use link, stored only as a hash", async () => {
  const { owner, id, members, invite } = await setup();
  const invited = await invite("reviewer");
  const token = tokenOf(invited);
  expect(invited.inviteUrl).toBe(`${f.origin}/invite#${token}`);
  expect(token).toMatch(/^sfi_[\w-]{43}$/);
  const list = JSON.stringify(await owner.json("GET", members));
  expect(list).not.toContain(token);
  expect(list).not.toContain("tokenHash");
  expect((await readFile(join(f.dir, "catalog.sqlite"))).includes(token)).toBe(false);

  const invitee = f.client();
  await invitee.json("POST", accept, { token }, 401);
  const { user } = await invitee.register(email);
  expect(await workspacesOf(invitee)).toEqual([]);
  expect(await invitee.json("POST", accept, { token })).toMatchObject({
    workspace: { id, role: "reviewer" },
  });
  // Accepting also opens the workspace.
  expect(await invitee.json("GET", "/api/hosted/session")).toMatchObject({
    activeWorkspace: { id, role: "reviewer" },
  });
  expect(await owner.json("GET", members)).toMatchObject({
    members: [{ role: "owner" }, { userId: user.id, email, role: "reviewer" }],
  });
  await invitee.json("POST", accept, { token }, 404);
  await owner.json("POST", members, { email, role: "admin" }, 409);
});

it("refuses a link opened by any other account without spending it", async () => {
  const { invite } = await setup();
  const token = tokenOf(await invite("admin"));
  const other = f.client();
  await other.register("other@example.test");
  await other.json("POST", accept, { token }, 403);
  expect(await workspacesOf(other)).toEqual([]);
  const invitee = f.client();
  await invitee.register(email);
  await invitee.json("POST", accept, { token });
});

it("replaces the link and role when an address is invited again", async () => {
  const { id, invite } = await setup();
  const first = tokenOf(await invite("admin"));
  const second = tokenOf(await invite("viewer"));
  const invitee = f.client();
  await invitee.register(email);
  await invitee.json("POST", accept, { token: first }, 404);
  await invitee.json("POST", accept, { token: second });
  expect(await workspacesOf(invitee)).toMatchObject([{ id, role: "viewer" }]);
});

it("refuses expired and malformed links", async () => {
  const { invite } = await setup();
  const invited = await invite();
  const invitee = f.client();
  await invitee.register(email);
  for (const token of ["", 1, undefined]) await invitee.json("POST", accept, { token }, 400);
  for (const token of ["sfi_short", `sfi_${"A".repeat(43)}`])
    await invitee.json("POST", accept, { token }, 404);
  const expiry = Date.parse(invited.member.expiresAt);
  expect(expiry).toBeGreaterThan(Date.now());
  // Sessions last as long as links, so sign in again just before the link expires.
  const clock = vi.spyOn(Date, "now").mockReturnValue(expiry - 1000);
  await invitee.json("POST", "/api/hosted/auth/login", { email, password: "test-password" });
  clock.mockReturnValue(expiry);
  await invitee.json("POST", accept, { token: tokenOf(invited) }, 404);
  clock.mockReturnValue(expiry - 1);
  await invitee.json("POST", accept, { token: tokenOf(invited) });
});
