# Custom IMAP / SMTP / CalDAV / CardDAV audit (2026-11-30)

Scope: branch `feat/custom-imap-smtp` (d8a7dcae..60d0638f, 14 commits, about 29k lines). Four reviews were run in parallel: the Rust mail engine, DAV + autoconfig + OAuth, the webview backend layer and data flow, and onboarding/Settings UX. Every item was found by reading the code. Items marked **(checked)** were checked again by hand while writing this up. Items marked _unverified_ depend on how a real server or provider behaves.

## Top 10 before turning on `FE_CUSTOM_MAIL` in release builds

| #   | Issue                                                                                                                                    | Area              | Where                                                                   |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ----------------------------------------------------------------------- |
| 1   | After a UIDVALIDITY reset, old ids act on the wrong messages                                                                             | data safety       | `imap.ts` store/move/delete/raw send only `{folder, uid}` **(checked)** |
| 2   | A forwarding-only domain sends the user's IMAP password to Forward Email DAV automatically                                               | privacy           | `account-setup.ts:247` **(checked)**                                    |
| 3   | A retry after a timeout can save an APPEND twice or misreport a MOVE                                                                     | data safety       | `mod.rs:255` `with_session!` retries on `timeout` **(checked)**         |
| 4   | Basic auth is sent to every candidate host and every redirect target before any 401                                                      | privacy           | `dav.rs:754-831`                                                        |
| 5   | A rejected password means repeated logins with no backoff, no mailbox prompt, and the only fix is to sign out                            | UX + lockout risk | `imap-engine.ts:41`, `ServersCard.svelte:180` **(checked)**             |
| 6   | A watcher that has exited can never restart; new-mail events stop until the app restarts                                                 | correctness       | `mod.rs:439` **(checked)**                                              |
| 7   | Nothing checks for a dead connection after sleep or a network change; the first command waits 90 s holding the session lock              | correctness / UX  | `net.rs`, `watch.rs`                                                    |
| 8   | Calendars and contacts are downloaded in full on every launch (sync tokens and etags live only in memory, one TLS handshake per request) | perf              | `calendar.ts:287`, `contacts.ts:165`, `dav.rs:772`                      |
| 9   | Self-signed certificates cannot be accepted, and the error message points at the wrong setting                                           | onboarding        | `net.rs:3`, `imap-errors.ts:7`                                          |
| 10  | The page can turn off the local-network block (`allow_local` comes from JS)                                                              | security          | `net.rs:96`, `imap.rs:62` **(checked)**                                 |

---

## 1. Correctness and data safety

### Critical

- **UIDVALIDITY reset** **(checked)**. The id contains `uidValidity`, but `messageBytes`, `getPart`, `checkMessage`, `store`, `move` and `delete` in `src/backends/imap.ts` pass only folder + uid to Rust, and Rust never compares the value. After a reset, a cached row, a queued mutation or an open reader can flag, move or **expunge a different message**.
  - `checkMessage` rebuilds the record with the old validity, so `pruneUnlisted` (`sync.worker.ts:1232`) keeps the stale rows forever.
  - `changedPage` returns null on a mismatch, but nothing clears the folder.
  - Fix: pass `uidValidity` to every engine command and have Rust check it after SELECT, answering `missing` on a mismatch. When the validity changes, drop that folder's cached rows and bodies.

### High

- **APPEND and MOVE are not safe to repeat** **(checked)**. `with_session!` retries once on `network|timeout|closed`. An APPEND of a 20 MB Sent copy that took the 90 s `COMMAND_TIMEOUT` but did land on the server gets sent again, which leaves a duplicate. A MOVE that finished but whose reply timed out is retried, finds nothing, and returns `[]`, so the UI believes nothing moved.
  - Fix: a non-idempotent variant of the macro that returns `unconfirmed` (or checks by Message-ID first), and timeouts that grow with payload size.
- **Watcher lifecycle** **(checked)**. `mail_watch` starts a watcher only when `watcher.is_none()`. A finished `JoinHandle` stays in that slot. The watcher stops for good on any `auth` error, and `auth` is very broad: any NO/BAD at login, including `[UNAVAILABLE]`, Gmail's "too many simultaneous connections", and BAD for a non-ASCII password.
  - Fix: respawn when `task.is_finished()`, and narrow the auth classification (see §5).
