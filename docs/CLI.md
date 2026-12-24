# Forward Email in the Terminal

`forwardemail` runs the Forward Email webmail (mail, calendar, contacts and settings) inside a terminal. It is the same Svelte application as [mail.forwardemail.net](https://mail.forwardemail.net), with the same sign-in, encryption, workers and keyboard shortcuts. Instead of a browser engine, [TermDOM](https://github.com/bikeshaving/termdom) lays out and draws the page as text cells. It signs in to Forward Email and to [any other provider](#other-email-providers) (Gmail, iCloud, Yahoo, Outlook, a server of your own), as the desktop app does.

```sh
npm install -g forwardemail
forwardemail
```

## Contents

- [Install](#install)
  - [Standalone executable (no Node.js needed)](#standalone-executable-no-nodejs-needed)
  - [npm](#npm)
  - [Manual download](#manual-download)
- [Usage](#usage)
  - [Commands and options](#commands-and-options)
  - [Other email providers](#other-email-providers)
  - [Keys and mouse](#keys-and-mouse)
  - [Plain text](#plain-text)
  - [Pictures](#pictures)
  - [Attachments](#attachments)
  - [Notifications](#notifications)
  - [Environment variables](#environment-variables)
  - [Where data is stored](#where-data-is-stored)
  - [Custom styles](#custom-styles)
  - [Self-hosted servers](#self-hosted-servers)
- [Updates](#updates)
- [Verifying downloads](#verifying-downloads)
- [Uninstall](#uninstall)
- [Differences from the browser](#differences-from-the-browser)
- [Troubleshooting](#troubleshooting)
- [How it works](#how-it-works)
- [Development](#development)
- [Releasing](#releasing)

## Install

### Standalone executable (no Node.js needed)

**macOS and Linux:**

```sh
curl -fsSL https://github.com/forwardemail/mail.forwardemail.net/releases/latest/download/install.sh | sh
```

The executable goes to `~/.local/bin/forwardemail`. The script tells you if that directory is not on your `PATH`.

**Windows (PowerShell):**

```powershell
irm https://github.com/forwardemail/mail.forwardemail.net/releases/latest/download/install.ps1 | iex
```

The executable goes to `%LOCALAPPDATA%\Programs\forwardemail\forwardemail.exe`, and that folder is added to your user `PATH`. Open a new terminal afterwards.

Both installers download the build for your system and CPU from the latest [GitHub release](https://github.com/forwardemail/mail.forwardemail.net/releases/latest). They check it against the release's `SHA256SUMS.txt` and refuse to install it if the checksum does not match. Both accept the same settings:

| Variable                   | Effect                                                         |
| :------------------------- | :------------------------------------------------------------- |
| `FORWARDEMAIL_VERSION`     | Install this version (for example `0.15.0`) instead of latest. |
| `FORWARDEMAIL_INSTALL_DIR` | Install into this directory instead of the default.            |

```sh
curl -fsSL https://github.com/forwardemail/mail.forwardemail.net/releases/latest/download/install.sh | FORWARDEMAIL_INSTALL_DIR=/usr/local/bin sh
```

Standalone builds are available for:

| System  | x64                        | arm64                        |
| :------ | :------------------------- | :--------------------------- |
| Linux   | `forwardemail-linux-x64`   | `forwardemail-linux-arm64`   |
| macOS   | `forwardemail-darwin-x64`  | `forwardemail-darwin-arm64`  |
| Windows | `forwardemail-win-x64.exe` | `forwardemail-win-arm64.exe` |

The Linux builds need glibc. On Alpine and other musl systems, install with npm instead. On an Apple Silicon Mac, the installer picks the arm64 build even when the shell runs under Rosetta.

Each executable carries the mail engine for [other email providers](#other-email-providers), so there is nothing else to install.

### npm

Requires Node.js 22 or later.

```sh
npm install -g forwardemail
# or
pnpm add -g forwardemail
# or, without installing
npx forwardemail --demo
```

The npm package is a single JavaScript file of about 7 MB, plus the desktop notifier programs for macOS and Windows, with no dependencies. It runs anywhere Node.js does, including musl Linux, FreeBSD and other CPUs.

The package does not include the mail engine for [other email providers](#other-email-providers), which is a program built for each system. Forward Email accounts work without it. To add it, run `forwardemail engine` once, or choose **Get the mail engine** when the sign-in screen offers it.

### Manual download

Download `forwardemail-<system>-<cpu>.gz` (or `.exe.gz`) from the [releases page](https://github.com/forwardemail/mail.forwardemail.net/releases/latest), then unpack it and make it executable:

```sh
gunzip forwardemail-linux-x64.gz
chmod +x forwardemail-linux-x64
mv forwardemail-linux-x64 ~/.local/bin/forwardemail
```

A file downloaded with a browser on macOS is quarantined by Gatekeeper; clear the flag with `xattr -d com.apple.quarantine ~/.local/bin/forwardemail`. Files fetched with `curl`, as the install script does, are not quarantined.

## Usage

```sh
forwardemail           # sign in and read your mail
forwardemail --demo    # look around with sample data, no account needed
```

### Commands and options

| Command                      | What it does                                                                           |
| :--------------------------- | :------------------------------------------------------------------------------------- |
| `forwardemail`               | Opens Forward Email.                                                                   |
| `forwardemail update`        | Updates to the latest version (`upgrade` works too).                                   |
| `forwardemail logout`        | Signs out and deletes the session and local data stored on this device.                |
| `forwardemail notifications` | Shows whether desktop notifications work here and what shows them. `--test` sends one. |
| `forwardemail engine`        | Gets the mail engine for other email providers, or says where it is (see below).       |
| `forwardemail help`          | Prints help.                                                                           |

| Option               | What it does                                                                                      |
| :------------------- | :------------------------------------------------------------------------------------------------ |
| `--demo`             | Opens the demo account with sample mail, contacts and events.                                     |
| `--api <url>`        | Uses another API server, such as a self-hosted Forward Email.                                     |
| `--data-dir <path>`  | Keeps settings and the session in this directory (see below).                                     |
| `--no-update-check`  | Skips the daily update check.                                                                     |
| `--no-hints`         | Hides the key hints on the bottom row.                                                            |
| `--images <mode>`    | How pictures in messages are drawn: `auto`, `cells`, `kitty`, `none` (see [Pictures](#pictures)). |
| `--no-notifications` | Shows no desktop notifications. New mail still shows inside the app.                              |
| `-v`, `--version`    | Prints the version.                                                                               |
| `-h`, `--help`       | Prints help, including where this machine keeps its data.                                         |

`forwardemail` needs an interactive terminal. Running it with input or output redirected exits with an error.

### Other email providers

Sign in with an address at Gmail, iCloud, Yahoo, Outlook, Fastmail or any other provider, or on a mail server of your own, the same way as in the desktop app: enter the address, and the sign-in screen finds the provider's server settings and asks for the password. Where it finds none, it shows the server fields (IMAP server, port, security, username) to fill in. Several accounts can be signed in at once, at Forward Email and elsewhere, with **All inboxes** across them.

Your password and your mail go from your computer straight to your provider. Nothing about such an account is sent to Forward Email: not the password, not the mail, not the address.

What works for these accounts is what works in the desktop app: folders, reading, search, flags, moving, archiving and deleting, drafts, attachments, sending through the provider's SMTP server, new mail as it arrives (IMAP IDLE), and calendars and contacts over CalDAV and CardDAV where the provider has them. Sending, calendar and contacts are set up by themselves after sign-in where the provider publishes its servers, and under **Settings › Servers** otherwise.

**The mail engine.** A program written for Node.js cannot speak IMAP and SMTP with the checks the desktop app makes, so the terminal client uses the desktop app's own mail engine, built as a small program (`forwardemail-engine`) that it starts when an account needs it. The standalone executables carry it. An npm install gets it with one command:

```sh
forwardemail engine
```

That downloads the engine for your system from the GitHub release of the version you run and checks it the way updates are checked (the signature of the release's `SHA256SUMS.txt`, then the file's checksum) before it is used. The sign-in screen offers the same download (**Get the mail engine**) when you enter an address at another provider and the engine is not there. After the client is updated, the engine is updated by itself the next time you start it. There are engines for Linux (x64 and arm64, glibc and musl), macOS (Intel and Apple Silicon) and Windows (x64 and arm64). On other systems, such as FreeBSD, only Forward Email accounts work.

**Passwords.** Many providers refuse your normal password in a mail app and want an app password; the sign-in screen says so for the ones it knows. On the computer, the password is saved only sealed:

- With a keychain (macOS Keychain, Windows Credential Manager, the Secret Service on Linux, such as GNOME Keyring or KWallet), everything the client saves (`local-storage.json`) is encrypted from the moment you add such an account, with a key that only the keychain holds. macOS asks once whether `forwardemail-engine` may use that key, and again after an update.
- Without one (a server reached over SSH, a container), turn on **App Lock** in Settings and its PIN encrypts what is saved. Otherwise the account stays signed in until you quit, and the client tells you so: the password is then never written to disk.

If the keychain is locked or gone when you start the client, it says so and stops, leaving your data as it is. `forwardemail logout` starts over.

**Signing in through the provider's page** (Sign in with Google, Sign in with Microsoft) opens your browser and waits for you to finish there, so it needs a browser on the computer the client runs on. Over SSH, use an app password.

**A server on your computer or network** (Proton Mail Bridge, Dovecot on a home server) is only connected to after you agree, on the bottom row: `127.0.0.1:1143 is on this computer or your network. Connect to it?`. The answer is kept in `local-mail-servers.json`. A server with a certificate of its own is shown with the certificate's fingerprint, to compare before you trust it.

### Keys and mouse

The bottom row always shows the keys for what is on screen, for example with a message open:

```text
Esc Back   r Reply   Shift+R Reply all   Ctrl+L Forward   a Archive   s Star   m Read/unread   Del Delete   ? Shortcuts
```

Click a hint to press its key. Press `?` for every shortcut. To change one, choose **Change keys in Settings** in the bar while that list is open, or go to **Settings › Keyboard Shortcuts**. There, choose **Edit** next to the shortcut and press the new key (Esc cancels). The hint bar and the `?` list show the new key straight away. Hide the bar with `--no-hints`.

What you type right after a new-message, reply or forward shortcut (Ctrl+N, `r`, `Shift+R`, `Ctrl+L`, or the keys you gave them) goes into the new message, even before its window has appeared.

| Key                   | Action                                                                            |
| :-------------------- | :-------------------------------------------------------------------------------- |
| `Tab` / `Shift+Tab`   | Move between controls, starting from where you clicked. Focus is highlighted.     |
| `Enter` / `Space`     | Activate the focused button or link.                                              |
| `↑` / `↓`             | Open the next or previous message, counting from the focused row in the list.     |
| `Shift+↓` / `Shift+↑` | Check messages below or above, for the bulk actions (archive, delete, …).         |
| `x`                   | Check or uncheck the open or focused message.                                     |
| `Esc`                 | Close a dialog or menu; otherwise go back (from a message, a contact, settings).  |
| `Ctrl+N`              | Compose a new message.                                                            |
| `Ctrl+O`              | Attach a file to the message you are writing (see [Attachments](#attachments)).   |
| `r` / `Shift+R`       | Reply, reply all. (In a browser and the desktop app reply all is `Ctrl+Shift+R`.) |
| `Ctrl+L`              | Forward.                                                                          |
| `a` / `s` / `Del`     | Archive (`e` works too), star, delete.                                            |
| `?`                   | Show every keyboard shortcut.                                                     |
| `Ctrl+C`              | Copy the selected text; with nothing selected, quit (after asking).               |

Opening a message moves the keyboard into it, so `Tab` goes through its buttons and addresses. Going back to the list puts the focus on that message's row.

`forwardemail` uses the terminal's alternate screen, as `vim` and `less` do. The wheel scrolls the app, not your shell's history, and quitting puts your shell's screen back as it was.

A scroll bar on the right edge of the message list, a message, the compose window and other long panes shows when there is more to see. Click the bar above or below its thumb to scroll a page, or drag the thumb. In the compose window the message grows as you type, the window scrolls to keep the cursor in view, and the arrow keys scroll it back.

Clicking and scrolling with the wheel work with the mouse in any terminal that reports mouse events. That includes most modern terminals: iTerm2, Terminal.app, GNOME Terminal, Konsole, kitty, WezTerm, Alacritty, foot and Windows Terminal. A terminal of 120 columns or more shows the full desktop layout. At 80 columns or fewer (the webmail's 640 px phone breakpoint), the folder list moves behind the `≡` menu, as on a phone.

In the message list, Shift+click on a checkbox checks the messages between it and the last one clicked, as in the browser, in a terminal that passes Shift+click on to the app; most keep it for their own text selection, so `Shift+↓`, `Shift+↑` and `x` do the same from the keyboard.

Drag over text, in a message or anywhere else, to select it, then press `Ctrl+C` to copy it. The bottom row shows **Ctrl+C Copy** while text is selected. A click on an address in an open message copies the address. A copy goes to your clipboard two ways: through the system's clipboard program (`pbcopy` on macOS, PowerShell or `clip.exe` on Windows and in WSL, `wl-copy` under Wayland, `xclip` or `xsel` under X11), and through the terminal's clipboard sequence (OSC 52), the way that works over SSH. The app says **Copied** when the text got there. It says the copy failed when a clipboard program failed, or when none is installed and the terminal ignores OSC 52 (GNOME Terminal and the other VTE terminals, Terminal.app, the Linux console). On Linux, install `wl-clipboard` or `xclip` for copies in those terminals. Over SSH, the terminal has to accept OSC 52: in tmux, add `set -g set-clipboard on` (or `set -g allow-passthrough on`); iTerm2 asks first, allow it under **Settings › General › Selection › Applications in terminal may access clipboard**. To use your terminal's own selection instead, hold its modifier while you drag: Option in iTerm2, Fn in Terminal.app, Shift in most others.

With the pointer on a button, the bottom row shows the button's name. Ghostty, kitty, WezTerm and foot also change the pointer to a hand over links and buttons and to an I-beam over text fields. `FORWARDEMAIL_POINTER=1` asks other terminals to do the same, and `FORWARDEMAIL_POINTER=0` stops it.

Links in messages, and links to other sites, open in your default browser. Files you save (attachments, exported contacts and calendars, a message as `.eml`) go to your Downloads folder, and a notice shows where.

### Plain text

Messages are shown, and new messages written, as plain text by default in the terminal. A reply quotes the original with `>` in front of each line. The **T** button next to **Save draft** in the compose window switches that message to rich text, with the formatting toolbar, and back. To read one message with its formatting, choose **Show formatting** in the bar above it. To change the defaults, use **Settings › Appearance › Use plain text by default** and **Settings › Appearance › Message format**. The browser, desktop and mobile apps keep rich text as their default.

### Pictures

The terminal draws the pictures a message carries: its image attachments, and the images inside it (including `cid:` images). A terminal with the kitty graphics protocol, such as kitty or Ghostty, shows them in full detail. Others get them in colored half-block characters. A message shown as plain text lists its inline images with the attachments, and **Show formatting** draws them where the message puts them.

The terminal never loads a picture from another server, even with remote images turned on: it draws only what the message itself contains. It draws PNG, JPEG, GIF and BMP, and skips a picture that says it is larger than about 33 million pixels or does not say its size, so a small file cannot fill memory. Choose how pictures are drawn with `--images` or `FORWARDEMAIL_IMAGES`:

| Mode    | Draws pictures                                                                      |
| :------ | :---------------------------------------------------------------------------------- |
| `auto`  | With the kitty graphics protocol where available, in cells elsewhere (the default). |
| `cells` | In half-block cells, in any terminal.                                               |
| `kitty` | With the kitty graphics protocol.                                                   |
| `none`  | Not at all. Their names show instead.                                               |

To save an attachment, choose **⤓** beside its name under the message, or open a picture and choose **Download**. It goes to your Downloads folder, or to `FORWARDEMAIL_DOWNLOADS` when set.

### Attachments

To attach files, choose **⌇** (Attach file) in the compose window or press `Ctrl+O`. The bottom row lists `Ctrl+O` where there is room; at 80 columns it leaves it out to keep `Ctrl+C Quit`. A file dialog opens:

| System        | Dialog                                                                                                                                         |
| :------------ | :--------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS         | The system's Open dialog, through `osascript`.                                                                                                 |
| Linux and BSD | `zenity` or `kdialog`, when there is a display. KDE desktops try `kdialog` first. Install either one (packages `zenity`, `kdialog`) to use it. |
| Windows       | The system's Open dialog, through PowerShell.                                                                                                  |
| WSL           | The Windows Open dialog, through PowerShell; the files come back as `/mnt/c/…` paths. With WSLg, `zenity` or `kdialog` is the fallback.        |

Over SSH, and on Linux without a display, the bottom row asks for the file's path instead:

```text
 File to attach: ~/Documents/rep
 Tab Complete   Enter Attach   Esc Cancel
```

Tab completes a name as a shell does and lists the names when several match. A relative path starts in the directory you ran `forwardemail` from. Enter attaches the file. Esc, or a click elsewhere, cancels. Over SSH with X forwarding (`ssh -X`), Linux uses the dialog on your display. `FORWARDEMAIL_FILE_PICKER=terminal` always asks on the bottom row. While a dialog is open, Esc in the terminal closes it.

You can also drag files from your file manager and drop them on the terminal window while the compose window is open. A terminal turns a drop into the files' paths, pasted as text. The client reads those paths and attaches the files in place of the text. It understands the ways terminals write them: backslash escapes (macOS Terminal, iTerm2, Ghostty), quotes (GNOME Terminal, WezTerm, Windows Terminal), `file://` links with `%20` for spaces, a path per line, and Windows paths under WSL. A paste in the To, Cc, Bcc or Subject field stays text, and so does a pasted path to a file that does not exist. To put the path of an existing file into the message, type it. The terminal has to mark the drop as a paste (bracketed paste), as current terminals do; a terminal that types the path out instead puts it into the message as text.

The client skips folders, and files that would take the message's attachments past 37.5 MB, counting the ones already on it: the server takes messages up to 50 MB, and encoding makes attachments a third larger. Removing an attachment makes room again. The bottom row says what the client attached and what it skipped. Each attachment shows below the message with its size, and its **✕** removes it.

### Notifications

New mail that arrives while the terminal is in the background shows as a desktop notification, as it does in a browser tab you are not looking at. While you are using the terminal, it shows inside the app instead. Calendar reminders work the same way.

Turn them on in **Settings › Account › Notifications › Allow notifications**, or with **Turn on** in the offer the app shows once after you sign in. **Turn off notifications** in the same place turns them off again. `forwardemail notifications --test` sends a test notification from the command line.

| System  | Shown by                                                                                                                                                                                                                                                                                                                                 |
| :------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS   | Notification Center, through [terminal-notifier](https://github.com/julienXX/terminal-notifier) (included). Clicking one brings your terminal to the front. Allow it in System Settings › Notifications if macOS asks. terminal-notifier is an Intel program, so Apple Silicon Macs need Rosetta 2 (`softwareupdate --install-rosetta`). |
| Linux   | Your desktop's notification service, through `notify-send` (package `libnotify-bin` on Debian and Ubuntu, `libnotify` on Fedora and Arch).                                                                                                                                                                                               |
| Windows | Windows notifications, through [ntfytoast](https://github.com/Aetherinox/ntfy-toast) (included). Clicking one opens the message.                                                                                                                                                                                                         |

The client knows whether its terminal is in the foreground from the terminal's focus reports, which most terminals send. In tmux, add `set -g focus-events on` to `~/.tmux.conf`. A terminal that sends no focus reports counts as in the background after two minutes without a key press or mouse event.

Notifications are off over SSH, since they would appear on the remote computer, and on Linux without a desktop session. `FORWARDEMAIL_NOTIFICATIONS=1` turns them on anyway, and `FORWARDEMAIL_NOTIFICATIONS=0` (or `--no-notifications`) turns them off everywhere. Notifications come from the running app: nothing arrives after you quit it.

### Environment variables

| Variable                       | Effect                                                                                |
| :----------------------------- | :------------------------------------------------------------------------------------ |
| `FORWARDEMAIL_HOME`            | Same as `--data-dir`: the directory for settings and the session (see below).         |
| `FORWARDEMAIL_API_URL`         | Same as `--api`.                                                                      |
| `FORWARDEMAIL_NO_UPDATE_CHECK` | Same as `--no-update-check`.                                                          |
| `FORWARDEMAIL_NO_HINTS`        | Same as `--no-hints`.                                                                 |
| `FORWARDEMAIL_IMAGES`          | Same as `--images`.                                                                   |
| `FORWARDEMAIL_NOTIFICATIONS`   | `0` is the same as `--no-notifications`. `1` shows them over SSH too.                 |
| `FORWARDEMAIL_POINTER`         | `1` asks any terminal to change the pointer shape, `0` none (see above).              |
| `FORWARDEMAIL_DOWNLOADS`       | Where saved files go, instead of `~/Downloads` (or your home directory without one).  |
| `FORWARDEMAIL_FILE_PICKER`     | `terminal` asks for a file's path on the bottom row instead of opening a file dialog. |
| `FORWARDEMAIL_DEBUG`           | Writes the app's console output to `forwardemail.log` in the data directory.          |

### Where data is stored

| System  | Default directory                                                             |
| :------ | :---------------------------------------------------------------------------- |
| Linux   | `$XDG_CONFIG_HOME/forwardemail`, or `~/.config/forwardemail` if that is unset |
| macOS   | `~/Library/Application Support/forwardemail`                                  |
| Windows | `%APPDATA%\forwardemail`                                                      |

To keep the data somewhere else, such as an encrypted volume or a synced folder, pass `--data-dir <path>` or set `FORWARDEMAIL_HOME`. A leading `~` means your home directory, and the directory is created on first use. Use the same setting each time you run `forwardemail` (an alias such as `alias forwardemail='forwardemail --data-dir ~/secure/forwardemail'` helps), since each directory holds its own session. `forwardemail --help` prints the directory in use.

| File                      | Contents                                                                                                                                                                                                                                                                                 |
| :------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `local-storage.json`      | What the webmail keeps in a browser's `localStorage`: your session and settings. Readable only by you (mode `0600`). It holds the same data as a signed-in browser profile. Encrypted with a key in your keychain once you add an account at [another provider](#other-email-providers). |
| `engine/`                 | The mail engine for other email providers: written here by a standalone executable the first time it is needed, or downloaded by `forwardemail engine`.                                                                                                                                  |
| `local-mail-servers.json` | The mail servers on your computer or network that you allowed the client to connect to.                                                                                                                                                                                                  |
| `update.json`             | When updates were last checked.                                                                                                                                                                                                                                                          |
| `notifications.json`      | Whether you allowed desktop notifications.                                                                                                                                                                                                                                               |
| `notifier/`               | The standalone executable writes its notifier files here (the notifier program on macOS and Windows, the app icon) the first time it needs them.                                                                                                                                         |
| `user.css`                | Optional styles of your own (see below).                                                                                                                                                                                                                                                 |
| `forwardemail.log`        | Debug log, only written with `FORWARDEMAIL_DEBUG=1`.                                                                                                                                                                                                                                     |

Mail, contacts and the search index are cached in memory for the session. So are drafts and changes made while the network is down: they are sent when the connection is back, which the client checks every few seconds. Quitting before then loses them, and the client asks first if one is a message to send. A message that Undo Send holds is sent when you quit. Like the webmail, they are fetched again from the server when you start the app. `forwardemail logout` removes `local-storage.json`, `update.json`, `notifications.json`, `notifier/`, `engine/` and `forwardemail.log`, and leaves `user.css` alone. Downloads go to your Downloads folder, not here.

### Custom styles

Put CSS in `user.css` in the data directory to restyle the terminal client. It is loaded after the built-in styles. Lengths are written in browser units: one column is `8px` (`0.5rem`) and one row is `16px` (`1rem`). Colors are drawn in true color where the terminal supports it.

```css
/* An amber accent for buttons, links and the focused control */
:root,
.dark {
  --fe-primary: #b45309;
}

/* Hide the storage meter in the sidebar */
a[href$='/my-account/billing'] {
  display: none;
}
```

### Self-hosted servers

The terminal client talks to `https://api.forwardemail.net` by default. To use a self-hosted Forward Email instance, point it at that server's API:

```sh
forwardemail --api https://api.mail.example.com
# or
export FORWARDEMAIL_API_URL=https://api.mail.example.com
```

## Updates

**Standalone executables update themselves.** At most once a day, `forwardemail` checks the latest GitHub release in the background while you use it. If there is a newer version, it downloads the build for your system, verifies the signature of the release's `SHA256SUMS.txt` (`SHA256SUMS.txt.sig`, made with the key the desktop app's updater trusts), checks that the file names that release, verifies the build's SHA-256 checksum against it, and replaces the executable atomically. A release that is not signed with that key, or that carries the signed files of another release, is not installed. The new version runs the next time you start the app, and a one-line note is printed when you quit. If the executable cannot be replaced (for example, it was installed somewhere you cannot write to), the note says so. To update right away, run `forwardemail update`.

**npm, pnpm, Yarn and Bun installs** check the same way but do not change anything themselves. When an update is available, a note on exit says to run `forwardemail update`. That runs the package manager that installed the copy (`npm install -g`, `pnpm add -g`, `yarn global add` or `bun add -g` with `forwardemail@latest`), then checks what `forwardemail --version` reports. If the copy on your `PATH` still answers with the old version, it says where that copy is: another copy earlier on `PATH`, or this one, when the package manager installed the update into another folder (one that belongs to another Node.js install, for example).

**Settings › Check for Updates** uses the same updater: an executable installs the new version for the next start, and a package install shows the command to run. The app keeps running the version it started with until you restart it.

Turn the check off with `--no-update-check` or `FORWARDEMAIL_NO_UPDATE_CHECK=1`. A failed check (offline, rate-limited) is silent and is retried at the next start.

## Verifying downloads

Every release lists the SHA-256 of each asset in `SHA256SUMS.txt`, and each executable has a [GitHub build provenance attestation](https://docs.github.com/actions/security-guides/using-artifact-attestations-to-establish-provenance-for-builds). Together they show that the file was built by this repository's release workflow from the tagged source.

```sh
# The checksum (the installers and the updater do this for you)
grep forwardemail-linux-x64.gz SHA256SUMS.txt | sha256sum -c -

# The provenance, with the GitHub CLI
gh attestation verify forwardemail-linux-x64.gz --repo forwardemail/mail.forwardemail.net
```

The Windows executables are also Authenticode-signed by Forward Email LLC with the same certificate as the desktop installers. In PowerShell, `Get-AuthenticodeSignature forwardemail.exe` shows the signer.

The npm package is published with [npm provenance](https://docs.npmjs.com/generating-provenance-statements). Run `npm audit signatures` after installing to check it.

## Uninstall

Sign out first, so no session is left behind, then remove the program:

```sh
forwardemail logout
rm ~/.local/bin/forwardemail      # standalone, macOS and Linux
npm uninstall -g forwardemail     # npm
```

On Windows, delete `%LOCALAPPDATA%\Programs\forwardemail` and remove it from your user `PATH`. To remove every trace, also delete the data directory listed under [Where data is stored](#where-data-is-stored).

## Differences from the browser

The terminal client runs the webmail's own code, so features behave the same way they do on the web. These are the exceptions, all due to what a terminal can draw:

- **Pictures** are drawn only from a message's own images and attachments (see [Pictures](#pictures)). Video and canvas are not drawn, and icons appear as text glyphs.
- **Plain text** is the default for reading and writing (see [Plain text](#plain-text)).
- **Fonts and font sizes** are the terminal's. Headings stand out by weight and color, not size.
- **Passkeys** (WebAuthn) need a browser or the desktop app. To use App Lock in the terminal, unlock it with its PIN.
- **Push notifications and the service worker** are unavailable. New mail arrives over the WebSocket connection while the app is open (for an account at another provider, over its IMAP connection), and shows as a [desktop notification](#notifications) when the terminal is in the background.
- **Other email providers** work as in the desktop app, through the same mail engine (see [Other email providers](#other-email-providers)). Signing in through a provider's own page needs a browser on the same computer.
- **Drag and drop** reaches the terminal as pasted file paths, which the compose window turns into attachments (see [Attachments](#attachments)).
- **Hover tooltips** appear in the bottom row rather than over the page, where they would cover the controls around them.
- **Transparency and animation** are flattened: translucent colors are blended with the page background, and transitions jump to their end.
- **Esc followed by a key** in quick succession counts as two presses, not as Alt plus the key (some terminals send Alt that way). The exceptions are Alt+Backspace and Alt+B/F/D, which keep their word-editing meaning in text fields. The webmail has no other Alt shortcuts.

## Troubleshooting

**The layout is garbled or characters overlap.** Use a font with box-drawing characters and a terminal that supports Unicode. On Windows, use Windows Terminal rather than the legacy console.

**Colors look wrong.** Set `COLORTERM=truecolor` if your terminal supports 24-bit color but does not advertise it. Inside tmux, add `set -g default-terminal "tmux-256color"` and `set -as terminal-features ",*:RGB"`.

**Clicks do nothing.** Turn on mouse reporting in your terminal (in tmux: `set -g mouse on`). Keyboard navigation always works.

**No desktop notifications.** Run `forwardemail notifications --test`. It says why they are off (for example over SSH, or `notify-send` missing on Linux) or sends a test. Check that they are turned on in **Settings › Account › Notifications**, and that your system allows them for terminal-notifier (macOS) or NtfyToast (Windows).

**`forwardemail: command not found` after installing.** Add the install directory to your `PATH`. For the default on macOS and Linux:

```sh
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.profile
```

**`forwardemail --version` shows the old version after updating.** Another copy comes first on your `PATH`, for example an npm install next to a downloaded executable. List every copy with `which -a forwardemail` (macOS and Linux) or `Get-Command -All forwardemail` (Windows), and remove the ones you do not use (an npm install: `npm uninstall -g forwardemail`). The installers warn about this, and so does `forwardemail update` for a package install.

**Something else is wrong.** Run `FORWARDEMAIL_DEBUG=1 forwardemail`, reproduce the problem, and attach `forwardemail.log` from the data directory to an [issue](https://github.com/forwardemail/mail.forwardemail.net/issues). Check the log for anything private before posting it.

## How it works

The webmail is built a second time for Node.js, and the result is a single CommonJS file, `cli/dist/forwardemail.cjs`:

1. **App bundle.** [`vite.cli.config.js`](../vite.cli.config.js) builds `src/main.ts` with the same Svelte components, stores and workers as the web build. Lucide icons are swapped for text glyphs ([`src/cli/components/LucideIcon.svelte`](../src/cli/components/LucideIcon.svelte)). The stylesheets are collected into one string.
2. **Stylesheet conversion.** [`scripts/build-cli.mjs`](../scripts/build-cli.mjs) drops what a terminal cannot draw: animations, shadows, fonts, print styles and unused custom properties ([`src/cli/prune-css.js`](../src/cli/prune-css.js)). It then converts lengths to terminal cells ([`src/cli/px-to-cells.js`](../src/cli/px-to-cells.js)). The app sees a window 8 px per column and 16 px per row, so its media queries and layout code work unchanged. [`src/cli/terminal.css`](../src/cli/terminal.css) adds terminal-specific rules on top: focus highlighting, one-row inputs and hidden images. [`src/cli/terminal-utilities.css`](../src/cli/terminal-utilities.css) goes inside Tailwind's utilities layer, so the app's responsive variants (`md:hidden`) still override it.
3. **Launcher.** [`src/cli/index.ts`](../src/cli/index.ts) handles the command line and updates, then [`src/cli/app.ts`](../src/cli/app.ts) boots the page. [`src/cli/environment.ts`](../src/cli/environment.ts) makes Node look like the browser tab the webmail expects:
   - a TermDOM `window` and `document`
   - `localStorage` saved to disk
   - IndexedDB from `fake-indexeddb`
   - Web Workers on `worker_threads` ([`src/cli/worker.ts`](../src/cli/worker.ts))
   - `history` and `location` ([`src/cli/history.ts`](../src/cli/history.ts))
   - sandboxed message frames ([`src/cli/frames.ts`](../src/cli/frames.ts))
   - downloads and outside links ([`src/cli/links.ts`](../src/cli/links.ts))
   - file inputs, file dialogs and dropped files ([`src/cli/attachments.ts`](../src/cli/attachments.ts)), and `FileReader` ([`src/cli/file-reader.ts`](../src/cli/file-reader.ts))
   - geometry scaled to the virtual pixel grid ([`src/cli/viewport.ts`](../src/cli/viewport.ts))
   - the mail engine for accounts at other providers ([`src/cli/engine.ts`](../src/cli/engine.ts)): the desktop app's engine as a program of its own ([`src-tauri/engine`](../src-tauri/engine)), started when an account needs it and spoken to over its standard input and output, in the messages the browser extension's engine speaks ([Custom IMAP and SMTP](./custom-imap-smtp-architecture.md#terminal-client))

The application code under `src/` runs as it is; the one addition for the terminal is the compose window's `data-attachment-bytes` attribute, which the attachment size limit reads. Everything specific to the terminal lives in `src/cli/`, and the browser and desktop builds do not include it.

The standalone executables are [Node.js single executable applications](https://nodejs.org/api/single-executable-applications.html): the bundle is injected into a copy of the `node` binary by [`scripts/build-sea.mjs`](../scripts/build-sea.mjs).

## Development

```sh
pnpm install
pnpm build:cli                  # cli/dist/forwardemail.cjs
pnpm cli --demo                 # run the build
pnpm test:cli                   # build, then run tests/cli
pnpm build:sea                  # standalone executable for this machine in cli/dist/
pnpm build:engine               # the mail engine for other providers (needs Rust)
pnpm test:engine                # its tests, against a mail server on this machine
```

A client run from a checkout uses the engine in `src-tauri/engine/target` when it is built, and `FORWARDEMAIL_ENGINE=<path>` names another. `pnpm build:sea` puts the release build of the engine into the executable when there is one.

`CLI_BUILD_DEV=1 pnpm build:cli` builds with `import.meta.env.DEV` set. `FORWARDEMAIL_DEBUG=1` logs console output and focus changes to `forwardemail.log`. `FORWARDEMAIL_DEBUG_DOM=<file>` writes the document's markup to a file every two seconds, which helps when a layout does not match the browser.

The interactive tests in [`tests/cli/cli.e2e.test.js`](../tests/cli/cli.e2e.test.js) run the built client in a real pseudo-terminal (util-linux `script`) and read the screen through a headless xterm.js, as a user's terminal would. They click, type and wait for text on screen. They run on Linux; on other systems only the command-line tests run. [`tests/cli/engine.e2e.test.js`](../tests/cli/engine.e2e.test.js) signs in to an IMAP and SMTP server on the same machine through the real engine program, and checks that nothing about that account reaches the Forward Email API; [`tests/cli/engine.test.js`](../tests/cli/engine.test.js) drives the engine through the client's own code on every system. Both need the engine built (`pnpm test:engine` builds it) and are skipped without it, except on CI.

When a component looks wrong in the terminal, fix it in `src/cli/terminal.css`, or in the stylesheet conversion when the cause is general, rather than in the component. That keeps the web and desktop apps unchanged.

## Releasing

Only `major.minor.patch` versions are released. `release.yml` stops at a prerelease tag (`v1.2.0-beta.1`), since every release becomes Latest and reaches all users.

The CLI shares the app's version and is released with it: nothing extra to run. `pnpm release` (np) bumps `cli/package.json` along with the rest, commits, and pushes the `v*` tag; the build fails if the two versions differ. np itself does not publish to npm (`"publish": false`); CI publishes the package it built and tested.

For every `v*` tag, [`release.yml`](../.github/workflows/release.yml) calls [`release-cli.yml`](../.github/workflows/release-cli.yml), which:

1. builds and checks the bundle;
2. builds the mail engine and the six standalone executables that carry it on native runners, smoke-tests each one, and uploads both gzipped with provenance attestations (`forwardemail-<system>-<cpu>.gz` and `forwardemail-engine-<system>-<cpu>.gz`; the Linux engines are static musl builds, so one file serves glibc and musl systems);
3. uploads `install.sh` and `install.ps1`;
4. publishes the npm package `forwardemail` at the same version, with [provenance](https://docs.npmjs.com/generating-provenance-statements).

`SHA256SUMS.txt` and its signature `SHA256SUMS.txt.sig` are written afterwards by the release's checksums job (the signature needs the `TAURI_SIGNING_PRIVATE_KEY` secret; without it the job fails and terminal clients do not update to that release). The file ends with the version of the release (`# version: 1.2.3`), which the updater requires. GNU `sha256sum -c` and `shasum -c` skip that line; BusyBox does not, so check single files as shown under "Verifying downloads". The installers and the updater find the release through GitHub's `releases/latest`, so they only see a release after it is published (not while it is a draft or prerelease).

To rebuild the CLI assets of an existing release, run **Release CLI** from the Actions tab with the version, then re-run the release's checksums job. A version already on npm is left as it is (npm versions cannot be replaced).

Before the first release, give the workflow a way to publish to npm. The `forwardemail` package already exists there, so the simplest is [trusted publishing](https://docs.npmjs.com/trusted-publishers): on the package's settings page on npmjs.com, add GitHub Actions with organization `forwardemail`, repository `mail.forwardemail.net`, workflow `release.yml` and environment `release`. No secret is needed then. A manual **Release CLI** run is not covered by that (npm checks the workflow that started the run) and needs an `NPM_TOKEN`. [Secrets › npm publishing](./SECRETS.md#npm-publishing-for-the-terminal-client) has both setups step by step.

If neither is set up, the npm job fails, and with it the release run's summary; the GitHub release and its executables are published regardless. Set one up and re-run **Release CLI** for that version.

A manual run for a prerelease version publishes it under the `next` dist-tag. One for a version older than npm's `latest` publishes it under the `previous` dist-tag, so `latest` never moves backwards.

| Setting                                                                                | Kind     | Purpose                                                                                                                                                     |
| :------------------------------------------------------------------------------------- | :------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NPM_TOKEN`                                                                            | Secret   | npm granular token, in the `release` environment. Not needed with trusted publishing, except for manual **Release CLI** runs.                               |
| `ESIGNER_USERNAME`, `ESIGNER_PASSWORD`, `ESIGNER_CREDENTIAL_ID`, `ESIGNER_TOTP_SECRET` | Secrets  | Sign the Windows executables with the same SSL.com eSigner certificate as the desktop installers; see [Secrets](./SECRETS.md#windows-code-signing-secrets). |
| `ALLOW_UNSIGNED_WINDOWS`                                                               | Variable | Shared with the desktop release: `true` ships the Windows executables unsigned when the eSigner secrets are missing, instead of failing.                    |
