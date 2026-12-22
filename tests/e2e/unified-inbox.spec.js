import { expect, test } from '@playwright/test';
import {
  LAYOUTS,
  expectCurrentAccount,
  switchAccount,
  useLayout,
} from '../fixtures/mailbox-helpers.js';
import { mockApi } from './mockApi.js';
import {
  buildMessage,
  installAccountServers,
  installMockSocket,
  openMailbox,
  row,
} from '../fixtures/state-helpers.js';

// All inboxes: the inbox of every signed-in account in one list. Each account
// here has its own server, picked by the credentials a request carries, so a
// request made as the wrong account shows up in the wrong server's log.

const ALEX = { email: 'alex@example.com', password: 'alex-Pa55word' };
const SUPPORT = { email: 'support@example.org', password: 'support-Pa55word' };
const basic = ({ email, password }) =>
  `Basic ${Buffer.from(`${email}:${password}`).toString('base64')}`;

// buildMessage(n) is n minutes old, so the two inboxes interleave: Alex has
// the odd minutes, Support the even ones. Both have a message with the id
// "same-id", as two mailboxes on different servers can.
const ALEX_MAIL = [
  buildMessage(1, { id: 'alex-1', subject: 'Alex 1', unread: true }),
  buildMessage(3, { id: 'alex-3', subject: 'Alex 3' }),
  buildMessage(5, { id: 'alex-5', subject: 'Alex 5' }),
  buildMessage(7, { id: 'same-id', subject: 'Alex 7' }),
];
const SUPPORT_MAIL = [
  buildMessage(2, { id: 'support-2', subject: 'Support 2', unread: true }),
  buildMessage(4, { id: 'support-4', subject: 'Support 4', unread: true }),
  buildMessage(6, { id: 'support-6', subject: 'Support 6' }),
  buildMessage(8, { id: 'same-id', subject: 'Support 8' }),
];
const MERGED = [
  'Alex 1',
  'Support 2',
  'Alex 3',
  'Support 4',
  'Alex 5',
  'Support 6',
  'Alex 7',
  'Support 8',
];

async function signIn(page, accounts) {
  await mockApi(page);
  const socket = await installMockSocket(page);
  const servers = await installAccountServers(
    page,
    Object.fromEntries(
      accounts.map(({ account, messages }) => [
        account.email,
        { password: account.password, messages },
      ]),
    ),
  );
  const sends = [];
  await page.route('**/v1/emails**', async (route) => {
    const request = route.request();
    if (request.method() !== 'POST') return route.fallback();
    sends.push({ auth: request.headers().authorization, body: request.postDataJSON() });
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"id":"sent-1"}' });
  });
  await page.addInitScript(
    (list) => {
      // No offer to become the default mail app: its banner comes up two
      // seconds in and lies over the last rows of the list.
      try {
        delete Navigator.prototype.registerProtocolHandler;
      } catch {
        // not configurable here
      }
      try {
        localStorage.setItem(
          'webmail_accounts',
          JSON.stringify(
            list.map((a) => ({ email: a.email, aliasAuth: `${a.email}:${a.password}` })),
          ),
        );
        if (!localStorage.getItem('webmail_email')) {
          localStorage.setItem('webmail_email', list[0].email);
          localStorage.setItem('webmail_alias_auth', `${list[0].email}:${list[0].password}`);
        }
      } catch {
        // sandboxed email frame
      }
    },
    accounts.map(({ account }) => account),
  );
  return { servers, sends, socket };
}

const twoAccounts = (page) =>
  signIn(page, [
    { account: ALEX, messages: ALEX_MAIL },
    { account: SUPPORT, messages: SUPPORT_MAIL },
  ]);

const inDesktopLook = (page) =>
  page.evaluate(() => document.documentElement.hasAttribute('data-layout-preview'));

// The entry: first on the account rail, or first in the account menu of the
// classic layout and of a phone's drawer.
async function unifiedEntry(page, isMobile) {
  if (!isMobile && (await inDesktopLook(page))) return page.getByTestId('account-rail-unified');
  const sidebar = page.getByTestId('mailbox-sidebar');
  if (isMobile) await page.getByLabel('Toggle sidebar').click();
  await sidebar.locator('[data-fe-account] > button').first().click();
  await expect(page.locator('.fe-account-menu')).toBeVisible();
  return page.getByTestId('account-menu-unified');
}

async function closeAccountMenu(page) {
  const menu = page.locator('.fe-account-menu');
  if (await menu.isVisible()) {
    await menu.locator('xpath=preceding-sibling::*[@role="presentation"][1]').click();
    await expect(menu).toBeHidden();
  }
}

// The message list while it shows All inboxes: the mailbox's own list pane.
const panel = (page) => page.locator('[data-testid="message-list-pane"][data-unified]');
const unifiedRow = (page, subject) =>
  panel(page).getByTestId('message-row').filter({ hasText: subject });