- **Sleep, wake and network changes.** There is no TCP keepalive, no NOOP before a command on a session that has sat idle, and no resume hook. The first command after a Wi-Fi change writes into a dead socket and blocks every other command for that account for 90 s. IDLE notices only after its 5-minute wait runs out.
  - Fix: keepalive via socket2; NOOP with a 5 s timeout when a session has been idle more than about 60 s; on resume or network change, drop all sessions and restart the watchers.
- **Microsoft 365 Sent copies are duplicated** **(checked)**. `SERVER_KEEPS_SENT` matches only gmail, but the built-in Microsoft preset sends via `smtp.office365.com`, and Exchange saves to Sent Items by itself.
  - Fix: search Sent for the Message-ID before the APPEND (the engine already can), or at least add office365 and outlook to the list.
- **Reads use whatever account is active when the request is made.** `requireMailBackend(Local.get('email'))` is called in `mailService.ts:1311,1713,1925`, `mailboxActions.ts:980,2906,2996`, `searchStore.ts:492` and `notification-manager.js:867,1115`. IMAP ids are not unique across accounts, so switching between two IMAP accounts mid-load can fetch the wrong account's message (rare) or return a spurious `missing`. `mailService.ts:1708` captures `account` and then ignores it.
  - Fix: take the account from the row or from a value captured at the start, never from `Local` at call time. This is the same class as [[project_cross_account_leak_2026_09]].

### Medium

- **Truncated change lists.** `imap.rs:500` truncates `changes` to 10k but still returns the new HIGHESTMODSEQ. If another client marks 15k messages read, 5k rows stay unread forever. Return None when truncated so the caller does a full resync.
- **Session stays open after a parse error.** `Error::Parse`/`Append` map to `server`, so the session is kept even though it may be out of step with the server. Treat anything other than NO/BAD as fatal to the connection. If BODYSTRUCTURE can't be parsed, fall back to `raw` (today the open fails).
- **Edits right after a move.** A flag change made after an optimistic move uses the old UID, and the STORE silently does nothing. `movedIds` in `mutation-queue.js` is memory-only, and online moves never feed it. Fix: one persisted remap table read by both `applyIdRemap` and the queue, resolved at send time.
- **8-bit, non-UTF-8 messages.** `imap.ts:448,473` decode raw bytes with UTF-8 `TextDecoder` before parsing. Latin-1 and Shift-JIS bodies become U+FFFD, and PGP/MIME signatures over 8-bit parts stop verifying. Pass a transferable `Uint8Array` instead.
- **Search across all folders.** It always requests page 1, so page 2 repeats it. It stops silently after 15 folders, and it searches Gmail `\All` and `\Flagged`, so results come back duplicated.
- **Gmail All Mail and labels are synced like normal folders** _(unverified, depends on the sync scope)_, so each message is cached once per label.
- **Disabled engine.** In a release build without the flag, an IMAP account that already exists gets `disabled` on every call and no explanation. `getMailBackend` checks only the synchronous `mailEngineAvailable()`.
- **DAV delete with no etag** **(checked)**. `calendar.ts:433` and `contacts.ts:275` skip the server call but drop the item locally and report success. The item comes back on the next sync.
- **Moving an event between calendars** writes the copy before deleting the original. That fails on servers that enforce `no-uid-conflict` (Nextcloud/sabre, iCloud), and a failed delete leaves a duplicate. Use WebDAV MOVE with If-Match.
- **App-created calendars declare VEVENT only** (`dav.rs:633`), so VTODO tasks fail there on strict servers. iCloud Reminders (VTODO-only) collections are not filtered out either.
- **A 412 conflict** throws `conflict` but does not refetch and show the server's copy, as doc §6 describes.
- **Non-IANA TZIDs** (Outlook "W. Europe Standard Time", Lightning `/mozilla.org/...`) fall back to floating local time and ignore the embedded VTIMEZONE. Register the VTIMEZONEs with `ICAL.TimezoneService` first. _(Impact unverified; see [[project_calendar_tz_allday]].)_
- **Truncated DAV sync.** A 507 on a truncated sync-collection is reported on the collection's own response, which libdav skips, so the first sync is cut short silently.

