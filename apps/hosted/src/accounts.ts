import { randomBytes } from "node:crypto";
import type { StoreTransaction } from "@agentrail/store";
import type { MobileLoginThrottle } from "./mobile-auth.ts";
import {
  type Catalog,
  choice,
  emailOf,
  fail,
  field,
  type Invitation,
  id,
  now,
  publicUser,
  roles,
  summary,
  type User,
  type Workspace,
} from "./model.ts";
import type { HostedDirectory } from "./scim.ts";
import {
  dummyPasswordHash,
  matchesPassword,
  passwordHash,
  sameHash,
  sessionName,
  workspaceName,
} from "./security.ts";
import {
  cleanUserAgent,
  makeSessionRoom,
  type SessionRecord,
  sessionLifetime,
} from "./sessions.ts";
import { digest } from "./storage.ts";
export type Identity = { user?: User; activeId?: string };
export type Session = (state: Catalog, identity: Identity) => unknown;
export type Cookie = (name: string, value: string) => void;
export async function identify(
  state: Catalog,
  tx: StoreTransaction,
  tokens: readonly string[],
  selected: string | undefined,
  directory?: HostedDirectory,
): Promise<Identity & { sessionKey?: string }> {
  // The caller's order decides, and it presents the `__Host-` credential first. Recency must not:
  // only a host-marked cookie is beyond a sibling or parent host's reach, so letting a newer
  // unmarked bare cookie outrank a live prefixed one would let a subdomain that can set a
  // `Domain=` cookie fix the session of whoever it targets — the very thing the prefix prevents.
  // A mixed-version deployment still resolves: this version mirrors each nonce it issues to the
  // bare name, so an older server's sign-in or logout revokes the prefixed nonce too, and the
  // first live credential is then the newer bare one.
  let chosen: { user: User; sessionKey: string; record: SessionRecord } | undefined;
  for (const token of tokens) {
    const sessionKey = digest(token);
    const record: SessionRecord | null = JSON.parse(
      (await tx.get("checkpoint", `session/${sessionKey}`)) ?? "null",
    );
    const user =
      record && record.until > Date.now()
        ? state.users.find((u) => u.id === record.userId)
        : undefined;
    if (!record || !user || (directory && !directory.eligible(user.id, record.generation)))
      continue;
    chosen = { user, sessionKey, record };
    break;
  }
  if (!chosen) return {};
  const { user, sessionKey, record } = chosen;
  const issuedAt = record.createdAt ?? record.until - sessionLifetime;
  const seen = Date.now();
  if (seen - (record.lastSeenAt ?? issuedAt) >= 60_000)
    await tx.put(
      "checkpoint",
      `session/${sessionKey}`,
      JSON.stringify({ ...record, lastSeenAt: seen }),
    );
  return {
    user,
    sessionKey,
    ...(selected &&
      state.workspaces.some(
        (w) => w.id === selected && w.members.some((m) => m.userId === user.id),
      ) && { activeId: selected }),
  };
}
export async function auth(
  route: string,
  b: Record<string, unknown>,
  state: Catalog,
  tx: StoreTransaction,
  tokens: readonly string[],
  cookie: Cookie,
  session: Session,
  directory?: HostedDirectory,
  throttle?: MobileLoginThrottle,
  ip?: string,
  userAgent?: string,
  secureSession = false,
) {
  if (route === "logout") {
    for (const token of tokens) await tx.put("checkpoint", `session/${digest(token)}`, "null");
    cookie(sessionName, "");
    cookie(workspaceName, "");
    return Response.json({ ok: true });
  }
  if (route !== "register" && route !== "login") return fail(404, "Unknown auth route");
  const email = emailOf(b),
    password = field(b, "password", 1024);
  // Web login/register get the same per-email + per-IP throttle as mobile
  // login (mobile-auth.ts). Without it, an unauthenticated attacker gets
  // unlimited password guesses, each burning synchronous scrypt CPU.
  if (throttle && ip && throttle.checkAndCount(email, ip)) fail(429, "Too many attempts");
  let user = state.users.find((u) => u.email === email && u.passwordHash);
  if (route === "register") {
    if (password.length < 8) fail(400, "Password needs at least 8 characters");
    if (user) fail(409, "Email already registered");
    user = {
      id: id(),
      email,
      name: field(b, "name", 120).trim(),
      createdAt: now(),
      passwordHash: passwordHash(password),
    };
    state.users.push(user);
  } else {
    // Always run the scrypt verification — against a dummy hash when the
    // account is unknown — so account existence is not leaked by timing.
    const passwordOk = matchesPassword(password, user?.passwordHash ?? dummyPasswordHash);
    if (!user?.passwordHash || !passwordOk || (directory && !directory.active(user.id)))
      fail(401, "Invalid credentials");
  }
  throttle?.clearEmail(email);
  // Rotate the session: a login/register burns the presented session record
  // instead of leaving a possibly fixed or stolen token valid alongside the
  // fresh one (same revocation as logout).
  for (const token of tokens) await tx.put("checkpoint", `session/${digest(token)}`, "null");
  const nonce = secureSession ? `host-${id()}` : id(),
    active = state.workspaces.find((w) => w.members.some((m) => m.userId === user.id)),
    createdAt = Date.now(),
    until = createdAt + sessionLifetime;
  await makeSessionRoom(tx, user.id, createdAt, directory);
  await tx.put(
    "checkpoint",
    `session/${digest(nonce)}`,
    JSON.stringify({
      userId: user.id,
      generation: directory?.capture(user.id),
      until,
      createdAt,
      lastSeenAt: createdAt,
      ip,
      userAgent: cleanUserAgent(userAgent),
    }),
  );
  cookie(sessionName, nonce);
  cookie(workspaceName, active?.id ?? "");
  return Response.json(
    {
      user: publicUser(user),
      session: session(state, { user, ...(active && { activeId: active.id }) }),
    },
    { status: route === "register" ? 201 : 200 },
  );
}
export async function createWorkspace(
  state: Catalog,
  u: User,
  b: Record<string, unknown>,
  cookie: Cookie,
  provision: (w: Workspace) => Promise<void>,
) {
  const name = field(b, "name", 120).trim(),
    slug =
      b.slug === undefined
        ? name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, "")
            .slice(0, 63)
        : field(b, "slug", 63);
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug)) fail(400, "Invalid workspace slug");
  const w: Workspace = {
    id: id(),
    tenantId: id(),
    teamId: slug,
    name,
    slug,
    createdAt: now(),
    members: [{ userId: u.id, role: "owner", joinedAt: now() }],
    keys: [],
    repos: [],
  };
  await provision(w);
  state.workspaces.push(w);
  cookie(workspaceName, w.id);
  return Response.json({ workspace: summary(w, "owner") }, { status: 201 });
}
// Older catalogs placed passwordless invitation placeholders directly in membership.
// Demo workspaces deliberately have a synthetic passwordless requester.
export function separateInvitations(state: Catalog) {
  const authenticated = new Set(state.deviceFamilies?.map((f) => f.userId));
  const placeholders = new Map(
    state.users.filter((u) => !u.passwordHash && !authenticated.has(u.id)).map((u) => [u.id, u]),
  );
  if (!placeholders.size) return;
  for (const w of state.workspaces) {
    if (w.appReviewDemo) continue;
    w.members = w.members.filter((m) => {
      const u = placeholders.get(m.userId);
      if (!u) return true;
      w.invitations ??= [];
      w.invitations.push({
        id: u.id,
        email: u.email,
        name: u.name,
        role: m.role,
        invitedAt: m.joinedAt,
      });
      return false;
    });
  }
}

