# Changelog

User-facing changes in each release. `scripts/release-notes.mjs` writes each
section from commit messages when the version is bumped, and the app store
release notes are taken from here. To change what a commit says, add a
`Release-note: <text>` line to its message (or `Release-note: none` to leave
it out).

## 2.0.1 (2027-01-02)

Bug fixes and performance improvements.

## 2.0.0 (2027-01-01)

### New

- The new desktop look now lists your accounts down the left edge, with unread counts, and puts Mail, Calendar, Tasks, Contacts and Settings down the right edge
- Any mail provider in webmail through a browser extension, and a faster, safer mail engine
- The new desktop look is now the default. Turn it off in Settings > Appearance > Layout preview
- Ctrl+Alt+1-9 (Option+Command on a Mac) open the account in that place in the list, Ctrl+Alt+Down/Up the next and previous one. Ctrl/Cmd+1-9 already switch tabs. Left to text fields, where Ctrl+Alt is AltGr on some keyboards. The account rail's tooltips name each key
- Ctrl+S (Cmd+S on a Mac) saves your draft while writing
- J now reports spam, the same as the Report spam button
- The account shortcuts work from Settings, Calendar and Contacts
- Storage usage is in the account menu in the new look
- Extension setup at sign-in, account keys as in Slack, visible resize handles, dependency and CI fixes
- AI assistant, interface languages, All inboxes, QR pairing for any account, and fixes
- The AI Assistant now shows its edits inside your message for you to accept or discard, links chat answers to the emails they come from, and adds Summarize, Catch me up and plain-language search
- New Tasks page, with a simpler tasks view in Calendar on phones, and "Add to tasks" in the email reader with the email's deadline offered as the due date
- Table view, import and export, every screen translated, and fixes
- Confirm links, search words and highlights on phones, an AI Assistant that docks beside compose, horizontal layout, and fixes
- Write like a person: no em dashes, emoji or stock assistant phrases
- Calendar has a sidebar on wide screens with New Event, a clickable month and your calendars, and a Day/Week/Month switch. Theme, layout and density in Settings use the same switch
- All inboxes stays put, any provider in the terminal, AI answers that fit a local model, and fixes from a full QA pass
- Message templates, and a setup and tour after the first sign-in
- Draft replies for review from the message list
- Remove search with AI from the search box
- One Tasks page on every screen, without the tab in Calendar
- Account colours and order, search in All inboxes, shared PGP keys, a fuller toolbar, zero type errors, and fixes
- Use Thunderbird's keys for reply all, forward and archive
- Synced settings, text size, new tabs, counts, labels on phones
- Show header actions as buttons while there is room for them

### Fixes

