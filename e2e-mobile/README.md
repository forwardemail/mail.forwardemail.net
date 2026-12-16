# e2e-mobile

Android (and later iOS) E2E tests for the Tauri app, driven by **Vitest** + the [`webdriverio`](https://www.npmjs.com/package/webdriverio) client + [Appium 2](https://appium.io). CI runs it nightly and on `workflow_dispatch`. It does not run on PRs because cold-start emulator boots are slow and intermittently flaky.

## How it differs from `e2e-webview/`

The desktop suite uses `tauri-plugin-webdriver` (a W3C server embedded in the app). On Android we use **Appium with the UiAutomator2 driver** instead, because:

- Tauri's docs name mobile-via-Appium as the supported path.
- Appium's `webview` context switching gives standard CSS selectors against the DOM with no app-side plugin, used in full on iOS. (On Android the CI emulator cannot survive the context switch, so the Android smoke is native-only; see [Smoke spec internals](#smoke-spec-internals).)
- The Cargo `webdriver` feature is desktop-only and would not compile for Android targets anyway.

## Local prerequisites (Mac)

1. Java 17 (Temurin recommended).
2. Android SDK + NDK 27.0.12077973 (`ANDROID_HOME` set).
3. Rust target: `rustup target add x86_64-linux-android`.
4. An Android emulator booted (API 34, `google_apis`, `x86_64`).
5. Appium 2 + UiAutomator2 driver installed globally:
   ```sh
   npm install -g appium@^2
   appium driver install uiautomator2
   ```
6. Appium server running externally (`appium --port 4723 &`). Unlike the desktop harness, this suite does _not_ spawn Appium itself: most local dev setups already have Appium running, and CI starts it inside the emulator-runner action.

## Build the APK

From the repo root:

```sh
pnpm install
pnpm tauri android init
pnpm tauri android build --apk --debug --target x86_64
```

Output: `src-tauri/gen/android/app/build/outputs/apk/x86_64/debug/*.apk`.

## Run the tests

```sh
appium --port 4723 &
APK_PATH="$(realpath src-tauri/gen/android/app/build/outputs/apk/x86_64/debug/*-debug.apk)" \
  pnpm --dir e2e-mobile test
```

## Smoke spec internals

The spec splits by platform because only one of the two CI environments can survive switching into the WebView context:

- **iOS** (the simulator has a real GPU): the spec switches into the WKWebView context (`switchToTauriWebview`) and runs the full in-WebView assertions: the Tauri bridge is up (`__TAURI_INTERNALS__` is defined) and the frontend rendered a non-empty title. The switch uses **polling, not a fixed sleep**, since the WebView context can take 10–30s to appear after `NATIVE_APP`.
- **Android** (the CI emulator runs software GL): switching into the WebView context via chromedriver reliably takes the emulator offline in a WebView GPU-rasterization storm. So the Android path is **native-only**: it never attaches chromedriver and never inspects the DOM. It asserts (a) a WebView context carrying the app bundle id appeared, proving the app process launched and its WebView came up, and (b) a WebView node exists in the native view hierarchy.

**Caveat: what the Android smoke does NOT prove.** Because it never reads the DOM, it only guarantees launch and the native shell, not that the web app rendered. A blank-white WebView would still pass. This is the deliberate, emulator-safe bar chosen for 1.0 (release gating is the desktop pipeline, not this nightly job). Proving the Android web app renders needs a real GPU, so the BrowserStack real-device run (below) does the full in-WebView assertions on Android.

## CI

`.github/workflows/e2e-mobile-android.yml` runs nightly at 06:00 UTC plus `workflow_dispatch`. Single matrix row: API 34, `google_apis`, `x86_64`, Pixel 6 profile. Test step uses `continue-on-error: true` (informational). The desktop release pipeline handles release blocking.

## Real devices (BrowserStack App Automate)

The same suite runs on BrowserStack real devices when `E2E_REMOTE=browserstack`
(see `.github/workflows/e2e-mobile-browserstack.yml`: Android nightly, iOS on
Mondays, or on demand). Real devices have a GPU, so Android runs the full
in-WebView assertions there instead of the native-only emulator checks. Each
session is marked passed or failed in the BrowserStack dashboard, which also
keeps its video and device logs.

Run it locally against an app you already uploaded:

```bash
cd e2e-mobile
E2E_PLATFORM=android E2E_REMOTE=browserstack \
BROWSERSTACK_USERNAME=… BROWSERSTACK_ACCESS_KEY=… \
BROWSERSTACK_APP_URL=bs://… BS_DEVICE="Google Pixel 8" BS_OS_VERSION=14.0 \
pnpm test
```

| Variable                     | Meaning                                                       |
| ---------------------------- | ------------------------------------------------------------- |
| `E2E_REMOTE`                 | `local` (default, Appium on 127.0.0.1:4723) or `browserstack` |
| `BROWSERSTACK_APP_URL`       | `bs://…` id from `POST /app-automate/upload`                  |
| `BS_DEVICE`, `BS_OS_VERSION` | device and OS version as BrowserStack names them              |
| `BS_BUILD_NAME`              | groups sessions in the BrowserStack dashboard                 |
| `BS_APPIUM_VERSION`          | optional Appium server version on BrowserStack                |
| `BS_VIDEO`                   | `false` turns off session video                               |

Builds: Android needs an **arm64** debug APK (`--target aarch64`). iOS needs a
**device-signed** IPA (ad hoc or development) built with `WEB_INSPECTOR=true`.
Neither the simulator `.app` nor the App Store IPA works.

CI setup: a `browserstack` GitHub environment, limited to the default branch and
with no required reviewers, holding `BROWSERSTACK_USERNAME` and
`BROWSERSTACK_ACCESS_KEY`. iOS also needs `IOS_CERTIFICATE_BASE64`,
`IOS_CERTIFICATE_PASSWORD` (repository secrets shared with the release workflow; `APPLE_CERTIFICATE` and `APPLE_CERTIFICATE_PASSWORD` also work), `APPLE_TEAM_ID` and
`IOS_ADHOC_PROVISIONING_PROFILE_BASE64` (an Ad Hoc profile, not the App Store one).

### Devices

The devices are listed in `browserstack-devices.json`. Each build job checks
the list against BrowserStack's device list (`GET /app-automate/devices.json`)
before it builds anything. A name BrowserStack does not offer fails the run
within seconds, and the error names the closest devices it does offer. Names
and versions must match BrowserStack's exactly (`"14.0"` for Android, `"17"`
for iOS). A `note` field is for people and is ignored.

