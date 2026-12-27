/**
 * The logged-out landing: what first-time visitors and crawlers see at factory.agentrail.co before
 * any session answers. `index.html` ships the same copy as static markup inside #root (React's
 * createRoot clears the container when the app mounts), and HostedGate renders HostedLanding from
 * React when the visitor stays signed out — these constants keep the two in lockstep.
 */

export const landingHero =
  "The open-source, local-first software factory for AI coding agents. Run Claude Code, Codex, " +
  "Copilot, Cursor, Gemini CLI, OpenCode, or Pi in sandboxes that hold zero write credentials, " +
  "verify every proposed change with offline deterministic gates, and approve the exact commit " +
  "before it merges.";

export type LandingAction =
  | { kind: "link"; label: string; href: string }
  | { kind: "signin"; label: string; href: string };

/** One-click paths out of the landing: the fixture demo, the repository, and sign-in. */
export const landingActions: readonly LandingAction[] = [
  { kind: "link", label: "Try the live demo", href: "/runs/r_v913?data=fixtures&tab=gates" },
  {
    kind: "link",
    label: "View on GitHub",
    href: "https://github.com/agentrail-co/software-factory",
  },
  { kind: "signin", label: "Sign in", href: "/?signin" },
];

export const landingInstalls: readonly { label: string; command: string }[] = [
  { label: "Install the CLI", command: "curl -fsSL https://get.agentrail.co | sh" },
  { label: "Start the local demo", command: "npx agentrail-factory up --demo" },
  {
    label: "Verify pull requests with the GitHub Action",
    command: "uses: agentrail-co/software-factory/action@v0.5.0",
  },
];

/** A signed-out visitor sees the landing on the home route only. Every other path — run deep
 * links, /runner/approve — renders the sign-in flow instead, and ?signin means sign-in was
 * requested. Keep the conditions in lockstep with apps/web/public/hosted-landing-guard.js, which
 * drops the static shell from index.html under the same rule before first paint. */
export function landingVisible(pathname: string, search: string): boolean {
  return pathname === "/" && !new URLSearchParams(search).has("signin");
}
