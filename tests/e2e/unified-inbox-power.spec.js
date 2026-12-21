import { expect, test } from '@playwright/test';
import { buildMessage } from '../fixtures/state-helpers.js';
import {
  account,
  accountOnScreen,
  basic,
  changes,
  check,
  openAllInboxes,
  panel,
  reader,
  rowKeys,
  signIn,
  unifiedRow,
} from '../fixtures/unified-helpers.js';

// All inboxes when things go wrong or get busy: an account that cannot be
// reached, accounts coming and going, mail arriving in bursts, the same
// message in two accounts, a message another device already moved, five
// accounts, very long subjects, and fast switching between views.

const NAMES = [
  'alex@example.com',
  'support@example.org',
  'sales@example.net',
  'ops@example.net',
  'billing@example.org',
];
const [ALEX, SUPPORT, SALES, OPS, BILLING] = NAMES.map(account);
const FIVE = [ALEX, SUPPORT, SALES, OPS, BILLING];
const nameOf = (owner) => owner.email.split('@')[0];

// Account `index` of `count` has every count-th minute: the inboxes interleave.
const mailOf = (owner, index, count, each = 4) =>
  Array.from({ length: each }, (_, i) => {
    const n = i * count + index + 1;
    return buildMessage(n, {
      id: `${nameOf(owner)}-${n}`,
      subject: `${nameOf(owner)} ${n}`,
      unread: i % 2 === 0,
    });
  });
const accountsWithMail = (owners, each) =>
  owners.map((owner, index) => ({
    account: owner,
    messages: mailOf(owner, index, owners.length, each),
  }));
const rows = (page) => panel(page).getByTestId('message-row');
const rail = (page, owner) =>
  page.getByTestId('account-rail').locator(`[data-account="${owner.email}"]`);
const ownRow = (page, subject) =>
  page
    .locator('[data-testid="message-list-pane"]:not([data-unified]) [data-testid="message-row"]')
    .filter({ hasText: subject });

