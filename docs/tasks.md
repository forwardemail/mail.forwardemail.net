# Tasks

The Tasks page (`/tasks`) and "Add to tasks" in the reader's message actions
menu ("⋯").

## Two views of the same tasks

- **Wide screens (web and desktop):** the Tasks page, with views and lists at
  the left, the tasks in the middle and the task picked at the right
  (`src/svelte/Tasks.svelte`).
- **Phones and narrow windows (the Android and iOS apps, mobile web, and any
  window at or below the drawer breakpoint):** `/tasks` opens the tasks tab
  in Calendar, which keeps Calendar's own page around it. The tab shows the
  same tasks in one column (`components/tasks/TasksCompact.svelte`): the
  views as chips along the top, a list picker, rows sized for a finger, and
  the add field at the bottom. A task opens in a sheet from the bottom of the
  screen. A desktop window narrowed with the page open moves to the tab.

Both use the same views (`src/utils/tasks/task-views.ts`) and the same editor
(`components/tasks/TaskEditor.svelte`, as a pane or a sheet), which adds
Today, Tomorrow and Next week buttons for moving a task on. On a phone "Add to
tasks" in the reader opens as a sheet too, and selected text gets no "Add as
task" bubble: the system's own selection menu is there.

## Where tasks live

A task is a VTODO (RFC 5545 section 3.6.2) in one of the account's calendars,
read and written through the same calendar backend as Calendar
(`src/backends/calendar.ts`): the Forward Email API, or the CalDAV server of an
account on another provider. A list on the page is a calendar that takes tasks
(one whose server does not say `has_vtodo: false`). Nothing is stored anywhere
else, so the same tasks show in Calendar's tasks tab and in other CalDAV apps
(Apple Reminders, Thunderbird, Tasks.org).

What the page writes, and where:

| Field        | iCalendar                                                                                       |
| ------------ | ----------------------------------------------------------------------------------------------- |
| Title, notes | `SUMMARY`, `DESCRIPTION`                                                                        |
| Due day      | `DUE;VALUE=DATE:20261219` (a calendar day, never moved by a time zone)                          |
| Due time     | `DUE;TZID=…` with its `VTIMEZONE`, or `DUE:…Z` on a device in UTC                               |
| Done         | `STATUS:COMPLETED`, `PERCENT-COMPLETE:100`, `COMPLETED`                                         |
| Priority     | `PRIORITY` 1 (high), 5 (medium), 9 (low); 1 to 4 and 6 to 9 from other apps read as high or low |
| Reminder     | the first `VALARM`, `TRIGGER;RELATED=END:-PT{n}M`                                               |
| The email    | `URL:mid:<Message-ID>` (RFC 2392) and `X-FORWARDEMAIL-EMAIL-FOLDER`, `-ID`, `-SUBJECT`, `-FROM` |

An edit is merged into the stored object (`mergeEditedIcal` in
`src/utils/ical-merge.ts`, with `only` for the fields above and `also` for the
email properties), so what the page does not show is kept: subtasks
(`RELATED-TO`), categories, repeat rules, other apps' X- properties. The email
link is only decided by an edit that sets one, so an edit never drops it.

## The email link

The `mid:` URL names the message by its Message-ID wherever it is filed; the
folder and server id open it without a search, and the subject and sender show
on the task when the message is not on this device. "Open email" looks for
the message on this device by id, then by Message-ID
(`src/utils/tasks/task-email.ts`), and opens `/mailbox#FOLDER/ID`.

The reader marks messages that have a task (a strip under the header, a mark
on the list row) from the copy of the tasks kept on this device. Opening the
mailbox asks the server for nothing; the copy is refreshed when the Tasks page
or "Add to tasks" loads the tasks.

## Reading dates

All on the device (`src/utils/tasks/task-dates.ts`), nothing is sent anywhere:

- The quick-add field takes `today`, `tomorrow`, weekdays (`friday`,
  `next tue`; `sun`, `sat` and `wed` only after `on` or `next`, as they are
  words too), `next week`, `in 3 days`, `dec 20` or `20 dec`, times (`3pm`,
  `at 9:30`, `15:00`), `#list` and `!high`, `!med`, `!low`. Words it does
  not understand stay in the title.
- "Add to tasks" offers the first deadline the email states: "by end of day",
  "EOD", "by Friday", "due tomorrow", "no later than January 5th",
  "Deadline: 20 December", "before next week". A date mentioned in passing
  ("we met on Monday") is not a deadline.

## Selecting text in an email

The email frame is sandboxed, so the reader cannot read a selection in it. The
frame's runtime (`public/email-iframe.js`) posts a `selection` message with
the selected text (at most 500 characters) and its box when a selection ends,
and once more when it is cleared. `EmailIframe.svelte` accepts it only with the
document's token, as it does a key press: the email's own content cannot send
one. The reader shows "Add as task" beside the selection. No CSP change.

## Changes and failures

Changes show at once and are rolled back with a toast when the server refuses
them (`src/stores/tasksStore.ts`). Writes to one task run in order, so a quick
tick and untick reach the server in that order. Moving a task to another list
adds it there and then deletes it from the first: the calendar backend has no
move for a single object.

The page reads the server again when it is opened (at most once a minute), when
Refresh is pressed, and when a calendar changes elsewhere (the
`fe:calendar-event-changed` and `fe:calendar-changed` events from the
WebSocket).

The tasks view and Calendar keep each other current. A change saved in the
tasks view sends `webmail:calendar-events-changed` with `source: 'tasks'`;
Calendar reads its events again if it is on screen (it does when shown
otherwise), which also schedules the task's reminder. Calendar's own writes go
through `watchCalendarWrites`, which marks the tasks copy stale, so the next
look at the tasks reads the server again.

The copy kept on this device is stored under a `calendar_events_` key, so it is
sealed while App Lock is on and removed with the account like Calendar's.

## Not yet

- Reminders are scheduled by Calendar when it loads (`refreshTaskReminders`).
  On a phone the tasks tab is in Calendar, so they are scheduled there; a
  reminder set on the wide Tasks page goes off once Calendar has been opened.
- No subtasks, and no editing of repeat rules (a repeating task says so).
- The text is English only, as Contacts' is.
- No swipe on a task row yet (the Next week button in the sheet does what a
  swipe to snooze would).
- Calendar's tasks tab on a wide screen is the older list; the Section
  switcher and the mailbox links go to the Tasks page there instead.
