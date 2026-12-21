# Forward Email - Webmail, Desktop, and Mobile

This is the official, open-source, and end-to-end encrypted webmail client for [Forward Email](https://forwardemail.net). It is available as a fast and modern web app, a cross-platform desktop app for Windows, macOS, and Linux, and a native mobile app for iOS and Android.

## Table of Contents

<!-- readme-toc:start -->

- [Downloads & Releases](#downloads--releases)
  - [Terminal](#terminal)
  - [Linux package managers](#linux-package-managers)
  - [Android without Google Play](#android-without-google-play)
  - [Ubuntu / Debian installation](#ubuntu--debian-installation)
- [Screenshots](#screenshots)
- [Security & Privacy](#security--privacy)
  - [Client-Side Encryption & App Lock](#client-side-encryption--app-lock)
  - [Tamper-Proof Builds](#tamper-proof-builds)
- [Features](#features)
- [Architecture Overview](#architecture-overview)
- [Tech Stack](#tech-stack)
  - [Key Components](#key-components)
  - [Documentation](#documentation)
- [Project Structure](#project-structure)
- [Getting Started](#getting-started)
  - [Prerequisites](#prerequisites)
  - [Installation](#installation)
  - [Development](#development)
  - [Build](#build)
  - [Code Quality](#code-quality)
  - [Testing](#testing)
- [Contributing](#contributing)
  - [Commit Messages](#commit-messages)
  - [Releasing](#releasing)
- [Configuration](#configuration)
- [Deployment](#deployment)
  - [Infrastructure](#infrastructure)
  - [Cache Strategy](#cache-strategy)
  - [CI/CD Pipeline](#cicd-pipeline)
  - [Required Secrets & Variables](#required-secrets--variables)
  - [Cloudflare API Token Setup](#cloudflare-api-token-setup)
  - [Worker Setup](#worker-setup)
  - [Manual Deployment](#manual-deployment)
  - [Troubleshooting](#troubleshooting)
- [License](#license)

<!-- readme-toc:end -->

## Downloads & Releases

Official desktop and Android artifacts are published on the [GitHub Releases](https://github.com/forwardemail/mail.forwardemail.net/releases) page. Desktop builds are produced by the public [GitHub Actions](https://github.com/forwardemail/mail.forwardemail.net/actions) release workflows, and the desktop release matrix now targets **macOS arm64/x64**, **Windows x64/arm64**, and **Linux x64/arm64**.

[![GitHub Release](https://img.shields.io/github/v/release/forwardemail/mail.forwardemail.net?label=GitHub%20Release)](https://github.com/forwardemail/mail.forwardemail.net/releases/latest)

The app is on [Google Play](https://play.google.com/store/apps/details?id=net.forwardemail.mail) and the [App Store](https://apps.apple.com/us/app/forward-email-private-mail/id6762636323) (iPhone and iPad); the other store listings are in progress. The current status of every channel, and what is left before the v1 release, is tracked in [Release Readiness](./docs/release-readiness.md).

| Platform              | Architecture                          | Download                                                                                                                                                                                    | Store                                                                              |
| :-------------------- | :------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------- |
| **Web**               | n/a                                   | [mail.forwardemail.net](https://mail.forwardemail.net)                                                                                                                                      | n/a                                                                                |
| **Windows**           | x64                                   | `.msi` / `.exe` on [GitHub Releases](https://github.com/forwardemail/mail.forwardemail.net/releases)                                                                                        | n/a                                                                                |
| **Windows**           | arm64                                 | `-setup.exe` on [GitHub Releases](https://github.com/forwardemail/mail.forwardemail.net/releases)                                                                                           | n/a                                                                                |
| **macOS**             | Apple Silicon & Intel                 | `.dmg` on [GitHub Releases](https://github.com/forwardemail/mail.forwardemail.net/releases)                                                                                                 | App Store (Coming Soon)                                                            |
| **Linux**             | x64                                   | `.deb` / `.AppImage` / `.rpm` on [GitHub Releases](https://github.com/forwardemail/mail.forwardemail.net/releases)                                                                          | n/a                                                                                |
| **Linux**             | arm64                                 | `.deb` / `.rpm` on [GitHub Releases](https://github.com/forwardemail/mail.forwardemail.net/releases)                                                                                        | n/a                                                                                |
| **Linux**             | x64 / arm64                           | `forwardemail-mail_<version>_<arch>.snap` on [GitHub Releases](https://github.com/forwardemail/mail.forwardemail.net/releases)                                                              | Snap Store (pending name registration)                                             |
| **Linux**             | x64 / arm64                           | Flatpak manifest in the repository                                                                                                                                                          | Flathub (planned after v1)                                                         |
| **Android**           | Universal                             | Dual-provider `.apk` / `.aab` on [GitHub Releases](https://github.com/forwardemail/mail.forwardemail.net/releases)                                                                          | [Google Play](https://play.google.com/store/apps/details?id=net.forwardemail.mail) |
| **Android**           | Google-free                           | `forwardemail-mail_<version>_fdroid.apk` on [GitHub Releases](https://github.com/forwardemail/mail.forwardemail.net/releases)                                                               | Obtainium today; self-hosted F-Droid repository pending                            |
| **CLI**               | Any                                   | `npm i -g forwardemail` or standalone on [GitHub Releases](https://github.com/forwardemail/mail.forwardemail.net/releases)                                                                  | npm                                                                                |
| **Browser extension** | Chrome, Edge, Brave, Vivaldi, Firefox | `forward-email-extension-<version>-chrome.zip` / `-firefox.zip` on [GitHub Releases](https://github.com/forwardemail/mail.forwardemail.net/releases) ([setup](./docs/browser-extension.md)) | Chrome Web Store, Edge Add-ons and Firefox Add-ons (in progress)                   |
| **iOS**               | arm64                                 | [App Store](https://apps.apple.com/us/app/forward-email-private-mail/id6762636323)                                                                                                          | [App Store](https://apps.apple.com/us/app/forward-email-private-mail/id6762636323) |

### Terminal

The webmail also runs in a terminal. Same app, same account, drawn as text:

```sh
# macOS and Linux
curl -fsSL https://github.com/forwardemail/mail.forwardemail.net/releases/latest/download/install.sh | sh

# Windows (PowerShell)
irm https://github.com/forwardemail/mail.forwardemail.net/releases/latest/download/install.ps1 | iex

# Anywhere with Node.js 22+
npm install -g forwardemail
```

Then run `forwardemail`, or `forwardemail --demo` to look around without an account. It signs in to Forward Email and to any other provider (Gmail, iCloud, Yahoo, Outlook, your own server), whose mail goes straight from your computer to that provider; an npm install adds that with `forwardemail engine`. New mail shows as a desktop notification on macOS, Linux and Windows while the terminal is in the background. The standalone executables keep themselves up to date. See the [terminal client guide](./docs/CLI.md) for keys, other providers, notifications, where data is stored, updates and verification.

### Linux package managers

#### Snap Store

The Snap is attached to every GitHub Release today. Once the [Snap Store listing](https://snapcraft.io/forwardemail-mail) is live, install the strict-confinement package with:

```bash
sudo snap install forwardemail-mail
```

Snap updates are managed by the operating system. To inspect the installed channel and version, run `snap info forwardemail-mail`.

#### Flathub

Flathub submission is planned after the v1 release (see [Release Readiness](./docs/release-readiness.md)). Once the [Flathub page](https://flathub.org/apps/net.forwardemail.mail) is live, install and run the sandboxed Flatpak with:

```bash
flatpak install flathub net.forwardemail.mail
flatpak run net.forwardemail.mail
```

Flatpak manages updates for this installation; the in-app GitHub updater is intentionally disabled in the Flatpak build. If your system has not added Flathub yet, follow the [Flathub setup instructions](https://flathub.org/setup) first.

### Android without Google Play

#### F-Droid-compatible repository

The official repository publishes the Google-free UnifiedPush-only APK. After the repository is live, add this URL to an F-Droid-compatible client:

```text
https://forwardemail.github.io/mail.forwardemail.net/fdroid/repo
```

Before trusting the repository, compare the fingerprint displayed by the client with the official value at [the published fingerprint file](https://forwardemail.github.io/mail.forwardemail.net/fdroid/fingerprint.txt). The URL and fingerprint are not interchangeable: verify both before installing. The repository is self-hosted and is not part of the public `f-droid.org` catalog.

#### Obtainium

[Obtainium](https://github.com/ImranR98/Obtainium) can track the Google-free APK directly from GitHub Releases. In Obtainium, choose **Add App**, enter the repository URL below, select the GitHub source if prompted, and choose the asset ending in `_fdroid.apk`:

```text
https://github.com/forwardemail/mail.forwardemail.net
```

Install a compatible UnifiedPush distributor before turning on background notifications. Obtainium will then discover future Google-free release assets automatically.

### Ubuntu / Debian installation

For **Ubuntu x64 / amd64**, download the current `.deb` asset from [GitHub Releases](https://github.com/forwardemail/mail.forwardemail.net/releases), then install it with:

```bash
sudo apt update
sudo apt install ./Forward.Email_<version>_amd64.deb
```

For **Ubuntu arm64 / aarch64**, install the matching arm64 `.deb` the same way:

```bash
sudo apt update
sudo apt install ./Forward.Email_<version>_arm64.deb
```

For a portable **Linux x64 / amd64** binary, download `Forward.Email_<version>_amd64.AppImage` from [GitHub Releases](https://github.com/forwardemail/mail.forwardemail.net/releases), make it executable, and run it directly. The release matrix does not publish an arm64 AppImage; Linux arm64 users should install the `.deb` or `.rpm` asset instead.

```bash
chmod +x Forward.Email_<version>_amd64.AppImage
./Forward.Email_<version>_amd64.AppImage
```

If you are building your own custom Linux binary instead of installing a published release, use the desktop development guide in [`docs/desktop-setup.md`](./docs/desktop-setup.md).

> **Note for macOS users:** If you download the `.dmg` from GitHub Releases, you may need to run the following command if you see a "damaged" or unverified app error:
>
> ```bash
> sudo xattr -rd com.apple.quarantine "/Applications/Forward Email.app"
> ```
>
> Replace `/Applications/Forward Email.app` with the actual path if you installed the app elsewhere.

## Screenshots

<!-- readme-screenshots:start -->

**Screenshots as of December 10, 2026.**

These screenshots are captured automatically from the production Demo Account after each successful release. Expand a theme and device group to browse its views.

<details>
<summary><strong>Dark mode, Desktop</strong></summary>

| View                             |                                            Screenshot                                             |
| :------------------------------- | :-----------------------------------------------------------------------------------------------: |
| login page                       |                 ![Dark mode login page](docs/screenshots/desktop/login-dark.jpg)                  |
| mail view                        |                  ![Dark mode mail view](docs/screenshots/desktop/mail-dark.jpg)                   |
| message view                     |               ![Dark mode message view](docs/screenshots/desktop/message-dark.jpg)                |
| compose window                   |              ![Dark mode compose window](docs/screenshots/desktop/compose-dark.jpg)               |
| contacts page                    |              ![Dark mode contacts page](docs/screenshots/desktop/contacts-dark.jpg)               |
| calendar page                    |              ![Dark mode calendar page](docs/screenshots/desktop/calendar-dark.jpg)               |
| profile page                     |               ![Dark mode profile page](docs/screenshots/desktop/profile-dark.jpg)                |
| diagnostics page                 |           ![Dark mode diagnostics page](docs/screenshots/desktop/diagnostics-dark.jpg)            |
| general settings page            |      ![Dark mode general settings page](docs/screenshots/desktop/settings-general-dark.jpg)       |
| appearance settings page         |   ![Dark mode appearance settings page](docs/screenshots/desktop/settings-appearance-dark.jpg)    |
| privacy and security page        |    ![Dark mode privacy and security page](docs/screenshots/desktop/settings-privacy-dark.jpg)     |
| folders and labels settings page | ![Dark mode folders and labels settings page](docs/screenshots/desktop/settings-folders-dark.jpg) |
| search settings page             |       ![Dark mode search settings page](docs/screenshots/desktop/settings-search-dark.jpg)        |
| advanced settings page           |     ![Dark mode advanced settings page](docs/screenshots/desktop/settings-advanced-dark.jpg)      |
| keyboard shortcuts page          |    ![Dark mode keyboard shortcuts page](docs/screenshots/desktop/settings-shortcuts-dark.jpg)     |
| about and help page              |         ![Dark mode about and help page](docs/screenshots/desktop/settings-help-dark.jpg)         |

</details>

<details>
<summary><strong>Dark mode, Mobile</strong></summary>

| View                             |                                               Screenshot                                                |
| :------------------------------- | :-----------------------------------------------------------------------------------------------------: |
| login page                       |                 ![Dark mode mobile login page](docs/screenshots/mobile/login-dark.jpg)                  |
| mail view                        |                  ![Dark mode mobile mail view](docs/screenshots/mobile/mail-dark.jpg)                   |
| message view                     |               ![Dark mode mobile message view](docs/screenshots/mobile/message-dark.jpg)                |
| compose window                   |              ![Dark mode mobile compose window](docs/screenshots/mobile/compose-dark.jpg)               |
| contacts page                    |              ![Dark mode mobile contacts page](docs/screenshots/mobile/contacts-dark.jpg)               |
| calendar page                    |              ![Dark mode mobile calendar page](docs/screenshots/mobile/calendar-dark.jpg)               |
| profile page                     |               ![Dark mode mobile profile page](docs/screenshots/mobile/profile-dark.jpg)                |
| diagnostics page                 |           ![Dark mode mobile diagnostics page](docs/screenshots/mobile/diagnostics-dark.jpg)            |
| general settings page            |      ![Dark mode mobile general settings page](docs/screenshots/mobile/settings-general-dark.jpg)       |
| appearance settings page         |   ![Dark mode mobile appearance settings page](docs/screenshots/mobile/settings-appearance-dark.jpg)    |
| privacy and security page        |    ![Dark mode mobile privacy and security page](docs/screenshots/mobile/settings-privacy-dark.jpg)     |
| folders and labels settings page | ![Dark mode mobile folders and labels settings page](docs/screenshots/mobile/settings-folders-dark.jpg) |
| search settings page             |       ![Dark mode mobile search settings page](docs/screenshots/mobile/settings-search-dark.jpg)        |
| advanced settings page           |     ![Dark mode mobile advanced settings page](docs/screenshots/mobile/settings-advanced-dark.jpg)      |
| keyboard shortcuts page          |    ![Dark mode mobile keyboard shortcuts page](docs/screenshots/mobile/settings-shortcuts-dark.jpg)     |
| about and help page              |         ![Dark mode mobile about and help page](docs/screenshots/mobile/settings-help-dark.jpg)         |

</details>

<details>
<summary><strong>Light mode, Desktop</strong></summary>

| View                             |                                             Screenshot                                              |
| :------------------------------- | :-------------------------------------------------------------------------------------------------: |
| login page                       |                 ![Light mode login page](docs/screenshots/desktop/login-light.jpg)                  |
| mail view                        |                  ![Light mode mail view](docs/screenshots/desktop/mail-light.jpg)                   |
| message view                     |               ![Light mode message view](docs/screenshots/desktop/message-light.jpg)                |
| compose window                   |              ![Light mode compose window](docs/screenshots/desktop/compose-light.jpg)               |
| contacts page                    |              ![Light mode contacts page](docs/screenshots/desktop/contacts-light.jpg)               |
| calendar page                    |              ![Light mode calendar page](docs/screenshots/desktop/calendar-light.jpg)               |
| profile page                     |               ![Light mode profile page](docs/screenshots/desktop/profile-light.jpg)                |
| diagnostics page                 |           ![Light mode diagnostics page](docs/screenshots/desktop/diagnostics-light.jpg)            |
| general settings page            |      ![Light mode general settings page](docs/screenshots/desktop/settings-general-light.jpg)       |
| appearance settings page         |   ![Light mode appearance settings page](docs/screenshots/desktop/settings-appearance-light.jpg)    |
| privacy and security page        |    ![Light mode privacy and security page](docs/screenshots/desktop/settings-privacy-light.jpg)     |
| folders and labels settings page | ![Light mode folders and labels settings page](docs/screenshots/desktop/settings-folders-light.jpg) |
| search settings page             |       ![Light mode search settings page](docs/screenshots/desktop/settings-search-light.jpg)        |
| advanced settings page           |     ![Light mode advanced settings page](docs/screenshots/desktop/settings-advanced-light.jpg)      |
| keyboard shortcuts page          |    ![Light mode keyboard shortcuts page](docs/screenshots/desktop/settings-shortcuts-light.jpg)     |
| about and help page              |         ![Light mode about and help page](docs/screenshots/desktop/settings-help-light.jpg)         |

</details>

<details>
<summary><strong>Light mode, Mobile</strong></summary>

| View                             |                                                Screenshot                                                 |
| :------------------------------- | :-------------------------------------------------------------------------------------------------------: |
| login page                       |                 ![Light mode mobile login page](docs/screenshots/mobile/login-light.jpg)                  |
| mail view                        |                  ![Light mode mobile mail view](docs/screenshots/mobile/mail-light.jpg)                   |
| message view                     |               ![Light mode mobile message view](docs/screenshots/mobile/message-light.jpg)                |
| compose window                   |              ![Light mode mobile compose window](docs/screenshots/mobile/compose-light.jpg)               |
| contacts page                    |              ![Light mode mobile contacts page](docs/screenshots/mobile/contacts-light.jpg)               |
| calendar page                    |              ![Light mode mobile calendar page](docs/screenshots/mobile/calendar-light.jpg)               |
| profile page                     |               ![Light mode mobile profile page](docs/screenshots/mobile/profile-light.jpg)                |
| diagnostics page                 |           ![Light mode mobile diagnostics page](docs/screenshots/mobile/diagnostics-light.jpg)            |
| general settings page            |      ![Light mode mobile general settings page](docs/screenshots/mobile/settings-general-light.jpg)       |
| appearance settings page         |   ![Light mode mobile appearance settings page](docs/screenshots/mobile/settings-appearance-light.jpg)    |
| privacy and security page        |    ![Light mode mobile privacy and security page](docs/screenshots/mobile/settings-privacy-light.jpg)     |
| folders and labels settings page | ![Light mode mobile folders and labels settings page](docs/screenshots/mobile/settings-folders-light.jpg) |
| search settings page             |       ![Light mode mobile search settings page](docs/screenshots/mobile/settings-search-light.jpg)        |
| advanced settings page           |     ![Light mode mobile advanced settings page](docs/screenshots/mobile/settings-advanced-light.jpg)      |
| keyboard shortcuts page          |    ![Light mode mobile keyboard shortcuts page](docs/screenshots/mobile/settings-shortcuts-light.jpg)     |
| about and help page              |         ![Light mode mobile about and help page](docs/screenshots/mobile/settings-help-light.jpg)         |

</details>

<!-- readme-screenshots:end -->

## Security & Privacy

Security is the foundation of this application. We are committed to transparency and to giving you control over your data. For details on our security practices, see:

- [Security Policy](https://forwardemail.net/security)
- [security.txt](https://forwardemail.net/.well-known/security.txt)

### Client-Side Encryption & App Lock

**App Lock** encrypts your entire client-side database and settings in the browser, on desktop, or on mobile. When you enable it from the **Settings > Privacy & Security** menu, all sensitive data stored locally (including message bodies, contacts, and API tokens) is encrypted at rest using the `XSalsa20-Poly1305` stream cipher from the audited `libsodium` library.

You can secure App Lock with two methods:

1.  **Passkey (WebAuthn)**: For the highest level of security, you can lock and unlock the application using a FIDO2/WebAuthn-compliant authenticator. This allows you to use hardware security keys or your device's built-in biometrics. The encryption key is derived directly from the authenticator using the PRF extension, meaning the key is never stored on the device itself.
2.  **PIN Code**: For convenience, you can set a PIN code. This provides an iOS-like lock screen experience, ideal for quick access on mobile devices.

Passkey-based App Lock supports these authenticators:

| Type                        | Examples                                                                                                        |
| :-------------------------- | :-------------------------------------------------------------------------------------------------------------- |
| **Platform Authenticators** | Apple Touch ID, Face ID, Optic ID, Windows Hello, Android Biometrics (fingerprint, face)                        |
| **Hardware Security Keys**  | YubiKey 5 Series, YubiKey Bio, Google Titan, Feitian ePass/BioPass, SoloKeys, Nitrokey 3, HID Crescendo, Ledger |
| **Cloud/Software Passkeys** | iCloud Keychain, Google Password Manager, Samsung Pass, 1Password, Dashlane, Bitwarden, Proton Pass             |

### Tamper-Proof Builds

All builds are handled by public [GitHub Actions](https://github.com/features/actions) workflows directly from the source code. macOS builds are signed with an Apple Developer ID certificate and notarized, Android and iOS builds are signed with their platform release keys, and every desktop bundle carries a SLSA build-provenance attestation you can check with `gh attestation verify`. Windows installers are Authenticode-signed with Forward Email's SSL.com certificate through eSigner, whose hardware security module holds the signing key, and every signature is timestamped. The [Tauri](https://github.com/tauri-apps/tauri) updater uses Ed25519 signatures to verify every update package on all three desktop platforms. Mailbox content and WebSocket updates travel directly between the app and Forward Email. Platform delivery infrastructure is used only where the operating system requires it: APNs on iOS, FCM or a user-selected UnifiedPush distributor on Android, and GitHub Releases for desktop update packages. Forward Email does not add advertising, analytics, or tracking intermediaries to those paths.

## Features

- **Blazing Fast**: Built with Rust and Svelte 5 for a lightweight and responsive experience.
- **End-to-End Encrypted**: Cryptographic encryption for your entire client-side app in the browser, on desktop, or on mobile.
- **Open-Source**: All code for the web, desktop, and mobile apps is available on GitHub.
- **No Advertising or Tracking Intermediaries**: Mailbox data and real-time WebSocket updates stay between the app and Forward Email. Platform push providers and release hosting are used only to deliver native notifications and signed application updates.
- **Real-time Updates**: Mailbox updates are pushed instantly via WebSockets.
- **Cross-Platform Notifications**: Native desktop and mobile push notifications.
- **Multi-account**: Login with multiple Forward Email accounts, alias auth, and optional API key override.
- **All inboxes**: With more than one account signed in, one list with the inbox of every account you choose, newest first. It is the same list as any mailbox: rows are checked and archived, deleted, moved or marked across accounts at once, and a message opens in place and is acted on in the account it belongs to, without switching accounts.
- **Any mail provider**: Sign in to an account on any IMAP and SMTP server (Gmail, iCloud, Yahoo, Outlook or a server of your own), with its calendars and contacts over CalDAV and CardDAV where it has them: in the desktop and mobile apps, in the [terminal app](./docs/CLI.md), and in webmail with the [browser extension](./docs/browser-extension.md) and the desktop app. Mail and passwords go from your device straight to your provider, never through Forward Email ([how it works](./docs/custom-imap-smtp-architecture.md)).
- **Mailbox**: Folders, message threading, bulk actions, keyboard shortcuts, attachment handling, PGP decryption.
- **Views**: Cards, single lines, or a table with the columns you pick (any header too), dragged into order, resized and sorted by any column across the whole folder. The reading pane goes to the right, below the list, or away.
- **Import and export**: Export chosen folders or everything as `.mbox` or `.eml` files (a ZIP when there are several). Import `.mbox`, `.eml`, Outlook `.pst` and exports from Gmail, Yahoo, Outlook and Proton; a message already in the folder is not added twice.
- **AI assistant (opt-in)**: Off until you turn it on. Writing help and questions about your mail, sent straight from the app to the provider you choose or a local model ([details](docs/ai-assistant.md)).
- **Compose**: Rich text editor (TipTap), CC/BCC, emoji picker, attachments, draft autosave, offline outbox queue.
- **Search**: Full-text search with FlexSearch, optional body indexing, saved searches, background indexing.
- **Offline Support**: A custom main-thread sync engine provides offline access and queues outgoing actions, replacing the need for a Service Worker and ensuring functionality on all platforms including Ionic/Capacitor mobile.
- **Calendar**: Month/week/day views, quick add/edit/delete, iCal export.
- **Contacts**: CRUD operations, vCard import/export, deep links to compose/search.
- **Demo Mode**: Evaluate the app's features offline without an account.
- **`mailto:` Handler**: Registers as the default email client on desktop platforms.
- **Auto-Updates**: Desktop apps automatically check for and install new versions securely.

## Architecture Overview

The application is built on a unified architecture that reuses the same Svelte 5 web application as the UI for all platforms. Tauri v2 provides the cross-platform shell, using a Rust backend for native capabilities and system webviews for rendering the UI.

```mermaid
graph TD
    subgraph "Web App (Svelte 5 + Vite)"
        A[UI Components] --> B(Stores)
        B --> C{API Client}
        C --> D[REST API]
        B --> E{WebSocket Client}
        E --> F[Real-time API]
    end
    subgraph "Tauri (Desktop & Mobile)"
        G[Rust Backend] --> H{System WebView}
        H -- loads --> A
        I[Tauri IPC] -- JS Bridge --> A
        G -- IPC --> I
        J[Tauri Plugins] --> G
    end
    D --- M(api.forwardemail.net)
    F --- M
```

For more detail, see the full [Architecture Document](./docs/ARCHITECTURE.md).

## Tech Stack

| Category             | Technologies                                                         |
| -------------------- | -------------------------------------------------------------------- |
| **Web**              | Svelte 5, Vite, pnpm                                                 |
| **Desktop & Mobile** | Tauri v2 (Rust backend, Svelte frontend)                             |
| **Styling**          | Tailwind CSS 4, PostCSS                                              |
| **State**            | Svelte Stores                                                        |
| **Database**         | Dexie 4 (IndexedDB)                                                  |
| **Search**           | FlexSearch                                                           |
| **Editor**           | TipTap 2                                                             |
| **Calendar**         | schedule-x                                                           |
| **Real-time**        | WebSocket with msgpackr binary encoding                              |
| **Encryption**       | libsodium-wrappers (XSalsa20-Poly1305, Argon2id), OpenPGP            |
| **Passkeys**         | @passwordless-id/webauthn (FIDO2/WebAuthn with PRF extension)        |
| **Testing**          | Vitest, Playwright for E2E tests, WebdriverIO for Tauri binary tests |
| **Tooling**          | ESLint 9, Prettier 3, Husky, commitlint                              |

### Key Components

- **Main Thread**: Svelte components, stores, routing, UI rendering
- **db.worker**: Owns IndexedDB via Dexie, handles all database operations
- **sync.worker**: API fetching, message parsing (PostalMime), data normalization
- **search.worker**: FlexSearch indexing and query execution

### Documentation

The `docs/` directory holds the architecture documentation:

- [Architecture](./docs/ARCHITECTURE.md): Full architecture document
- [Custom IMAP and SMTP](docs/custom-imap-smtp-architecture.md): The mail engine for accounts on other providers
- [AI Assistant](docs/ai-assistant.md): The optional, per-account assistant, its privacy model and the CSP change it needed
- [Tasks](docs/tasks.md): The Tasks page and "Add to tasks", stored as CalDAV tasks with a link to the email
- [Browser extension](docs/browser-extension.md): Other providers in webmail, through the desktop app's mail engine
- [Vision & Architecture](docs/building-webmail-vision-architecture.md): Design principles and architectural patterns
- [Worker Architecture](docs/worker-architecture.md): Worker responsibilities and message passing
- [Cache & Indexing](docs/cache-indexing-architecture.md): Storage layers and data flow
- [Search](docs/building-webmail-search.md): FlexSearch setup and query parsing
- [Service Worker](docs/building-webmail-service-worker.md): Asset caching strategy
- [DB Schema & Recovery](docs/building-webmail-db-schema-recovery.md): Database management
- [Desktop Build CI](docs/desktop-build-ci.md): How the desktop build is triggered and tested
- [Desktop CI Secrets](docs/desktop-ci-secrets.md): CI secrets setup for desktop signing
- [Desktop Contributing](docs/desktop-contributing.md): Desktop architecture and IPC patterns
- [Desktop Setup](docs/desktop-setup.md): Developer environment setup for desktop
- [Desktop & Mobile Development](./docs/DEVELOPMENT.md): Platform-specific development guide
- [iOS Setup](./docs/ios-setup.md): Local signing, CI, and TestFlight workflow
- [Terminal Client](./docs/CLI.md): Installing, using, and building the `forwardemail` CLI
- [Release Process](./docs/RELEASES.md): How releases are managed
- [Distribution Publishing](./docs/distribution-publishing.md): Snap, Flathub, F-Droid, Homebrew, and Obtainium setup
- [Release Readiness](./docs/release-readiness.md): Channel status, accounts still needed, and the v1 release checklist
- [Security Hardening](./docs/SECURITY.md): Security practices and hardening
- [App Lock Architecture](docs/app-lock-architecture.md): Client-side encryption and App Lock design
- [Push Notifications](./docs/PUSH_NOTIFICATIONS.md): Push notification setup
- [WebSocket](./docs/WEBSOCKET.md): Real-time WebSocket protocol
- [Tauri Testing](./docs/TAURI_TESTING.md): Testing Tauri desktop/mobile apps
- [Secrets](./docs/SECRETS.md): Secrets management for CI/CD
- [Workers](docs/building-webmail-workers.md): Worker mesh architecture
- [Technology Stack](docs/building-webmail-technology-stack.md): Technology choices and rationale
- [Mailbox Loading Flow](docs/mailbox-loading-flow.md): Full request lifecycle for loading messages
- [Clear-Site-Data](docs/clear-site-data-spec.md): Client reset kill switch specification
- [Deployment Checklist](docs/deployment-checklist.md): Step-by-step deployment guide
- [Building Webmail Series](docs/building-webmail-series.md): Technical blog series overview
- [Vision Gap Analysis](docs/webmail-vision-gap-analysis.md): Gap analysis between vision spec and implementation

## Project Structure

```
src/
├── main.ts                 # App bootstrap, routing, service worker registration
├── config.ts               # Environment configuration
├── stores/                 # Svelte stores (state management)
│   ├── mailboxStore.ts     # Message list, folders, threading
│   ├── mailboxActions.ts   # Move, delete, flag, label actions
│   ├── messageStore.ts     # Selected message, body, attachments
│   ├── searchStore.ts      # Search queries and index health
│   ├── settingsStore.ts    # User preferences, theme, PGP keys
│   └── ...
├── svelte/                 # Svelte components
│   ├── Mailbox.svelte      # Main email interface
│   ├── Compose.svelte      # Email composer
│   ├── Calendar.svelte     # Calendar view
│   ├── Contacts.svelte     # Contact management
│   ├── Settings.svelte     # User settings
│   └── components/         # Reusable components
├── workers/                # Web Workers
│   ├── db.worker.ts        # IndexedDB operations
│   ├── sync.worker.ts      # API sync and parsing
│   └── search.worker.ts    # Search indexing
├── utils/                  # Utilities
│   ├── remote.js           # API client
│   ├── db.js               # Database initialization
│   ├── storage.js          # LocalStorage management
│   └── ...
├── lib/components/ui/      # UI component library (shadcn/ui)
├── styles/                 # CSS (Tailwind + custom)
├── locales/                # i18n translations
└── types/                  # TypeScript definitions
```

## Getting Started

### Prerequisites

- Node.js 22+ (CI builds with the version in `.node-version`, which `fnm`, `nvm` and `n` can read)
- pnpm 9.0.0+ (`corepack enable` installs the version in `package.json`)
- [Rust](https://rustup.rs/) and [Tauri v2 prerequisites](https://v2.tauri.app/start/prerequisites/) (for desktop/mobile development)

### Installation

```bash
git clone https://github.com/forwardemail/mail.forwardemail.net.git
cd mail.forwardemail.net
pnpm install
```

The web app talks to the production API by default and needs no `.env`. To point it elsewhere, copy `.env.example` to `.env` (see [Configuration](#configuration)).

### Development

```bash
pnpm dev              # Start web dev server (http://localhost:5174)
pnpm tauri dev        # Start desktop dev mode
pnpm tauri:android:dev  # Start Android dev mode (preflight checks + adb setup)
pnpm tauri:ios:dev      # Start iOS dev mode (preflight checks + simulator boot)
```

### Build

```bash
pnpm build        # Build to dist/ + generate service worker
pnpm preview      # Preview production build locally
pnpm analyze      # Build with bundle analyzer
```

### Code Quality

```bash
pnpm lint         # Run ESLint
pnpm lint:fix     # Fix linting issues
pnpm format       # Check formatting
pnpm format:fix   # Fix formatting
pnpm check        # Run svelte-check
```

### Testing

```bash
# Unit tests (Vitest)
pnpm test              # Run all tests
pnpm test:watch        # Watch mode
pnpm test:coverage     # Generate coverage report

# E2E tests (Playwright)
pnpm exec playwright install --with-deps  # First-time setup
pnpm test:e2e          # Run e2e tests

# Browser extension, end to end (Chromium, the app's engine, a test mail server)
pnpm test:extension
```

## Contributing

### Commit Messages

This project uses [Conventional Commits](https://www.conventionalcommits.org/) enforced by commitlint. Every commit message must follow the format:

```
type(scope): description
```

| Type       | When to use                             | Version bump |
| ---------- | --------------------------------------- | ------------ |
| `feat`     | New feature                             | minor        |
| `fix`      | Bug fix                                 | patch        |
| `docs`     | Documentation only                      | none         |
| `refactor` | Code change that neither fixes nor adds | none         |
| `perf`     | Performance improvement                 | patch        |
| `test`     | Adding or updating tests                | none         |
| `chore`    | Build, CI, tooling changes              | none         |

Scope is optional: `fix(compose): handle pasted recipients` or `fix: handle pasted recipients` are both valid.

To trigger a **major** version bump, add a `BREAKING CHANGE:` footer:

```
feat: redesign settings page

BREAKING CHANGE: settings store schema changed, requires cache clear
```

### Releasing

You run releases locally with [np](https://github.com/sindresorhus/np). Version bumps still flow through `pnpm release`. The Tauri desktop release workflow publishes desktop artifacts, with the `pnpm release:desktop` helper for desktop-only hotfixes.

```bash
pnpm release            # interactive version prompt, runs checks, pushes, publishes GitHub Release
```

This command will:

1. Verify a clean working tree and up-to-date `main` branch
2. Check that CI on GitHub is green for the commit being released, waiting for checks that are still running and stopping on a failed one (`scripts/release-ci-check.mjs`; `RELEASE_SKIP_CI_CHECK=1` releases anyway)
3. Run lint, format, tests, and build
4. Bump the version in `package.json` and create a git tag
5. Push the commit and tag to GitHub
6. Publish a GitHub Release

For desktop releases, pushing a desktop tag or running the workflow manually triggers **Release Desktop (Tauri)** (`.github/workflows/release-desktop.yml`), which creates or updates a draft GitHub Release and uploads the macOS x64/arm64, Windows x64/arm64, and Linux x64/arm64 desktop artifacts.

## Configuration

Create a `.env` file to override defaults:

```bash
# API base URL (Vite requires VITE_ prefix for client exposure)
VITE_WEBMAIL_API_BASE=https://api.forwardemail.net
```

## Deployment

> **First time setup?** See the complete [Deployment Checklist](docs/deployment-checklist.md) for step-by-step instructions on Cloudflare, GitHub Actions, and DNS configuration.

### Infrastructure

```mermaid
graph TB
    subgraph Edge["Cloudflare Edge"]
        subgraph Worker["Cloudflare Worker"]
            W1["SPA routing (returns index.html for /mailbox, etc)"]
            W2["Cache headers (immutable for assets, no-cache HTML)"]
        end
        Worker --> R2
        subgraph R2["Cloudflare R2"]
            R2A["Static assets (dist/)"]
            R2B["Fingerprinted bundles (/assets/*.js, *.css)"]
        end
    end
```

### Cache Strategy

| Asset Type                                  | Cache-Control                 | Reason                                       |
| ------------------------------------------- | ----------------------------- | -------------------------------------------- |
| `index.html`, `/mailbox`, `/calendar`, etc. | `no-cache, no-store`          | Always fetch fresh HTML for updates          |
| `/assets/*` (JS, CSS)                       | `immutable, max-age=31536000` | Fingerprinted by Vite, safe to cache forever |
| `sw.js`, `sw-*.js`, `version.json`          | `no-cache, must-revalidate`   | Service worker must check for updates        |
| `/icons/*`                                  | `max-age=2592000`             | 30 days, rarely change                       |
| Fonts (`.woff2`)                            | `immutable, max-age=31536000` | Fingerprinted, cache forever                 |

### CI/CD Pipeline

The top-level **Release** workflow (`.github/workflows/release.yml`) is the production orchestrator for every `v*` tag. It runs the WebView E2E gate, creates the draft GitHub Release, calls the reusable desktop and mobile workflows, deploys the web application to Cloudflare R2 and Workers, publishes the release, generates checksums, and optionally sends a Matrix notification.

The orchestrator calls two reusable platform workflows:

1. **Release Desktop (Tauri)** (`.github/workflows/release-desktop.yml`) builds macOS x64/arm64, Windows x64/arm64, and Linux x64/arm64 desktop artifacts. See [Desktop Build CI guide](docs/desktop-build-ci.md) for the platform matrix, runner details, and artifact expectations.
2. **Release Mobile** (`.github/workflows/release-mobile.yml`) builds the signed dual-provider Android APK/AAB and the signed iOS IPA, then uploads configured store artifacts. See [Release Process](docs/RELEASES.md), [iOS Setup](docs/ios-setup.md), and [Secrets](docs/SECRETS.md) for the exact signing inputs and release flow.

The separate `deploy.yml` workflow is a manual `workflow_dispatch` recovery path for redeploying the current web build; normal tagged releases deploy inline from `release.yml`.

Local validation for release work should still cover the standard web checks before tagging a release:

1. **Install**: `pnpm install --frozen-lockfile`
2. **Lint**: `pnpm lint`
3. **Format**: `pnpm format`
4. **Unit tests**: `pnpm test -- --run`
5. **Build**: `pnpm build`
6. **Desktop build smoke test**: `pnpm tauri:build` for the target platform you are validating

For exact secret generation, GitHub environment setup, and platform-specific signing steps, use [docs/SECRETS.md](./docs/SECRETS.md) as the canonical guide, with [docs/desktop-ci-secrets.md](./docs/desktop-ci-secrets.md) and [docs/ios-setup.md](./docs/ios-setup.md) as platform-specific companions.

### Required Secrets & Variables

**GitHub Secrets:**

| Secret                                                | Description                                                                             |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `R2_ACCOUNT_ID`                                       | Cloudflare account ID (also used for Workers)                                           |
| `R2_ACCESS_KEY_ID`                                    | R2 API access key                                                                       |
| `R2_SECRET_ACCESS_KEY`                                | R2 API secret key                                                                       |
| `CLOUDFLARE_ZONE_ID`                                  | Zone ID for cache purge                                                                 |
| `CLOUDFLARE_API_TOKEN`                                | API token with R2 + Workers + cache-purge permissions                                   |
| `TAURI_SIGNING_PRIVATE_KEY`                           | Tauri updater Ed25519 signing key                                                       |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`                  | Password for the Tauri signing key                                                      |
| `APPLE_CERTIFICATE`                                   | Base64-encoded macOS `.p12` signing certificate                                         |
| `APPLE_CERTIFICATE_PASSWORD`                          | Password used to export the macOS `.p12`                                                |
| `APPLE_SIGNING_IDENTITY`                              | Apple Developer ID signing identity                                                     |
| `APPLE_ID`                                            | Apple ID for notarization                                                               |
| `APPLE_PASSWORD`                                      | App-specific password for notarization                                                  |
| `APPLE_TEAM_ID`                                       | Apple Developer Team ID                                                                 |
| `ESIGNER_USERNAME`                                    | SSL.com account username for eSigner Windows code signing                               |
| `ESIGNER_PASSWORD`                                    | SSL.com account password                                                                |
| `ESIGNER_CREDENTIAL_ID`                               | eSigner credential ID of the Windows code-signing certificate                           |
| `ESIGNER_TOTP_SECRET`                                 | eSigner secret code for one-time passwords (automated signing)                          |
| `ANDROID_KEYSTORE_BASE64`                             | Android signing keystore (base64)                                                       |
| `ANDROID_KEYSTORE_PASSWORD`                           | Password for the Android keystore                                                       |
| `ANDROID_KEY_ALIAS`                                   | Android signing key alias                                                               |
| `ANDROID_KEY_PASSWORD`                                | Password for the Android signing key                                                    |
| `IOS_CERTIFICATE_BASE64`                              | Base64-encoded iOS Apple Distribution `.p12`                                            |
| `IOS_CERTIFICATE_PASSWORD`                            | Password used to export the iOS `.p12`                                                  |
| `IOS_PROVISIONING_PROFILE_BASE64`                     | Base64-encoded App Store provisioning profile                                           |
| `APP_STORE_CONNECT_API_KEY`                           | Full contents of the downloaded App Store Connect `.p8` key                             |
| `APP_STORE_CONNECT_KEY_ID`                            | App Store Connect API key ID                                                            |
| `APP_STORE_CONNECT_ISSUER_ID`                         | App Store Connect issuer ID                                                             |
| `GOOGLE_SERVICES_JSON_BASE64`                         | Firebase Android client configuration for the dual-provider build                       |
| `GOOGLE_PLAY_SERVICE_ACCOUNT`                         | Optional Google Play publishing service-account JSON                                    |
| `MATRIX_TOKEN`                                        | Optional repository secret for release and activity notifications                       |
| `SNAPCRAFT_STORE_CREDENTIALS`                         | Optional `release` secret enabling Snap Store stable-channel publishing                 |
| `FDROID_KEYSTORE_BASE64` / `FDROID_KEYSTORE_PASSWORD` | Optional `release` secrets used to sign the self-hosted F-Droid repository index        |
| `HOMEBREW_TAP_TOKEN`                                  | Optional `release` secret limited to creating cask pull requests in the first-party tap |

`BROWSERSTACK_USERNAME` and `BROWSERSTACK_ACCESS_KEY` are secrets of a separate **`browserstack`** environment, read only by the real-device test workflow (`e2e-mobile-browserstack.yml`).

All secrets above except `MATRIX_TOKEN` belong in the **`release`** environment. `MATRIX_TOKEN` is a repository Actions secret because the notification jobs do not attach the `release` environment. `GITHUB_TOKEN` is supplied automatically by GitHub Actions and must not be created manually.

**GitHub Variables:**

| Variable                                                                                     | Description                                                                                                                                                                                             |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `R2_BUCKET`                                                                                  | R2 bucket name for static assets                                                                                                                                                                        |
| `IOS_SIGNING_IDENTITY`                                                                       | Optional iOS signing identity override; defaults to `Apple Distribution`                                                                                                                                |
| `VAPID_PUBLIC_KEY`                                                                           | Required public half of the backend VAPID pair embedded in Android release builds                                                                                                                       |
| `PLAY_TRACK`                                                                                 | Optional Google Play track; defaults to `internal`                                                                                                                                                      |
| `IOS_MAIL_CLIENT_ENTITLEMENT`                                                                | `true` signs the iOS app with `com.apple.developer.mail-client`, so iOS offers it as the default mail app. Set it only after Apple has granted the entitlement and the provisioning profile includes it |
| `FE_GOOGLE_OAUTH_CLIENT_ID`, `FE_GOOGLE_OAUTH_CLIENT_SECRET`, `FE_MICROSOFT_OAUTH_CLIENT_ID` | Optional; compiled into the desktop app to offer "Sign in with Google" and "Sign in with Microsoft". See [docs/SECRETS.md](./docs/SECRETS.md#oauth-sign-in-for-gmail-and-microsoft-365)                 |
| `FE_EXTENSION_CHROME_IDS`                                                                    | Optional; the browser stores' ids of the extension, comma separated, allowed to use the desktop app's mail engine                                                                                       |
| `ALLOW_NO_UPDATER`                                                                           | Emergency desktop override; `true` permits release artifacts without updater signing                                                                                                                    |
| `ALLOW_UNSIGNED_WINDOWS`                                                                     | Emergency override; `true` permits unsigned Windows installers when `ESIGNER_*` are missing                                                                                                             |
| `WINDOWS_PUBLISHER`                                                                          | Optional; certificate legal name when it differs from `Forward Email LLC`                                                                                                                               |
| `WINDOWS_SIGN_NSIS_PLUGINS`                                                                  | Optional; `false` skips signing the NSIS plugin DLLs to save eSigner signings                                                                                                                           |
| `PUBLISH_SNAP_STORE`                                                                         | Optional; set to `true` after Snap Store credentials and listing approval are ready                                                                                                                     |
| `PUBLISH_FDROID_REPOSITORY`                                                                  | Optional; set to `true` after F-Droid key and GitHub Pages are configured                                                                                                                               |
| `PUBLISH_HOMEBREW_TAP`                                                                       | Optional; set to `true` after the separate Homebrew tap and token are configured                                                                                                                        |

`ALLOW_NO_UPDATER` and `ALLOW_UNSIGNED_WINDOWS` are break-glass repository variables, not normal release settings. Leave them unset so desktop releases fail closed when `TAURI_SIGNING_PRIVATE_KEY` or the Windows eSigner secrets are missing.

For generation steps, storage locations, required/optional status, and exact setup instructions, see [docs/SECRETS.md](./docs/SECRETS.md) and the [distribution publishing guide](./docs/distribution-publishing.md).

### Cloudflare API Token Setup

Create a token at **My Profile → API Tokens → Create Token → Create Custom Token**:

**Permissions:**

| Scope   | Permission      | Access |
| ------- | --------------- | ------ |
| User    | User Details    | Read   |
| Account | Workers Scripts | Edit   |
| Zone    | Cache Purge     | Purge  |

**Account Resources:**

- Select **Include → Specific account → [Your Account]**
- Or **Include → All accounts** (if you have only one)

**Zone Resources:**

- Select **Include → Specific zone → [Your Domain]**
- Or **Include → All zones**

> **Common mistake:** Setting permissions but leaving Account/Zone Resources as "All accounts from..." dropdown without explicitly selecting. You must click and select your specific account/zone.

### Worker Setup

The CDN worker (`worker/`) handles:

1. **SPA Routing**: Returns `index.html` for navigation requests to `/mailbox`, `/calendar`, `/contacts`, `/login`
2. **Cache Headers**: Sets correct `Cache-Control` per asset type
3. **Security Headers**: `X-Content-Type-Options`, `X-Frame-Options`

After first deployment, configure the custom domain:

1. **Cloudflare Dashboard → Workers & Pages → webmail-cdn**
2. **Settings → Triggers → Add Custom Domain**
3. Enter your domain (e.g., `mail.example.com`)

### Manual Deployment

```bash
# Build the app
pnpm build

# Deploy to R2 (requires AWS CLI configured with R2 credentials)
aws --endpoint-url "https://ACCOUNT_ID.r2.cloudflarestorage.com" \
    s3 sync dist/ "s3://BUCKET_NAME/" --delete

# Deploy worker
cd worker
pnpm install
npx wrangler deploy

# Purge Cloudflare cache
curl -X POST "https://api.cloudflare.com/client/v4/zones/ZONE_ID/purge_cache" \
    -H "Authorization: Bearer API_TOKEN" \
    -H "Content-Type: application/json" \
    --data '{"purge_everything":true}'
```

### Troubleshooting

**Stale assets after deploy:**

- Verify cache purge succeeded in GitHub Actions logs
- Check browser DevTools → Network → Disable cache and refresh
- Users with disk-cached HTML may need to clear browser cache or wait for the fallback recovery UI

**SPA routes return 404:**

- Ensure the worker is deployed and bound to your domain
- Check worker logs: `cd worker && npx wrangler tail`

**Service worker not updating:**

- Check `version.json` is being fetched fresh (no cache)
- Verify `sw.js` has `no-cache` header in Network tab

## License

[Business Source License 1.1](LICENSE.md) - Forward Email LLC
