# Mobile store metadata

## Listing draft

| Field | App Store Connect | Google Play Console |
| --- | --- | --- |
| App name | AgentRail Factory | AgentRail Factory |
| Subtitle / short description | Control plane for AI software runs | Inspect diffs, monitor live agent sessions, and approve verified changes. |
| Primary category | Developer Tools | Tools |
| Search keywords | approval,diff,code review,ai agent,verification,widgets,terminal,workflow,developer,ci | Use relevant terms in the description. Play has no separate keyword field. |
| Support | `https://example.invalid/support` | `https://example.invalid/support` and `support@example.invalid` |
| Privacy policy | `https://example.invalid/privacy` | `https://example.invalid/privacy` |

Replace the support and privacy placeholders with reachable public URLs. [Apple categories](https://developer.apple.com/app-store/categories/) · [Play categories](https://support.google.com/googleplay/android-developer/answer/9859673)

**Full description for both stores**

AgentRail Factory is the mobile control plane for authorized developers and reviewers managing software factory runs. Sign in to your hosted AgentRail Factory workspace or pair with your own local desktop daemon over an end-to-end encrypted connection to stay on top of every change from your iPhone, iPad, or Android device.

- **Decision Inbox:** Review pending approvals in real time. Inspect unified diffs, file changes, and independent offline verification gate evidence before approving, requesting revisions, or rejecting eligible low- and medium-risk changes. High-risk changes remain web-only with one-tap handoff to the browser.
- **Live Sessions & Terminal:** Follow active hosted runs and paired local desktop sessions with a structured Chat view and ANSI Terminal view. Attach to your own local desktop via one-time encrypted QR pairing (`factoryd`) with a Local Network Only option.
- **Runs & Insights:** Filter runs by status or risk tier, start new tasks from the composer, and track workspace pass rates, active runs, and spend in the Insights ledger.
- **Home Screen, Lock Screen & Dynamic Island (iOS):** Glance at pending approvals and running sessions with the **Factory Pulse** widget (`systemSmall`, `systemMedium`, `systemLarge`, and Lock Screen accessories) and opt in to follow individual runs in the Dynamic Island. Widgets are strictly read-only and redacted on locked screens by default—no one-tap approvals.
- **Adaptive iPad Split View & Accessibility:** Built for iPhone and iPadOS Split View with Light and True Black OLED Dark themes, Dynamic Type scaling, VoiceOver/TalkBack support, and Face ID / Touch ID App Lock.

AgentRail Factory executes no code on your phone or tablet; all agent execution and verification happen on your remote workspace server or your paired desktop. Requires an authorized AgentRail Factory workspace or a local AgentRail desktop daemon.

## Screenshot matrix

Capture this set using the seeded **App Review Demo Workspace** on release UI with synthetic data only (no real repositories, tokens, or personal emails). Capture both Light (Page Fog) and True Black OLED Dark examples across the set where helpful.

| Device class | Capture size | Screens |
| --- | --- | --- |
| iPhone 6.7-inch (Dynamic Island) | 1290 × 2796 portrait (e.g., iPhone 15 Pro Max / 16 Pro Max) | 1–7 |
| iPhone 6.5-inch | 1242 × 2688 portrait (e.g., iPhone 11 Pro Max) | 1–5 |
| iPad 13-inch (Split View) | 2064 × 2752 portrait and 2752 × 2064 landscape (Split View master-detail) | 1, 2, 4, 5 |
| Android phone 16:9 class | 1080 × 1920 portrait (9:16) | 1–5 |
| Android phone 9:19.5 | 1080 × 2340 portrait | 1–5 |

1. **Decision Inbox & Workspace Switcher** showing pending low-, medium-, and high-risk items with live status indicator and unread badge (and on iPad 13", Split View showing the Inbox list beside an open Run Review pane).
2. **Run Diff Review & Gate Evidence** showing syntax-clear unified diff hunks, verification gate outcomes, and eligible low/medium-risk approval controls.
3. **High-Risk Web Handoff** showing mobile approval disabled with the **Review & Approve in Web App** handoff button.
4. **Live Sessions & Terminal** showing the Sessions tab or an active session's **Chat ↔ Terminal** toggle, execution mode badge (`Sandbox` / `Direct Local`), and terminal accessory bar.
5. **Runs, New Task & Insights** showing the Runs filter list with **New Task** sheet or Insights KPI tiles (`Total Runs`, `Pass Rate`, `Active Runs`, `Total Spend`).
6. **Home Screen & Lock Screen Widgets (`Factory Pulse`)** showing iOS `systemSmall`/`systemMedium`/`systemLarge` widgets plus Lock Screen accessory widgets (`accessoryCircular`, `accessoryRectangular`, `accessoryInline`) with read-only counts and Refresh/Filter controls.
7. **Dynamic Island & Lock Screen Live Activity** showing an opt-in followed run's stage progress, gate fraction, and elapsed time on the Lock Screen and Dynamic Island.

Export opaque PNGs. Upload the iPhone and iPad 13-inch captures to the corresponding App Store Connect Media Manager slots and confirm current required display sizes. Upload a consistent Android phone set (2–8 captures accepted, including at least four 1080 × 1920 portrait captures for Play's recommendation). Review cropped/scaled previews in both consoles before submission. [Apple screenshot specifications](https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications/) · [Play preview assets](https://support.google.com/googleplay/android-developer/answer/9866151)

## App Privacy and Data Safety

Use this table to complete App Store Connect **App Privacy** and Google Play Console **Data Safety** questionnaires against the final release build and deployed hosted origin. Mark all collected items strictly for **App Functionality** (and **Account Management** on Play where applicable), with **no tracking** and **no third-party advertising**.

| Data / capability | Apple App Privacy | Google Play Data Safety | Handling & scope |
| --- | --- | --- | --- |
| Account email | Contact Info → Email Address. Collected, linked, App Functionality, no tracking. | Personal info → Email address. Collected, required for hosted mode, App functionality and Account management. | Used for hosted email/password sign-in, SSO identity matching, and account deletion confirmation. |
| Account user ID | Identifiers → User ID. Collected, linked, App Functionality, no tracking. | Personal info → User IDs. Collected, required for hosted mode, App functionality and Account management. | Used for workspace access control, separation of duties, and reviewer attribution. |
| Push device token (APNs / FCM) | Identifiers → Device ID. Collected, linked, App Functionality, no tracking. | Device or other IDs. Collected (optional via notification permission), App functionality. | Bound to the active device session for opaque approval alerts (`apns-push-type: alert`). APNs and FCM process tokens for delivery only. |
| Live Activity push token (iOS) | Identifiers → Device ID. Collected, linked, App Functionality, no tracking. | Not applicable (iOS ActivityKit only). | Generated per opted-in **Follow on Lock Screen** run (`apns-push-type: liveactivity`). Revoked immediately when the run ends, is unfollowed, or the user signs out / deletes their account. |
| App installation ID | Identifiers → Device ID. Collected, linked, App Functionality, no tracking. | Device or other IDs. Collected, required for hosted mobile sessions, App functionality. | Binds rotating refresh tokens and widget tokens to a specific device session family for replay detection and remote revocation. |
| Review decisions & diff comments | Usage Data → Product Interaction and User Content → Other User Content. Linked, App Functionality, no tracking. | App activity → App interactions and Other user-generated content. Collected when submitted, App functionality. | Hosted records cryptographically bind each decision and optional comment / inline diff comment to the signed-in reviewer and exact artifact hash. |
| Crash and diagnostic reports (only when the build sets `APP_SENTRY_DSN`) | Diagnostics → Crash Data, Performance Data and Other Diagnostic Data. Collected, not linked, App Functionality, no tracking. | App info and performance → Crash logs, Diagnostics and Other app performance data. Collected, App functionality. | Sent to Sentry as a service provider. Includes a random installation ID, device model, OS version, screen names, request paths with opaque IDs, and a fully masked replay around each error. No account, name, email, or screen text. |
| Approximate location (only when the build sets `APP_SENTRY_DSN`) | Location → Coarse Location. Collected, not linked, App Functionality, no tracking. | Location → Approximate location. Collected, App functionality. | The app never asks for location. Sentry stores a city and country worked out from the IP address of each report. |
| Camera (optional, QR pairing) | **Not collected / not linked.** On-device only. | **Not collected / not shared.** On-device only. | Requested only when the user opens **Scan QR code** in **Pair Desktop** (`NSCameraUsageDescription`). Scans single-use `agentrail-pair://` codes strictly on-device; camera frames are never recorded or uploaded. Manual code paste works if refused. |
| Microphone & Speech Recognition (optional, voice dictation) | **Not collected** (dictated text is only submitted if the user sends a task or comment). | **Not collected / not shared.** Raw audio is not uploaded to AgentRail servers. | Requested only when the user taps voice dictation (`NSMicrophoneUsageDescription`, `NSSpeechRecognitionUsageDescription`). Uses on-device speech recognition where supported; typing works if refused. |
| Face ID / Biometrics (optional, App Lock & protected actions) | **Not collected.** OS-local `LocalAuthentication` only. | **Not collected.** OS-local biometric prompt only. | Used for App Lock and confirming protected actions such as Direct Local terminal input (`NSFaceIDUsageDescription`). Biometric templates never leave the OS secure enclave; device passcode fallback is supported. |
| Local Network & Bonjour (`_agentrail._tcp`) | **Not collected.** Local peer discovery only. | **Not collected.** Local peer discovery only. | Used to discover and connect directly over LAN to the user's own `factoryd` desktop daemon (`NSLocalNetworkUsageDescription`, `NSBonjourServices: ["_agentrail._tcp"]`). Tailnet or E2E relay fallback is available if refused. |

### Privacy Manifest (`PrivacyInfo.xcprivacy`)

- **Main app (`apps/mobile/app.config.ts`):**
  - `NSPrivacyTracking`: `false` (no tracking domains, no advertising SDKs).
  - `NSPrivacyAccessedAPICategoryUserDefaults`: reasons `CA92.1` (app-local preferences) and `1C8F.1` (App Group `group.dev.agentrail.factory` shared container with the widget extension).
  - `NSPrivacyAccessedAPICategoryFileTimestamp`: reason `C617.1` (displaying/managing local file metadata in runtime bundles).
  - `NSPrivacyAccessedAPICategorySystemBootTime`: reason `35F9.1` (event timing in the bundled Sentry SDK).
  - `NSPrivacyCollectedDataTypes`: crash, performance and other diagnostic data and coarse location, unlinked, only when the build sets `APP_SENTRY_DSN`. Otherwise `[]`.
- **Widget extension (`apps/mobile/targets/widget/PrivacyInfo.xcprivacy`):**
  - `NSPrivacyTracking`: `false`, `NSPrivacyTrackingDomains`: `[]`, `NSPrivacyCollectedDataTypes`: `[]`.
  - `NSPrivacyAccessedAPICategoryUserDefaults`: reason `1C8F.1` (reading/writing the App Group shared `WidgetSnapshotV1` state and filter selection).

### Data minimization, storage, and export compliance

- **Tracking and advertising:** Zero tracking, zero data broker sharing, and zero third-party advertising SDKs. On Google Play, mark data sharing as **No** where processing is limited to service-provider delivery (APNs/FCM).
- **Push, Widget, and Live Activity privacy:** Standard push payloads contain opaque workspace/run/approval IDs and generic alert copy—zero code, diffs, filenames, or credentials. `WidgetSnapshotV1` (≤ 32 KB in the App Group) stores only counts, opaque run IDs, closed status enums, risk tiers, gate fractions, and optional titles (hidden by default in **Redacted Lock Screen** mode and marked `.privacySensitive()` in SwiftUI). Live Activity payloads stay under 4 KB and contain only stage, gate progress, status, timestamps, and the opaque run ID for runs the user explicitly followed.
- **Credential isolation:** Main session tokens are stored in iOS Keychain (`WHEN_UNLOCKED_THIS_DEVICE_ONLY`) and Android Keystore via Expo SecureStore. The widget extension receives a separate read-only widget token in the shared Keychain access group scoped exclusively to `GET /api/hosted/mobile/widget-snapshot`; it cannot approve changes or read main-app session credentials.
- **Immediate wipe & account deletion:** Signing out, revoking a device session, forgetting a desktop, or deleting an account via **Control → Danger Zone → Delete Account…** (`DELETE /api/hosted/mobile/account`) immediately wipes Keychain tokens, deletes the App Group widget snapshot, ends active Live Activities, and reloads all widgets before showing the signed-out screen. Publish working privacy policy and account deletion URLs and verify them from the release build.
- **Export compliance (ADR-0031 Condition 5):** `apps/mobile/app.config.ts` sets `ios.config.usesNonExemptEncryption: false` for builds that rely solely on standard HTTPS and OS Keychain encryption. **Before submitting any build with end-to-end encrypted QR pairing enabled** (`Noise_IKpsk2_25519_ChaChaPoly_SHA256` using X25519 + ChaCha20-Poly1305), the release owner must re-confirm the App Store Connect export compliance declaration (`usesNonExemptEncryption` and any required BIS self-classification / French encryption documentation).

[Apple App Privacy](https://developer.apple.com/app-store/app-privacy-details/) · [Apple Privacy Manifests](https://developer.apple.com/documentation/bundleresources/privacy-manifest-files) · [Google Play Data Safety](https://support.google.com/googleplay/android-developer/answer/10787469) · [Google Play account deletion](https://support.google.com/googleplay/android-developer/answer/13327111)

## App Review Notes

Paste the block below into App Store Connect **App Review Information** (and **Beta App Review Information** for external TestFlight) and Play Console **App content → App access**. Enter demo credentials only in the consoles' designated credential fields—never commit credentials to git or listing text.

> **App Review Compliance Summary**
>
> - **Guideline 2.5.2 (Self-Contained App / No Downloaded Code):** AgentRail Factory is strictly a native control plane. Zero code is downloaded onto or executed on iOS. All AI agents, builds, and verification gates run on the user's remote workspace server or paired computer; the mobile app only renders structured run metadata, unified diffs, logs, and terminal text. Over-the-air JavaScript updates (`expo-updates`) are not installed.
> - **Guideline 4.2.7 (Remote Desktop Clients):** Desktop pairing (`Sessions → Pair Desktop`) is a local-network-first (`_agentrail._tcp` Bonjour + one-time encrypted QR code) control plane for the user's own authorized `factoryd` daemon. The app renders native UI from structured data and never mirrors the desktop screen or Browser Preview (previews open in Safari). A **Local network only** toggle restricts terminal traffic to the LAN. No physical desktop is required for App Review; all core features work with the hosted demo workspace below (a short pairing demonstration video can be provided on request).
> - **Guideline 4.8 (Login Services):** The app offers Email/Password sign-in, Workspace OIDC/SAML SSO (PKCE), and local desktop QR pairing only. There are no consumer third-party social logins.
> - **Guideline 3.1.1 (In-App Purchase):** There are zero pricing pages, upgrade buttons, or external checkout links anywhere in the app or on the `/web/*` review pages it opens. QR pairing connects to a user-owned local daemon and unlocks no paid features.
> - **Guideline 5.1.1(v) (In-App Account Deletion):** Permanent account deletion is built into **Control → Danger Zone → Delete Account…** (`DELETE /api/hosted/mobile/account`). Tapping **Delete Account…** explains what is removed (device sessions, widget tokens, Live Activities, push registrations, personal profile, and memberships; pseudonymous audit IDs retained for change-history integrity), requires typing the account email (plus password for password accounts), and immediately revokes credentials and wipes local/widget data. Sole workspace owners are blocked with a clear prompt to transfer or delete the workspace first. Please test the email confirmation and **Cancel** guard on the shared demo reviewer account, or use the separate disposable deletion test account if provided in review credentials so the demo workspace remains usable.
>
> **Demo Walkthrough (App Review Demo Workspace)**
>
> 1. **Sign In:** Sign in with the reviewer credentials in the App Review access fields. Select **App Review Demo Workspace** if not already selected. No GitHub account, model API key, or local desktop is required.
> 2. **Pending Low- & Medium-Risk Approvals (`Inbox` tab):** Open **[pending low-risk demo run title]**, inspect **Diff** and **Evidence**, and tap **Approve** to verify end-to-end approval (this reviewer account did not author the change). Open **[pending medium-risk demo run title]** and verify that opening the current diff unlocks the medium-risk decision controls.
> 3. **High-Risk Web Handoff (`Inbox` tab):** Open **[pending high-risk demo run title]** and confirm native **Approve** is omitted and **Review & Approve in Web App** opens the matching `/web/workspaces/.../runs/...` URL in the browser.
> 4. **Live Sessions & Pairing (`Sessions` tab):** Open the **Sessions** tab to inspect **[active demo session title]**, switch between **Chat** and **Terminal**, and tap **Pair Desktop** to inspect the QR/manual code pairing sheet and **Local network only** toggle (no desktop needed; tap **Close** to exit).
> 5. **Runs & Insights (`Runs` & `Insights` tabs):** Filter runs in **Runs**, tap **New Task** to inspect the task composer, and open **Insights** to view workspace pass rate, active runs, and spend ledger.
> 6. **Home Screen & Lock Screen Widgets (`Factory Pulse`):** Return to the iOS Home Screen (or Lock Screen), add the **Factory Pulse** widget (`systemSmall`, `systemMedium`, `systemLarge`, or Lock Screen accessories), verify pending approval and running session counts, and test the **Refresh** and **Filter** buttons (widgets are read-only and never offer one-tap Approve). Toggle **Control → Widget Privacy** between **Redacted Lock Screen** and **Standard** to verify lock-screen redaction.
> 7. **Opt-In Live Activity & Dynamic Island:** In **Control → Appearance & Privacy**, enable **Live Activities**. Open **[active demo session / running run title]** and tap **Follow on Lock Screen** to view stage progress, gate counts, and elapsed time on the Lock Screen and Dynamic Island.
> 8. **Account Deletion Walkthrough:** In **Control**, scroll to **Danger Zone** and tap **Delete Account…** to verify the permanent deletion disclosure, email confirmation guard, and **Cancel** action.
>
> Notifications, Camera, Microphone/Speech, Local Network, and Face ID are all optional and requested only at first use with manual fallbacks. If you need fresh pending demo approvals or assistance, contact **[review contact]**.
