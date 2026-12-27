/**
 * The logged-out landing (issue #180): crawlers and first-time visitors get real, indexable content
 * in index.html itself, and HostedGate shows the same landing from React once the session probe
 * answers — while /?signin and runner approvals still open the hosted sign-in screen.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import HostedLanding from "../src/hosted/HostedLanding.tsx";
import {
  landingActions,
  landingHero,
  landingInstalls,
  landingVisible,
} from "../src/hosted/landing.ts";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

const landing = () => {
  const shell = read("../index.html");
  return {
    shell,
    root: shell.slice(shell.indexOf('<div id="root">'), shell.indexOf("</body>")),
  };
};

describe("static landing in index.html", () => {
  it("keeps #root empty of nothing: the landing ships as static markup", () => {
    const { root } = landing();
    expect(root).toContain('id="landing"');
    expect(root).toContain("<h1>Software Factory</h1>");
  });

  it("explains offline PR verification for each supported agent", () => {
    const { shell } = landing();
    for (const agent of [
      "Claude Code",
      "Codex",
      "Copilot",
      "Cursor",
      "Gemini CLI",
      "OpenCode",
      "Pi",
    ])
      expect(shell).toContain(agent);
    expect(shell).toContain("offline deterministic gates");
  });

  it("links the demo run, the repository and sign-in", () => {
    const { shell } = landing();
    expect(shell).toContain('href="/runs/r_v913?data=fixtures&amp;tab=gates"');
    expect(shell).toContain('href="https://github.com/agentrail-co/software-factory"');
    expect(shell).toContain('href="/?signin"');
  });

  it("ships the three install snippets as copy-friendly code blocks", () => {
    const { shell } = landing();
    expect(shell).toContain("<code>curl -fsSL https://get.agentrail.co | sh</code>");
    expect(shell).toContain("<code>npx agentrail-factory up --demo</code>");
    expect(shell).toContain("<code>uses: agentrail-co/software-factory/action@v0.5.0</code>");
  });

  it("drops the shell before first paint through a CSP-clean external guard", () => {
    const { shell } = landing();
    // The hosted CSP is script-src 'self', so the guard is a same-origin script, placed after the
    // landing markup and before the deferred app module.
    const guard = shell.indexOf('src="/hosted-landing-guard.js"');
    expect(guard).toBeGreaterThan(shell.indexOf('id="landing"'));
    expect(guard).toBeLessThan(shell.indexOf('src="/src/main.tsx"'));
    expect(shell).not.toContain("document.cookie");
  });

  it("keeps the guard in lockstep with landingVisible()", () => {
    // The guard cannot import the module, so assert its rule textually: home route only, sign-in
    // navigations dropped, and no cookie read (sf_hosted_session is HttpOnly and unreadable).
    const guard = read("../public/hosted-landing-guard.js");
    expect(guard).toContain('location.pathname === "/"');
    expect(guard).toContain('has("signin")');
    expect(guard).not.toContain("document.cookie");
  });
});

describe("HostedLanding (the React landing)", () => {
  const html = () => renderToStaticMarkup(createElement(HostedLanding, { onSignIn: () => {} }));

  it("renders the shared copy, actions and installs", () => {
    const out = html();
    expect(out).toContain("<h1>Software Factory</h1>");
    for (const action of landingActions) expect(out).toContain(`>${action.label}</a>`);
    for (const install of landingInstalls) expect(out).toContain(install.command);
    expect(out).toContain(landingHero.slice(0, 40));
  });

  it("opens sign-in in place instead of navigating", () => {
    const out = html();
    expect(out).toContain('rel="nofollow"');
    expect(out).toContain('href="/?signin"');
  });
});

describe("landing rules", () => {
  it("shows the landing on the home route only", () => {
    expect(landingVisible("/", "")).toBe(true);
    expect(landingVisible("/", "?tab=gates")).toBe(true);
    expect(landingVisible("/", "?signin")).toBe(false);
    expect(landingVisible("/runner/approve", "")).toBe(false);
    expect(landingVisible("/web/runs/r_123", "")).toBe(false);
  });

  it("keeps the demo and sign-in hrefs in sync with the React actions", () => {
    const { shell } = landing();
    for (const action of landingActions)
      expect(shell).toContain(action.href.replaceAll("&", "&amp;"));
  });
});