- Sending with undo from a custom IMAP account now removes the draft from that server
- The app no longer contacts Forward Email at launch when every account is on your own mail server
- Accounts on your own mail server can now use Calendar with your provider's CalDAV server (desktop)
- Accounts on your own mail server can now use Contacts with your provider's CardDAV server (desktop)
- Accounts on your own mail server can use a calendar server and a contacts server on different hosts, with a lookup that finds Forward Email's and those published in DNS
- The sign-in form for your own mail server now says calendar and contacts servers can be added in Settings
- Signing in to your own mail server needs only your address and password, opens your inbox right away, and finishes setting up sending, calendar and contacts in the background
- Settings now shows all of an account's servers (incoming, sending, calendar and contacts) in one Servers list, and compose tells you when an account cannot send yet
- Links to Settings > Servers, such as Set up and Fix on the setup card above the inbox, now open the Servers section instead of General
- Custom mail servers stay connected after the app reloads, and servers reachable on only IPv4 or only IPv6 connect reliably
- Accounts on your own mail server stay safe when a folder is reset, a connection drops mid-save, or the password changes; the mailbox now asks for a new password instead of signing you out
- Accounts on your own mail server reconnect quickly after the computer wakes or changes networks, and connection errors now say whether the server name or the port is wrong
- Calendars and contacts on your own server open much faster after a restart, accounts on your own mail server use far fewer server requests, and Microsoft 365 no longer gets two copies of each sent message
- Signing in with iCloud, Yahoo, AOL, Fastmail, Zoho, GMX or Proton Mail Bridge now says up front which password to use and links to where it is made, self-signed certificates can be trusted by fingerprint, and the sign-in screen offers Forward Email or another provider as two clear choices
- Settings can now check each mail server's connection step by step and copy a report for support, the sign-in screen offers one-click presets for common providers and can import server settings from Thunderbird, and mail server messages can now be translated
- The sign-in screen now says whether calendar and contacts work with your provider, and work or school accounts that need IT approval, or that have sending from mail apps turned off, get a clear explanation instead of a wrong-password error
- The sign-in screen for other email providers no longer offers provider shortcuts; enter your address and the settings are looked up, or enter your server details yourself
- Signing in on the desktop now starts with just your email address: Forward Email addresses go straight to the usual sign-in, and other addresses get their server settings filled in wherever they can be found
- Fixed signing in on desktop before the sign-in form was ready
- Fixed email content sometimes running with weaker isolation after a slow app start on desktop
- Fixed "Other email provider" sometimes missing at sign-in on Windows
- Custom mail servers: a change the server refuses is no longer shown as done, and mail another app has marked deleted is hidden
- Editing an event, task or contact no longer loses details added by other apps, and events on CalDAV servers such as Radicale can be edited
- Custom servers: sign-in now works with servers that disable LOGIN or need SCRAM, shared read-only calendars and address books are respected, and contacts from all address books are shown
- Custom servers: server-side filters (Sieve), extra From addresses for an account, and new-mail notifications for folders your server files mail into
- Sign in to any IMAP/SMTP provider from the desktop app. Fixes replies from message tabs breaking threads, lost inline images in drafts, and event exports dropping recurrence
- Find text inside a message with Ctrl+F, undo a delete or archive, keep the app running in the tray, set quiet hours for notifications, and zoom message text
- Fixed crashes with some mail servers, garbled text in older non-UTF-8 email, Delete on servers whose trash is not called Trash, Forward Email sign-in for domains behind another mail filter, and the close-to-tray setting. Browser zoom keys work again in the web app
- Sent copies of mail sent as another Forward Email account through its own outgoing server now go to that account's Sent folder. Custom mail servers no longer cause a connection to Forward Email while App Lock is locked
- Custom mail servers: fixed messages occasionally being sent twice or reported as failed when they were sent, folder renames reported as failed after they worked, missed read/unread changes in very large folders, and saves that hung when the server sent a notice first
- Custom servers: approving a server on your local network now allows only that port, calendar and contacts passwords are never sent to another server without asking, and calendars that sync in parts or reset their sync state no longer lose events or get stuck
- Calendar: recurring events now show at the right time in every time zone, editing a whole series from a later occurrence no longer removes the earlier ones, and moving a series keeps its skipped and edited occurrences
- After switching folders, the message shown in the reader is highlighted in the list and can be clicked again
- In the new layout, when the message list fills the window, the search box now sits in the middle of the list's title row
- New mail is now downloaded as it arrives, so opening it from a notification is immediate instead of taking a few seconds
- Undo is offered only on the notification for the move it undoes, Ctrl+Z inside a form in an email undoes your typing, and undo no longer tries to restore mail from a folder that was just emptied
- On phones, the message toolbar stays on one row, and Print is in the "…" menu
- You can now change "this and following events" in a recurring series. Repeating all-day events show on the right day in every time zone, and a series' end date keeps its last occurrence
- Typing in the Find bar no longer loses letters when you pause between them
- Accounts on your own mail server are no longer signed in again and again with a password the server has refused, and large messages download on slow connections
- Switching accounts while a message is opening no longer asks the other account's server for it, and messages no longer show up twice with no sender in folders on your own mail server
- Weekly events created late in the day no longer repeat on the wrong weekday, and calendars with many repeating events load faster
- With the app closed in a browser, new mail during quiet hours or for a muted account now arrives without sound
- Calendar and contacts servers with a self-signed certificate can now be trusted, like mail servers
- Fixed emails sometimes showing at a fixed height with links that did nothing on Windows _(Desktop)_
- Allow the email frame script from an opaque origin _(Desktop)_
- Account avatars use the profile name
- Read the iOS certificate secrets the release workflow uses
- Let the sign-in screen scroll, and the secret scan pass
- Keep the terminal client on the classic layout _(Terminal)_
- Never send another provider's password to Forward Email, and pull test images through a mirror
- Update unread badges in demo mode, and fix the desktop tests on macOS and Windows
- Load the extension's development build, and stop the test when it is not loaded
- One-click Select all, rails on every page, Gmail folders, extension updates, and reported issues
- The AI Assistant's model is now picked from one list, its Settings entry is named in every language, and a model server that does not offer chat says why
- The AI Assistant works with models that think before they answer, and a saved API key is only ever sent to the address it was entered for
- All inboxes now shows new mail from every account as it arrives, keeps its rows while a message opens, and loads faster with fewer requests
- Fixed an email that could stay blank in the Windows app. The demo now includes a few tasks
- Search shows matching messages as you type, and tapping one opens it _(Android, iOS)_
- A search still running when the account switches no longer comes back over the new inbox
- Open a notification's message after signing in, and fix the desktop tasks and terminal sort tests
- AI reply drafts keep their numbering and no longer drop the model's notes on what to check
- Faster account lookup, CI on every platform, new layout regressions, patched dependencies
- Security, accounts, compose, calendar, search, transfer and platform fixes
- Give the keyboard back to the message when a reply is discarded _(Terminal)_
- Column menu that closed when pressed, and the AI button over the tasks Add field
- Fatal screen over a working app on Android, demo notification prompt, and right-to-left width on iPhone _(Android, iOS)_
- Delete or move a message that is still being moved
- Answer on iPhones and Safari before 17.4
- A short drag on a row no longer opens it on iPhone _(Android, iOS)_
- ? opens the shortcut list on every page and keyboard
- Swipe back from a message on iPad with the folder list open _(Android, iOS)_
- Pass the Rust audit after the zbus advisories of 26 and 29 December
- Finish Sign in with Google when its server closes without close_notify
- macOS notifications, Google calendar, engine stack overflow
- Zbus advisory of 31 December, tests that broke at New Year

