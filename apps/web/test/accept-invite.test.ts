import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import AcceptInviteScreen, { isInvitePath } from "../src/hosted/AcceptInviteScreen.tsx";
import { createHostedClient } from "../src/hosted/client.ts";

it("opens on the invitation path and names the account that would join", () => {
  expect(isInvitePath("/invite")).toBe(true);
  expect(isInvitePath("/invite/")).toBe(true);
  expect(isInvitePath("/invite/other")).toBe(false);
  expect(isInvitePath("/setup")).toBe(false);
  const html = renderToStaticMarkup(
    createElement(AcceptInviteScreen, {
      client: createHostedClient(async () => {
        throw new Error("Unexpected request");
      }),
      email: "invitee@example.test",
      token: "test-token-invite",
      onAccepted: () => {},
      onSwitchAccount: async () => {},
    }),
  );
  expect(html).toContain("invitee@example.test");
  expect(html).toContain("Accept invitation");
  expect(html).not.toContain("test-token-invite");
});

it("explains why an invitation was refused", async () => {
  const refused = (status: number) =>
    createHostedClient(async () =>
      Response.json({ error: "test-token-do-not-display" }, { status }),
    ).acceptInvitation("test-token-invite");
  await expect(refused(403)).rejects.toThrow("different email address");
  await expect(refused(404)).rejects.toThrow("invalid, expired or already used");
  await expect(refused(409)).rejects.toThrow("already a member");
});
