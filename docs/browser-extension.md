# Browser extension: any mail provider in webmail

Forward Email webmail runs in a browser tab, and a browser tab cannot open a
connection to an IMAP or SMTP server. With the Forward Email browser extension
and the Forward Email desktop app installed, it can: the page hands its mail
commands to the extension, the extension hands them to the mail engine in the
desktop app on the same computer, and the engine talks to your provider.

Your mail and your password go from your computer straight to your mail
provider. Nothing passes through a Forward Email server.

## Contents

- [For users](#for-users)
- [How it fits together](#how-it-fits-together)
- [Who may talk to the engine](#who-may-talk-to-the-engine)
- [Where passwords are kept](#where-passwords-are-kept)
- [What is not there yet](#what-is-not-there-yet)
- [For developers](#for-developers)
- [Releases](#releases)

## For users

1. Install the Forward Email desktop app from the
   [latest release](https://github.com/forwardemail/mail.forwardemail.net/releases/latest)
   and open it once. Opening it tells your browsers where the mail engine is.
   The app does not need to stay open.
2. Add the extension to your browser. Until it is in the browser stores,
   download `forward-email-extension-<version>-chrome.zip` (Chrome, Edge,
   Brave, Vivaldi) or `-firefox.zip` from the same release, unpack it, and
   load the folder: `chrome://extensions` → Developer mode → Load unpacked,
   or `about:debugging` → This Firefox → Load Temporary Add-on.
3. Open [mail.forwardemail.net](https://mail.forwardemail.net) and enter your
   address. For an address that is not on Forward Email, the sign-in form
   looks up your provider's servers and asks for your password.

Both downloads are also on the
[download page](https://forwardemail.net/download#fe-download-extension-group).

The extension's button says whether the app was found. The sign-in page says
which of the two is missing when one is, links to it, and has a Check again
button for when it is installed. Until both are there, a password for an
address at a known provider (Gmail, Outlook, iCloud and others) is not sent
anywhere. Safari and phone browsers have no such extension: there the page
points to the Forward Email app.

Gmail and Yahoo take an app password. A provider that only signs in through
its own page (Microsoft's consumer accounts) works in builds of the app that
were given that provider's client id.

## How it fits together

```
mail.forwardemail.net (a tab)
   │  window.postMessage            extension/protocol.ts
   ▼
extension content script            extension/entrypoints/content.ts
   │  runtime port
   ▼
extension background                extension/entrypoints/background.ts
   │  native messaging (stdin/stdout)
   ▼
Forward Email app, started by the   src-tauri/src/mail/host.rs
browser with no window
   │  TLS
   ▼
your IMAP, SMTP, CalDAV, CardDAV and Sieve servers
```

- **One engine.** The program the browser starts is the desktop app itself.
  Started by a browser for the extension, it opens no window and answers the
  same commands the desktop window uses (`MailState` in
  `src-tauri/src/mail/mod.rs`). There is no second implementation to keep in
  step and nothing extra to install or sign. Every tab of one origin shares
  one engine process; another origin gets a process of its own, so it can
  never use an account it did not sign in to.
- **Registration.** Each time the desktop app starts it writes a small file
  for every browser installed for the current user, naming the app's program
  and the extension allowed to start it (`host::register`). Moving or
  updating the app keeps the extension working.
- **The page side.** `src/backends/engine-bridge.ts` sends a command to the
  desktop engine in the app, or through the extension in a browser
  (`engine-extension.ts`). Everything above it (accounts, sync, the outbox,
  calendars, contacts) is the same code in both.
- **Size limits.** A browser refuses a message from the engine larger than
  1 MB and a message between a page and an extension larger than 64 MB. Long
  answers and long requests are cut into parts and joined at the other end.
  A message's bytes travel as base64.

## Who may talk to the engine

- The browser starts the engine only for the extensions its registration
  names, and the engine checks the extension it was started for again. For
  any other extension it exits without answering.
- A released extension runs only on `https://mail.forwardemail.net`. A
  developer's build (`pnpm extension:build`, `pnpm extension:dev`) also runs
  on `http://localhost` and `http://127.0.0.1`, for a copy of the webmail on
  the same computer; the release archives leave those out, because any
  program can serve a page on localhost. The manifest asks for one
  permission, `nativeMessaging`, and no access to any other site, and the
  build fails if any other page appears in it.
- Only the page's own top window is listened to. An email is shown in a
  sandboxed frame, which is another window with another origin; what it
  posts is ignored by the extension's script and by the page.
- Everything the engine enforces for the desktop window holds: TLS before
  any password, certificate checks with trust by fingerprint only, sign-in
  and send rate limits, and no connection to this computer or the local
  network unless the user allowed that server.
- A server on this computer or the local network (Proton Mail Bridge, a
  home server) is asked about in a small window of the extension's own,
  naming the server, its port and the page that asked. No page can press
  its buttons or send the engine the answer itself. A yes holds for that
  server and port until the engine stops (the last tab closes), and a no is
  not asked again for two minutes. Servers allowed in the desktop app are
  allowed here too.
- When the last Forward Email tab closes, the extension lets the engine go,
  and the passwords it held in memory go with it.

## Where passwords are kept

The engine keeps a password in memory only, as in the desktop app. The page
keeps the account, with its password, where it keeps a Forward Email
account: in the browser's storage for the site. The desktop app seals that
storage with a key in the system keychain; a browser has no such key, so in a
browser it is sealed only when App Lock is on. Turn App Lock on (Settings →
Privacy & Security) before adding an account on another provider in a
browser on a shared computer.

## What is not there yet

- **Tested browsers.** The end-to-end test runs in Chromium on Linux. The
  Firefox build and the Windows and macOS registrations are written to the
  browsers' documented formats and have not been run there yet. The Firefox
  archive is unsigned, so release Firefox only loads it temporarily until it
  is signed by Mozilla's store.

- **Safari.** A Safari extension can only talk to an app it is bundled with,
  through Apple's own interface. It needs its own build.
- **Phones.** Mobile browsers have no native messaging, so the extension
  cannot work there. On a phone, use the Forward Email app: it carries the
  mail engine itself (docs/custom-imap-smtp-architecture.md, "Phones").
- **Flatpak and Snap.** A browser cannot start a program inside another
  app's sandbox, so the Flatpak build of the app does not register itself.
  Use the `.deb`, `.rpm` or AppImage build with the extension.
- **Store listings.** A store gives the published extension an id of its
  own. Build the desktop app with `FE_EXTENSION_CHROME_IDS` set to that id
  (comma separated for several) so its registration names it, and build the
  store package with `FE_EXTENSION_STORE=1` so it carries the store's key
  instead of the development one.

## For developers

```sh
pnpm install
pnpm extension:build        # dist-extension/chrome-mv3-dev and firefox-mv2-dev, with localhost
pnpm extension:zip          # the release archives, without localhost
pnpm extension:dev          # Chromium with the extension, rebuilt as you edit
pnpm test:extension         # end to end, see below
```

To use it by hand:

1. Run the desktop app once (`pnpm tauri:dev`, or any build). It registers
   itself with your browsers as the engine. A debug build registers the
   debug program, so the app you ran last is the one the extension starts.
2. Load `dist-extension/chrome-mv3-dev` as an unpacked extension. Its id is
   always `efabmafhppaiemldgjfnamjelepgjeca`, from the public key in
   `extension/wxt.config.ts`, which is the id the app's registration names.
3. `pnpm dev` and open `http://localhost:5174`. The sign-in form offers
   other providers, and Settings shows the Servers section, as in the
   desktop app.

`pnpm test:extension` starts a real Chromium with the extension loaded, a
test profile whose registration points at your debug build of the app, and a
real IMAP and SMTP server (ImapKit). A page on localhost then signs in,
lists, reads a 2 MB message, saves, moves, deletes, sends, and hears about
new mail, all through the extension. It also checks what must not work: an
email's frame, a page on another origin, another extension, an unknown
command, a local server that was not allowed, and a computer without the
app.

Where things are:

| Part                         | Where                                 |
| ---------------------------- | ------------------------------------- |
| Messages between the parts   | `extension/protocol.ts`               |
| Extension                    | `extension/` ([WXT](https://wxt.dev)) |
| Page side                    | `src/backends/engine-extension.ts`    |
| Engine over native messaging | `src-tauri/src/mail/host.rs`          |
| Page-side unit tests         | `tests/unit/engine-extension.test.ts` |
| Engine unit tests            | `cargo test --lib mail::host`         |
| End to end                   | `scripts/test-extension.mjs`          |

Adding an engine command: write its method on `MailState`, add the desktop
command that calls it and its line in `host::dispatch`, and both the desktop
app and the extension have it.

## Releases

`release.yml` builds the extension next to the other builds (`build-extension`)
and attaches two archives to the release: `-chrome.zip` and `-firefox.zip`.
The job fails if an archive would run on any page but the webmail or asks
for any permission but `nativeMessaging`. The archives are covered by
`SHA256SUMS.txt` like every other asset. CI builds the extension and runs
`pnpm test:extension` on every push (the `mail engine` job).

`pnpm extension:zip` also writes a `-sources.zip`, which Mozilla's store asks
for. It holds `extension/` only and is built from the repository root (it
reads the version from `package.json`), so submit it with a note that the
build runs from a checkout of this repository at the release tag.

### Updates

The extension has the app's version and is released with it, so the webmail
can tell when the one on a computer is out of date
(`src/utils/extension-update.ts`). The extension is asked about itself with
two commands it answers without the engine (`extension/protocol.ts`):

- `extension_info`: its version, how it gets a newer one (`browser` when it
  came from a store, `manual` when it was loaded from a download) and the
  version of an update the browser has downloaded and not applied yet.
- `extension_update`: apply that update now.

An extension from a store is updated by the browser. With no webmail page
open the extension restarts into the update at once; with one open, the
engine holds the accounts signed in to it, so the page shows "Forward Email
extension x.y.z is ready to install" with an **Update now** button, and
otherwise the update goes in when the last page closes. An extension loaded
from a download cannot replace its own files (no browser lets an extension
do that), so the page shows that a newer one is available, once for each
version, with **Download update**: the archive for this browser, straight
from the GitHub release. Unzip it over the extension's folder and press
**Apply update**, which restarts the extension from that folder
(`extension_update` with `reload`) and reloads the page. The
page reads the latest release from GitHub, as the desktop download does;
the extension itself still reaches nothing but the app on this computer, and
asks for no permission but `nativeMessaging`.
