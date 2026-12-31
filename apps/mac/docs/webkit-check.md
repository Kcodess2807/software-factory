# The web app in WebKit (ADR-0010, condition 4)

Historical prototype check. Every screen of `apps/web` opened in the system WKWebView with `factory up --demo` data, in light and dark. Checked on 2026-11-25, macOS 27.2.1 (Apple M4 Pro), `apps/web` at the Wave 5 commit.

```sh
bun run --cwd apps/mac webkit-check            # snapshots and report in $TMPDIR/sf-p1-27-webkit-check
bun run --cwd apps/mac webkit-check -- --docs  # also refreshes apps/mac/docs/webkit/
```

## How

`scripts/webkit-check.ts` starts the checkout's `factory up --demo --port 0 --ready-json --parent-pid <its pid>`, then runs `scripts/webkit-check.swift` (built with `xcrun swiftc`). That loads each page in a fresh WKWebView at 1280 × 840 in an off-screen window, with the theme set the way the web app's own switch stores it (`localStorage["sf.theme"]`) and the view's appearance to match. After the load event and 2.5 s to settle, it records script errors, unhandled rejections, `console.error` and `console.warn`, some measurements, and the view's own snapshot. It needs no screen-recording permission (the Mac app's window itself can't be captured here: screen capture is refused for this session, as in P1-16).

The current Mac app uses Electron and Chromium. These snapshots cover the earlier WebKit prototype.

For comparison, the screens that looked wrong were also opened in headless Chrome (Google Chrome on this Mac).

## Results

[`webkit/results.md`](webkit/results.md) has the table for all 38 pages (19 screens × light and dark), with a screenshot each in [`webkit/`](webkit/).

- **Every screen renders in WebKit, in both themes.** No script error, no unhandled rejection and no console error or warning on any page; no error screen; no page scrolls sideways; the theme applied on all 38.
- **Every CSS and DOM feature the web app uses is supported** by this WebKit: `color-mix()`, `:has()`, container queries, `text-wrap: balance`, subgrid, `backdrop-filter`, `dvh`, the Popover API, `@starting-style`, `@property`.
- **Light and dark look the same** apart from the colours. Dark mode backgrounds, borders, badges and text contrast match the light layout on every screen.

| Screen | WebKit | Notes |
| --- | --- | --- |
| Needs you (`/`) | renders | Fixed (problem 1) |
| Runs, board (`/runs`) | renders | Fixed: whole columns only (problem 4) |
| Runs, table (`/runs?view=table`) | renders | Fixed (problem 3) |
| Run detail, every tab (Gates, Artifact, Timeline, Decision, Approvals, Sandbox, Trace; `fanout` falls back to Gates) | renders | Fixed (problem 1) |
| Run awaiting approval (`/runs/r_demo925`) | renders | The merge banner and gates render |
| Insights (`/insights`) | renders | Fixed (problem 2) |
| Work items, Workflows, Review queue, Runners, Connections | render | "Not available yet" placeholders, as designed |

## Problems found, and their fixes

All four were fixed by P1-25b and checked again in WebKit and Chromium at 1280 px, light and dark. The screenshots under `webkit/` were regenerated after the fix. **Problems 1 and 2 had one cause:** the check's window is off screen, so the page is hidden and draws no frames. affectUI's entrance animations then stay on their first frame: labels at opacity 0, bars at zero height, numbers rolling up from 0. The same happens in a background Chrome tab, and in the Mac app whenever its window is hidden. The web app now treats motion as reduced until the page is first shown (`apps/web/src/lib/still.ts`). The original findings follow.


1. **Buttons with no visible label.** The row actions in Needs you ("Re-run gate", "Open O", and the blocked items' action) and the Gates tab's re-run button render as empty boxes: the right size and border, no text. **The same in Chromium**, so not a WebKit problem. Likely the `Button` component's `sm` `secondary`/`ghost` styles (text colour or the label element). Screenshots: `webkit/light-inbox.jpg`, `webkit/dark-inbox.jpg`, `webkit/light-runs-r-demo921-tab-gates.jpg`.
2. **Insights: the bar chart has axes but no bars, and "What changed" is an empty panel.** The same in Chromium. Either the demo data gives the chart nothing to draw (cost per accepted outcome is $0.00 in the demo) or the chart doesn't render; worth a look with real data. Screenshots: `webkit/light-insights.jpg`, `webkit/dark-insights.jpg`.
3. **Runs table:** each row shows a second, empty checkbox-like square before the title, and the narrow columns' headers are truncated to one letter and an ellipsis ("G…", "C…", "A…"). The same in Chromium. Screenshot: `webkit/light-runs-view-table.jpg`.
4. **Runs board at 1280 px:** the four columns don't fit beside the sidebar, so the Blocked column's cards are cut at the right edge (their pills and times clipped). The page itself doesn't scroll sideways. Not confirmed in Chromium: headless Chrome showed the board's loading state within its 10 s budget. At the app's default window size (1280 × 840) this is what the owner sees. Screenshots: `webkit/light-runs.jpg`, `webkit/dark-runs.jpg`.

## Not checked

- Interactions: the command palette (⌘K), popovers and menus, toasts, focus rings, keyboard navigation, the Team/Mine switch, and the theme toggle itself. The check loads pages; it clicks nothing.
- Live updates over time: each page is captured 2.5 s after load, while the demo's live events are still arriving.
- Other window sizes than 1280 × 840, and Retina versus non-Retina differences (snapshots are at 2×, stored at 1×).
- The Mac app's own window (screen capture refused here); see "How" for why the result carries over.
