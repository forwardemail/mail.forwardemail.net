# Custom IMAP and SMTP Servers: Architecture

Status: built (revision 3, 2026-12-20). The desktop and phone apps sign in
to other providers through the Rust engine described here, webmail in a
browser does so through the browser extension and the desktop app
([Browser extension](browser-extension.md)), and the terminal client through
the same engine as a program of its own ([Terminal client](#terminal-client)).
The sections below began as the design; [What is built](#what-is-built) says
what the code does today.

This document describes how the client can sign in to any IMAP server, and how
any account can send through a custom SMTP server, without breaking the
Forward Email path the app is built around today.

It replaces the mail part of section 1 in
[v2 Roadmap Ideas](v2-roadmap-ideas.md). Where the two disagree, this document
is the current one (see [Differences from the roadmap](#differences-from-the-roadmap)).

## Where we start from

The client does not speak IMAP or SMTP today. Every request goes to the
Forward Email REST API (`/v1/folders`, `/v1/messages`, `/v1/emails`, and so on)
at `config.apiBase`, which is fixed at build time (`src/config.ts`). Live
updates come from the Forward Email WebSocket (`src/utils/websocket-client.js`).
Sending posts a JSON payload to `/v1/emails` and the server builds the MIME
message.

So supporting other providers is not a matter of changing server addresses. It
means adding a second kind of mail backend next to the REST API and choosing
one per account.

## Platform constraint

A browser cannot open raw TCP or TLS sockets, so the web PWA cannot talk to an
IMAP or SMTP server directly. Loosening the CSP would not change that, and the
CSP is treated as frozen anyway (see `docs/SECURITY.md`). In a browser the
engine is reached through the browser extension instead, which hands the
page's commands to the desktop app's engine on the same computer.

| Platform                              | Custom IMAP/SMTP                                                                                                     |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Tauri desktop (macOS, Windows, Linux) | Yes, where the email frame is isolated (see [Security](#security)). The engine runs in Rust.                         |
| Tauri mobile (iOS, Android)           | Yes, the same engine, where the email frame is isolated. Passwords and app passwords only. See [Phones](#phones).    |
| Web PWA                               | With the browser extension and the desktop app on the same computer. Otherwise Forward Email accounts only.          |
| Terminal client (`src/cli`)           | Yes. The same engine, built as a program of its own that the client starts. See [Terminal client](#terminal-client). |

## Overview

```mermaid
flowchart TB
    UI["Svelte stores<br/>mailboxStore, mailService, outbox"]
    UI --> Seam["MailBackend<br/>(per account)"]
    Seam --> FE["ForwardEmailBackend<br/>Remote + raw fetch + WebSocket"]
    Seam --> IMAP["ImapBackend<br/>Tauri invoke, main window only"]
    Sync["sync.worker"] -- "request relay" --> Main["Main window bridge"]
    Main --> IMAP
    IMAP --> Rust["Rust mail engine<br/>IMAP + SMTP over rustls"]
    Rust -- "IMAP / SMTP over TLS" --> Server["User's mail server"]
    FE -- "HTTPS / WSS" --> API["api.forwardemail.net"]
```

## 1. The MailBackend seam

Stores call a backend chosen by the account rather than calling `Remote` or
`fetch` directly.

### Why a domain interface and not an action adapter

Demo mode swaps a whole backend in at the `Remote.request(action, params)`
level, and an IMAP adapter could do the same. That was considered and
rejected. The action parameters and responses are shaped like the REST API
(`page`, `lightweight`, `since_modseq`, the parsed `nodemailer` JSON), so an
IMAP adapter at that level would have to imitate the Forward Email server
inside the client.

To keep Phase 0 small, the interface covers mail only. Contacts, calendars,
Sieve and `/v1/account` stay on `Remote` and are switched off for IMAP
accounts by capability flags. They get their own interfaces if and when
CalDAV, CardDAV and ManageSieve arrive.

```ts
interface MailBackend {
  kind: 'forwardemail' | 'imap' | 'demo';
  capabilities: BackendCapabilities;

  listFolders(): Promise<Folder[]>;
  folderStatus(path: string): Promise<FolderStatus>;

  // Rows carry everything the list needs (see "List rows").
  listMessages(folder: string, opts: ListOptions): Promise<MessagePage>;
  changesSince(folder: string, token: ChangeToken): Promise<FolderChanges>;

  // Reading. Three calls, because whole-message fetch is not the default.
  getBody(id: string): Promise<MessageBody>; // text, html, inline parts, attachment list
  getAttachment(id: string, partId: string): Promise<Uint8Array>;
  getRaw(id: string): Promise<Uint8Array>; // PGP, Open Original, EML download

  setFlags(ids: string[], add: string[], remove: string[]): Promise<void>;
  move(ids: string[], dest: string): Promise<IdRemap>; // old id -> new id
  remove(ids: string[], opts: { permanent: boolean }): Promise<void>;
  saveDraft(draft: OutgoingMessage, replaceId?: string): Promise<string>;

  send(payload: OutgoingMessage): Promise<SendResult>;
  search(folder: string | null, query: SearchQuery): Promise<string[]>;
  subscribe(onEvent: (e: BackendEvent) => void): () => void;
}

interface ListOptions {
  cursor?: string; // opaque. A page number for the API, a UID bound for IMAP.
  limit: number;
  sort?: SortKey; // honoured only when capabilities.serverSort allows it
}

interface BackendCapabilities {
  calendar: boolean;
  contacts: boolean;
  filters: boolean;
  scheduledSend: boolean;
  serverPush: boolean;
  serverSavesSent: boolean;
  settingsSync: boolean; // settings and labels saved on the server
  labels: 'server' | 'keywords';
  serverSearch: boolean;
  serverSort: 'any' | 'arrival'; // 'arrival' means newest-first by UID only
  offlineReplay: 'service-worker' | 'foreground';
  quota: boolean;
}
```

UI code checks `capabilities`, never `kind`. `src/utils/api-capabilities.ts`
already caches a capability probe per `apiBase` and is the natural home for
this.

### Accounts

The account record in `src/utils/storage.js` (`Accounts`) gains a `kind`
field. Existing records without one are `forwardemail`.

```ts
type Account =
  | { kind: 'forwardemail'; email: string; aliasAuth?: string; apiKey?: string; smtp?: SmtpAccount }
  | { kind: 'imap'; email: string; imap: ImapAccount; smtp: SmtpAccount };

interface ImapAccount {
  host: string;
  port: number;
  security: 'tls' | 'starttls';
  username: string;
  password: string;
}
interface SmtpAccount {
  host: string;
  port: number;
  security: 'tls' | 'starttls';
  username: string;
  password: string;
}
```

The email address stays the account key everywhere (IndexedDB rows are keyed
`[account+id]`, and the account-scope seam in `src/utils/account-scope.ts`
works on it). One account per address: signing in to an address over IMAP
while it is already signed in as a Forward Email account is refused.

### Call sites that bypass Remote today

`Remote.request` is not the only way the app reaches the server. Every one of
these must move behind `ForwardEmailBackend` in Phase 0:

- `src/workers/sync.worker.ts`: raw `fetch` for message lists, details, prune
  checks and drafts
- `src/utils/sync-core.js`: mutation replay builds REST URLs from the stored
  `apiBase` (line 334 on)
- `public/sw-sync.js`: the service worker's copy of the same replay switch
- `src/utils/background-service.js`: hard-coded push-token URL (line 49)
- `pathOverride` callers that build message URLs by hand:
  `src/stores/mailboxActions.ts` (543, 972), `src/main.ts` (1547),
  `src/stores/filtersStore.ts` (264)
- `src/utils/network-status.js`: reachability probe against `apiBase`
- `src/utils/websocket-client.js`: realtime connection
- `src/stores/mailboxActions.ts`, `src/utils/mutation-queue.js`,
  `src/utils/sync-worker-client.js`: pass `apiBase` and auth into workers

Demo mode is a third `MailBackend` (`src/backends/demo.ts`). While the demo
is on, every account's backend is the demo one, so no mail call can reach a
real server. Reads come from the generated mailbox, read state is kept for
the session, and anything that would change the mailbox shows the demo toast
and fails. Calendar, contacts and sending are not backend calls and are still
answered by `interceptDemoRequest` in `src/utils/demo-mode.js`, which also
stays as a net under any mail request that goes through `Remote` directly
(drafts and the Sent copy). The store's checks that skip the IndexedDB cache
in the demo are unchanged.

### Workers and windows

Tauri's `invoke` only exists in a window. No worker in `src/workers/` uses it.
For an IMAP account the sync worker posts a request to the main window, which
calls Rust and posts the result back. The worker already has a `request`
message type to extend.

There is one Rust engine per process and several windows (`main` and
`compose-*`). The main window owns the engine:

- only the main window is granted the mail commands (see Security)
- engine events are emitted to the main window only
- compose windows already hand sends to the main window's outbox, so they
  need nothing new

Binary data crosses the bridge as binary. Rust returns it with
`tauri::ipc::Response`, and the main window transfers the `ArrayBuffer` to
the worker without a copy.

## 2. Rust mail engine

A new module (or workspace crate) under `src-tauri`.

| Concern    | Choice                          | Notes                                                                             |
| ---------- | ------------------------------- | --------------------------------------------------------------------------------- |
| IMAP       | `async-imap`, pending a spike   | See below                                                                         |
| SMTP       | own client in `mail/smtp.rs`    | Reuses the engine's address pinning and TLS rules; the webview builds the MIME    |
| TLS        | `rustls` via `tokio-rustls`     | Platform root store, no OpenSSL dependency, no option to accept a bad certificate |
| Autoconfig | `reqwest` (rustls) + SRV lookup | Runs in Rust, so the CSP is untouched                                             |
| Parsing    | none in Rust                    | Rust returns bytes. The existing JS parse path handles them.                      |

**The IMAP library is not settled.** Which extensions `async-imap` supports
(CONDSTORE, QRESYNC, MOVE, UIDPLUS, SORT) has not been checked. A spike before
Phase 1 must confirm each one against a real server, or pick another library
(`imap-next` is the alternative to evaluate). The change-tracking design
below has a fallback for servers without CONDSTORE, so the worst case is that
every server takes the slower path.

Parsing stays in JS so there is one parser and one normalization path
(`normalizeMessageForCache`) for every backend.

### Connections

Each IMAP account gets a small pool:

- one connection idling on INBOX (or using NOTIFY when the server supports it)
- one or two command connections for fetch, store, move and append

Providers cap connections per account (Gmail allows 15), so the pool has a
hard limit. Reconnects follow the existing backoff rules
(`src/utils/backoff.js`). The pool is closed on sign-out, on App Lock, and
when the account's settings change.

### Commands

Only two commands accept a host name. Everything else takes an account
handle that Rust issued.

```
mail_autoconfig(email)                      -> suggested settings
mail_test(imapSettings, smtpSettings)       -> capabilities or a typed error
mail_open(email, imapSettings, smtpSettings) -> handle; starts the pool
mail_close(handle)

imap_list(handle)                           -> folders, special-use, status
imap_rows(handle, folder, cursor, limit)    -> list rows
imap_changes(handle, folder, token)         -> new, changed and removed ids
imap_body(handle, id)                       -> headers + text parts (binary)
imap_part(handle, id, partId)               -> one MIME part with its headers
imap_raw(handle, id)                        -> whole message
imap_store(handle, ids, add, remove)
imap_move(handle, ids, dest)                -> id remap
imap_expunge(handle, ids)
imap_append(handle, folder, raw, flags)     -> id
imap_search(handle, folder, query)          -> ids
smtp_send(handle, payload | raw)            -> message id

event stream (main window): exists, expunge, flags, status, connection state
```

Errors are typed (`auth`, `tls`, `timeout`, `capability`, `server`) so the UI
can say something specific instead of "Request failed".

As built, the three change commands are `imap_store_many`, `imap_move_many`
and `imap_delete_many`. Each takes one folder and up to 250 UIDs.

### Changing many messages at once

The store changes a selection one message at a time and asks for all of them
together. One command per message cost about seven round trips each on a
connection that runs one command at a time, so a few dozen messages took most
of a minute.

- `ImapBackend` gathers the calls made for the same folder and the same
  change into one engine command (`together` in `src/backends/imap.ts`). Each
  caller still gets its own message's answer or the batch's error, so the
  optimistic update, the retry queue and the id remap are unchanged.
- A batch stays open until its turn on the connection. The first goes out at
  once; whatever is asked for while it is on the wire joins the next.
- A move of any size is six commands: read the Message-IDs, ask the
  destination for its next UID, move, open the destination, and read what
  arrived from that UID on. Old and new UIDs are paired by Message-ID
  (`pair_moved` in `src-tauri/src/mail/imap.rs`).
- The store hands an IMAP account 200 messages at a time
  (`changesAtOnce` in the capabilities) where the Forward Email API gets 8.

Changes replayed from the offline queue are still sent one at a time.

### Connections

An account has up to three connections to its IMAP server:

| Connection | Used for                                                          | Opened                     |
| ---------- | ----------------------------------------------------------------- | -------------------------- |
| Commands   | Folders, lists, searches, opening a message, flags, moves, drafts | At sign-in                 |
| Downloads  | An attachment (`imap_part`) or a whole message (`imap_raw`)       | The first time one is read |
| Watch      | IDLE on the inbox (`watch.rs`)                                    | When the app asks to watch |

Each runs one command at a time. A download can take minutes, and on a single
connection it held up every list, flag change and move behind it. Opening a
message stays on the commands connection: it reads at most 1 MB, or the text
parts of a larger message.

### Reading only what changed

On a server with CONDSTORE (RFC 7162), a folder has a change counter. A listed
page is stamped with `<uidValidity>:<counter>` as its rows' `modseq`
(`changeToken` in `src/backends/imap.ts`), and the sync pass saves it the way
it saves the Forward Email API's `since_modseq`.

- The next pass sends the token back. `imap_changes` opens the folder, and if
  the counter has not moved that one command is the whole pass.
- Otherwise it asks for the UIDs changed since (`UID FETCH 1:* (UID)
(CHANGEDSINCE n)`) and reads only those rows, wherever they are in the
  folder. Before, each pass read the newest page again and never saw a flag
  that changed further down.
- A pass saves the first token it sees, not the last, so a change made while
  it was paging is asked for again (`advanceModseq` in
  `src/workers/sync-pure.ts`).
- The token is ignored when the folder's UIDVALIDITY has changed, and on a
  server without CONDSTORE no token is made. Both fall back to listing the
  folder as before.
- The counter is kept as text. Gmail's are larger than a JavaScript number
  holds exactly.

Removed messages are not reported this way (that needs QRESYNC). They are
found as before, when the folder's pages are compared with the cache.

## 3. Mapping IMAP onto the current data model

### Message ids

`id = imap-<uidvalidity>-<uid>-<folder, base64url>`, scoped by account as
every row already is. The folder is encoded so the id is safe in a URL and as
an element id (`src/backends/imap-mapping.ts`).

- The id changes when a message moves. `moveMessage()` returns an old-to-new
  map. The IMAP library does not expose the server's COPYUID answer, so the
  engine reads the message's Message-ID before the move and searches for it
  in the destination afterwards. A message with no Message-ID gets no map:
  the next sync of the destination finds it and the old row is pruned.
- The map is applied in one place (`applyIdRemap` in `mailboxStore.ts`) to
  the cached row, its cached body, its search entry, the list on screen and
  the open message. The offline queue follows it for changes queued behind
  the move (`mutation-queue.js`).
- A UIDVALIDITY change drops that folder's cache and re-syncs it.

### List rows

The list needs `from`, `subject`, `date`, `flags`, `snippet`,
`has_attachment` and the threading headers (`src/types/message.ts`). One
`UID FETCH` returns almost all of it:

| Field                   | IMAP source                                                                   |
| ----------------------- | ----------------------------------------------------------------------------- |
| from, to, cc, subject   | `ENVELOPE`                                                                    |
| date                    | `INTERNALDATE` (arrival), with the `ENVELOPE` date kept for display           |
| flags, labels           | `FLAGS` (keywords are labels)                                                 |
| message_id, in_reply_to | `ENVELOPE`                                                                    |
| references              | `BODY.PEEK[HEADER.FIELDS (References)]`                                       |
| has_attachment          | `BODYSTRUCTURE`                                                               |
| size                    | `RFC822.SIZE`                                                                 |
| snippet                 | A second, partial fetch of the first text part (first 2 KB), batched per page |

Snippets fill in after the rows appear. Rows render with an empty snippet
first, as they already do while a body is loading. Threading stays on the
client (`src/utils/threading.ts`); there is no server `thread_id`, so IMAP
accounts always take the header-based path.

### Paging and sort order

IMAP has no pages and, without the SORT extension, no sort order other than
UID. So:

- `listMessages` takes an opaque cursor. For IMAP it is "UIDs below N".
- Default order is newest-first by UID, which is arrival order. That matches
  the default view.
- Other sorts (`src/utils/message-sort.ts`, `viewStore`) apply to the rows
  already cached. When the server has SORT, `serverSort` is `'any'` and the
  server does it. Otherwise the sort menu says it covers loaded messages only.

### Reading a message

Fetching the whole message every time is not acceptable: opening a mail with
a 25 MB attachment would download all of it, and body prefetch and search
indexing would multiply that.

- **Small messages** (`RFC822.SIZE` under 1 MB, which is most mail): fetch
  the whole message and parse it with the existing `parseRaw` path. One round
  trip, no new code path.
- **Large messages:** fetch the headers and the text and HTML parts named by
  `BODYSTRUCTURE`. Attachments and large inline images are listed from
  `BODYSTRUCTURE` and fetched one at a time with `getAttachment`.
- **Decoding a single part:** Rust returns the part's MIME headers followed
  by its body (`BODY[n.MIME]` + `BODY[n]`). That is a valid small message, so
  the same JS parser decodes the transfer encoding and charset. No second
  decoder.
- **PGP-encrypted messages** and **Open Original / EML download** use
  `getRaw`.
- Body prefetch (`docs/cache-indexing-architecture.md`) skips messages over
  the threshold for IMAP accounts.

### Changes, live updates and badges

| Today (REST API)          | IMAP account                                                                                                                                         |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| WebSocket events          | IDLE on INBOX, NOTIFY where supported, otherwise periodic STATUS on other folders                                                                    |
| `since_modseq` list delta | `changesSince`: CONDSTORE/QRESYNC where supported, otherwise compare UID and flag ranges for the cached window. Feeds `src/utils/list-freshness.ts`. |
| Unread badge              | `STATUS (UNSEEN)` plus the local delta, as `src/stores/folder-unread.ts` does with `unseen_count` today                                              |

### Everything else

| Today (REST API)   | IMAP account                                                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Labels on messages | IMAP keywords. Labels are already stored as lowercase keywords (`canonicalizeLabels`). Needs `PERMANENTFLAGS \*`; without it, labels hide. |
| Special folders    | SPECIAL-USE attributes. `mailboxStore` already checks `specialUse` first.                                                                  |
| Search             | Local FlexSearch unchanged. Server search uses IMAP `SEARCH`.                                                                              |
| Sent copy          | After an SMTP send, APPEND to Sent, unless `serverSavesSent` (Gmail does this itself). Per-account toggle with a provider default.         |
| Drafts             | APPEND to Drafts with `\Draft`, then delete the previous copy                                                                              |
| Delete             | Move to Trash. In Trash, `\Deleted` + `UID EXPUNGE`.                                                                                       |
| Quota              | QUOTA extension where supported, otherwise the storage meter hides                                                                         |

### Settings and labels

Settings, label names and label colors are saved on the Forward Email server
through `/v1/account` today (`src/stores/settingsStore.ts`, `fetchSettings`
and `updateSettings`, and the label create, update and delete actions). An
IMAP account has no such endpoint.

For accounts with `settingsSync: false`:

- settings and the label list are stored on the device only, per account, in
  the same local cache the store already reads at boot
- the save path skips the server call instead of failing
- the Settings page says they are kept on this device
- QR device pairing carries these accounts like any other (see
  [QR device pairing](#qr-device-pairing) below)

Labels then work as: keyword on the message (server), name and color (device).
A keyword seen on a message with no local label shows with its raw name, which
is what the "discovered" label flag in `src/types/account.ts` already models.

### Offline change queue

Queued changes are stored today with an `apiBase` and an `authHeader`, and
replayed as REST calls by `sync-core.js` and by the service worker
(`src/utils/mutation-queue.js`, line 146).

- The queued record stores the account and the operation. Replay in the app
  calls the account's backend.
- For Forward Email accounts the service worker keeps replaying in the
  background (`offlineReplay: 'service-worker'`). It still needs the URL and
  header, so the queue copies whatever the backend's `backgroundReplay()`
  returns onto the record. Only `ForwardEmailBackend` returns anything; a
  record for an IMAP or demo account carries neither.
- For IMAP accounts replay runs only while the app is open
  (`offlineReplay: 'foreground'`). `sw-sync.js` skips records it cannot run.
- Queued changes are replayed in order per account. When a `move` returns an
  id map, later queued changes for the old id are rewritten before they run.

### What IMAP accounts lose

| Feature                      | Why                                   | Later path                             |
| ---------------------------- | ------------------------------------- | -------------------------------------- |
| Calendar, Contacts           | Forward Email API only                | CalDAV / CardDAV                       |
| Filters                      | Sieve over the Forward Email API      | ManageSieve (RFC 5804)                 |
| Scheduled send               | The server holds the future `date`    | Local outbox timer while the app runs  |
| Push notifications           | Server push is Forward Email specific | None planned. IDLE while the app runs. |
| Settings on every device     | `/v1/account` only                    | QR pairing                             |
| Catch-all and alias features | Forward Email specific                | None                                   |

Each of these is a `capabilities` flag, so the tabs and settings hide rather
than fail.

## Security

The new commands let the webview open TLS connections to any host and send
mail. That is new attack surface, and it matters most where email content can
reach the Tauri call bridge.

### The email frame

The email frame is opaque-origin where the engine supports it. Where it does
not (mobile, and desktop on macOS 15 or Ubuntu 22.04 WebKit), it falls back
to `allow-scripts allow-same-origin` (`EmailIframe.svelte`, line 528, decided
by `src/utils/frame-isolation-probe.ts`). In that mode the sanitizer is the
only thing between a hostile email and `invoke`.

**Rule: custom IMAP/SMTP is offered only where the frame is opaque.** The
sign-in link and the Outgoing server setting check
`knownOpaqueFrameSupport()`. On engines that fail the probe they are hidden
with a one-line explanation. A phone's frame is isolated from the moment an
account gives the engine a password (see "Phones").

### Phones

The Android and iOS apps carry the same engine and the same commands
(`src-tauri/src/lib.rs` registers them on every platform). What differs:

- **The email frame.** A phone keeps the app's origin for the email frame
  while only Forward Email accounts are signed in, because the app reads
  swipes from it there. Once an account has given the engine a password,
  every email frame is opaque (`emailFrameMustBeOpaque`), as on desktop, and
  swipes across an email come from the frame's own script. Another provider
  is only offered where the probe finds the webview can run an opaque frame.
- **Certificates on Android.** The system's certificate check lives in Java
  and needs a class in the app's Android project. The engine uses Mozilla's
  list of authorities, built in (`webpki-roots`), which needs nothing from
  the project. An authority the user added to the phone is not in it; such
  a server is trusted by its fingerprint, like a self-signed one. iOS uses
  the system's check, as macOS does.
- **Name lookups.** Where the system gives no resolver settings to read
  (Android), the mail exchanger and service records cannot be looked up.
  The route then reads "unknown" and the form lets the user choose; the
  provider's settings file and Thunderbird's directory are still asked.
- **The inbox watch (IDLE) while the app is open.** The engine keeps a
  connection parked on the inbox, as on desktop, and new mail shows at
  once. iOS and Android suspend an app in the background within seconds and
  close its connections, so that connection only lives while the app is
  open. When the app comes back to the front after ten seconds or more
  away, the engine starts its connections afresh at once and reads the
  inbox (`src/backends/engine-wake.ts`).
- **New mail in the background.** A Forward Email account is told by the
  server (APNs, FCM, UnifiedPush). Another provider has no server of ours to
  tell it, and none is put in between: the phone itself looks. Off by
  default; chosen under Settings, General, "New mail in the background"
  (`src/backends/mail-background.ts`):

  | Choice                 | Where   | How                                                                                                        | New mail shows                                   |
  | ---------------------- | ------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
  | Check on a timer       | Android | A WorkManager job, while the phone is online                                                               | Within the time chosen; later while dozing       |
  | Check on a timer       | iOS     | Background app refresh (`BGAppRefreshTask`)                                                                | When iOS runs it, no sooner than the time chosen |
  | Keep a connection open | Android | A foreground service keeps the engine parked on each inbox with IMAP IDLE, behind a permanent notification | Within seconds                                   |

  Everything about it is the user's to set, on both systems: a switch for
  the whole of it, the way of looking (Android), the time between looks on
  the timer (15 minutes to 4 hours), and what a low battery changes.

  - **A low battery is gone easier on, by default.** A phone that is not
    charging and is under 20 percent, or in Battery Saver or Low Power Mode
    at any level, closes the open connection and looks a quarter as often.
    The user can move the threshold (10 to 50 percent), have it not look at
    all until the battery is better, or leave the battery out of it. The
    rule is one function in the engine (`plan` in `background.rs`) that
    Android and iOS both ask, so the two cannot drift apart.
  - **Android follows the battery as it changes.** The service hears every
    change to the level, to charging and to Battery Saver. When the battery
    turns low it stays, with its connections closed and its notification
    saying so, and connects again by itself once the battery is better: a
    service that had ended could not be started again from the background.
    The job looks meanwhile, and moves itself to the time between looks the
    battery calls for.
  - **iOS is asked again at every turn.** Each refresh, and each time the
    app leaves the screen, the next one is asked for as far off as the
    battery calls for; a refresh that finds the battery low and the user's
    choice to be "do not check" ends without looking.

  The looking is the engine's (`src-tauri/src/mail/background.rs`), with no
  window: it signs in, opens the inbox read-only, and reads the sender and
  subject of unread mail that arrived since its last look. The first look
  only notes how far the inbox goes. The platform code around it is
  `src-tauri/plugins/tauri-plugin-mail-background`.

  - **What is kept on the phone.** A run the system starts has no page to
    ask, so the accounts' sign-in details are kept outside the page: in a
    file encrypted with an Android Keystore key, or in the iOS Keychain
    (readable after the first unlock, this device only). That is outside
    App Lock, and the settings card says so. Turning the choice off removes
    them; signing an account out, changing its password or muting its
    alerts hands the phone the list as it is then.
  - **What a notification shows** follows Settings, Privacy & Security: the
    level for a locked app when App Lock is on. Quiet hours and muted
    accounts apply. Tapping it opens the app.
  - **One alert a message.** While the app is on screen the page announces
    new mail and the phone's look only notes how far it read; off screen it
    is the other way round.
  - **A refused password is left alone for a day**, or until the app hands
    over another: every failed sign-in counts against the account on the
    server.
  - **Signing out of the last such account turns it off** and removes what
    the phone kept. An account that signs in through its provider's page is
    never handed over: it has no password, and the phone apps have no such
    sign-in.
  - **iOS cannot do better than this.** No app may keep a connection open
    in the background. The refresh does not run with Background App Refresh
    off, in Low Power Mode, or after the user swipes the app away, and the
    card says when the first of these is the case.
  - **Android limits.** A phone that is dozing closes even the service's
    connection unless the user lets the app run without battery limits (the
    card offers the system's settings page); the mail then shows when the
    phone next wakes. If the system ends the service and will not let it
    start from the background, the periodic job looks instead. After a
    restart of the phone the chosen way starts again by itself.

- **Sign-in through a provider's page** needs the app to keep listening
  while the browser is in front, which a phone does not allow, and client
  ids the mobile builds are not given. Phones sign in with a password or an
  app password.
- **The browser extension's host** (`mail/host.rs`) is a desktop program
  and is not built for phones.

The engine is compiled for Android in development (`cargo check --target
aarch64-linux-android`). It has not yet been run on a phone; the first
release with it should be tried on a device of each kind before it ships.

### Command surface

- **No build switch.** Every desktop build has the engine. Earlier, a
  release build refused every mail command unless it was compiled with
  `FE_CUSTOM_MAIL=1`; that switch is gone. The app still asks once through
  `mail_enabled` (`mailEngineEnabled` in `src/backends/engine-bridge.ts`),
  which answers yes only to the main window, and offers neither the sign-in
  link nor the Outgoing server card when the answer is no or the command
  does not exist (a browser without the extension).
- **Not enforced in Rust: the frame rule.** Whether the email frame is
  isolated is found out by the page (`frame-isolation-probe.ts`). On an
  engine where it is not isolated, script that escaped an email can do
  whatever the page can, including claiming the frame is isolated, so Rust
  cannot take the page's word for it. A check Rust can make by itself (a
  minimum WebKit version per platform) needs version numbers we do not have
  yet. Until then the build switch is what keeps the commands away from
  users who never asked for them.
- The mail commands are in their own capability file, granted to the `main`
  window only, not `compose-*`.
- Only `mail_test` and `mail_open` accept a host. All
  others take a handle. A handle cannot be pointed at a different server.
- `mail_test` and `mail_open` are rate limited in Rust and refuse loopback,
  link-local and private address ranges unless the user ticks "this is a
  server on my network" in the form. Every address a host name resolves to
  is checked, and the connection is made to one of those exact addresses,
  tried in order until one answers.
- A page that reloads opens its accounts again. `mail_open`, `smtp_open` and
  `dav_open` return the handle already open for exactly the same settings,
  without signing in or counting against the limit; only the right password
  gets that. New credentials for the same server and username (a new
  password, a fresh access token) replace the old entry, and its connections
  are closed. Before this, every reload left an IMAP session and an IDLE
  connection behind, and after 16 reloads the app refused to connect.
- `mail_autoconfig` takes an address, not a host. It only fetches the URL
  shapes listed under
  sign-in, over HTTPS, with a size cap, a short timeout and no redirects to
  another host.
- No command returns a password. Rust log lines and typed errors go through
  the existing redaction (`src-tauri/src/redaction.rs`).
- TLS certificate errors are always fatal. There is no "accept anyway".
- STARTTLS is required to succeed before any credential is sent. A server
  that drops the capability is an error, not a downgrade.

### Credentials

IMAP and SMTP passwords use the storage the app already has, not a new one.

- They are fields on the account record, so they are covered by whatever
  covers `aliasAuth` today: the App Lock vault when App Lock is on
  (`src/utils/crypto-store.js`), otherwise the device seal on desktop
  (`src/utils/device-seal.ts`, key in the OS credential store).
- The webview passes them to Rust in `mail_open` at boot or unlock. Rust
  keeps them in memory for the life of the pool and drops them on
  `mail_close`, sign-out and App Lock.

This was chosen over one keychain item per password because that would have
put these passwords outside App Lock, broken QR device pairing (which reads
credentials from the account record, `src/utils/device-sync/bundle.ts`),
left Linux sessions without a Secret Service with no storage at all, and
added a macOS keychain prompt per account on every local rebuild.

The limits are the ones Forward Email credentials already have, documented in
`docs/SECURITY.md`: the device seal protects a copied profile directory, not
against code running as the same user.

### QR device pairing

"Sync to another device" (Settings > General, under the accounts; linked from
Privacy & Security and About & Help, and at `/mailbox/settings#device-sync`)
shows a QR code on a computer. The phone apps scan it from the sign-in screen
("Scan a setup code") or from Settings > General ("Add from another device").
The code is the whole transfer: nothing is uploaded, relayed or looked up.

- **What goes in.** Every signed-in account is listed with a checkbox, all
  ticked to start with. For each one chosen the code carries its sign-in, its
  PGP keys and passphrases, and its portable settings; the three "Include"
  boxes drop any of those for all accounts.
- **Forward Email accounts** carry their alias password or API key.
- **Accounts on another provider** carry the `imap`, `smtp`, `caldav` and
  `carddav` fields of the account record, passwords included
  (`readAccount` in `src/utils/device-sync/bundle.ts`). The receiving device
  saves them as the same kind of record through `Accounts.add`, so the
  password stays on the server settings it belongs to and the record has no
  alias password: nothing ever offers it to Forward Email's API.
- **Accounts signed in through OAuth** (Gmail, Microsoft 365) never have their
  sign-in put in a code. The refresh token is issued to one device, some
  providers replace it each time it is used (the two devices would sign each
  other out), and a build without that provider's client id could not use
  it. The sender's list says "sign-in not included"; the account's keys and
  settings still go across once it is signed in on the phone.
- **Sealing** is unchanged: AES-256-GCM under a random key, and by default
  that key is wrapped with an Argon2id hash of a pairing code typed by hand,
  so a photo of the QR opens nothing.
- **Format.** Bundle version 2 holds a list, `accounts`, of per-account
  entries. Version 1 (one account at the top level) is still read, and still
  written for a single Forward Email account so a phone that has not updated
  reads it. A newer version than the reader knows is refused by name.
- **Size.** A code that needs more than one symbol animates
  (580 bytes a frame, at most `MAX_FRAMES` = 256, about 148 KB sealed). Ten
  accounts each with an RSA-4096 key are about 90 frames, some 35 seconds a
  pass. Past the limit no
  code is shown and the card says to choose fewer accounts or leave out keys.
- **Import.** The phone lists every account in the code with what will happen
  to it before anything is written. An account already signed in keeps its
  sign-in and only has keys and settings merged. An account that cannot be
  used (another provider on a device without the mail engine, incomplete
  server settings, no sign-in in the code) is left out with the reason. Each
  account is saved on its own, the result is shown account by account, and
  the first one added becomes the active account.

The password of an imported account is not checked against its server at
import: the phone may be offline, and a wrong one is reported the first time
the account connects, as for any saved account.

### OAuth

Only where a provider takes no password does the app use its sign-in page:
Outlook.com and Microsoft 365 mail, and Google's calendar (and, with it, its
contacts). Gmail mail signs in with an app password over IMAP and SMTP like
any other provider, and the app never asks Google for `https://mail.google.com/`.
The user signs in on the provider's own page, in their own browser, and the
app is handed tokens.

- **Flow.** Authorization code with PKCE for an app that cannot keep a secret
  (RFC 8252). The engine listens on a port on `127.0.0.1` that the system
  picks, opens the sign-in page, and accepts only the answer that carries the
  state value it made (`src-tauri/src/mail/oauth.rs`).
- **Fixed providers.** The webview names a provider (`google`, `microsoft`)
  and nothing else. The pages, the token server and the scopes are in Rust,
  so these commands cannot be pointed at another server. The token exchange
  uses the engine's own TLS connection code.
- **Client ids.** Read at build time from `FE_GOOGLE_OAUTH_CLIENT_ID`,
  `FE_GOOGLE_OAUTH_CLIENT_SECRET` and `FE_MICROSOFT_OAUTH_CLIENT_ID`. A
  provider without an id is not offered, so a build without them shows no
  sign-in buttons. The ids have to be registered by Forward Email. The Google
  client asks only for `openid`, `email`, calendar and CardDAV (sensitive
  scopes: Google's verification, no yearly security assessment). Mail scopes
  are added only for Microsoft (`added_scope` in `oauth.rs`).
- **Tokens.** The refresh token is saved on the account record, where a
  password would be (`oauth: { provider, refreshToken }`). The access token
  is kept in memory only, renewed shortly before it runs out, and dropped
  when the app locks. A provider that replaces the refresh token on each use
  has the new one saved before the access token is used.
- **Signing in to mail.** `auth: 'xoauth2'` on the server settings: IMAP
  `AUTHENTICATE XOAUTH2` with the token on the command line, SMTP
  `AUTH XOAUTH2`. When a server refuses an expired token the bridge gets a
  new one and signs in again once.
- **Tests.** The whole flow runs against ImapKit's test sign-in page in
  `pnpm test:mail-engine`: approve, decline, time out, renew, a revoked
  refresh token, and IMAP and SMTP sign-in with the token. It has not been
  run against Google or Microsoft.

#### Open: where the Google secret lives

Not decided. To look at again before OAuth ships.

- **Today.** `FE_GOOGLE_OAUTH_CLIENT_SECRET` is compiled into the app, so
  anyone can read it out of the binary. Google says as much about "Desktop
  app" clients and still requires the value on the token request. What
  protects the sign-in is PKCE and the loopback redirect. Microsoft's public
  client has no secret at all.
- **What a copied secret allows.** Another app can show Forward Email's name
  on Google's consent page. It cannot get tokens for a user who has not
  approved it on that page.
- **Alternative: exchange through the Forward Email API.** The backend already
  has Google OAuth. The app would send the code and the PKCE verifier to the
  API, which holds the secret and returns the tokens. This keeps the secret
  off the device, and it means refresh tokens for the user's Gmail pass
  through Forward Email's servers on every sign-in and renewal. That breaks
  the rule under Credentials that nothing for a custom server is sent to the
  API, and the app stops working for these accounts when the API is down.
- **To find out.** Which scopes the backend's Google client is approved for
  (sign-in only, or `https://mail.google.com/`), whether it is a "Web" client
  (it cannot use a loopback redirect), and whether Google's restricted-scope
  review is easier to pass with one client type than the other.

### Proton Mail (through Proton Mail Bridge)

Proton Mail has no IMAP or SMTP server on the internet: its mail is
end-to-end encrypted, and Proton's Bridge app, on the user's computer,
decrypts it and serves it on `127.0.0.1` (IMAP 1143, SMTP 1025, STARTTLS,
a certificate of its own, and a password of its own that Bridge shows).

- **Sign-in.** A Proton address (`providers.ts`) is given Bridge's settings
  without any lookup (`findMailSettings` in `autoconfig.ts`), and the form
  says to use the password Bridge shows. The user can change the ports if
  Bridge was set to others.
- **Allowed by the user.** The engine refuses servers on the computer until
  the user allows that host and port in a native dialog (`local_hosts.rs`),
  and Bridge's certificate is accepted only after the user compares its
  fingerprint, as for any self-signed certificate.
- **Where.** The desktop app, where Bridge runs. A phone has no Bridge, and
  a browser cannot reach a mail server.
- **Calendar and contacts.** Bridge serves mail only, so they stay hidden.

## 4. Sign-in flow

Where the engine is there and the Security rule allows a custom server (the
desktop and phone apps, a browser with the extension and the desktop app,
the terminal client with its engine program), sign-in in
`src/svelte/Login.svelte` has two steps: the address, then the password.
Elsewhere (a browser without the extension, a webview that cannot isolate
the email frame, an older app) it stays the one-step Forward Email form, and
for an address at another provider it says what is missing instead of
asking for a password.

```mermaid
sequenceDiagram
    participant U as User
    participant L as Login.svelte
    participant R as Rust engine
    participant A as Forward Email API
    U->>L: email, Continue
    L->>R: mail_route(email)
    R-->>L: forwardemail, other or unknown
    alt forwardemail
        U->>L: password
        L->>A: sign in (alias password)
    else other
        L->>R: mail_autoconfig(email)
        R-->>L: suggested IMAP + SMTP settings
        L->>U: server fields, filled where found
        U->>L: password, Sign In
        L->>R: mail_test(imap)
        L->>L: signInWithImap() saves account { kind: 'imap' }
    else unknown
        L->>U: no password asked: try again, or enter a server by hand
    end
```

### Choosing the route before the password

The route is decided from the domain alone, before the password field shows,
so a password only ever goes to where it belongs. Trying the Forward Email
API first and falling back would send a Gmail or iCloud password to Forward
Email.

The rule has no exception: a password is sent to Forward Email only for an
address whose route is "forwardemail". It is enforced in one place,
`assertOnForwardEmail` in `src/utils/alias-sign-in.ts`, which every Forward
Email sign-in passes (the form on every platform, and the account QR codes).
There is no way to pick Forward Email for an address that is elsewhere.

`findMailRoute` (`src/backends/autoconfig.ts`) asks, stopping at the first
that says Forward Email:

1. Nothing, for an address at a provider known by its domain (Gmail, Outlook,
   iCloud and the rest of `providers.ts`): it is "other".
2. The engine, where there is one. `mail_route` (`autoconfig::route`) asks
   only the computer's own name resolver for the domain's MX record. A
   `forwardemail.net` exchanger is Forward Email; any other is "other". It
   is counted with the lookups (ten a minute).
3. Forward Email's API, `GET /v1/mail-route?domain=<domain>`, with the domain
   and nothing else (no address, no credentials). It looks up the domain's MX
   and TXT records together, live, and says "forwardemail" when the most
   preferred exchanger is Forward Email's or the domain carries the
   verification record of a paid domain there (some put another provider's
   filter in front, so their exchanger is not Forward Email's). Where
   there is no engine (a browser without the extension, a terminal client
   that came without its engine program, an app on a system too old for it)
   it is the only one asked.

When nothing can say (offline, the API not reachable), the route is
"unknown": no password is asked for or sent. The form says to try again, and
offers the server fields to fill in by hand for another provider. No settings
file or directory is asked for a Forward Email domain, so it goes nowhere
else.

- **forwardemail:** the alias password sign-in through the API, as before. A
  **Use other server settings** link switches to a custom server for someone
  who wants IMAP to Forward Email anyway.
- **other:** the server fields open at once, filled with what the lookup
  found and empty where it found nothing; the user fills in the rest. Focus
  goes to the provider's own sign-in button where the lookup names one
  (Gmail, Microsoft), else to the first empty field.
- **Change** beside the address goes back to step one and clears the password
  and the server fields.

### Fields

- Email and password
- IMAP host, port, security (SSL/TLS or STARTTLS; plaintext is not offered)
- Username, defaulting to the email address
- No "on my own network" box. A server on this computer or the local network
  is refused with kind `local` (naming the host) until the user allows it in
  a native dialog. Sign-in and every Test ask, then try again; opening an
  account in the background never asks. Rust keeps the allowed hosts
  (`local_hosts.rs`, `local-mail-servers.json` in the app config folder) and
  ignores anything the page sends about it. Debug builds also read
  `FE_E2E_LOCAL_MAIL_HOSTS`, for the webview end-to-end tests.
- The outgoing server is set up after sign-in (see "After sign-in")

### Autoconfig order

The lookup runs once the route is "other" (or the user picks another
provider). Step one says beforehand what is asked and that Thunderbird's
directory is sent the domain only. The engine
(`src-tauri/src/mail/autoconfig.rs`) asks these in order and stops at the
first that answers:

1. The domain's own file, at `https://autoconfig.<domain>/mail/config-v1.1.xml`
   and at `https://<domain>/.well-known/autoconfig/mail/config-v1.1.xml`, the
   two places Thunderbird looks. The first is sent the address, as
   Thunderbird sends it; the domain's web site is not.
2. Thunderbird's directory, `https://autoconfig.thunderbird.net/v1.1/<domain>`
3. The domain's MX record, to recognise a provider that hosts mail for other
   people's domains. A Forward Email exchanger is answered from a built-in
   entry with no request. Otherwise the directory is asked about the
   exchanger's domain (its last two labels, then its last three).
4. SRV records (`_imaps`, `_imap`, `_submissions`, `_submission`)

SRV is last, not second as first planned, because DNS answers are not signed
and a forged one could name any server. The form says where a suggestion came
from, and for one from DNS asks the user to check the server names.

Steps 2 and 3 tell Mozilla the mail domain, never the address. Step one of
the form says so before Continue is pressed.

The requests of one step go out together: both places for the domain's file
(with the MX lookup, which asks only this computer's resolver), then the
directory for the domain and for the exchanger's domains, then the four SRV
names. One after another, ten requests of up to six seconds each could take
most of a minute on a slow connection. Within a step the preferred place is
used as soon as it answers, without waiting for the others. A later step
still waits for the one before it, so a domain that publishes its own file is
never reported to the directory.

The server fields take a name the way help pages write it. "imap.example.com:993",
"imaps://imap.example.com/" and "[2001:db8::7]" are reduced to the bare name
(`tidyServerInput` in `src/backends/imap-account.ts`), a port written after
the name moves to the port field, and a well-known port sets the security it
goes with (993 and 465 SSL/TLS; 143, 587, 25 and 2525 STARTTLS).

A suggested server without TLS or STARTTLS is dropped.

### After sign-in

Sign-in waits for the incoming server only: once it accepts the password the
account is saved and the inbox opens. `finishAccountSetup`
(`src/backends/account-setup.ts`) then runs without being waited for:

- Sending: an outgoing server that came with the looked-up settings is tried
  with the same password (ten seconds at most) and saved if it works.
- Calendar and Contacts: `dav_autoconfig`. For a domain on Forward Email, its
  CalDAV and CardDAV hosts are tried with the incoming username and password
  and saved without a second copy of the password. An address from SRV
  records (`_caldavs._tcp`, `_carddavs._tcp`, with the path from the text
  record beside them when there is one, RFC 6764) is only offered: DNS is unsigned, so no password goes to it until
  the user presses "Turn on".

`AccountSetupCard.svelte`, above the message list, shows each part as set up,
being checked, found ("Turn on"), not working or not set up ("Set up" opens
Settings at the server section). It shows while something is missing, or
after the run in this session, until closed; closing is remembered for the
account until it signs in again. An account that signs in through its
provider's page has no password, so nothing is tried for it.
When the incoming server is Gmail's or Microsoft's, the form points to the
provider's sign-in button, or to an app password when this build has none.

### Provider help

The form has no provider presets: servers come from the lookup or from the
user, so the app makes no claims about other companies' servers that would
need keeping current. The one exception is a sentence added after a refused
password for addresses known to need an app password, a bridge, IMAP
switched on, or the provider's own sign-in page (`src/backends/providers.ts`,
by address domain only, filling nothing in).

Two refusals on work accounts get their own message instead of "wrong
password", because trying again cannot fix them:

- `admin`: the sign-in page said the organisation must approve the app
  (Microsoft `AADSTS65001`, `AADSTS90094`, `AADSTS90095`; Google
  `admin_policy_enforced`), in `oauth.rs`.
- `smtp_off`: Microsoft 365 answered 535 5.7.139 with
  `SmtpClientAuthentication is disabled`, in `smtp.rs`. Reading mail still
  works.

An admin who has turned IMAP off for a mailbox gets a plain authentication
failure from Microsoft, which cannot be told apart from a wrong token.

### Code

`signInWithImap` sits next to `signInWithAliasPassword` in
`src/utils/alias-sign-in.ts`. It runs the test, adds the account through
`Accounts`, and sets it active. Everything after that (account switching,
scope generation bumps, cache preload) goes through the existing
account-scope seam.

## 5. Custom SMTP in Settings

A per-account **Outgoing server** section in Settings:

- Forward Email accounts: "Forward Email (default)" or "Custom SMTP" with
  host, port, security, username, password and a Test button.
- IMAP accounts: SMTP is required and was set at sign-in. This section edits it.

### Send path

The branch lives inside `src/utils/outbox-service.js`, so undo-send, retries,
the offline queue and the optimistic Sent insert behave the same for every
transport.

```mermaid
flowchart LR
    Compose --> Outbox["outbox-service<br/>(main window)"]
    Outbox -->|"Forward Email"| API["POST /v1/emails (JSON)"]
    Outbox -->|"custom SMTP"| Rust["smtp_send"]
    Outbox --> Build["mime-message.ts builds MIME<br/>from the same payload"]
    Rust --> PGP["PGP: already-built MIME<br/>sent as-is"]
    Rust --> Sent["APPEND to Sent<br/>unless serverSavesSent"]
```

Today the server builds the MIME message from JSON. For SMTP the webview
builds it from the same payload (`src/utils/mime-message.ts`, on the body
builder the PGP path already uses) and hands Rust the finished bytes, which
are also what is saved to Sent. When PGP has already produced the full
message (`src/utils/pgp-mime.ts`), it is sent unchanged. Rust speaks the
protocol only. It does not use `lettre`: a small client on the engine's own
connection code keeps the checked address pinned and the TLS rules in one
place.

Send-as identities (`src/utils/send-as.ts`) pick the transport of the account
the message is sent as, not of the active account.

Pictures: the editor inserts a picture as a `data:` address, which Gmail and
Outlook do not draw. `buildMimeMessage` moves each one into a part of its own
and points the HTML at it by Content-ID. Those parts, and forwarded parts the
HTML shows by `cid:`, go in a `multipart/related` part with the body. Files
stay in `multipart/mixed`. A draft keeps its pictures in the HTML so it opens
in the editor as it was saved.

After the Sent copy is saved, the outbox's `outbox-sent` event names the
account. No server event reports the copy for an IMAP account (only the inbox
is watched), so the main window reads Sent again when that account is the one
on screen (`sentNeedsReadingAgain`).

### Drafts from a compose window

A desktop compose window may not use the mail engine. For an account on a
custom IMAP server it writes the draft to the database both windows share and
sends `compose:save-draft` with the draft's id. The main window reads the
draft from the database, saves it, stores the server id on the row and
answers with `compose:draft-saved`. Removing a draft goes the same way
(`compose:remove-draft`). Neither event carries message content, and the main
window only ever removes a message that is in the Drafts folder. The list of
accounts this applies to is handed over in `compose:init` (`engineAccounts`),
since a compose window cannot always read the account list.

### Open question for Forward Email accounts

When a Forward Email account sends through a third-party SMTP server, nothing
saves a copy to Sent on the Forward Email side. The client would save it
through the API (`MessageCreate`) the same way the IMAP path appends it.
Confirm with the backend that this is right and that it does not conflict
with server-side Sent handling.

## 6. Calendar and Contacts over CalDAV and CardDAV

Status on 2026-11-29: Calendar over CalDAV and Contacts over CardDAV are
built end to end on desktop: engine, webview backends, the Calendar and
Contacts screens, invitations, compose address suggestions and a Settings
card. They have unit tests, and CalDAV has live tests; neither has been tried
by hand in the app, and CardDAV has no live test yet. This is phase 5, moved
ahead of mobile so that a desktop user with no Forward Email account gets
Calendar and Contacts as well as mail.

### Built in the webview

- `src/backends/calendar.ts`: `CalendarBackend` with `forwardEmailCalendar`
  (the API calls the screen always made, pagination included) and
  `DavCalendar`. `calendarBackendFor(account)` picks one, or null for an
  account on a custom server with no calendar server. `Calendar.svelte` and
  `CalendarInviteCard.svelte` call only this.
- `DavCalendar` keeps what it read (etag and parsed record per href, and the
  sync token per calendar) for the life of the page, so opening Calendar
  again fetches only what changed. Moving an event to another calendar writes
  it there first, then deletes the old copy.
- `eventRecordFromIcal` turns the stored iCalendar text into the fields the
  API returns (`summary`, `start_date`, `end_date`, `status`,
  `component_type`, ...). A time with a TZID is converted with
  `zonedWallClockToUTC`, not ical.js, which treats an unregistered zone as
  floating.
- The calendar server and the contacts server are set apart. Providers often
  put them on different hosts (Forward Email has `caldav.forwardemail.net`
  and `carddav.forwardemail.net`, Fastmail and some self-hosted setups split
  the same way), sometimes with a different app password for each.
- `src/backends/dav-account.ts`: the `caldav` and `carddav` fields on the
  account record, each optional (url, username, and a password
  only when it differs from the incoming mail one; without it the incoming
  mail password is used, so changing that does not leave these behind). A
  record written before the split (`dav`, one server with what it had) is
  read as the same server for each kind it had, and moved to the two fields
  the first time either is saved or removed.
- `src/backends/dav-engine.ts`: one handle per account and kind, opened with
  `dav_open(dav, kind)`, which looks for that home only. Changing one server
  closes only its handle.
- Capabilities: `calendar` is true for an IMAP account with a calendar server
  saved, `contacts` with a contacts server saved. Without them the Calendar
  and Contacts buttons, tabs and screens stay hidden, and an old link or
  shortcut gets a toast pointing to Settings. `capabilitiesVersion` is bumped
  on save so the tab appears without a restart.
- Settings, Servers section: rows for the calendar and the contacts server
  in `ServersCard.svelte`, each opening `DavServerCard.svelte` in place
  (address, username, password defaulting to the incoming one, checked
  before it is saved). "Look up" fills the address
  from `dav_autoconfig`. `dav_test` still looks for both homes, so when the
  server entered for one has the other too and none is set for it, the card
  offers to use it for both.
- App Lock and sign-out close the DAV handles with the IMAP and SMTP ones.
- `src/backends/contacts.ts`: `ContactsBackend` with `forwardEmailContacts`
  (the same calls, 500 a page, and an explicit auth header for the compose
  address cache) and `DavContacts`, which uses the first address book in the
  home. `Contacts.svelte` and `contact-cache.js` call only this. A card
  without a UID gets one before it is stored (RFC 6352 section 5.1 requires
  it), and an edited card keeps the UID it had. Records carry `full_name`,
  `emails`, `phone_numbers` and the vCard in `content`, read with ical.js.
- Not built: offering the servers during IMAP sign-in, the SRV TXT `path`
  record (discovery uses the host's well-known path instead), OAuth
  (Google) for CalDAV and CardDAV, and choosing among several address books.

### What the screens already expect

`Calendar.svelte` and `Contacts.svelte` read Forward Email API objects that
already carry the standard data: an event has `uid`, `calendar_id` and the
whole iCalendar text in `ical`, a contact has `uid` and the vCard text in
`content`. The screens parse those texts themselves (`ical-datetime.ts`,
`vcard-generate.ts`). A CalDAV or CardDAV server stores exactly those texts.
So the DAV side produces the same objects and the screens change very little.

### The seam

Two small interfaces next to `MailBackend`, in `src/backends/`:

- `CalendarBackend`: `listCalendars`, `createCalendar`, `updateCalendar`,
  `deleteCalendar`, `listEvents(calendarId, range?)`, `createEvent`,
  `updateEvent`, `deleteEvent`.
- `ContactsBackend`: `listContacts`, `createContact`, `updateContact`,
  `deleteContact`. One address book is shown, as today; a server with several
  shows the default one (the first in the home set, or one named by the user).

These are the thirteen `Calendar*` and `Contacts*` actions in `remote.js`.
`ForwardEmailCalendar` and `ForwardEmailContacts` wrap those calls unchanged.
`DavCalendar` and `DavContacts` talk to the engine. The capability flags
`calendar` and `contacts` become true for an IMAP account that has a DAV
server saved, so the tabs come back only then.

Ids: an object's id is its href on the server (base64url), the same trick as
IMAP message ids. `calendar_id` is the collection href. Each object also keeps
its `etag`.

### Rust engine: `src-tauri/src/mail/dav.rs`

Requests and replies come from [libdav](https://git.sr.ht/~whynothugo/libdav)
(ISC, pinned to 0.11.2), by the author of vdirsyncer and pimsync. It is used
only through its I/O-free request layer (`DavRequest`): each request type
builds an `http::Request` and parses the reply, and the engine does the
sending. Replies are parsed with `roxmltree`, which refuses DTDs. The webview
never builds or reads DAV XML and never sees a server URL it could change.

The sending is `hyper` over the engine's own connection code (`net.rs`), so
DAV gets the IMAP rules unchanged: TLS always, the operating system's
certificate store, no "accept anyway", and no address on this machine or the
local network unless the user allowed that host (`local_hosts.rs`), which is
checked again for each redirect target. Replies are capped at 32 MB and
each request at 60 seconds. `hyper`, `hyper-util`, `http` and
`http-body-util` were already compiled in for the updater.

Calendars are created with MKCALENDAR (RFC 4791), sent through libdav's
request trait. libdav itself uses Extended MKCOL (RFC 5689), which
caldav-adapter (the CalDAV code Forward Email runs) does not accept; MKCOL is
tried only when a server answers MKCALENDAR with 405 or 501.

Commands, all main window only and all behind the build switch:

| Command                                                  | Does                                                                                                                     |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `dav_autoconfig(email)`                                  | Suggests the calendar and contacts server addresses from DNS only (below). Rate limited like mail autoconfig             |
| `dav_test(dav)`                                          | Signs in and finds the principal and the calendar and address book homes. Says which it found. Rate limited like sign-in |
| `dav_open(dav, kind)`                                    | Same for one kind only (finding none is an error), keeps the result, returns a handle                                    |
| `dav_close(handle)`                                      | Drops the handle and its password                                                                                        |
| `dav_collections(handle, kind)`                          | The calendars or address books: href, name, colour, description, order, sync token, whether it supports sync             |
| `dav_changes(handle, kind, href, token?)`                | `sync-collection` (RFC 6578). No token, a refused token or no sync support gives a full etag listing with `full: true`   |
| `dav_get(handle, kind, collection, hrefs)`               | `calendar-multiget` / `addressbook-multiget`, up to 50 hrefs a call                                                      |
| `dav_put(handle, kind, href, data, etag?)`               | PUT with `If-Match` (replace) or `If-None-Match: *` (create). Returns the new etag when the server gives one             |
| `dav_delete(handle, kind, href, etag)`                   | DELETE with `If-Match`. Already gone counts as done                                                                      |
| `dav_create_calendar(handle, href, name, color?)`        | MKCALENDAR, with Extended MKCOL as the fallback                                                                          |
| `dav_set_property(handle, kind, href, property, value?)` | PROPPATCH of the name, or a calendar's colour                                                                            |

`kind` is `calendar` or `contacts`. Errors have the same shape as the mail
commands: `auth` (401), `conflict` (412), `missing` (404/410),
`unsupported`, `quota` (507), `forbidden`, `input`.

**Where a handle can reach.** Discovery starts at the address the user gave;
for a bare host it also tries `/.well-known/caldav` (calendar) and
`/.well-known/carddav` (contacts). A 404 at every address reads as "no
calendar server (or contacts server) was found there". Redirects are followed to https only, at most five.
The calendar and address book homes keep the host they were found on (iCloud
answers on `caldav.icloud.com` and moves each user to a `pNN-caldav.icloud.com`
host). After that, every href from the webview has to be inside one of those
homes: no `..` or `.` segments, no query, no line breaks. An href in a server
reply that points outside the home is dropped.

**Finding the addresses** (`autoconfig.rs`, `find_dav`), only when the user
presses "Look up", and only DNS is asked; nothing is fetched and no directory
is told anything:

1. the domain's MX record: a domain on Forward Email gets
   `https://caldav.forwardemail.net` and `https://carddav.forwardemail.net`
2. `_caldavs._tcp.<domain>` and `_carddavs._tcp.<domain>` (RFC 6764 section
   3), each on its own, so they can name different hosts. Plain `_caldav` and
   `_carddav` records are not used: the engine speaks only HTTPS to these
   servers. DNS is unsigned, so the card says to check an address found this
   way.

Nothing is assumed from the IMAP host name.

### Sync

- First open of a collection: list it, multiget everything in the requested
  range, keep the sync token.
- After that: `sync-collection` with the token gives changed and removed
  hrefs; only the changed ones are fetched. A server that answers 403/409 for
  an old token gets a full listing again.
- No sync support: compare the collection's ctag, and if it moved, compare
  etags.
- When: on opening the tab, every few minutes while it is open, and after
  each change the user makes. DAV has no push. The existing calendar cache
  and its optimistic changes (`calendar-pending.ts`) stay as they are.

### Writes and conflicts

Every change carries the etag it was based on. A `412 Precondition Failed`
means someone else changed it first: fetch the server copy, show it, and say
the change was not saved. The app never overwrites without `If-Match`.

### Invitations

`CalendarInviteCard` gets `calendar={true}` for an account with a DAV
calendar: "Add to calendar" is a `dav_put` of the invitation's event into the
default calendar. Replies (Accept, Decline) stay an iTIP REPLY by email
through the account's own outgoing server, as today, because server-side
scheduling (RFC 6638) is not something every server does.

### Accounts and credentials

- The account record gets `caldav` and `carddav` next to `imap` and `smtp`
  (see above). A password, when one is kept, is a field on the record like
  the others (App Lock vault or device seal). By default it is the IMAP
  password; a separate one can be entered for providers that want an app
  password per service.
- After sign-in, `finishAccountSetup` runs `dav_autoconfig` and turns on
  Forward Email's hosts or offers an address found in DNS (see "After
  sign-in" above). Both can also be set up from the Servers section of
  Settings.
- A home with no address book (a new Radicale account) gets one named
  "Contacts" the first time Contacts is opened (`dav_create_address_book`,
  Extended MKCOL), as other clients do.
- OAuth: Google's calendar takes no app password, only its own sign-in
  page; CalDAV and CardDAV are behind their own scopes
  (`https://www.googleapis.com/auth/calendar`, `.../carddav`), from a fixed
  list in the engine (`added_scope` in `oauth.rs`, refused for Microsoft).
  - Signing in with Google asks for mail, calendar and contacts in one
    consent (`davAccessFor` in `oauth.ts`); each can be unticked there.
    `finishAccountSetup` then signs in to both with the same grant.
  - An account on Gmail with an app password gets "Sign in with Google" on
    the Calendar and Contacts rows of Settings → Servers
    (`connectDavOverOAuth` in `account-setup.ts`), which asks for those two
    only (`include_granted_scopes=true`). The address that signs in must be
    the account's own.
  - Saved as `auth: 'bearer'` with no password (`dav-account.ts`); the
    grant is `davOAuth` on the account record, or the mail `oauth` one. The
    access token is fetched when the server is opened (`dav-engine.ts`),
    kept in memory, and renewed when a server refuses it (the handle is
    opened again once).
  - Google has no `.well-known` discovery for these, so its fixed addresses
    are used (`DAV_OVER_OAUTH` in `oauth.ts`). Not yet run against Google:
    it needs the client id registered (docs/SECRETS.md has the setup, with
    the CalDAV and CardDAV APIs to enable). Both are sensitive scopes, not
    restricted ones: review with a justification and a demo video, no
    security assessment. Workspace admins can still block them.
- Microsoft 365 and Outlook.com have no CalDAV or CardDAV at all (Graph
  only), so those accounts keep Calendar and Contacts hidden. A Graph
  calendar and contacts backend would be a third implementation of
  `CalendarBackend` and `ContactsBackend` next to the Forward Email and DAV
  ones, with no change to the screens. Graph sending could also cover
  tenants that have SMTP AUTH turned off.

### What is known to vary between servers

Fastmail, iCloud (app-specific password), Nextcloud, Radicale, Baïkal
(sabre/dav) and Google all speak these protocols, with known
differences: Google needs OAuth, iCloud moves users between hosts, Radicale
has no scheduling, some servers lack `sync-collection`. Each gets a row in the
live tests rather than a special case in code where possible.

### Tests

- `cargo test --lib mail::dav`: address checks, the home boundary, redirects,
  hosts kept across a move, and status codes as error kinds.
- `pnpm test:mail-engine` also starts `scripts/dav-test-server.mjs`:
  [caldav-adapter](https://github.com/forwardemail/caldav-adapter) (MIT,
  maintained by Forward Email, a dev dependency like ImapKit) on Koa, with
  in-memory storage reset before each test and a plain HTTP control port.
  `src-tauri/src/mail/live_dav.rs` runs discovery from a bare host, opening
  for one kind (and the error for a kind the server lacks), a wrong
  password, listing calendars, a full read then only what changed (including
  a removal), a stale etag refused with the server copy intact, create over
  an existing event refused, creating and renaming a calendar, and the
  account boundary.
- Found by the first run: caldav-adapter does not accept Extended MKCOL
  (hence MKCALENDAR above), and `net.rs` connects to the first address DNS
  returns only, with no fallback to the next. `localhost` resolving to `::1`
  first while a server listens on `127.0.0.1` fails; the tests use
  `127.0.0.1`. This applies to IMAP and SMTP too.
- CardDAV runs against Radicale 3.9.2 in Docker
  (`scripts/radicale-test-server.mjs`, the `tomsquest/docker-radicale` image
  pinned by digest): HTTPS with ImapKit's certificate, htpasswd users, storage
  on a tmpfs, and a plain HTTP control port to reset and read the address
  book. `src-tauri/src/mail/live_carddav.rs` covers discovery of a server with
  both kinds in one home, opening for contacts only, a wrong password,
  address books and calendars in the same home told apart, a full read then
  only what changed, a stale etag refused for both PUT and DELETE (two
  clients), create over an existing card refused, another user's address
  book out of reach, and a new account with a home but no address book.
  Without Docker, `pnpm test:mail-engine` skips these with a warning; on CI
  (`CI` set) that is an error.
- Found by the first Radicale run: a fresh account has an address book home
  but no address book, so discovery says it has contacts and the Contacts
  screen then failed with "no address book". The app now creates a default
  "Contacts" address book in that case; the live test creates one and writes
  to it.

## Nothing goes to Forward Email

An account on a custom mail server is not a Forward Email account. Nothing of
it is tied to Forward Email or sent there unless the user sends it themselves.

| Where                    | Forward Email account                 | Account on a custom server                                                                            |
| ------------------------ | ------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| API requests             | Authenticated as the account          | Refused in `Remote.request` before they leave the app                                                 |
| Report spam              | Forwarded to `abuse@forwardemail.net` | Moved to Junk only. Forwarded only to an address the user typed in, through their own outgoing server |
| Feedback                 | Sent through the API                  | An ordinary email from the user's address through their own outgoing server, when they press Send     |
| Invitation card          | Adds to the Forward Email calendar    | Shows the event, replies to the organizer by email, saves the `.ics` file. No calendar request        |
| Conversations            | Server `thread_id`                    | Message-ID, In-Reply-To and References from the message's own headers                                 |
| "Am I online" check      | Asks the Forward Email API            | Not asked when every signed-in account is on a custom server                                          |
| New release announcement | Forward Email socket                  | Not opened when every signed-in account is on a custom server. The desktop updater asks GitHub        |

The last two rows depend on every account being on a custom server
(`anyForwardEmailAccount()` in `src/backends/imap-account.ts`). With one
Forward Email account signed in as well, those calls are made for it.

Still Forward Email's, and left as they are: the links under About & Help,
which only open when clicked, and the diagnostics page's connectivity check,
which only runs when the user runs diagnostics.

### Settings for a custom server

Settings has a **Servers** section for these accounts (`ServersCard.svelte`):
one list of incoming mail (read only, with its details), sending, calendar
and contacts. Each row shows the host and where it stands, from the same
state as the card above the message list (set up, being checked, found in
DNS with "Turn on", what went wrong, or not set up), and opens its form in
place: `OutgoingServerCard` and `DavServerCard` with `bare`, which drops the
card around them. "Look up servers", shown while something is missing, runs
the after-sign-in search again (`finishAccountSetup` with `showCard: false`,
so a closed mailbox card stays closed). Spam reporting follows the list.

Compose shows a line above the From field when the sending account has no
outgoing server yet, with "Set up sending". In the main window that closes
the composer (saving the draft) and opens Servers; a desktop compose window
asks the main window to open it (`compose:open-server-settings`). That
window gets the accounts without an outgoing server in `compose:init`
(`withoutOutgoing`), since on Windows it cannot read the account list. The cards that
only mean something for a Forward Email account are hidden: catch-all
passwords, delete account, and the Filters and Calendar sections.

## Terminal client

`src/cli` runs the same Svelte app on Node through TermDOM
(`docs/CLI.md`). There is no Tauri there, so the engine is a program beside
the client: `forwardemail-engine` (`src-tauri/engine`), which the client
starts when an account needs it and talks to over its standard input and
output. There is one engine: the program is `src-tauri/src/mail` itself,
compiled without the app (`cfg(standalone_engine)` leaves out the window
commands in `mail/window.rs` and the native dialogs), and it answers through
`mail/host.rs`, the same code and the same messages as the browser
extension's host. `ImapBackend` and everything above it are unchanged.

- **The bridge.** `engine-bridge.ts` has three ways to the engine: Tauri's
  `invoke`, the extension, and `globalThis.__forwardemailEngine`, which the
  terminal client sets before the app loads (`src/cli/engine.ts`). The news
  of a changed inbox ("mail:changed") comes the same way (`imap-watch.ts`).
- **Nothing through Forward Email.** The engine connects from the user's
  computer to the provider, as in the desktop app. The client's own requests
  to the Forward Email API carry nothing of such an account;
  `tests/cli/engine.e2e.test.js` signs in with a recording stand-in for the
  API and checks that.
- **Passwords in transit to the engine** are inside a command on its
  standard input, as from the desktop window. Nothing secret is on its
  command line or in its environment, its error output is discarded, and no
  command returns a password.
- **Passwords at rest.** The desktop app seals credentials in localStorage
  with a key in the OS credential store (`device_key.rs`). The terminal
  client keeps localStorage in a file, so it seals the whole file
  (AES-256-GCM, `src/cli/storage.ts`) with a key the engine program keeps in
  the same store (`device_key_get`, `device_key_set`, the program's two
  commands of its own). That starts when the first such account is added.
  Without a credential store, App Lock encrypts what is saved; with neither,
  the account is kept for the session only (`keptOnThisComputer` in
  `alias-sign-in.ts`), so the password is never on disk as it is.
- **Local servers.** The engine program has no dialog. The client asks on
  its bottom row and sends `approve_local`, as the extension does from a
  window of its own; unlike the extension's host, the program keeps the
  answer, in `local-mail-servers.json` in the client's data directory.
  `dav_use_moved` (a calendar server that redirects to another host) is
  answered "no" there, as in the extension.
- **Sign-in through a provider's page** works as in the extension's host:
  the engine opens the browser and listens on this computer for the answer,
  so it needs a browser on the same computer (not over SSH). The client ids
  are compiled in from the same variables as the desktop app's.
- **Where the program comes from.** The standalone executables carry it
  (a single executable asset, written to the data directory on first use).
  The npm package, which is one JavaScript file for every system, does not:
  `forwardemail engine`, or **Get the mail engine** on the sign-in screen,
  downloads `forwardemail-engine-<system>-<cpu>.gz` from the release of the
  running version and checks it as an update is checked (the minisign
  signature of `SHA256SUMS.txt`, the version that list names, the file's
  checksum). Until then `mailEngineSetup` answers `terminal`, the sign-in
  form says what is missing when an address at another provider is entered,
  and Forward Email accounts work as before. The Linux programs are static
  musl builds, so they run on glibc and musl systems.
- **Its own lock file.** `src-tauri/engine/Cargo.lock` is the app's with
  what the engine does not use left out; `scripts/check-engine-lock.mjs`
  fails CI if it names a crate or version the app's does not.
- **Tests.** `src-tauri/engine/tests/stdio.rs` starts the program and
  speaks to it as the client does, against ImapKit (`pnpm test:engine`);
  the engine's unit tests run in that package too. `tests/cli/engine.test.js`
  and `tests/cli/engine.e2e.test.js` go through the client.

## What is built

Status on 2026-12-20. The first version was checked by hand against Forward
Email's own servers (sign-in, lists, reading, one SMTP send); the engine's
tests run against ImapKit, a test IMAP and SMTP server, and the browser
extension has an end-to-end test (`pnpm test:extension`). Sign-in through a
provider's page has been tested only against ImapKit's test sign-in page,
not against Google or Microsoft.

| Area               | State                                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign-in            | Built. Settings looked up from the address or typed. Gmail, iCloud and Yahoo mail take an app password.                                                 |
| Provider sign-in   | Built, not on phones: Microsoft's page for Outlook and Microsoft 365 mail, Google's for its calendar and contacts. Only in builds given the client ids. |
| Folders and lists  | Built. One connection per account.                                                                                                                      |
| Reading            | Built. Up to 1 MB whole. Above that, text and small inline parts only; an attachment is fetched when opened (`lean.rs`).                                |
| Changes            | Built: flags, labels as keywords, move, delete, folders. A move returns the new id.                                                                     |
| Search             | Built: IMAP SEARCH for text, sender, recipient, subject, dates, unread, starred. "Has attachment" is a content-type guess.                              |
| Live new mail      | Built: IDLE on INBOX on a second connection (`watch.rs`), with a 60 second poll of the open folder behind it.                                           |
| Drafts             | Built: APPEND to Drafts, then the earlier copy is removed. A compose window hands the save to the main window.                                          |
| Sending            | Built: own SMTP client, MIME built in the webview, Sent copy by APPEND (skipped for Gmail hosts), then Sent is read again.                              |
| Settings, labels   | Built: kept on the device for an IMAP account.                                                                                                          |
| App Lock           | Built: locking signs every account out of the engine.                                                                                                   |
| Storage            | Built: the meter reads the server's QUOTA for the inbox, and hides where the server sets no limit. No billing link.                                     |
| QR pairing         | Built: the code carries the account's servers and password, device to device. Not for accounts signed in through OAuth.                                 |
| Calendar, contacts | Built: CalDAV and CardDAV (section 6). Filters over ManageSieve (`sieve.rs`).                                                                           |
| Phones             | Built: the same engine in the iOS and Android apps (see [Phones](#phones)).                                                                             |
| Browser            | Built: through the browser extension and the desktop app ([Browser extension](browser-extension.md)).                                                   |
| Terminal           | Built: `forwardemail-engine` (see [Terminal client](#terminal-client)).                                                                                 |
| Not built          | QRESYNC.                                                                                                                                                |

### Tests against a real server

`pnpm test:mail-engine` starts [ImapKit](https://github.com/postalsys/imapkit),
an in-memory IMAP server that is strict about the RFCs, with an SMTP listener
and a control port, and runs the engine's own functions against it
(`src-tauri/src/mail/live.rs`). The mailboxes are in
`scripts/mail-test-server.mjs` and are restored before each test. A plain
`cargo test` skips these tests. The `mail engine` job in `.github/workflows/ci.yml` runs them.

The test server's certificate is its own, so these tests connect with a
verifier that exists only in test builds. The engine itself only ever trusts
the operating system's certificate store.

### Against Forward Email's servers

`pnpm test:forward-email` runs the engine against Forward Email's own hosts
with an account of yours (`src-tauri/src/mail/live_forward_email.rs`). It
uses the operating system's certificate store and the real DNS lookups, as
the app does. It checks that the lookups suggest imap., smtp., caldav. and
carddav.forwardemail.net, signs in to IMAP and lists the folders, signs in to
SMTP without sending, and finds the calendar and address book homes. With
`FE_LIVE_WRITE=1` it also sends one message to the account itself, waits for
it in the inbox and deletes it.

`FE_LIVE_EMAIL` names the alias. The generated password is asked for without
echoing it, or read from `FE_LIVE_PASSWORD`. The script refuses to run when
`CI` is set, and a plain `cargo test` skips these tests.

### A test copy of the desktop app

`pnpm tauri:build:test` builds a debug app named "Forward Email Test" with
the identifier `net.forwardemail.mail.test` (`src-tauri/tauri.test.conf.json`).
It keeps its own storage, so accounts added while testing never reach the
installed app, and the installed app does not take over its launch. Debug
builds have custom servers switched on.

### In the desktop app

`e2e-webview/specs/custom-server.spec.ts` drives the real app over
WebDriver. It signs in with only the incoming server, entered by hand, reads
the inbox, follows the set-up card to Settings → Servers, sets up sending
and the calendar there, and opens Calendar. It also checks the two ways
sign-in most often fails: a wrong password (the error, the settings kept,
then signing in with the right one) and a server whose certificate is not
trusted. The e2e global setup starts ImapKit and the CalDAV test server in
its own process, so no Docker is needed and it runs on every CI row.

Each test starts a new app instance. Reloading the page between tests left
the previous test's engine handles in Rust and sometimes an IndexedDB the
new page could not open, so a later test's inbox never loaded.

Those servers use a certificate in `e2e-webview/fixtures/tls`, issued for
localhost and 127.0.0.1 by a CA made only for these tests; its key was
deleted once the certificate was signed. `untrusted.crt` is self-signed for
the same names, for the certificate test. A build with the `webdriver`
feature trusts only that CA when `FE_E2E_TRUST_CA` names it
(`src-tauri/src/mail/net.rs`). Release builds never have the feature, so
they never contain the code.

Compose's "no outgoing server" banner is not covered: compose is its own
window on desktop, which the harness cannot drive reliably.

## Phasing

| Phase | Scope                                                                                                                                                                                                            | Ships alone   |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| 0     | `MailBackend` for mail only. Every call site listed above moves behind `ForwardEmailBackend`. Demo mode becomes a backend. Queue records stop storing URLs. No behaviour change; existing suites pass unchanged. | Yes           |
| Spike | Confirm the IMAP library's extension support. Run the engine against Forward Email's own IMAP and SMTP servers.                                                                                                  | Not shipped   |
| 1     | Desktop, isolated frame only: sign-in, autoconfig, folders, list rows, reading (all three fetch paths), flag changes, IDLE. Security section fully in place.                                                     | Behind a flag |
| 2     | Move, delete, labels, drafts, SMTP send, Sent append, offline queue replay, device-local settings, custom SMTP for Forward Email accounts                                                                        | Yes           |
| 3     | XOAUTH2 for Gmail and Microsoft                                                                                                                                                                                  | Yes           |
| 4     | Mobile: isolate the email frame first, then enable. Suspend and resume handling.                                                                                                                                 | Yes           |
| 5     | CalDAV, CardDAV, ManageSieve to bring back Calendar, Contacts and Filters                                                                                                                                        | Yes           |

## Testing

- **Differential test against Forward Email.** Forward Email runs IMAP and
  SMTP servers for the same mailboxes the API serves. Point both backends at
  one test alias and compare folders, rows, flags and bodies. Differences are
  either engine bugs or mapping gaps, and this is the cheapest way to find
  them. It is also the first target for the spike.
- **Rust engine:** integration tests against a Dovecot + Postfix container
  (or GreenMail) in CI, covering servers with and without CONDSTORE, a
  UIDVALIDITY change, MOVE without UIDPLUS, STARTTLS stripping, a bad
  certificate, and auth failures.
- **Store layer:** Vitest runs the same suites against a fake `MailBackend`
  configured with each capability set, so gating and mapping are tested
  without a server.
- **End to end:** the webview harness (`e2e-webview/`) drives sign-in and
  server setup against local servers (see "In the desktop app" above). A bad
  password and a TLS failure are not covered there yet.
- **Security:** a test that the mail commands are refused from a `compose-*`
  window, and that the sign-in link is absent when the frame probe reports
  no isolation.

## Differences from the roadmap

[v2 Roadmap Ideas](v2-roadmap-ideas.md) section 1 proposed the same
direction. This document changes four things:

| Topic                  | Roadmap                  | Here                                     | Why                                                                    |
| ---------------------- | ------------------------ | ---------------------------------------- | ---------------------------------------------------------------------- |
| Contacts and calendars | Part of `MailBackend`    | Left on `Remote`, gated by capability    | Keeps Phase 0 small. They need DAV, which is a separate piece of work. |
| Parsing                | `mail-parser` in Rust    | Existing JS parser                       | One parser and one normalization path for every backend                |
| Mobile                 | Same phase as desktop    | After the mobile email frame is isolated | See Security                                                           |
| JMAP                   | Phase D, for the web app | Not covered                              | Still the right answer for web. It would be a third `MailBackend`.     |

Kept from the roadmap: demo mode as a backend, and testing against Forward
Email's own IMAP and SMTP servers first.

## Risks

- **Id stability.** Every store and IndexedDB table assumes a stable server
  id. The id map has to reach cached rows, optimistic trackers and queued
  changes together, or moves will duplicate or lose messages in the cache.
- **Server variety.** Capabilities differ widely. Every optional extension
  needs a fallback, and the CI matrix needs at least one server without
  CONDSTORE and one without MOVE.
- **Library fit.** If the spike shows the IMAP library lacks an extension the
  design leans on, the fallback path becomes the main path and sync is
  slower. Decide before Phase 1.
- **Phase 0 size.** The list of call sites is long and `mailboxStore.ts` and
  `sync.worker.ts` are large. Land it in several changes, one call-site group
  at a time, each with the suites green.
- **Mobile background.** iOS suspends sockets, so IMAP accounts on iOS would
  only update in the foreground. This needs to be stated in the UI when
  mobile is enabled.
- **Scope creep.** Calendar, Contacts and Filters parity is the last phase on
  purpose. IMAP accounts launch without them, with the tabs hidden.