// The rows in order, by the subject each fixture message has.
const SUBJECT_OF = new Map(
  [
    [ALEX, ALEX_MAIL],
    [SUPPORT, SUPPORT_MAIL],
  ].flatMap(([account, mail]) => mail.map((m) => [`${account.email}|${m.id}`, m.subject])),
);
const subjects = async (page) =>
  (
    await panel(page)
      .getByTestId('message-row')
      .evaluateAll((rows) => rows.map((r) => `${r.dataset.account}|${r.dataset.latestMessageId}`))
  ).map((key) => SUBJECT_OF.get(key) || key);
const reader = (page) => page.locator('.fe-reader');
const backToList = (page) => reader(page).getByRole('button', { name: /^Back/ }).first().click();
const unreadOf = (locator) => locator.getAttribute('data-unread');

test.describe('All inboxes', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop layouts; the phone has its own tests below');

  for (const layout of LAYOUTS) {
    test(`shows a message of another account in place, and acts on it there (${layout})`, async ({
      page,
    }) => {
      test.setTimeout(90_000);
      await useLayout(page, layout);
      const { servers, sends } = await twoAccounts(page);
      await openMailbox(page, 'Alex 1');
      // Nothing is asked of the other account until the list is opened.
      expect(servers[SUPPORT.email].requests({ method: 'GET', path: '/v1/messages' })).toEqual([]);

      const entry = await unifiedEntry(page, false);
      await expect(entry).toBeVisible();
      await entry.click();
      await closeAccountMenu(page);

      // One list, newest first, from both accounts, in the mailbox's own list.
      await expect(panel(page)).toBeVisible();
      await expect.poll(() => subjects(page), { timeout: 15_000 }).toEqual(MERGED);
      await expect(page.getByTestId('unified-summary')).toContainText('2 accounts');
      await expect(page.getByTestId('list-title')).toContainText('All inboxes');

      // Each row says whose it is, in that account's letters and colour.
      await expect(unifiedRow(page, 'Alex 3')).toHaveAttribute('data-account', ALEX.email);
      await expect(unifiedRow(page, 'Support 4')).toHaveAttribute('data-account', SUPPORT.email);
      await expect(unifiedRow(page, 'Alex 3').getByTestId('row-account')).toContainText('AL');
      await expect(unifiedRow(page, 'Support 4').getByTestId('row-account')).toContainText('SU');
      await expect(unifiedRow(page, 'Support 4').getByTestId('row-account')).toContainText(
        `in ${SUPPORT.email}`,
      );
      // The other inbox was listed with its own credentials.
      const listed = servers[SUPPORT.email].requests({ method: 'GET', path: '/v1/messages' });
      expect(listed.length).toBeGreaterThan(0);
      expect(listed.every((each) => each.auth === basic(SUPPORT))).toBe(true);
      expect(listed.every((each) => each.params.folder === 'INBOX')).toBe(true);

      // Opening a message of the other account shows it here. The account on
      // screen stays Alex, and the list stays All inboxes.
      await unifiedRow(page, 'Support 4').click();
      await expect(reader(page).getByText('Support 4').first()).toBeVisible({ timeout: 20_000 });
      await expect(page).toHaveURL(/#INBOX\/support-4$/);
      expect(await page.evaluate(() => localStorage.getItem('webmail_email'))).toBe(ALEX.email);
      await expect(page.getByText(/Switched to/)).toHaveCount(0);
      if (await inDesktopLook(page)) {
        await expect(page.getByTestId('account-rail-unified')).toHaveAttribute(
          'aria-pressed',
          'true',
        );
        await expect(page.getByTestId('account-rail').locator('[aria-current="true"]')).toHaveCount(
          0,
        );
      }
      // It was read on its own server, as its own account, and nowhere else.
      await expect.poll(() => servers[SUPPORT.email].get('support-4').flags).toContain('\\Seen');
      const read = servers[SUPPORT.email].changesFor('support-4');
      expect(read.length).toBeGreaterThan(0);
      expect(read.every((change) => change.auth === basic(SUPPORT))).toBe(true);
      expect(servers[ALEX.email].log.filter((e) => e.method !== 'GET')).toEqual([]);
      // Its body was asked of its own server.
      expect(
        servers[ALEX.email].requests({ method: 'GET', path: '/v1/messages/support-4' }),
      ).toEqual([]);

      // A reply goes out from the account the message belongs to.
      await reader(page).getByRole('button', { name: 'Reply', exact: true }).click();
      const editor = page.locator('[contenteditable="true"]').first();
      await expect(editor).toBeVisible();
      await editor.click();
      await page.keyboard.type('Thanks, on it.');
      await page.getByRole('button', { name: 'Send', exact: true }).first().click();
      await expect.poll(() => sends.length, { timeout: 15_000 }).toBeGreaterThan(0);
      expect(sends[0].auth).toBe(basic(SUPPORT));
      expect(JSON.stringify(sends[0].body.from)).toContain(SUPPORT.email);
      expect(JSON.stringify(sends[0].body.from)).not.toContain(ALEX.email);
      expect(await page.evaluate(() => localStorage.getItem('webmail_email'))).toBe(ALEX.email);

      // Back from the message is back to the combined list, which shows it
      // as read now.
      if (!(await panel(page).isVisible())) await backToList(page);
      await expect(panel(page)).toBeVisible();
      await expect.poll(() => subjects(page)).toEqual(MERGED);
      expect(await unreadOf(unifiedRow(page, 'Support 4'))).toBe('false');
      expect(await unreadOf(unifiedRow(page, 'Support 2'))).toBe('true');

      // The two messages with the same id: each opens as its own account's.
      await unifiedRow(page, 'Support 8').click();
      await expect(reader(page).getByText('Support 8').first()).toBeVisible({ timeout: 20_000 });
      await expect(reader(page).getByText('Alex 7')).toHaveCount(0);

      // Deleting it takes it off the combined list, and off its own server
      // only: Alex's message with that id stays.
      await reader(page).getByRole('button', { name: 'Delete', exact: true }).first().click();
      await expect
        .poll(() => subjects(page), { timeout: 15_000 })
        .toEqual(MERGED.filter((subject) => subject !== 'Support 8'));
      await expect.poll(() => servers[SUPPORT.email].get('same-id')?.folder_path).not.toBe('INBOX');
      expect(servers[ALEX.email].get('same-id').folder_path).toBe('INBOX');
      expect(servers[ALEX.email].log.filter((e) => e.method !== 'GET')).toEqual([]);
      if (!(await panel(page).isVisible())) await backToList(page);

      // Closing it gives the account's own inbox back.
      await page.getByTestId('unified-close').click();
      await expect(panel(page)).toHaveCount(0);
      await expect(row(page, 'Alex 1')).toBeVisible();
      await expect(row(page, 'Support 2')).toHaveCount(0);
    });
  }

  test('an invite to the other account is answered from it, and adds nothing to this one', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const invite = (n, title) =>
      buildMessage(n, {
        id: `invite-${n}`,
        subject: title,
        has_attachment: true,
        raw: [
          'From: Dana <dana@example.org>',
          `To: ${SUPPORT.email}`,
          `Subject: ${title}`,
          'MIME-Version: 1.0',
          'Content-Type: multipart/mixed; boundary="b"',
          '',
          '--b',
          'Content-Type: text/plain; charset=utf-8',
          '',
          `Please join ${title}.`,
          '--b',
          'Content-Type: text/calendar; charset=utf-8; method=REQUEST; name="invite.ics"',
          'Content-Disposition: attachment; filename="invite.ics"',
          '',
          'BEGIN:VCALENDAR',
          'VERSION:2.0',
          'METHOD:REQUEST',
          'BEGIN:VEVENT',
          `UID:invite-${n}@example.org`,
          'DTSTAMP:20261101T090000Z',
          'DTSTART:20261203T150000Z',
          'DTEND:20261203T160000Z',
          `SUMMARY:${title}`,
          'ORGANIZER:mailto:dana@example.org',
          `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${SUPPORT.email}`,
          'END:VEVENT',
          'END:VCALENDAR',
          '--b--',
          '',
        ].join('\r\n'),
      });
    const { sends } = await signIn(page, [
      { account: ALEX, messages: ALEX_MAIL },
      { account: SUPPORT, messages: [invite(2, 'Planning'), invite(4, 'Budget')] },
    ]);
    await openMailbox(page, 'Alex 1');
    await (await unifiedEntry(page, false)).click();
    await closeAccountMenu(page);
    await unifiedRow(page, 'Planning').click();

    const yes = reader(page).getByRole('button', { name: 'Yes', exact: true });
    await expect(yes).toBeVisible({ timeout: 20_000 });
    await expect(reader(page).getByRole('button', { name: 'Add to calendar' })).toHaveCount(0);
    await expect(
      reader(page).getByRole('button', { name: 'Save event file (.ics)' }),
    ).toBeVisible();
    await yes.click();
    await expect.poll(() => sends.length, { timeout: 15_000 }).toBe(1);
    expect(sends[0].auth).toBe(basic(SUPPORT));
    expect(JSON.stringify(sends[0].body.from)).toContain(SUPPORT.email);

    // The tasks here are Alex's, so this message is not offered as one.
    await page.getByRole('button', { name: 'Message actions' }).click();
    await expect(page.getByTestId('reader-menu-print')).toBeVisible();
    await expect(page.getByTestId('action-menu-add-task')).toHaveCount(0);
    await page.keyboard.press('Escape');

    // The next invite has an answer of its own to give.
    if (!(await panel(page).isVisible())) await backToList(page);
    await unifiedRow(page, 'Budget').click();
    await expect(reader(page).getByText('Budget').first()).toBeVisible({ timeout: 20_000 });
    await expect(reader(page).locator('[data-slot="card-title"]')).toContainText('Budget');
    await expect(yes).toBeEnabled();
  });

  for (const layout of LAYOUTS) {
    test(`an account left out in Settings leaves the list and the badge (${layout})`, async ({
      page,
    }) => {
      test.setTimeout(90_000);
      await useLayout(page, layout);
      const { servers } = await twoAccounts(page);
      // Each account's unread count is read from its own folder list, which
      // the device has once the account has been opened: Support, then Alex.
      await openMailbox(page, 'Alex 1');
      await switchAccount(page, SUPPORT.email);
      await expect(row(page, 'Support 2')).toBeVisible({ timeout: 15_000 });
      await switchAccount(page, ALEX.email);
      await expect(row(page, 'Alex 1')).toBeVisible({ timeout: 15_000 });

      // The badge: Alex's one unread and Support's two.
      const badge = async () => {
        const entry = await unifiedEntry(page, false);
        const testId = (await inDesktopLook(page))
          ? 'account-rail-unified-badge'
          : 'account-menu-unified-badge';
        return { entry, badge: page.getByTestId(testId) };
      };
      let shown = await badge();
      await expect(shown.badge).toHaveText('3');
      await expect(shown.entry).toHaveAccessibleName(/All inboxes/);
      await shown.entry.click();
      await expect.poll(() => subjects(page), { timeout: 15_000 }).toEqual(MERGED);
      const before = servers[SUPPORT.email].log.length;

      // Settings > General > All inboxes: every account is ticked to begin with.
      await page.goto('/mailbox/settings');
      const settings = page.getByTestId('unified-settings');
      await expect(settings).toBeVisible();
      const box = (email) => settings.locator(`[data-account="${email}"]`);
      await expect(box(ALEX.email)).toHaveAttribute('aria-checked', 'true');
      await expect(box(SUPPORT.email)).toHaveAttribute('aria-checked', 'true');
      await box(SUPPORT.email).click();
      await expect(box(SUPPORT.email)).toHaveAttribute('aria-checked', 'false');
      expect(
        await page.evaluate(() => localStorage.getItem('webmail_unified_inbox_excluded')),
      ).toBe(JSON.stringify([SUPPORT.email]));

      // Its mail is gone from the list, and its unread from the badge.
      await openMailbox(page, 'Alex 1');
      shown = await badge();
      await expect(shown.badge).toHaveText('1');
      await shown.entry.click();
      await expect
        .poll(() => subjects(page), { timeout: 15_000 })
        .toEqual(MERGED.filter((s) => s.startsWith('Alex')));
      await expect(page.getByTestId('unified-summary')).toContainText('1 account');
      // and it is not asked for its mail any more
      await page.waitForTimeout(1000);
      expect(
        servers[SUPPORT.email].log
          .slice(before)
          .filter((e) => e.method === 'GET' && e.path === '/v1/messages'),
      ).toEqual([]);

      // Ticking it again brings its mail back, and the choice outlives a reload.
      await page.goto('/mailbox/settings');
      await box(SUPPORT.email).click();
      await expect(box(SUPPORT.email)).toHaveAttribute('aria-checked', 'true');
      await openMailbox(page, 'Alex 1');
      await (await unifiedEntry(page, false)).click();
      await expect.poll(() => subjects(page), { timeout: 15_000 }).toEqual(MERGED);
    });
  }

  test('new mail in the other account shows at once, and a burst of it is one request', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const { servers, socket } = await twoAccounts(page);
    await openMailbox(page, 'Alex 1');
    await (await unifiedEntry(page, false)).click();
    await expect.poll(() => subjects(page), { timeout: 15_000 }).toEqual(MERGED);
    await expect.poll(() => socket.connectedAs(SUPPORT.email)).toBeGreaterThan(0);
    // The list's own requests. The service worker also syncs every signed-in
    // account's inbox to its cache in the background, on its own schedule
    // (sw-sync.js, which sends no `raw`): those are not counted here.
    const listed = () =>
      servers[SUPPORT.email]
        .requests({ method: 'GET', path: '/v1/messages' })
        .filter((entry) => entry.params.folder === 'INBOX' && entry.params.raw === 'false').length;
    const before = listed();

    // Mail arrives in Support's inbox while Alex is on screen. Its server
    // says so three times in a row, on Support's socket only.
    servers[SUPPORT.email].add(buildMessage(0, { id: 'support-0', subject: 'Support 0' }));
    SUBJECT_OF.set(`${SUPPORT.email}|support-0`, 'Support 0');
    for (let i = 0; i < 3; i += 1) {
      socket.sendTo(SUPPORT.email, { event: 'newMessage', mailbox: 'INBOX', path: 'INBOX' });
    }
    await expect.poll(() => subjects(page), { timeout: 10_000 }).toEqual(['Support 0', ...MERGED]);
    // (and no second request is on its way)
    await page.waitForTimeout(2500);
    expect(listed()).toBe(before + 1);

    // Mail moving in another of Support's folders leaves its inbox alone.
    socket.sendTo(SUPPORT.email, { event: 'flagsUpdated', mailbox: 'Archive', path: 'Archive' });
    await page.waitForTimeout(2500);
    expect(listed()).toBe(before + 1);

    // Closed and opened again soon after, the rows are there at once, from
    // what it has: nobody is asked again. Refresh asks.
    await page.getByTestId('unified-close').click();
    await expect(panel(page)).toHaveCount(0);
    await (await unifiedEntry(page, false)).click();
    await expect.poll(() => subjects(page)).toEqual(['Support 0', ...MERGED]);
    expect(listed()).toBe(before + 1);
    await panel(page).getByRole('button', { name: 'Refresh' }).click();
    await expect.poll(listed).toBe(before + 2);
  });

  // The old list switched the whole app to the account of the message
  // opened. Now nothing switches: no account's rows leave the list, the
  // account on screen stays, and no "Switched to" notice shows.
  test('opening messages of both accounts in turn never switches the account on screen', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await page.addInitScript(() => localStorage.setItem('webmail_layout_mode', 'classic'));
    const { servers } = await twoAccounts(page);
    await openMailbox(page, 'Alex 1');
    await (await unifiedEntry(page, false)).click();
    await expect.poll(() => subjects(page), { timeout: 15_000 }).toEqual(MERGED);

    // The fewest rows on screen at any moment from here on, and every
    // account the app had on screen.
    await page.evaluate(() => {
      const list = document.querySelector('[data-testid="message-list-pane"]');
      const count = () => list.querySelectorAll('[data-testid="message-row"]').length;
      window.__fewestRows = count();
      window.__accountsOnScreen = new Set([localStorage.getItem('webmail_email')]);
      new MutationObserver(() => {
        window.__fewestRows = Math.min(window.__fewestRows, count());
        window.__accountsOnScreen.add(localStorage.getItem('webmail_email'));
      }).observe(document.body, { childList: true, subtree: true, attributes: true });
      window.addEventListener('fe:account-switched', () => (window.__switched = true));
    });

    for (const subject of ['Support 4', 'Alex 3', 'Support 6', 'Alex 5', 'Support 2']) {
      await unifiedRow(page, subject).click();
      await expect(reader(page).getByText(subject).first()).toBeVisible({ timeout: 20_000 });
      await expect(unifiedRow(page, subject)).toHaveAttribute('aria-selected', 'true');
    }
    expect(await page.evaluate(() => window.__fewestRows)).toBe(MERGED.length);
    expect(await page.evaluate(() => [...window.__accountsOnScreen])).toEqual([ALEX.email]);
    expect(await page.evaluate(() => Boolean(window.__switched))).toBe(false);
    await expect(page.getByText(/Switched to/)).toHaveCount(0);
    await expect(page.getByTestId('account-rail-unified')).toHaveAttribute('aria-pressed', 'true');
    // Each body came from its own account's server, and only from there.
    for (const [owner, other, name] of [
      [SUPPORT, ALEX, 'support'],
      [ALEX, SUPPORT, 'alex'],
    ]) {
      const asked = servers[other.email].log.filter((e) =>
        e.path.includes(`/v1/messages/${name}-`),
      );
      expect(asked).toEqual([]);
      expect(
        servers[owner.email].log
          .filter((e) => e.path.includes(`/v1/messages/${name}-`))
          .every((e) => e.auth === basic(owner)),
      ).toBe(true);
    }
  });

  // The sidebar lists every account with its own folders; one opens there.
  test('the sidebar lists every account with its folders, and opens one in its account', async ({
    page,
  }) => {
    await page.addInitScript(() => localStorage.setItem('webmail_layout_mode', 'classic'));
    await twoAccounts(page);
    await openMailbox(page, 'Alex 1');
    await page.getByTestId('account-rail-unified').click();
    await expect.poll(() => subjects(page), { timeout: 15_000 }).toEqual(MERGED);

    const sidebar = page.getByTestId('unified-sidebar');
    await expect(sidebar.getByTestId('unified-sidebar-all')).toBeVisible();
    const accounts = sidebar.getByTestId('unified-sidebar-account');
    await expect(accounts).toHaveCount(2);
    await expect(accounts.nth(0)).toContainText(ALEX.email);
    await expect(accounts.nth(1)).toContainText(SUPPORT.email);
    // Support was never opened here: its server lists its folders.
    const supportFolders = accounts.nth(1).getByTestId('unified-sidebar-folder');
    await expect(supportFolders.first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('sidebar-account')).toContainText('All inboxes');

    // An account folds away, and stays folded.
    await accounts.nth(0).getByRole('button', { name: ALEX.email }).click();
    await expect(accounts.nth(0).getByTestId('unified-sidebar-folder')).toHaveCount(0);

    // A folder opens in its own account and the list gives way to it. The
    // sidebar stays: every account with its folders, the one picked marked.
    const supportInbox = supportFolders.filter({ hasText: /Inbox/i }).first();
    await supportInbox.click();
    await expectCurrentAccount(page, SUPPORT.email);
    await expect(panel(page)).toHaveCount(0);
    await expect(row(page, 'Support 2')).toBeVisible({ timeout: 15_000 });
    await expect(sidebar).toBeVisible();
    await expect(accounts).toHaveCount(2);
    await expect(supportInbox).toHaveAttribute('aria-current', 'true');
    await expect(sidebar.getByTestId('unified-sidebar-all')).not.toHaveAttribute('aria-current');

    // Another account's folder from there, without leaving the sidebar.
    await accounts.nth(0).getByRole('button', { name: ALEX.email }).click();
    await accounts
      .nth(0)
      .getByTestId('unified-sidebar-folder')
      .filter({ hasText: /Inbox/i })
      .first()
      .click();
    await expectCurrentAccount(page, ALEX.email);
    await expect(row(page, 'Alex 1')).toBeVisible({ timeout: 15_000 });
    await expect(sidebar).toBeVisible();

    // All inboxes is one click away in the same sidebar...
    await sidebar.getByTestId('unified-sidebar-all').click();
    await expect.poll(() => subjects(page), { timeout: 15_000 }).toEqual(MERGED);
    // ...and closing it goes back to the one account's own folders.
    await page.getByTestId('unified-close').click();
    await expect(sidebar).toHaveCount(0);
    await expect(page.getByTestId('folder-list')).toBeVisible();
  });

  test('the table view is the mailbox table: same columns, sorted across accounts, opens in place', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await twoAccounts(page);
    await openMailbox(page, 'Alex 1');
    await page.getByTestId('account-rail-unified').click();
    await expect.poll(() => subjects(page), { timeout: 15_000 }).toEqual(MERGED);

    await panel(page).getByTestId('view-menu-toggle').click();
    await page.getByTestId('view-menu').locator('[data-list-style="table"]').click();
    const header = panel(page).getByTestId('message-table-header');
    await expect(header).toBeVisible();
    const cellSubjects = async () =>
      (await panel(page).locator('[data-cell="subject"]').allTextContents()).map((text) =>
        text.trim(),
      );
    await expect.poll(cellSubjects).toEqual(MERGED);

    // The Account column joins the columns by itself the first time.
    await expect(header.locator('[data-column="account"]')).toBeVisible();
    await expect(unifiedRow(page, 'Support 2').locator('[data-cell="account"]')).toHaveText(
      SUPPORT.email,
    );
    // It is a column like any other: unticked in the picker, it stays away.
    await header.getByTestId('column-picker').click();
    const accountBox = page
      .getByTestId('column-picker-menu')
      .locator('[data-picker-column="account"] [role="menuitemcheckbox"]');
    await accountBox.click();
    await expect(header.locator('[data-column="account"]')).toHaveCount(0);
    await accountBox.click();
    await page.keyboard.press('Escape');
    await expect(header.locator('[data-column="account"]')).toBeVisible();

    // A click on a column sorts every account's mail together.
    await header.locator('[data-column="subject"] [data-sort-button]').click();
    await expect.poll(cellSubjects).toEqual([...MERGED].sort());
    await header.locator('[data-column="subject"] [data-sort-button]').click();
    await expect.poll(cellSubjects).toEqual([...MERGED].sort().reverse());
    await header.locator('[data-column="account"] [data-sort-button]').click();
    await expect.poll(async () => (await cellSubjects())[0]).toMatch(/^Alex/);
    await expect.poll(async () => (await cellSubjects()).at(-1)).toMatch(/^Support/);

    await unifiedRow(page, 'Support 4').click();
    await expect(reader(page)).toContainText('Support 4');
    expect(await page.evaluate(() => localStorage.getItem('webmail_email'))).toBe(ALEX.email);

    // Back to the list, still a table; and back to the cards.
    if (!(await panel(page).isVisible())) await backToList(page);
    await expect(panel(page).getByTestId('message-table-header')).toBeVisible();
    await panel(page).getByTestId('view-menu-toggle').click();
    await page.getByTestId('view-menu').locator('[data-list-style="cards"]').click();
    await expect(panel(page).getByTestId('message-table-header')).toHaveCount(0);
  });

  test('has the View menu too: the reading pane goes under the list, and beside it', async ({
    page,
  }) => {
    await twoAccounts(page);
    await openMailbox(page, 'Alex 1');
    await page.getByTestId('account-rail-unified').click();
    await expect.poll(() => subjects(page), { timeout: 15_000 }).toEqual(MERGED);
    const list = page.getByTestId('message-list-pane');
    const pane = page.getByTestId('reader-pane');

    await panel(page).getByTestId('view-menu-toggle').click();
    await page.getByTestId('view-menu').locator('[data-reader-pane="below"]').click();
    await unifiedRow(page, 'Support 4').click();
    await expect(pane).toContainText('Support 4');
    // still All inboxes, the message under it
    await expect(panel(page)).toBeVisible();
    let [l, r] = [await list.boundingBox(), await pane.boundingBox()];
    expect(r.y).toBeGreaterThan(l.y + l.height - 2);
    expect(Math.abs(r.x - l.x)).toBeLessThan(2);

    await panel(page).getByTestId('view-menu-toggle').click();
    await page.getByTestId('view-menu').locator('[data-reader-pane="right"]').click();
    await expect
      .poll(async () => (await pane.boundingBox()).x)
      .toBeGreaterThan((await list.boundingBox()).x + 100);
    [l, r] = [await list.boundingBox(), await pane.boundingBox()];
    expect(Math.abs(r.y - l.y)).toBeLessThan(80);
    await expect(panel(page)).toBeVisible();
  });

  test('beside the reader, the list stays and follows what is done to a message', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    // The three-pane layout: list and reader side by side.
    await page.addInitScript(() => localStorage.setItem('webmail_layout_mode', 'classic'));
    const { servers } = await twoAccounts(page);
    await openMailbox(page, 'Alex 1');
    await page.getByTestId('account-rail-unified').click();
    await expect.poll(() => subjects(page), { timeout: 15_000 }).toEqual(MERGED);

    await unifiedRow(page, 'Support 2').click();
    await expect(reader(page).getByText('Support 2').first()).toBeVisible({ timeout: 20_000 });
    await expect(panel(page)).toBeVisible();
    await expect(unifiedRow(page, 'Support 2')).toHaveAttribute('aria-selected', 'true');
    await expect(unifiedRow(page, 'Support 2')).toHaveAttribute('data-unread', 'false');
    await expect(unifiedRow(page, 'Support 4')).toHaveAttribute('data-unread', 'true');
    await expect.poll(() => servers[SUPPORT.email].get('support-2').flags).toContain('\\Seen');

    // Starred from its row, on its own server.
    await unifiedRow(page, 'Support 6').getByRole('button', { name: 'Star' }).click();
    await expect.poll(() => servers[SUPPORT.email].get('support-6').flags).toContain('\\Flagged');

    // Delete acts on the message in the reader, in its own account, and the
    // reader moves on to the next row of the combined list.
    await page.keyboard.press('Delete');
    await expect
      .poll(() => subjects(page), { timeout: 15_000 })
      .toEqual(MERGED.filter((subject) => subject !== 'Support 2'));
    await expect.poll(() => servers[SUPPORT.email].get('support-2')?.folder_path).not.toBe('INBOX');
    await expect(reader(page).getByText('Alex 3').first()).toBeVisible({ timeout: 20_000 });
    // Undo brings it back to the list, and to its inbox.
    await expect(page.getByRole('button', { name: 'Undo' })).toBeVisible();
    await page.keyboard.press('Control+z');
    await expect.poll(() => servers[SUPPORT.email].get('support-2')?.folder_path).toBe('INBOX');
    await expect.poll(() => subjects(page), { timeout: 15_000 }).toEqual(MERGED);
    // Alex's server heard only about Alex's own mail, and nothing was
    // deleted or moved there.
    const alexChanges = servers[ALEX.email].log.filter((e) => e.method !== 'GET');
    expect(alexChanges.every((e) => e.path.startsWith('/v1/messages/alex-'))).toBe(true);
    expect(alexChanges.some((e) => e.method === 'DELETE' || e.body?.folder)).toBe(false);
    expect(servers[ALEX.email].messages.size).toBe(ALEX_MAIL.length);
  });

  test('switching accounts from the rail goes to that inbox, and the entry comes back at once', async ({
    page,
  }) => {
    await twoAccounts(page);
    await openMailbox(page, 'Alex 1');
    await page.getByTestId('account-rail-unified').click();
    await expect.poll(() => subjects(page), { timeout: 15_000 }).toEqual(MERGED);

    await page.getByTestId('account-rail').locator(`[data-account="${SUPPORT.email}"]`).click();
    await expect(row(page, 'Support 2')).toBeVisible({ timeout: 15_000 });
    await expect(panel(page)).toHaveCount(0);
    await expect(row(page, 'Alex 1')).toHaveCount(0);

    // Back to All inboxes: both accounts' rows again, Support now on screen.
    await page.getByTestId('account-rail-unified').click();
    await expect.poll(() => subjects(page), { timeout: 15_000 }).toEqual(MERGED);
    // The avatar of the account underneath closes it and shows that inbox.
    await page.getByTestId('account-rail').locator(`[data-account="${SUPPORT.email}"]`).click();
    await expect(panel(page)).toHaveCount(0);
    await expect(row(page, 'Support 2')).toBeVisible();
  });

  test('from another page the entry goes to the mailbox and opens the list', async ({ page }) => {
    await twoAccounts(page);
    await openMailbox(page, 'Alex 1');
    await page.getByRole('navigation', { name: 'Sections' }).getByLabel('Settings').click();
    await expect(page).toHaveURL(/\/settings/);
    await page.getByTestId('page-rails').getByTestId('account-rail-unified').click();
    await expect(page).toHaveURL(/\/mailbox(#|$)/);
    await expect.poll(() => subjects(page), { timeout: 15_000 }).toEqual(MERGED);
  });
});