### Low

- Without UIDPLUS, delete only sets `\Deleted`, and the COPY fallback for move leaves a duplicate in the source folder.
- SMTP: 4xx and 5xx RCPT refusals look the same to JS. A 452 "too many recipients" should open a new transaction instead of failing the send.
- SMTP: a timeout while writing the body is reported as `unconfirmed`, but if the final `.` was never sent, the message was certainly not delivered.
- IMAP LOGIN with a non-ASCII password: prefer `AUTHENTICATE PLAIN` when it is advertised.
- A failed `appendSentCopy` is logged and never retried. The raw (PGP) Sent copy has no Bcc line.
- Long non-ASCII attachment filenames: no RFC 2231 continuations, and lines can pass 998 bytes (`pgp-mime.ts:80-86`).
- `$Junk`, `$Phishing` and `$Important` keywords show up as labels. Messages flagged `\Deleted` but not yet expunged are listed as normal.
- A shared read-only calendar answers an edit with 403, which reads as "server refused this account".
- One oversized item fails a whole 50-item multiget, and so the whole collection.
- DAV home-set discovery swallows network and auth errors, so they show as "No calendar server found".
- A stale DAV handle after an IMAP password change keeps sending the old password.
- OAuth: an abandoned browser tab blocks retries for 5 minutes (no `oauth_cancel`). Microsoft `interaction_required` is mapped to `server`, not "sign in again".
- Microsoft accounts without an `email` claim use `preferred_username`/UPN as the From address _(unverified)_.

## 2. Privacy and security

- **Forward Email MX sets up Forward Email DAV automatically** **(checked)**. `find_dav` returns `source:"provider"` for any domain whose MX is forwardemail.net, and `finishCalendarsAndContacts` then signs in with the IMAP password. Forward Email's main product is forwarding, so a domain whose mailbox lives on Fastmail or Dovecot sends that password to caldav.forwardemail.net. This breaks [[feedback_custom_server_no_forward_email]].
  - Fix: set it up automatically only when the IMAP host itself ends in `.forwardemail.net`; otherwise show "found" and wait for "Turn on".
- **Credentials sent too early.** `dav.rs` `send` always attaches `Authorization`. A bare domain means PROPFIND to the domain's web host (Squarespace, a parking page) with the mail password, and cross-host 30x redirects are followed with the same header.
  - Fix: send the first request without credentials and add them only after a 401 from that origin. Limit cross-host redirects to the same registrable domain plus a known list (icloud.com).