const INVITE_TOKEN = /^sfi_[A-Za-z0-9_-]{43}$/;
export const INVITE_TTL_MS = 7 * 24 * 60 * 60_000;

function invitationView({ id, tokenHash: _, ...details }: Invitation) {
  return { ...details, userId: id, pending: true };
}

export function members(
  state: Catalog,
  w: Workspace,
  b: Record<string, unknown>,
  method: string,
  origin: string,
  admin: boolean,
  isOwner = admin,
) {
  const joined = w.members.map((m) => {
    const u = state.users.find((i) => i.id === m.userId)!;
    return { ...m, email: u.email, name: u.name };
  });
  if (method === "GET")
    return Response.json({
      members: [...joined, ...(admin ? (w.invitations ?? []).map(invitationView) : [])],
    });
  if (method !== "POST") return fail(405, "Unsupported method");
  if (!admin) fail(403, "Admin role required");
  const email = emailOf(b),
    role = choice(b.role, roles);
  if (role === "owner" && !isOwner) fail(403, "Owner role required");
  if (joined.some((m) => m.email === email)) fail(409, "Already a member");
  // Registration does not verify email addresses, so a matching account proves nothing: anyone
  // could have registered this address first. Always issue a link for the inviter to deliver, and
  // never tell the inviter whether the address has an account. Inviting again replaces the link.
  const token = `sfi_${randomBytes(32).toString("base64url")}`;
  const invitation: Invitation = {
    id: id(),
    email,
    name: b.name === undefined ? email : field(b, "name", 120),
    role,
    invitedAt: now(),
    tokenHash: digest(token),
    expiresAt: new Date(Date.now() + INVITE_TTL_MS).toISOString(),
  };
  w.invitations = [...(w.invitations ?? []).filter((entry) => entry.email !== email), invitation];
  // The fragment keeps the token out of request logs and Referer headers.
  return Response.json(
    { member: invitationView(invitation), inviteUrl: `${origin}/invite#${token}` },
    { status: 201 },
  );
}

