# Mobile release runbook

## 1. Enroll and reserve identifiers

1. Enroll the legal entity in the Apple Developer Program as an Organization (US$99 per year). Have the entity's D-U-N-S number and an Account Holder authorized to accept agreements. Enroll in Google Play Console as an Organization (US$25 one-time fee), verify the organization using its D-U-N-S number, and complete developer contact verification. [Apple membership](https://developer.apple.com/programs/whats-included) · [Apple D-U-N-S](https://developer.apple.com/help/account/membership/D-U-N-S) · [Play registration](https://support.google.com/googleplay/android-developer/answer/6112435) · [Play organization verification](https://support.google.com/googleplay/android-developer/answer/13628312)
2. New personal Play accounts created after November 13, 2023 need a closed test with at least 12 testers opted in continuously for 14 days before applying for production access. Internal testing does not count toward this requirement. [Play testing requirements](https://support.google.com/googleplay/android-developer/answer/14151465)
3. Create explicit Apple bundle IDs, App Groups, and widget extension IDs in **Certificates, Identifiers & Profiles** for each environment:

| Environment (`APP_ENV`) | Main iOS Bundle ID / Android Package | Widget Extension Bundle ID (`AgentRailFactoryWidget`) | Apple App Group (also shared Keychain group) |
| --- | --- | --- | --- |
| `production` | `dev.agentrail.factory` | `dev.agentrail.factory.widget` | `group.dev.agentrail.factory` |
| `preview` | `dev.agentrail.factory.preview` | `dev.agentrail.factory.preview.widget` | `group.dev.agentrail.factory.preview` |
| `staging` | `dev.agentrail.factory.staging` | `dev.agentrail.factory.staging.widget` | `group.dev.agentrail.factory.staging` |

   - On each **main App ID**, enable **Push Notifications**, **Associated Domains**, and **App Groups** (bound to the matching environment App Group above).
   - On each **Widget Extension App ID** (`*.widget`, matching `apps/mobile/targets/widget/expo-target.config.js`), enable **App Groups** bound to the exact same environment App Group. Because the App Group ID doubles as the shared Keychain access group for the read-only widget token, no separate `keychain-access-groups` entitlement is required; main-app session tokens stay isolated in the app's private Keychain group (`WHEN_UNLOCKED_THIS_DEVICE_ONLY`).
   - Prepare corresponding app records in App Store Connect and Play Console (`preview` has its own store record on each platform). Record the numeric Apple ID from each App Store Connect record.
4. Create the Expo organization project and link the dynamic app config to it with `owner` and `extra.eas.projectId`. From `apps/mobile`, use `eas credentials --platform ios` to configure remote iOS distribution certificates and **separate App Store / Ad Hoc provisioning profiles for both the main app target and the `AgentRailFactoryWidget` extension target** (`*.widget`) on every store profile. Use `eas credentials --platform android` for Android upload signing. Enable Play App Signing and retain the **app signing** SHA-256 fingerprint for App Links. Initialize EAS remote version counters above any previously uploaded build numbers. Set the app's marketing version before its first store release. [Expo build versions](https://docs.expo.dev/build-reference/app-versions/)

For Android testing without a Play Console account, `eas build --profile preview-apk --platform android` builds the preview app as an APK that installs from a link. It is signed with the EAS upload key, so add that key's SHA-256 fingerprint to `HOSTED_ANDROID_SHA256_CERT_FINGERPRINTS`, and uninstall the APK before installing the Play build.

The release owner needs to wire the EAS project, provision Android's Firebase client configuration through Expo's `android.googleServicesFile`, and install the SDK-compatible `expo-dev-client` dependency for development builds if these are absent. Recheck these prerequisites after integrating native push or widget changes. The development profile produces an iOS simulator build. Use the store profiles for physical-device push and WidgetKit checks.

## 2. Deploy the hosted origins and configure push

Deploy preview and production on separate HTTPS origins using the [hosted deployment guide](../deploy-render.md). Set `HOSTED_PUBLIC_ORIGIN` to the corresponding public origin. Only set `TRUST_PROXY=1` with a trusted reverse proxy in front of the hosted containers. Restrict direct access to the containers and configure the proxy to overwrite incoming forwarded headers, including `X-Forwarded-Proto`. Confirm the v2 mobile endpoints (`GET /api/hosted/mobile/widget-snapshot` and `DELETE /api/hosted/mobile/account`) are reachable and passing smoke checks on the deployed origin.

**Apple** · In Certificates, Identifiers & Profiles → Keys, create an APNs authentication key authorized for the app and the target APNs environment. Download the one-time `.p8` file and record its Key ID and the Apple Team ID. The same `.p8` APNs key signs both standard alert pushes (`apns-push-type: alert`, topic `<bundle ID>`) and Live Activity updates (`apns-push-type: liveactivity`, topic `<bundle ID>.push-type.liveactivity`). App Store submission uses a separately created App Store Connect API key.

| Hosted variable | Value |
| --- | --- |
| `HOSTED_APNS_PRIVATE_KEY` | Full APNs `.p8` PEM from the secret manager |
| `HOSTED_APNS_TEAM_ID` | Apple Developer team ID |
| `HOSTED_APNS_KEY_ID` | APNs signing key ID |
| `HOSTED_APNS_BUNDLE_ID` | Exact bundle ID for this deployment |
| `HOSTED_APNS_ALLOWED_ENVIRONMENTS` | `production` for both TestFlight and App Store. Use `sandbox` (or `sandbox,production`) for a sandbox-signed staging device build. |
| `HOSTED_IOS_APP_ID` | Signed application identifier, normally `<Team ID>.<bundle ID>` |

**Android** · Register each package as a Firebase Android app. Supply its `google-services.json` to native prebuild, for example through an EAS file variable read by `android.googleServicesFile`. Enable Firebase Cloud Messaging API v1. Create a dedicated service account with permission to send FCM messages in that project and store its key in the hosted secret manager. Play submission uses a separate service account. [Expo Android push credentials](https://docs.expo.dev/push-notifications/fcm-credentials/) · [FCM HTTP v1 authorization](https://firebase.google.com/docs/cloud-messaging/auth-server)

| Hosted variable | Value |
| --- | --- |
| `HOSTED_FCM_PROJECT_ID` | Service account JSON `project_id` |
| `HOSTED_FCM_CLIENT_EMAIL` | Service account JSON `client_email` |
| `HOSTED_FCM_PRIVATE_KEY` | Service account JSON `private_key`, with PEM line breaks |
| `HOSTED_ANDROID_PACKAGE_NAME` | Exact Android application ID for this deployment |
| `HOSTED_ANDROID_SHA256_CERT_FINGERPRINTS` | Comma-separated, colon-delimited SHA-256 fingerprints of the certificates signing the installed build. Use Play App Signing's certificate for Play installs. |

Restart the hosted service and check both files without auth or redirect following. Replace the example hostname with the release origin.

```sh
origin=https://factory.example.invalid
curl -fsS -D - "$origin/.well-known/apple-app-site-association"
curl -fsS -D - "$origin/.well-known/assetlinks.json"
```

Both responses must be HTTP 200 with JSON content type. Confirm AASA lists the signed application ID and has the `/web/*` exclusion before `/workspaces/*/runs/*` and `/runs/*`. Confirm asset links declares `delegate_permission/common.handle_all_urls`, the exact package name, and the installed app's signing fingerprint. Reinstall after changing associations and allow time for Apple or Android caches to refresh.

## 3. Enable iOS Widgets (`APP_IOS_WIDGETS=1`) and dispatch Mobile Release

### Enabling the Swift WidgetKit & ActivityKit extension (`@bacons/apple-targets`)

The Swift widget and Live Activity target lives in `apps/mobile/targets/widget/` (`FactoryPulseWidget`, `FactoryRunLiveActivity`, `WidgetIntents`, and `PrivacyInfo.xcprivacy`, targeting iOS 17.0+). It is gated behind `APP_IOS_WIDGETS=1` in `apps/mobile/app.config.ts` so local dev without `@bacons/apple-targets` keeps working cleanly.

1. Confirm `@bacons/apple-targets` is installed in `apps/mobile/package.json` for the release build.
2. Verify the Apple Developer Portal provisioning profiles (Section 1) cover both `<bundleId>` and `<bundleId>.widget` with the matching App Group (`group.<bundleId>`).
3. Run a local iOS prebuild dry-run on macOS (optional but recommended before the first widget store build) to confirm Xcode target generation, `NSSupportsLiveActivities: true`, `INAlternativeAppNames`, App Group entitlements, and both `PrivacyInfo.xcprivacy` manifests:

```sh
source ~/.nvm/nvm.sh && nvm use
cd apps/mobile
APP_ENV=preview APP_IOS_WIDGETS=1 APPLE_TEAM_ID=<TEAM_ID> APP_SERVER_ORIGIN=https://factory.example.invalid \
  bunx expo prebuild --platform ios --clean
```

4. Set `APP_IOS_WIDGETS=1` in the EAS environment (`preview` / `production`) or GitHub Actions release environment so EAS Build runs `@bacons/apple-targets` during remote prebuild and signs the `.appex` extension with the widget provisioning profile.

### Optional Sentry error reporting

Set these in the EAS environment for the profile. Without `APP_SENTRY_DSN` the app reports nothing.

| EAS variable | Visibility | Value |
| --- | --- | --- |
| `APP_SENTRY_DSN` | Plain text | DSN of a React Native Sentry project. It ships inside the app. |
| `SENTRY_ORG`, `SENTRY_PROJECT` | Plain text | Slugs from Sentry, for source map and debug symbol upload |
| `SENTRY_AUTH_TOKEN` | Secret | [Organization auth token](https://docs.sentry.io/account/auth-tokens/) for the upload |

The build uploads source maps and symbols only when it has the last three. An upload failure fails the
build. Set `SENTRY_ALLOW_FAILURE=true` to continue without readable stack traces.

The app records crashes, unhandled errors, and one trace in ten in production. When an error happens it also
sends a replay of the surrounding screens with all text, images and icons masked. Touches keep component
names and drop labels. Requests drop query strings.

Before the first store build with a DSN:

1. Add the [location scrubbing rule](../deploy-render.md#optional-sentry-error-reporting) in Sentry. Without it Sentry
   stores each user's city, and both stores require you to declare approximate location.
2. Copy the crash and diagnostics row from
   [store-metadata.md](store-metadata.md#app-privacy-and-data-safety) into both store questionnaires.

### Configure and dispatch Mobile Release

1. Create GitHub environments `mobile-preview` and `mobile-production`. Restrict deployments to trusted release refs and limit access to credentials. Set environment variables `APP_SERVER_ORIGIN` (bare public HTTPS origin) and `APP_IOS_WIDGETS=1` (for widget-enabled iOS builds), and set environment secret `EXPO_TOKEN` to a release automation token with access to the Expo project. The workflow passes the origin into the EAS build profile so the remote build and local Expo config use the same value.
2. For iOS upload, create a team API key in App Store Connect → Users and Access → Integrations with permission to upload builds. Store the original multiline key as `ASC_API_KEY_P8`, the key ID as `ASC_API_KEY_ID`, and the issuer ID as `ASC_API_KEY_ISSUER_ID` in GitHub environment secrets. Set environment variable `ASC_APP_ID` to the corresponding numeric Apple ID. For Android upload, grant an Android Publisher service account release permissions for the intended app and track in Play Console. Store its complete JSON as `GOOGLE_SERVICE_ACCOUNT_JSON` in GitHub environment secrets. [Expo iOS submission](https://docs.expo.dev/submit/ios/) · [Expo Android submission](https://docs.expo.dev/submit/android/)
3. Run the **pre-submit EAS verification checklist** before setting `submit=true`:
   - `apps/mobile/eas.json` profile (`preview` / `production`) has `autoIncrement: true`, `APP_APNS_ENVIRONMENT=production` for store profiles, and exact `APP_SERVER_ORIGIN`.
   - `eas credentials --platform ios` shows valid, non-expired Distribution certificates and App Store provisioning profiles for BOTH `<bundleId>` and `<bundleId>.widget` with matching App Group entitlements.
   - `expo-updates` is **not** installed (App Store Guideline 2.5.2 compliance).
   - Both the main app Privacy Manifest (`CA92.1`, `1C8F.1`, `C617.1`, `35F9.1`, `NSPrivacyTracking: false`) and `targets/widget/PrivacyInfo.xcprivacy` (`1C8F.1`, `NSPrivacyTracking: false`) are present in the compiled IPA.
   - Export compliance declaration (`usesNonExemptEncryption` in `app.config.ts` and App Store Connect) is re-confirmed if end-to-end encrypted QR pairing (`X25519` + `ChaCha20-Poly1305`) is enabled in this build (ADR-0031 Condition 5).
4. In Actions → **Mobile Release** → **Run workflow**, select a trusted ref, `preview` or `production`, and `all`, `ios`, or `android`. Start with `submit=false` to verify native signing (including nested `.appex` signing) and artifact creation. With `submit=true`, the run builds new artifacts, waits for the selected builds to finish, and submits by their exact EAS build IDs. Record the source SHA, EAS build IDs, platform build numbers, hosted origin, and submission status. Use the EAS dashboard to monitor a remote build if its GitHub job times out. If upload fails after a successful build, inspect the submission and retry only the missing upload with the original build ID and corresponding profile credentials.

## 4. Move through the test tracks

1. **TestFlight Internal.** Dispatch `preview` for iOS with submission enabled. Wait for App Store Connect processing, complete any export compliance prompts, and add the build to an internal group of eligible App Store Connect users. Install via TestFlight on a physical iPhone (with Dynamic Island) and iPad, and execute the [v2 physical-device QA checklist](qa-checklist.md).
2. **TestFlight External.** Add the verified preview build to an external group. Supply beta review contact details, instructions, and the working demo sign-in. Submit for Beta App Review where required. Enable invitations after approval.
3. **Play Internal.** Dispatch `preview` for Android with submission enabled. Confirm the app bundle lands in Internal testing. If the API cannot bootstrap the app, use a build-only dispatch and upload its first signed AAB in the Play Console, then retry API submissions on subsequent versions. Choose internal testers, roll out the internal release, and share the opt-in link. Install from Play to test the Play-signed artifact. [Manual Play upload](https://docs.expo.dev/submit/android-manual/)
4. **Play Closed.** Create a closed track, promote the tested preview bundle to it, set tester groups and countries, and start the rollout after Play review as applicable. For accounts subject to the personal-account rule, keep the required testers continuously opted in and apply for production access when eligible.

### Physical-device checks

On a Play-installed Android phone and TestFlight-installed iPhone and iPad, execute all sections of [docs/mobile/qa-checklist.md](qa-checklist.md):
- **Push & deep links:** Sign in as the eligible demo reviewer, allow notifications, trigger an approval from the operator account, confirm generic lock-screen alert text with zero code/diff/filename, tap from foreground/background/terminated states, and verify Universal Links / App Links while signed in and signed out.
- **Risk tiers:** Verify low-risk approve, medium-risk diff-before-approve gate, and high-risk `/web/` browser handoff with zero return loop.
- **Design system & HIG:** Audit Light (Page Fog / Ink Navy) and True Black OLED Dark, Dynamic Type (`Default` → `xxxLarge` → `AX3`), `Reduce Transparency`, `Reduce Motion`, `Increase Contrast`, `Bold Text`, VoiceOver/TalkBack, 44pt/48dp touch targets, and iPad 13" Split View + hardware keyboard.
- **iOS Widgets & Live Activities:** Verify all 6 **Factory Pulse** widget families across Light/Dark/Clear/Tinted Home Screen modes, `.privacySensitive()` lock-screen redaction, `Refresh`/`Filter` AppIntents, per-row deep links, opt-in Dynamic Island Live Activity lifecycle, widget token isolation, and **immediate wipe on logout, revocation, and account deletion**.
- **Account deletion (5.1.1(v)):** Verify confirmation/cancel guard, sole-owner HTTP 409 block, and disposable-account HTTP 204 deletion with full local Keychain + widget wipe.

## 5. Seed the App Review Demo Workspace

1. On each origin under review, create **App Review Demo Workspace** using a release-operator account. In the web UI, register a dedicated email/password reviewer account and add it to that workspace. Keep the review account out of other workspaces. Assign a role allowed by the run's review policy. Optionally create a separate disposable test account if App Review requests a live end-to-end account deletion test without affecting the shared demo workspace.
2. From the operator account, use an isolated sample repository and the [hosted walkthrough](../deploy-render.md#browser-walkthrough) to prepare harmless changes with readable diffs and passing gate evidence. Keep provider setup with the operator. Seed:
   - Multiple pending **low-risk** approvals (replenished throughout the review window),
   - At least one pending **medium-risk** approval (demonstrating diff-viewed requirement),
   - At least one **high-risk** approval (demonstrating web-only handoff), and
   - At least one **active running session / run** (so reviewers can inspect **Sessions**, **Factory Pulse** running counts, and opt-in **Follow on Lock Screen** Live Activities).
   Use separate author and reviewer identities so separation of duties allows the reviewer to approve.
3. On the exact store build, sign in with the review account, select **App Review Demo Workspace**, and verify **Inbox → sample run → Diff → Evidence → Approve**, **Sessions → Chat ↔ Terminal → Pair Desktop sheet**, **Runs**, **Insights**, **Factory Pulse widget**, **Live Activity**, and **Control → Danger Zone → Delete Account…** confirmation guard. The reviewer uses the supplied app account without GitHub, API keys, payment, MFA, local desktop, or operator setup. Replenish consumed approvals during review and keep the origin and credentials reachable for the entire review window.
4. Put credentials and run instructions into App Store Connect **App Review Information** (and **Beta App Review Information** for external TestFlight) and Play Console **App content → App access**. Use the [review notes template](store-metadata.md#app-review-notes). Store passwords in the release password manager and console access fields. Keep them out of git, screenshots, and build logs.

## 6. Submit for public release

1. Confirm the release audit, live hosted execution, and all applicable rows of [docs/mobile/qa-checklist.md](qa-checklist.md) are Pass. Finish [docs/mobile/store-metadata.md](store-metadata.md), App Privacy / Data Safety disclosures, Privacy Manifests, export compliance confirmation, 5.1.1(v) account deletion links, and iPhone + iPad + Widget screenshots before sending for review.
2. Dispatch `production` on the approved source ref with `submit=true` (and `APP_IOS_WIDGETS=1` for iOS widgets). Production uses different bundle IDs, App Groups, widget extension IDs, and store records from preview. Repeat physical-device checks for the production builds via TestFlight and Play Internal. On Play, make the uploaded production artifact available to the internal track from the artifact library or upload that signed bundle there first on initial setup.
3. In App Store Connect, attach the verified build to the intended App Store version, complete export compliance and review information (including Guidelines 2.5.2, 4.2.7, 4.8, 3.1.1, and 5.1.1(v) notes), and send it for App Review. Select manual release to control the public launch.
4. In Play Console, check the production draft contains the verified version code, complete release notes, Data Safety, account deletion link, and App content, and send for review. Use managed publishing if available to control the launch. Confirm both reviews and release the approved versions from their consoles.