- **`allow_local` is set by the page** **(checked)**. A hostile frame that escaped isolation could probe the LAN. The ranges are also incomplete: 0.0.0.0/8, multicast, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`, `fec0::/10`.
  - Fix: store the "my own network" choice in Rust per host (or confirm it with a native dialog), and extend the ranges.
  - **Done 2026-12-10.** Ranges extended in batch 1. The page's flag is no longer read (`skip_deserializing`); Rust keeps the hosts the user allowed in a native dialog (`local_hosts.rs`), and a `local` refusal names the host so a redirect target is asked about too.
- **The global sign-in limit** (`SIGN_INS_PER_MINUTE = 12`, `mod.rs:45`) counts every first open, DAV included. A cold start with 5 or more full accounts can hit `rate`. Count only failures, or limit per host and login.
- **Repeated failed logins** (see §5) can lock the account at the provider or get the IP banned by fail2ban.
- Low: `inside()` misses `%2e%2e`; async-imap trace logging includes the LOGIN line (off today, so pin `async_imap` to Warn); the OAuth redirect uses `localhost` while the listener binds 127.0.0.1 (use `127.0.0.1`, which Entra accepts).
- Low: `diagnostics.ts:145` probes api.forwardemail.net with no gate, but it runs only from Safe Mode or the Diagnostics screen, which the user starts **(checked)**.
- Gated correctly: preconnect, the release socket, the connectivity probe, the WebSocket, push, settings/label sync, adjacent-account prefetch, and spam reports. `Remote`'s guard covers only the active account and is skipped when an explicit `authHeader` is passed.
- OK: OAuth endpoints and mail scopes, PKCE S256 + state, HTTPS-only domain autoconfig with no redirects and a 64 KB cap, DNS-rebinding-safe local checks, roxmltree with no DTDs.

## 3. Performance

| Hot spot                  | Cost today                                                                                                                                                                                        | Suggested change                                                                                                                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DAV start                 | Full sync-collection + multiget of everything on every launch; calendars synced one after another; a new TCP+TLS connection per request; a PROPFIND per collection                                | Keep `{syncToken, href→etag}` in IDB; skip the REPORT when `dav_collections` syncToken has not changed (JS already gets it); props in the depth-1 PROPFIND; keep connections alive per origin |
| Detecting expunges        | CONDSTORE doesn't report them, so a full header walk of every folder plus prune every 12 h or when the folder grows; each row parsed by PostalMime **on the main thread** (`imap-mapping.ts:163`) | `UID SEARCH ALL` and diff (or QRESYNC VANISHED); relay raw pages and map in the worker (`imap-mapping` is pure)                                                                               |
| Each IDLE event           | `refreshFolderOnServer` + `loadFolders({force})`, which means a STATUS per folder (100+ on Gmail) **sent one at a time while holding the session lock**; the app's own flag changes echo back     | Debounce; STATUS INBOX only; ignore FETCH-only events; LIST-STATUS (RFC 5819) when offered                                                                                                    |
| Round trips per operation | SELECT again every time; CAPABILITY sent every time (delete = SELECT, STORE, CAPABILITY, EXPUNGE; move ≈ 7)                                                                                       | Cache capabilities per session; remember the selected mailbox                                                                                                                                 |
| Row pages                 | Full header per row; DKIM/ARC make 250-row pages several MB                                                                                                                                       | `BODY.PEEK[HEADER.FIELDS (...)]`                                                                                                                                                              |
| Large messages            | When `lean::plan` returns None, the raw fallback runs on the **command** session, not `downloads`                                                                                                 | Send it to `downloads`                                                                                                                                                                        |
| IPC                       | APPEND/send pass base64 strings (64 MB → about 85 MB JSON); raw read copied twice                                                                                                                 | Raw IPC bodies                                                                                                                                                                                |
| SMTP                      | Fixed 300 s write timeout (fails a 64 MB message below about 1.7 Mbit/s); no PIPELINING; a new connection per send                                                                                | Timeout that resets on progress; PIPELINING; reuse the connection for a short time                                                                                                            |
| Autoconfig                | Steps run one after another with a 6 s cap each, so up to about 54 s in the worst case                                                                                                            | Run domain, ISPDB and MX in parallel and keep the priority order                                                                                                                              |

Bigger ideas: QRESYNC, `ENABLE UTF8=ACCEPT`, COMPRESS=DEFLATE, IDLE/NOTIFY beyond INBOX (Sent, plus whatever folder is open).

## 4. UX and onboarding

### High

- **Password changed or revoked** **(checked)**. Nothing outside the sign-in forms reacts to an `auth` error. Today Servers says "To change these, sign out ... and sign in again", which throws away the local cache.
  - Fix: a per-account "password rejected" latch with backoff (this also stops the repeated logins in §2), shown as a banner: "[host] stopped accepting your password" with **Enter password**, which opens a password-only dialog that re-runs `signInWithImap`. Clear the DAV handles that follow the IMAP password at the same time.
  - Make the Incoming row editable with a Test button, like SMTP. Only a change of host or username should need sign-out.
- **Self-signed certificates.** Add a `cert` error kind (rustls `InvalidCertificate`) with copy that names the actual problem. Better: show the SHA-256 fingerprint, let the user trust it per host and port, and warn loudly if it changes. This matters for self-hosted Dovecot and is required for Proton Bridge.
- **App-password guidance covers only Google and Microsoft.** `providerFor` matches only `OAUTH_SERVERS`. Add a provider table (iCloud, Yahoo, AOL, Fastmail, Zoho, GMX, Proton Bridge) with "needs app password" and a link to the page where one is made. Show it as soon as the lookup finds the provider. On an auth failure: "iCloud needs an app-specific password, not your Apple ID password" plus the link.
- **Accessibility on Login.** The email and password fields have only placeholders. Lookup notes and hints have no `aria-live`. Errors are not tied to their fields. Focus is not moved to the server fields when they open after an error. When the provider wants OAuth, `signInToCustomServer` returns false and nothing visible happens.

### Medium

- **Clearer error kinds.** Read the IMAP response codes instead of Debug-formatting them: AUTHENTICATIONFAILED, UNAVAILABLE, LIMIT, OVERQUOTA, TRYCREATE, THROTTLED. Split `network` into `dns` ("No server called imap.x.com exists") and `refused` ("not accepting connections on port 993; try 143 with STARTTLS"). Give `server` its own lead sentence followed by the server's quoted text.
- **Entry point** **(checked)**. A small "Use a custom IMAP server" link; the card title stays "Forward Email"; the Sign up footer shows in custom mode; **the Google/Microsoft buttons sit outside the custom block, so they show on the Forward Email screen** (`Login.svelte:627`) and read like "sign in to Forward Email with Google".
  - Fix: two choices at the top ("Forward Email account" / "Other email provider"), retitle the card in custom mode, move the OAuth buttons into that branch, and name the OS minimum in the "needs a newer OS" note.
- **AccountSetupCard** hides why a server failed and what "Turn on" does in `title` tooltips. The whole bar has `role="status"`, so every progress change is read aloud. Show the reason as visible text and announce only a summary line.
- **No first-sync progress.** Add "Syncing Inbox: 1,200 of 48,000" to the folder pane and a note that search covers only what has synced so far.
- **Servers row buttons** ("Change / Set up / Fix / Turn on / Remove") don't say which server they belong to. Add `aria-label`, `aria-expanded` and `aria-controls`.
- **Remove uses native `confirm()`.** Use the app's dialog, with: "Removes the settings from this device. Nothing on the server is deleted."

### Low

- Forward Email features disappear without explanation (Calendar, Contacts and Tasks icons; Filters). Keep Calendar and Contacts with an empty state ("Add a CalDAV server" with a Set up button), and add one quiet line under Filters: "Server-side filters need Sieve or a Forward Email account."
- The note that scheduled send keeps the message on this device is buried in the OutgoingServerCard footer. Show it in Compose when the user schedules a send from an SMTP account.
- The compose "cannot be sent" banner should add "Your draft is kept."
- All new copy is hard-coded English. That matches the rest of the app, but the errors and plurals are built by string concatenation (`autoconfig.ts:85`, `dav-errors.ts`, `ServersCard.svelte:136`). Move to keyed messages with parameters while the strings are still few.
- The privacy note under the address field is about 30 words of tiny text. Use one line plus a "What is sent?" disclosure.

## 5. Onboarding helper ideas

1. **Provider presets row** (iCloud, Gmail, Outlook, Yahoo, Fastmail, Proton Bridge, Other). Each fills in the servers, shows the app-password steps with a deep link, and handles Bridge's `127.0.0.1` address and self-signed certificate.
2. **Test sending during sign-in** when autoconfig found SMTP, with progress on the button ("Incoming ✓ · Sending …"), so failures show before the inbox and not in a bar the user may dismiss.
3. **Connection diagnostics** under each Servers row: DNS → TCP → TLS (issuer, expiry, fingerprint) → CAPABILITY → AUTH methods → latency, plus "Copy report" for support.
4. **"What works with this account" checklist** after the first IMAP sign-in (Mail, Sending, Calendar, Contacts, Filters, each with a status), closing itself at "All set up". It could replace the bar that is always on.
5. **Import from Thunderbird or Apple Mail**: read `prefs.js` `mail.server.*` / `Accounts4.sqlite` to fill in hosts and usernames, never passwords.
6. **Google/Microsoft DAV**: add the `calendar` and `carddav` scopes and an `auth` field on `DavServer` (the Rust Bearer path exists but nothing can reach it). Google's non-primary calendars live outside the discovered home, so `inside()` drops them _(unverified)_.
7. **Microsoft Autodiscover** and `https://<domain>/.well-known/autoconfig/` in the lookup chain; read the `<authentication>` element.
8. **Several address books** (Fastmail and SOGo shared books, and the compose autocomplete cache).