/** Finds the invitation a link token names, for the signed-in account it was addressed to. */
export function findInvitation(state: Catalog, u: User, b: Record<string, unknown>) {
  const token = field(b, "token", 128);
  const hash = INVITE_TOKEN.test(token) ? digest(token) : "";
  for (const w of state.workspaces) {
    const invitation = w.invitations?.find((i) => i.tokenHash && sameHash(hash, i.tokenHash));
    if (!invitation) continue;
    if (!invitation.expiresAt || Date.parse(invitation.expiresAt) <= Date.now()) break;
    if (invitation.email !== u.email.trim().toLowerCase())
      fail(403, "This invitation is for a different email address");
    return { w, invitation };
  }
  return fail(404, "Unknown or expired invitation");
}

export function acceptInvitation(w: Workspace, u: User, invitation: Invitation) {
  if (w.members.some((m) => m.userId === u.id)) fail(409, "Already a member");
  w.invitations = (w.invitations ?? []).filter((entry) => entry !== invitation);
  w.members.push({ userId: u.id, role: invitation.role, joinedAt: now() });
}

// Run after confirming ownership, under the same catalog lock as family revocation.
export async function removeAccount(
  state: Catalog,
  tx: StoreTransaction,
  user: User,
  dropWorkspace: (w: Workspace) => Promise<void>,
) {
  const removed = new Set<string>();
  for (const w of state.workspaces) {
    if (w.invitations)
      w.invitations = w.invitations.filter(
        (i) => i.id !== user.id && i.email.toLowerCase() !== user.email.toLowerCase(),
      );
    if (!w.members.some((m) => m.userId === user.id)) continue;
    w.members = w.members.filter((m) => m.userId !== user.id);
    if (w.runners) w.runners = w.runners.filter((r) => r.ownerId !== user.id);
    if (!w.members.length) {
      removed.add(w.id);
      await dropWorkspace(w);
    }
  }
  state.workspaces = state.workspaces.filter((w) => !removed.has(w.id));
  state.users = state.users.filter((u) => u.id !== user.id);
  if (state.runnerDevices)
    state.runnerDevices = state.runnerDevices.filter(
      (d) =>
        !d.approved ||
        state.workspaces.some(
          (w) =>
            w.id === d.approved?.workspaceId &&
            w.runners?.some((r) => r.id === d.approved?.runnerId),
        ),
    );
  for (const { key, value } of (await tx.entries?.("checkpoint")) ?? []) {
    if (
      (key.startsWith("session/") || key.startsWith("mobile-sso-code/")) &&
      value &&
      JSON.parse(value)?.userId === user.id
    )
      await tx.put("checkpoint", key, key.startsWith("session/") ? "null" : "");
  }
}
