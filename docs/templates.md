# Templates

Messages the user writes often, kept on the device and used again from the
composer. Settings > Templates holds the list.

## What a template is

`src/utils/templates.ts` has the type, the limits (100 templates, 20,000
characters each) and everything that needs no storage and no page;
`template-html.ts` beside it cleans and searches the HTML. A template is sanitized
HTML without pictures, style sheets and quotes, a name, an optional `/shortcut`, an optional subject and
optionally the one account it is for.

The parts that change each time are **blanks**, plain text in the message:
`⟦day⟧`. Because they are text, they survive a saved draft, the switch to plain
text and the desktop compose window. `src/utils/template-blanks.ts` draws them
as chips with ProseMirror decorations, so the chip itself is never in the
message. `⟦@first_name⟧` and `⟦@today⟧` are filled in when the template is
used; a first name that is not known becomes an ordinary blank, and so does one
that could not be filled in because only part of it is formatted.

Only the user's own text counts. A blank in the signature or the quoted message
is left alone (`editorOwnEnd` in `src/utils/ai/compose-edit.ts`).

## In the composer

- The Templates button, or `/` at the start of an empty line, opens the list
  (`TemplateMenu.svelte`). On a phone it is in the message's menu.
- Tab and Shift+Tab go between blanks. Without blanks Tab keeps its meaning.
- Send and Schedule send stop when a blank is left, in the subject too. "Send
  anyway" sends it as `[day]`.
- The subject is filled in only when it is empty and the message is not a reply.

## Where they are kept

The device setting `mail_templates` (`src/stores/templatesStore.ts`).

- **Sync to another device (QR):** both lists are merged and the last edit of a
  template wins. Templates kept for an account that is not in the code stay
  behind. Past 16 KB they stay behind, so the code still scans; Export
  and Import move any number by file. A file never names the user's accounts.
- **Signing out** of an account removes the templates kept for that account.
  The last sign-out removes all of them.
- **Desktop compose window:** gets the list from the main window and sends a
  saved template back, because its storage can be separate on Windows.

## With the AI Assistant

Both need the compose help to be on for the account, send nothing until the
button is pressed, and change nothing until Accept (`src/utils/ai/template-ai.ts`):

- **Fill from this email** (a reply with blanks): the model gets the quoted
  email and the draft, and answers with values for the named blanks. Anything
  else in the answer is dropped, so the words of the template cannot change.
- **Suggest blanks** (template editor): only words that are really in the
  message are offered.

## First run

After the first sign-in on a device, `src/svelte/FirstRun.svelte` goes through
appearance, notifications and privacy, then offers the tour
(`components/Tour.svelte`, stops in `src/utils/tour.ts`). `first_run`
(`src/stores/firstRun.ts`) remembers it on the device, also after the last
sign-out. Devices that were signed in before this existed never see it; the
tour can be replayed from Settings > About & Help. The demo and the terminal
client have no setup.

A test that signs in through the form has to set `webmail_first_run` to `done`
(`skipFirstRun` in `tests/fixtures/mailbox-helpers.js`), or the setup dialog
lies over the mailbox.