## 6. Code health

- Most capability flags are unused outside `backends/`: `filters`, `scheduledSend`, `serverPush`, `serverSavesSent`, `labels`, `serverSearch`, `serverSort`, `offlineReplay`, `quota`, `storagePlan`. Meanwhile there are 16 `imapSettingsFor(...)` checks and several `instanceof ImapBackend` checks outside `backends/`. Either route those through capabilities or delete the flags.
- There are two sources of capabilities: the static `ImapBackend.capabilities` and `capabilitiesFor`, which changes with saved DAV servers.
- Forward Email reads are implemented twice (`forward-email.ts` via Remote, `forward-email-reads.ts` via fetch).
- The `requestMessage` path ignores the abort signal, so a cancelled open still holds the serialized connection.
- `saveDraftForComposeWindow` skips `withDraftLock`. It relies on Web Locks being shared across Tauri windows _(unverified)_.
- Stale comments: `MAX_BATCH = 200` next to "250"; smtp.rs:3 says send and Sent use the same bytes (they don't, which is correct for Bcc).
- When CalDAV/CardDAV sync is unsupported, no ctag fallback is implemented, although doc §6 "Sync" describes one.

## 7. Test gaps worth closing

Engine (`live.rs` calls `imap::*` directly, so `with_session` is never exercised):

- a duplicate APPEND or MOVE after a timeout; reconnect and retry
- watcher exits then restarts; a dead socket or sleep
- login error classification (UNAVAILABLE vs AUTHENTICATIONFAILED, non-ASCII password)
- the 10k truncation in `changes`; a UIDVALIDITY reset
- the paths without MOVE and without UIDPLUS (ImapKit can turn these off)
- SMTP STARTTLS missing or refused (no downgrade); a write timeout being reported as unconfirmed

Webview:

- UIDVALIDITY reset end to end
- a non-UTF-8 8-bit message and its PGP signature check
- search across folders, page 2, and Gmail `\All` de-duplication
- no duplicate Sent copy on O365
- auth backoff and no repeated LOGIN
- a star set after a move but before the move returns; remaps after a restart
- switching between two IMAP accounts mid-read
- STATUS count per `mail:changed`

DAV:

- an expired token falling back to a full listing; a server without sync-collection
- cross-host `.well-known` redirects; credentials to redirect targets
- the FE-MX + non-FE IMAP case
- deleting without an etag; a MOVE under no-uid-conflict
- a VTODO in an app-created calendar
- a 507 truncation; an Outlook TZID; Bearer DAV

E2E:

- autoconfig paths, the OAuth hint, server-not-found and timeout copy
- password changed after sign-in
- a second IMAP account and switching to it
- Remove flows; keyboard and focus
- the compose no-sending banner (still checked only by hand)

## 8. Suggested order

1. **Data safety and privacy (block release):** UIDVALIDITY on every command; non-idempotent retry; set up FE DAV automatically only for FE IMAP hosts; DAV credentials only after a challenge; `allow_local` held in Rust; delete without an etag.
2. **Staying connected:** watcher respawn; keepalive, NOOP and resume hook; error-code mapping; auth latch, backoff and "Enter password" banner; sign-in limit counting failures only.
3. **Speed:** persisted DAV sync state and kept-alive connections; expunge detection without full walks; mapping moved into the worker; capability and SELECT caching; IDLE debounce with STATUS INBOX only; Sent de-duplication by Message-ID.
4. **Onboarding:** provider table with app-password links; cert trust; Login restructure (two choices, OAuth buttons moved); accessibility fixes; sync progress; empty states in place of hidden features.
5. **Polish:** keyed i18n for the new strings, diagnostics panel, presets row, import, Google/Microsoft DAV.
