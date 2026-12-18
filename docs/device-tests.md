# Tests on real devices (BrowserStack)

The scripts in `scripts/browserstack/` run the app on real phones and the
built webmail in real browsers, with a test account on another mail provider.
They are run by hand, with the account's and BrowserStack's credentials in the
environment; nothing in the repository holds either.

They complement the tests that need no device: the engine's own
(`pnpm test:mail-engine`), the browser extension's (`pnpm test:extension`) and
the unit and component tests.

## What they cover

`app-flow.mjs`, on one Android or iOS phone or tablet (`BS_PLATFORM=ios` for iOS):

- the server is found from the address, and the account signs in over IMAP
- folders are listed; a message is written and sent from the compose screen
- it shows in the open inbox by itself (the IDLE watch), opens, and its body is
  drawn in the isolated frame
- search, flags, and the copy in the sent folder
- Settings, "New mail in the background": the switch, the time between looks,
  the low-battery options, and "Keep a connection open"
- with the app in the background, mail sent to the account is announced by a
  notification with its sender and subject, once
- switching to the timer and off again

`android-timer.mjs`: with "Check on a timer" on and the app in the background,
mail is announced by the periodic job. It waits for the job, so it takes up to
half an hour.

`webmail-browsers.mjs`: the built webmail in a desktop or phone browser, through
BrowserStack's local tunnel: it loads, the sign-in form works, and it says what
a browser needs for an account on another provider (the extension, where there
is one).

## Running them

Build a debug APK (`pnpm tauri:android:build --debug --apk --target aarch64`)
and upload it:

```bash
curl -u "$BS_USER:$BS_KEY" -X POST https://api-cloud.browserstack.com/app-automate/upload \
  -F "file=@src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk"
```

Then, with the `bs://` address it answers with:

```bash
export BS_USER=... BS_KEY=... BS_APP=bs://...
export TEST_EMAIL=... TEST_PASSWORD=...   # an app password, for Gmail
node scripts/browserstack/app-flow.mjs "Google Pixel 8" "14.0"
node scripts/browserstack/android-timer.mjs "Google Pixel 8" "14.0"
```

The servers default to Gmail's. For another provider set `TEST_IMAP_HOST`,
`TEST_SMTP_HOST` and `TEST_SENT_FOLDER`. Results and screenshots go to
`test-results/browserstack` (`BS_OUT` to change).

### The iOS app, built on Linux

`scripts/browserstack/build-ios-on-linux.sh` builds an `.ipa` without macOS or
Xcode: Rust cross-compiled for iOS, the Swift packages compiled by the Linux
Swift toolchain (Docker) against an iPhoneOS SDK, linked by clang and lld. It
is for these tests only: unsigned (BrowserStack signs what it is given), no
icons, no entitlements. The app's code is the same.

```bash
bash scripts/browserstack/build-ios-on-linux.sh        # src-tauri/target/ios-linux/forward-email.ipa
curl -u "$BS_USER:$BS_KEY" -X POST https://api-cloud.browserstack.com/app-automate/upload \
  -F "file=@src-tauri/target/ios-linux/forward-email.ipa"
BS_PLATFORM=ios BS_APP=bs://... node scripts/browserstack/app-flow.mjs "iPhone 15" "17"
```

The `E2E Mobile (BrowserStack real devices)` workflow builds the app the same
way every night and runs the `e2e-mobile` smoke test on real iPhones and
Android phones. In the demo mailbox it checks, among the rest, the tasks tab in
Calendar (tasks by day, a task in a sheet, a tick the demo takes back) and Add
to tasks from the message actions, as a sheet. `tests/e2e/tasks-demo.spec.js`
walks the same steps in a browser.

For the browsers, build the webmail, serve it, and open the tunnel:

```bash
pnpm build
node scripts/browserstack/serve-dist.mjs &          # http://127.0.0.1:4174
BrowserStackLocal --key "$BS_KEY" --force-local &
node scripts/browserstack/webmail-browsers.mjs "Edge on Windows 11" \
  '{"browserName":"edge","os":"Windows","osVersion":"11"}'
node scripts/browserstack/webmail-browsers.mjs "Safari on iPhone 15" \
  '{"browserName":"safari","deviceName":"iPhone 15","osVersion":"17"}'
```

## What they cannot cover

- **On iOS, the notification itself.** iOS stops the app's web view in the
  background and decides by itself when background app refresh runs, so the
  flow there checks the settings, that the app comes back connected, and
  everything else, and not the notification. Push is not registered in the
  Linux-built app (no entitlements).
- **The desktop apps.** BrowserStack runs browsers on Windows and macOS, not
  installed programs, and has no Linux desktops. The desktop app is driven in
  its own WebView by `e2e-webview` on all three in CI, where
  `custom-server.spec.ts` signs in to local IMAP, SMTP and CalDAV servers,
  sends, and sees new mail arrive by IDLE. The browser extension with the app
  behind it is tested on Linux by `pnpm test:extension`.
- **A battery that is really low.** Phones on the test bench are charging. The
  rule for a low battery is tested in the engine
  (`the_battery_decides_how_often_to_look`).