test.describe('All inboxes: power use and things going wrong', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop; the phone has its own tests');

  test('an account that cannot be reached is named, the others show, and Retry brings it back', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const { servers } = await signIn(page, accountsWithMail([ALEX, SUPPORT, SALES]));
    // Support's server is down: every request made as Support fails.
    let down = true;
    const failing = async (route) => {
      if (down && route.request().headers().authorization === basic(SUPPORT)) {
        return route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
      }
      return route.fallback();
    };
    await page.route('**/v1/messages**', failing);
    await page.route('**/v1/folders**', failing);

    await openAllInboxes(page, 'alex 1');
    // Alex and Sales are listed; Support has nothing to show yet.
    await expect(rows(page)).toHaveCount(8, { timeout: 15_000 });
    expect((await rowKeys(page)).some((key) => key.startsWith(SUPPORT.email))).toBe(false);
    // The notice names the account and nothing else.
    const notice = page.getByTestId('unified-failed');
    await expect(notice).toHaveCount(1);
    await expect(notice).toHaveAttribute('data-account', SUPPORT.email);
    await expect(notice).toContainText(SUPPORT.email);
    await expect(notice).not.toContainText(SALES.email);
    // The others work as ever.
    await unifiedRow(page, 'sales 3').click();
    await expect(reader(page).getByText('sales 3').first()).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => servers[SALES.email].get('sales-3').flags).toContain('\\Seen');
    if (!(await panel(page).isVisible())) {
      await reader(page).getByRole('button', { name: /^Back/ }).first().click();
    }

    // Retry while it is still down: the notice stays.
    await notice.getByTestId('unified-retry').click();
    await expect(notice.getByTestId('unified-retry')).toBeEnabled();
    await expect(notice).toHaveCount(1);
    // It is back: Retry lists its mail and the notice goes.
    down = false;
    await notice.getByTestId('unified-retry').click();
    await expect(rows(page)).toHaveCount(12, { timeout: 15_000 });
    await expect(page.getByTestId('unified-failed')).toHaveCount(0);
    expect(await accountOnScreen(page)).toBe(ALEX.email);
  });

  test('an account left out, put back, and signed out while the list is open', async ({ page }) => {
    test.setTimeout(120_000);
    await signIn(page, accountsWithMail([ALEX, SUPPORT, SALES]));
    await openAllInboxes(page, 'alex 1', 12);

    // Left out in Settings, without reloading the app.
    await page.getByRole('navigation', { name: 'Sections' }).getByLabel('Settings').click();
    const settings = page.getByTestId('unified-settings');
    await expect(settings).toBeVisible();
    await settings.locator(`[data-account="${SUPPORT.email}"]`).click();
    await page
      .getByRole('navigation', { name: 'Sections' })
      .getByLabel('Mail', { exact: true })
      .click();
    // All inboxes is still the list, now of two accounts.
    await expect(rows(page)).toHaveCount(8, { timeout: 15_000 });
    expect((await rowKeys(page)).some((key) => key.startsWith(SUPPORT.email))).toBe(false);
    await expect(page.getByTestId('unified-summary')).toContainText('2 accounts');

    // Put back: its rows return, in order with the others.
    await page.getByRole('navigation', { name: 'Sections' }).getByLabel('Settings').click();
    await settings.locator(`[data-account="${SUPPORT.email}"]`).click();
    await page
      .getByRole('navigation', { name: 'Sections' })
      .getByLabel('Mail', { exact: true })
      .click();
    await expect(rows(page)).toHaveCount(12, { timeout: 15_000 });
    const numbers = (await rowKeys(page)).map((key) => Number(key.split('-').pop()));
    expect([...numbers].sort((a, b) => a - b)).toEqual(numbers);

    // Alex signs out (its menu, by right-click): none of its mail stays on
    // screen, and All inboxes lists the two accounts left.
    await rail(page, ALEX).click({ button: 'right' });
    await page.getByTestId('account-rail-sign-out').click();
    const confirm = page.getByRole('dialog').getByRole('button', { name: /Sign out/ });
    if (await confirm.isVisible().catch(() => false)) await confirm.click();
    await expect(rail(page, ALEX)).toHaveCount(0, { timeout: 15_000 });
    await expect(
      page.locator('[data-testid="message-row"]').filter({ hasText: 'alex ' }),
    ).toHaveCount(0);
    // All inboxes is still the list: the two accounts left, and none of Alex's.
    await expect(panel(page)).toBeVisible();
    await expect(rows(page)).toHaveCount(8, { timeout: 15_000 });
    expect((await rowKeys(page)).some((key) => key.startsWith(ALEX.email))).toBe(false);
    await expect(page.getByTestId('unified-summary')).toContainText('2 accounts');
  });

  test('a burst of new mail in three accounts leaves the open message, the checked rows and the scroll alone', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.addInitScript(() => localStorage.setItem('webmail_layout_mode', 'classic'));
    const { servers, socket } = await signIn(page, accountsWithMail([ALEX, SUPPORT, SALES], 20));
    await openAllInboxes(page, 'alex 1', 60);
    for (const owner of [ALEX, SUPPORT, SALES]) {
      await expect.poll(() => socket.connectedAs(owner.email)).toBeGreaterThan(0);
    }

    // A message open, two rows of two accounts checked, the list scrolled.
    await unifiedRow(page, 'support 29').click();
    await expect(reader(page).getByText('support 29').first()).toBeVisible({ timeout: 20_000 });
    await check(page, 'sales 30');
    await check(page, 'alex 31');
    const scroller = page.locator('.fe-message-list-wrapper');
    const anchor = unifiedRow(page, 'alex 31');
    await anchor.scrollIntoViewIfNeeded();
    const before = {
      y: (await anchor.boundingBox()).y,
      top: await scroller.evaluate((el) => el.scrollTop),
    };
    expect(before.top).toBeGreaterThan(0);

    // Five new messages in each account, all at once, each server saying so
    // on its own socket.
    for (const owner of [ALEX, SUPPORT, SALES]) {
      for (let i = 0; i < 5; i += 1) {
        const id = `${nameOf(owner)}-new-${i}`;
        servers[owner.email].add(
          buildMessage(-(i + 1), { id, subject: `${nameOf(owner)} new ${i}`, unread: true }),
        );
        socket.sendTo(owner.email, { event: 'newMessage', mailbox: 'INBOX', path: 'INBOX' });
      }
    }
    await expect(rows(page)).toHaveCount(75, { timeout: 20_000 });
    // Newest first, the new mail on top.
    expect((await rowKeys(page)).slice(0, 15).every((key) => key.includes('-new-'))).toBe(true);

    // The open message is the same one, still marked in the list.
    await expect(reader(page).getByText('support 29').first()).toBeVisible();
    await expect(unifiedRow(page, 'support 29')).toHaveAttribute('aria-selected', 'true');
    // The same two rows are checked, and nothing else.
    await expect(
      panel(page).locator('[data-testid="message-row"][aria-selected="true"]'),
    ).toHaveCount(3);
    await expect(unifiedRow(page, 'sales 30')).toHaveAttribute('aria-selected', 'true');
    await expect(unifiedRow(page, 'alex 31')).toHaveAttribute('aria-selected', 'true');
    // The row being looked at did not move on screen.
    expect(Math.abs((await anchor.boundingBox()).y - before.y)).toBeLessThan(4);

    // The checked rows are still the ones acted on.
    await page
      .getByTestId('bulk-actions')
      .getByRole('button', { name: 'Archive selected' })
      .click();
    await expect.poll(() => servers[SALES.email].get('sales-30').folder_path).toBe('Archive');
    await expect.poll(() => servers[ALEX.email].get('alex-31').folder_path).toBe('Archive');
    expect(
      changes(servers[SUPPORT.email]).filter(([, path]) => !path.endsWith('support-29')),
    ).toEqual([]);
  });

  test('the same message delivered to two accounts is two rows, and each is its own', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await page.addInitScript(() => localStorage.setItem('webmail_layout_mode', 'classic'));
    // One newsletter, sent to both: the same Message-ID, subject and date.
    const copy = (id) =>
      buildMessage(2, {
        id,
        subject: 'Team newsletter',
        message_id: '<newsletter-42@example.org>',
        header_message_id: '<newsletter-42@example.org>',
        unread: true,
      });
    const { servers } = await signIn(page, [
      {
        account: ALEX,
        messages: [buildMessage(1, { id: 'alex-1', subject: 'alex 1' }), copy('alex-copy')],
      },
      {
        account: SUPPORT,
        messages: [
          copy('support-copy'),
          buildMessage(3, { id: 'support-3', subject: 'support 3' }),
        ],
      },
    ]);
    await openAllInboxes(page, 'alex 1', 4);
    const copies = unifiedRow(page, 'Team newsletter');
    await expect(copies).toHaveCount(2);
    expect(await copies.evaluateAll((list) => list.map((r) => r.dataset.account).sort())).toEqual([
      ALEX.email,
      SUPPORT.email,
    ]);

    // Opening Support's copy reads Support's, and only that row changes.
    const supportCopy = panel(page).locator(
      `[data-testid="message-row"][data-account="${SUPPORT.email}"]`,
      { hasText: 'Team newsletter' },
    );
    const alexCopy = panel(page).locator(
      `[data-testid="message-row"][data-account="${ALEX.email}"]`,
      { hasText: 'Team newsletter' },
    );
    await supportCopy.click();
    await expect(reader(page).getByText('Team newsletter').first()).toBeVisible({
      timeout: 20_000,
    });
    await expect.poll(() => servers[SUPPORT.email].get('support-copy').flags).toContain('\\Seen');
    await expect(supportCopy).toHaveAttribute('data-unread', 'false');
    await expect(supportCopy).toHaveAttribute('aria-selected', 'true');
    await expect(alexCopy).toHaveAttribute('data-unread', 'true');
    await expect(alexCopy).toHaveAttribute('aria-selected', 'false');
    expect(servers[ALEX.email].get('alex-copy').flags).not.toContain('\\Seen');

    // Deleting it leaves Alex's copy in the list and on Alex's server.
    await page.keyboard.press('Delete');
    await expect(copies).toHaveCount(1);
    await expect(alexCopy).toBeVisible();
    await expect.poll(() => servers[SUPPORT.email].get('support-copy').folder_path).toBe('Trash');
    expect(servers[ALEX.email].get('alex-copy').folder_path).toBe('INBOX');
    // (the reader moved on to Alex's copy, which is read there, and stays put)
    expect(servers[ALEX.email].log.some((e) => e.method === 'DELETE' || e.body?.folder)).toBe(
      false,
    );
  });

  test('a message another device already deleted goes quietly, and the list carries on', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.addInitScript(() => localStorage.setItem('webmail_layout_mode', 'classic'));
    const { servers } = await signIn(page, accountsWithMail([ALEX, SUPPORT]));
    const errors = [];
    page.on('pageerror', (error) => {
      // (the sandboxed frame a message body is drawn in has no storage)
      if (!/sandboxed and lacks the 'allow-same-origin'/.test(String(error))) {
        errors.push(String(error));
      }
    });
    await openAllInboxes(page, 'alex 1', 8);

    // Support's phone deleted two messages for good a moment ago; this
    // device still lists them.
    servers[SUPPORT.email].messages.delete('support-4');
    servers[SUPPORT.email].messages.delete('support-6');

    // One archived from its row's checkbox, the other opened.
    await check(page, 'support 4');
    await page
      .getByTestId('bulk-actions')
      .getByRole('button', { name: 'Archive selected' })
      .click();
    await expect(unifiedRow(page, 'support 4')).toHaveCount(0);
    await unifiedRow(page, 'support 6').click();
    // Its row leaves the list once its server says it is gone, with no
    // account switched and no other account asked about it.
    await expect(unifiedRow(page, 'support 6')).toHaveCount(0, { timeout: 30_000 });
    expect(await accountOnScreen(page)).toBe(ALEX.email);
    expect(servers[ALEX.email].log.some((e) => /support-/.test(e.path))).toBe(false);
    await expect(panel(page)).toBeVisible();

    // A refresh agrees with the server: neither comes back, the rest is there.
    await panel(page).getByRole('button', { name: 'Refresh' }).click();
    await page.waitForTimeout(1500);
    await expect(unifiedRow(page, 'support 4')).toHaveCount(0);
    await expect(unifiedRow(page, 'support 6')).toHaveCount(0);
    await expect(rows(page)).toHaveCount(6);
    // And the list still works.
    await unifiedRow(page, 'support 2').click();
    await expect(reader(page).getByText('support 2').first()).toBeVisible({ timeout: 20_000 });
    expect(errors).toEqual([]);
  });

  test('five accounts: one list in order, each row acted on with its own credentials', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.addInitScript(() => localStorage.setItem('webmail_layout_mode', 'classic'));
    const { servers } = await signIn(page, accountsWithMail(FIVE));
    await openAllInboxes(page, 'alex 1', 20);
    await expect(page.getByTestId('unified-summary')).toContainText('5 accounts');
    const numbers = (await rowKeys(page)).map((key) => Number(key.split('-').pop()));
    expect(numbers).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    // The sidebar lists all five with their folders.
    await expect(page.getByTestId('unified-sidebar-account')).toHaveCount(5);

    // One message of each account is starred from its row.
    for (const [index, owner] of FIVE.entries()) {
      await unifiedRow(page, new RegExp(`${nameOf(owner)} ${index + 1}\\b`))
        .first()
        .getByRole('button', { name: 'Star' })
        .click();
    }
    for (const [index, owner] of FIVE.entries()) {
      const server = servers[owner.email];
      const id = `${nameOf(owner)}-${index + 1}`;
      await expect.poll(() => server.get(id).flags).toContain('\\Flagged');
      const changed = server.log.filter((e) => e.method !== 'GET');
      expect(changed.length).toBeGreaterThan(0);
      expect(changed.every((e) => e.path.startsWith(`/v1/messages/${nameOf(owner)}-`))).toBe(true);
      expect(changed.every((e) => e.auth === basic(owner))).toBe(true);
    }
    expect(await accountOnScreen(page)).toBe(ALEX.email);
  });

  test('very long subjects and senders keep the rows the height of any other, with nothing cut loose', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const long = 'Quarterly planning notes and follow-ups '.repeat(30).trim();
    const noSpaces = 'x'.repeat(600);
    const { servers } = await signIn(page, [
      {
        account: ALEX,
        messages: [
          buildMessage(1, { id: 'alex-1', subject: 'alex 1' }),
          buildMessage(3, {
            id: 'alex-3',
            subject: long,
            from: [
              {
                address: `${'very-long-local-part-'.repeat(8)}@example.org`,
                name: 'A sender whose name goes on and on '.repeat(10),
              },
            ],
          }),
        ],
      },
      {
        account: SUPPORT,
        messages: [
          buildMessage(2, { id: 'support-2', subject: noSpaces, snippet: noSpaces }),
          buildMessage(4, { id: 'support-4', subject: 'support 4' }),
        ],
      },
    ]);
    void servers;
    await openAllInboxes(page, 'alex 1', 4);
    const heights = await rows(page).evaluateAll((list) =>
      list.map((r) => Math.round(r.getBoundingClientRect().height)),
    );
    expect(new Set(heights).size).toBe(1);
    // Nothing is wider than the list, and each account mark stays in view.
    const pane = await panel(page).boundingBox();
    for (const key of ['alex-3', 'support-2']) {
      const longRow = panel(page).locator(`[data-latest-message-id="${key}"]`);
      const box = await longRow.boundingBox();
      expect(box.x + box.width).toBeLessThanOrEqual(pane.x + pane.width + 1);
      const mark = await longRow.getByTestId('row-account').boundingBox();
      expect(mark.x).toBeGreaterThanOrEqual(pane.x);
      expect(mark.x + mark.width).toBeLessThanOrEqual(pane.x + pane.width);
      expect(mark.width).toBeGreaterThanOrEqual(20);
    }
    expect(
      await page
        .locator('.fe-message-list-wrapper')
        .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true);
  });

  test('fast switching between All inboxes, accounts and folders ends on the right rows, and acts as the right account', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const { servers } = await signIn(page, accountsWithMail([ALEX, SUPPORT, SALES]));
    await openAllInboxes(page, 'alex 1', 12);
    const unified = page.getByTestId('account-rail-unified');
    const folder = (owner, path) =>
      page.locator(
        `[data-testid="unified-sidebar-folder"][data-account="${owner.email}"][data-folder-path="${path}"]`,
      );

    // As fast as the clicks go: in and out of the list, across accounts and
    // their folders, never waiting for anything to load.
    for (let round = 0; round < 3; round += 1) {
      await rail(page, SUPPORT).click();
      await unified.click();
      await rail(page, SALES).click();
      await unified.click();
      await folder(SUPPORT, 'Archive').click();
      await unified.click();
      await rail(page, ALEX).click();
      await unified.click();
    }
    // It ends in All inboxes: every account's inbox, in order, each row once.
    await expect(rows(page)).toHaveCount(12, { timeout: 30_000 });
    const keys = await rowKeys(page);
    expect(new Set(keys).size).toBe(12);
    const numbers = keys.map((key) => Number(key.split('-').pop()));
    expect(numbers).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    for (const owner of [ALEX, SUPPORT, SALES]) {
      expect(keys.filter((key) => key.startsWith(`${owner.email}|${nameOf(owner)}-`))).toHaveLength(
        4,
      );
    }
    const onScreen = await accountOnScreen(page);
    for (const server of Object.values(servers)) server.log.length = 0;

    // A message of an account that is not the one underneath: archived on
    // its own server, with its own credentials, and on no other.
    const other = [ALEX, SUPPORT, SALES].find((owner) => owner.email !== onScreen);
    const others = [ALEX, SUPPORT, SALES].filter((owner) => owner !== other);
    const target = (await rowKeys(page)).find((key) => key.startsWith(other.email)).split('|')[1];
    const targetRow = panel(page).locator(`[data-latest-message-id="${target}"]`);
    await targetRow.hover();
    await targetRow.locator('[data-slot="checkbox"]').click();
    await page
      .getByTestId('bulk-actions')
      .getByRole('button', { name: 'Archive selected' })
      .click();
    await expect.poll(() => servers[other.email].get(target).folder_path).toBe('Archive');
    const changed = servers[other.email].log.filter((e) => e.method !== 'GET');
    expect(changed.every((e) => e.auth === basic(other))).toBe(true);
    for (const owner of others) expect(changes(servers[owner.email])).toEqual([]);
    await expect(rows(page)).toHaveCount(11);

    // And out again to one account: only its rows, none of another's.
    await page.getByTestId('unified-close').click();
    await expect(panel(page)).toHaveCount(0);
    const name = onScreen.split('@')[0];
    await expect(ownRow(page, `${name} `).first()).toBeVisible({ timeout: 15_000 });
    const shown = await page
      .locator('[data-testid="message-row"]')
      .evaluateAll((list) => list.map((r) => r.textContent));
    expect(shown.every((text) => text.includes(`${name} `))).toBe(true);
    expect(shown.some((text) => /alex |support |sales /.test(text.replace(`${name} `, '')))).toBe(
      false,
    );
  });
});