test.describe('All inboxes on a phone', () => {
  test.skip(({ isMobile }) => !isMobile, 'Phone layout');

  test('opens from the drawer, shows a message in place, and back returns to the list', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const { servers } = await twoAccounts(page);
    await openMailbox(page, 'Alex 1');

    const entry = await unifiedEntry(page, true);
    await expect(entry).toBeVisible();
    await entry.click();
    // The drawer closes and the list fills the screen.
    await expect(page.getByTestId('mailbox-sidebar')).toBeHidden();
    await expect.poll(() => subjects(page), { timeout: 15_000 }).toEqual(MERGED);
    const box = await panel(page).boundingBox();
    const viewport = page.viewportSize();
    expect(box.width).toBeGreaterThan(viewport.width - 2);
    // (rows are tall enough to tap)
    expect((await unifiedRow(page, 'Support 2').boundingBox()).height).toBeGreaterThanOrEqual(44);
    await expect(unifiedRow(page, 'Support 2').getByTestId('row-account')).toContainText('SU');

    await unifiedRow(page, 'Support 2').tap();
    await expect(reader(page).getByText('Support 2').first()).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => servers[SUPPORT.email].get('support-2').flags).toContain('\\Seen');
    expect(servers[ALEX.email].log.filter((e) => e.method !== 'GET')).toEqual([]);
    expect(await page.evaluate(() => localStorage.getItem('webmail_email'))).toBe(ALEX.email);

    await page.getByRole('button', { name: 'Back to list' }).click();
    await expect(panel(page)).toBeVisible();
    await expect.poll(() => subjects(page)).toEqual(MERGED);
    await expect(unifiedRow(page, 'Support 2')).toHaveAttribute('data-unread', 'false');

    await page.getByTestId('unified-close').tap();
    await expect(panel(page)).toHaveCount(0);
    await expect(row(page, 'Alex 1')).toBeVisible();
    await expect(row(page, 'Support 2')).toHaveCount(0);
  });

  test('a row is swiped to archive or delete it, in the account it belongs to', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const { servers } = await twoAccounts(page);
    await openMailbox(page, 'Alex 1');
    await (await unifiedEntry(page, true)).click();
    await expect.poll(() => subjects(page), { timeout: 15_000 }).toEqual(MERGED);

    // A real touch, through Chromium's input pipeline, across a row.
    const swipe = async (locator, direction) => {
      const box = await locator.boundingBox();
      const y = box.y + box.height / 2;
      const from = box.x + box.width * (direction === 'right' ? 0.3 : 0.7);
      const to = from + (direction === 'right' ? 220 : -220);
      const cdp = await page.context().newCDPSession(page);
      const send = (type, touchPoints) =>
        cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
      await send('touchStart', [{ x: from, y }]);
      for (let i = 1; i <= 12; i += 1) {
        await send('touchMove', [{ x: from + ((to - from) * i) / 12, y }]);
      }
      await send('touchEnd', []);
      await cdp.detach();
    };

    // Right archives: Support's message goes to Support's Archive.
    await swipe(unifiedRow(page, 'Support 4'), 'right');
    await expect.poll(() => servers[SUPPORT.email].get('support-4').folder_path).toBe('Archive');
    await expect(unifiedRow(page, 'Support 4')).toHaveCount(0);
    // Left deletes: to Support's Trash.
    await swipe(unifiedRow(page, 'Support 6'), 'left');
    await expect.poll(() => servers[SUPPORT.email].get('support-6').folder_path).toBe('Trash');
    await expect(unifiedRow(page, 'Support 6')).toHaveCount(0);

    // Still All inboxes, still Alex underneath, and Alex's server heard nothing.
    await expect(panel(page)).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('webmail_email'))).toBe(ALEX.email);
    expect(servers[ALEX.email].log.filter((e) => e.method !== 'GET')).toEqual([]);
    const changed = servers[SUPPORT.email].log.filter((e) => e.method !== 'GET');
    expect(changed.every((e) => e.auth === basic(SUPPORT))).toBe(true);
  });
});