## 1.2.7 (2026-12-10)

### New

- Print a message on a page of its own, with the print dialog

### Fixes

- Build the App Store release with Xcode 27 and the iOS 27 SDK _(iOS)_
- Build offline with pnpm 10 and current sources

## 1.2.6 (2026-12-09)

### Fixes

- Say "spam", not "junk", for the spam shortcuts and folder setting
- Report spam on the next message right away, bulk Report spam

## 1.2.5 (2026-12-08)

### Fixes

- Compose keeps its sender and draft account across account switches, close classic divider gap

## 1.2.4 (2026-12-04)

### Fixes

- Restore locked Prettier formatting, guard checks, fit pictures

## 1.2.3 (2026-12-04)

### Fixes

- Shortcuts after a click in an email, Ctrl+Enter sends, reply caret at top, one message per Delete, pictures in the terminal, spam reports with their original
- Draw a message's pictures at their size, and grow the message to hold them _(Terminal)_
- Fixed linting

## 1.2.2 (2026-12-03)

### Fixes

- Ignore plain text quoted lines in attachment reminder (#175)
- Right-clicking or Control-clicking a folder on desktop now opens a native menu that stays open

## 1.2.1 (2026-12-02)

Bug fixes and performance improvements.

## 1.2.0 (2026-12-02)

### New

- New optional "Layout preview" in Settings > Appearance gives the desktop
- Layout preview: the window can be dragged from the top edge on every screen, Send and its options are one button, and labels can be edited from the sidebar

### Fixes

- Write the reported message's date as a date
- Swipe across days changes the month on phones

## 1.1.0 (2026-11-29)

### New

- Decrypt and sign with a YubiKey or smartcard through the system GnuPG (#149)
- Make the global shortcut configurable (#146) _(Desktop)_
- Customizable quick action buttons in the message view (#165)
- Message details colour SPF, DKIM and DMARC by result and show the message size. A new Reading setting chooses what opens after you archive, delete or move a message

### Fixes

- Keep decrypted mail off disk unless App Lock is on (#148)
- Secret-scan job
- Show messages from before September 2001 in their real year (#153)
- Undo send is now reliable when the app is in the background or open in more than one tab
- Require a native confirmation before the app may use GnuPG
- Bound the session decrypt cache and keep encrypted subjects out of the search index
- Signatures checked through GnuPG now show as verified only for keys you trust in your keyring
- Show an encrypted message's real subject in the reader when App Lock is off
- Draw Reply in the terminal client's quick action bar and fix the CLI tests
- Signing in with an address at an internationalized domain (such as præstehaven.dk) now works in the iOS and desktop apps
- Let Dependabot update Cargo again and skip the two patched npm packages
- Pin tauri to the vendored version so lockfile updates cannot drop it

## 1.0.14 (2026-11-21)

### Fixes

- Sent messages keep the spacing they had in the composer

## 1.0.13 (2026-11-20)

### Fixes

- Put the mobile entry point back on run() _(Android, iOS)_

## 1.0.12 (2026-11-20)

### Fixes

- Sign terminal client updates, harden the release workflows
- Relaunch an app whose page wedges while it loads
- Events made after 11 PM end the next day
- Rerun failed WebView specs once
- Keyboard shortcuts work as soon as the mailbox shows
- Stop the CLI tests hanging CI
- Tooltips on the message toolbar no longer hide behind the subject, the right-click menu opens at the pointer, links show the hand pointer, the reading pane keeps its width, spell check is on by default on macOS, and new contacts sync to Apple Contacts
- Sent mail keeps its formatting

## 1.0.11 (2026-11-12)

### New

- Message format, catch-all From, filters on existing mail, notification privacy

### Fixes

- Sent recipients in compose, keyboard-safe dialogs, form validation
- Relaunch a wedged app quickly, and never race the retry

## 1.0.10 (2026-11-08)

### Fixes

- Removed png
- Encrypted messages no longer show a paperclip unless they contain a real attachment

## 1.0.9 (2026-11-07)

### New

- One-click unsubscribe (RFC 8058) from the reader

### Fixes

- Gestures on tablets, tablet compose, iPad window controls _(Android, iOS)_

## 1.0.8 (2026-11-07)

### Fixes

- Stop a wedged app before relaunching it

## 1.0.7 (2026-11-07)

### Fixes

- Send timeout for large messages, Cc in forwards, writing direction

## 1.0.6 (2026-11-07)

### Fixes

- Keep the original HTML only for quotes the editor inserted

## 1.0.5 (2026-11-07)

### Fixes

- Harden PGP signature verification, body and dialog rendering

## 1.0.4 (2026-11-06)

### Fixes

- Fewer requests while mail arrives in bursts

## 1.0.3 (2026-11-05)

### Fixes

- Switching folders and returning to the app is faster and uses less data, while changes made by others in a shared inbox still appear right away
- Messages read or changed on another device while this one was closed now show their current state, including older messages
- Opening a folder the socket kept current sends no request
- Opening a folder you looked at recently no longer downloads its message list again

## 1.0.2 (2026-11-05)

### Fixes

- iOS scene, sync totals and priority, account auth, icon labels

## 1.0.1 (2026-11-05)

### Fixes

- The desktop app no longer switches to another account when you return to it after it has been idle or asleep
- Offline message caching picks up again on its own after the server has been slow, without restarting the app
- Keep lightweight lists on for pages without senders

## 1.0.0 (2026-11-02)

### Fixes

- Filters that forward a copy of a message can be saved again, and forwarded messages now stay in your inbox

## 0.16.1 (2026-10-31)

### Fixes

- Label and move menus no longer hide behind a message's attachments, and reopening a draft no longer adds your signature above its text

## 0.16.0 (2026-10-29)

### New

- Desktop now protects saved passwords and PGP keys with your system
- Create PGP keys, see verified signatures, and sign without encrypting
- Remote images are blocked by default; allow them per message or per sender
- Signed (not encrypted) PGP mail now shows whether its signature checks
- Unsubscribe from lists, block senders, and see warnings on suspicious senders

### Fixes

- On desktop, email content is now fully isolated from the app
- Keep email frames working on older WebKit _(Desktop)_
- Recover from stale chunks on WebKit

## 0.15.12 (2026-10-26)

### Fixes

- Relaunch the app when its WebView stops answering
- Credit the original sender in desktop reply quotes

## 0.15.11 (2026-10-26)

### Fixes

- Harden compose, sanitizer, calendar and desktop links

## 0.15.10 (2026-10-25)

### Fixes

- Clearing saved keys keeps you signed in and removes what they decrypted

## 0.15.9 (2026-10-24)

### Fixes

- Stop the page dying at launch, and cut memory use while reading _(iOS)_

## 0.15.8 (2026-10-22)

### Fixes

- Fixed a signed-out account's search data being

## 0.15.7 (2026-10-22)

### Fixes

- Stop iOS page reloads, keep list position, land on inbox after account switch _(Android, iOS)_

## 0.15.6 (2026-10-22)

### New

- Send reports to support from the apps, and report memory, storage and reloads

## 0.15.5 (2026-10-20)

### Fixes

- Manage each event of a series, delete on mobile, native date and time fields

## 0.15.4 (2026-10-20)

### New

- Add mark as read setting and stop search marking results read

## 0.15.3 (2026-10-19)

### Fixes

- Archiving, deleting and moving mail no longer makes messages
- Long message lists stay responsive when starring,
- Reported spam now goes to your Spam folder when you
- Links in the compose window are easier to read in dark mode
- Fixed emails sometimes opening blank or cut off at the top

## 0.15.2 (2026-10-16)

### New

- New Power User density shows one message per

## 0.15.1 (2026-10-16)

### Fixes

- Fixed the macOS app quitting unexpectedly
- Fixed the app crashing repeatedly a few seconds after

## 0.15.0 (2026-10-16)

### New

- Right-click a contact (or Command-click on a Mac) to email,

### Fixes

- Folder unread counts now match across devices, and emails read on another device show as read
- Fixed unread counts that differed between devices,
- Fixed new encrypted messages showing a loading

## 0.14.32 (2026-10-14)

### Fixes

- If the app keeps going blank right after it opens, it now shows a troubleshooting page with diagnostics and a reset, instead of reloading forever _(Desktop)_
- New Help > Troubleshooting menu item _(Desktop)_
- Turning off App Lock no longer hangs on a large mailbox. Cached mail
- Tapping a new-mail notification now opens the message, including _(iOS)_
- New mail no longer shows two notifications when push is set up _(iOS)_
- New mail for another signed-in account now shows a notice that names the
- Accounts added with an API key no longer get stuck when opening a
- Tapping a notification after the app was closed no longer crashes it, and opens the right email _(iOS)_

## 0.14.31 (2026-10-12)

### Fixes

- The app no longer shows a blank screen while it starts
- No more white flash when opening the app in dark mode _(iOS)_

## 0.14.30 (2026-10-11)

### Fixes

- Conversations stay together and match Thunderbird and other mail apps. Most noticeable on mobile, where replies could split into separate threads
- Replies to an email you sent now join the same conversation as your Sent copy
- Replying from an account that isn't on screen still marks the original email as replied
- A send retried after a dropped connection no longer shows as failed when the email already went out