### Results on the run page

You don't need to open BrowserStack to see how a run went:

- **Each device job's summary** shows pass or fail, every test with its time,
  the failures with their errors, and a link to the BrowserStack session (its
  `public_url`, which opens without a BrowserStack login).
- **Failed tests are annotated** on the run, one annotation for each.
- **A failed device keeps its evidence.** Its reports artifact holds the
  session video, the device log and the Appium log, under `browserstack/`.
- **The Summary job** puts every device, Android and iOS, in one table.

The spec saves the session id (or why no session started) in
`reports/browserstack-session.json`. Then `scripts/browserstack.mjs report`
asks BrowserStack for that session and writes all of the above. The helpers
in `scripts/browserstack-lib.mjs` are covered by
`tests/unit/browserstack-lib.test.js`.

### The iOS Ad Hoc provisioning profile

1. In the Apple Developer portal (Certificates, Identifiers & Profiles), make
   sure at least one iPhone is registered under Devices. Apple won't create an
   Ad Hoc profile without one, and any device of yours will do: BrowserStack
   re-signs the app for its own devices.
2. Profiles, then +, then Distribution, then **Ad Hoc**. Choose the App ID
   `net.forwardemail.mail`.
3. Choose the **same Apple Distribution certificate** that
   `IOS_CERTIFICATE_BASE64` (or `APPLE_CERTIFICATE`) holds. A profile made for
   a different certificate fails at signing.
4. Select the device(s), give the profile a name (for example "Forward Email
   Ad Hoc (BrowserStack)"), generate it and download the `.mobileprovision`.
5. Store it base64-encoded in the `browserstack` environment:

   ```bash
   base64 -i ForwardEmail_AdHoc.mobileprovision | \
     gh secret set IOS_ADHOC_PROVISIONING_PROFILE_BASE64 --env browserstack \
       -R forwardemail/mail.forwardemail.net
   ```

The profile expires after a year, along with its certificate if that expires
first. When it does, the iOS build fails at signing; make a new one the same
way.
