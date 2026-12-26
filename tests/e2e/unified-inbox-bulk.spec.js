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

// All inboxes: checking rows of several accounts and acting on them at once.
// Each account's messages are changed on that account's own server, with its
// own credentials, and the account on screen never changes.

const ALEX = account('alex@example.com');
const SUPPORT = account('support@example.org');
const SALES = account('sales@example.net');

// buildMessage(n) is n minutes old: the three inboxes interleave.
const mailOf = (name, numbers) =>
  numbers.map((n) =>
    buildMessage(n, { id: `${name}-${n}`, subject: `${name} ${n}`, unread: n % 2 === 1 }),
  );
const ALEX_MAIL = mailOf('alex', [1, 4, 7, 10]);
const SUPPORT_MAIL = mailOf('support', [2, 5, 8, 11]);
const SALES_MAIL = mailOf('sales', [3, 6, 9, 12]);
const ALL = [...ALEX_MAIL, ...SUPPORT_MAIL, ...SALES_MAIL];

const three = (page) =>
  signIn(page, [
    { account: ALEX, messages: ALEX_MAIL },
    { account: SUPPORT, messages: SUPPORT_MAIL },
    { account: SALES, messages: SALES_MAIL },
  ]);

const bulk = (page) => page.getByTestId('bulk-actions');
const checkedCount = (page) =>
  panel(page).locator('[data-testid="message-row"][aria-selected="true"]').count();
const folderOf = (server, id) => server.get(id)?.folder_path;
const useStyle = (page, style) =>
  page.addInitScript((value) => {
    if (value === 'table') localStorage.setItem('fe:list-view', 'table');
    localStorage.setItem('fe:card-view', String(value === 'cards'));
  }, style);

test.describe('All inboxes: selecting messages of several accounts', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop; the phone has its own test');

  for (const threading of [true, false]) {
    test(`checked rows are drafted for review where their account allows it (conversations ${
      threading ? 'on' : 'off'
    })`, async ({ page }) => {
      test.setTimeout(90_000);
      await page.addInitScript((on) => {
        try {
          localStorage.setItem('webmail_conversation_view', String(on));
          // Not for the account on screen.
          localStorage.setItem(
            'webmail_ai_config_support@example.org',
            JSON.stringify({
              enabled: true,
              provider: 'ollama',
              baseUrl: 'http://127.0.0.1:11434/v1',
              model: 'm',
              features: { autoDraft: true },
            }),
          );
        } catch {
          // sandboxed email frame
        }
      }, threading);
      await three(page);
      const asked = [];
      await page.route('http://127.0.0.1:11434/**', (route) => {
        const body = route.request().postDataJSON();
        if (body?.messages) asked.push(body);
        return route.fulfill({
          contentType: 'text/event-stream',
          body: 'data: {"choices":[{"delta":{"content":"On it."}}]}\n\ndata: [DONE]\n\n',
        });
      });
      await openAllInboxes(page, 'alex 1', ALL.length);
      await check(page, 'alex 4');
      await expect(page.getByTestId('bulk-ai-review')).toHaveCount(0);
      await check(page, 'support 5');
      await page.getByTestId('bulk-ai-review').click();
      await expect(page.getByText('Drafts ready to review: 1', { exact: true })).toBeVisible();
      expect(asked).toHaveLength(1);
      expect(JSON.stringify(asked[0])).toContain('support 5');
    });
  }

  for (const style of ['lines', 'cards', 'table']) {
    test(`checked rows of three accounts are archived, each in its own account (${style})`, async ({
      page,
    }) => {
      test.setTimeout(90_000);
      await useStyle(page, style);
      const { servers } = await three(page);
      await openAllInboxes(page, 'alex 1', ALL.length);

      // A checkbox, then Shift+click on another: the rows between them too.
      await check(page, 'support 2');
      await check(page, 'sales 6', { modifiers: ['Shift'] });
      await expect.poll(() => checkedCount(page)).toBe(5);
      await expect(bulk(page)).toBeVisible();
      // Nothing opened, and nothing was marked read by selecting.
      await expect(reader(page).getByText('support 2')).toHaveCount(0);

      await bulk(page).getByRole('button', { name: 'Archive selected' }).click();

      // The five rows go at once; the others stay where they were.
      const kept = ALL.filter((m) => !/ [2-6]$/.test(m.subject))
        .sort((a, b) => new Date(b.date) - new Date(a.date))
        .map((m) => m.subject);
      await expect
        .poll(async () => (await rowKeys(page)).map((key) => key.split('|')[1].replace('-', ' ')))
        .toEqual(kept);
      await expect(page.getByText(/5 .*archived|Archived 5/i).first()).toBeVisible();

      // Each went to the Archive of its own account, asked with its own
      // credentials, and no account heard about another's message.
      for (const [owner, ids] of [
        [ALEX, ['alex-4']],
        [SUPPORT, ['support-2', 'support-5']],
        [SALES, ['sales-3', 'sales-6']],
      ]) {
        const server = servers[owner.email];
        for (const id of ids) await expect.poll(() => folderOf(server, id)).toBe('Archive');
        const changed = server.log.filter((e) => e.method !== 'GET');
        expect(changed.every((e) => e.auth === basic(owner))).toBe(true);
        expect(changed.map((e) => e.path).sort()).toEqual(
          ids.map((id) => `/v1/messages/${id}`).sort(),
        );
      }
      expect(await accountOnScreen(page)).toBe(ALEX.email);
      await expect(panel(page)).toBeVisible();
      expect(await checkedCount(page)).toBe(0);

      // Undo puts all five back, in their own accounts.
      await page.keyboard.press('Control+z');
      for (const [owner, id] of [
        [ALEX, 'alex-4'],
        [SUPPORT, 'support-5'],
        [SALES, 'sales-3'],
      ]) {
        await expect
          .poll(() => folderOf(servers[owner.email], id), { timeout: 15_000 })
          .toBe('INBOX');
      }
      await expect(panel(page).getByTestId('message-row')).toHaveCount(ALL.length, {
        timeout: 15_000,
      });
    });
  }

  test('select all, mark read and unread, delete: every account, by its own server', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const { servers } = await three(page);
    await openAllInboxes(page, 'alex 1', ALL.length);

    // Select all checks every row of the list, whichever account it is in.
    await page.getByTestId('select-all').click();
    await expect.poll(() => checkedCount(page)).toBe(ALL.length);

    await bulk(page).getByRole('button', { name: 'Mark selected as read' }).click();
    await expect(
      panel(page).locator('[data-testid="message-row"][data-unread="true"]'),
    ).toHaveCount(0);
    for (const [owner, mail] of [
      [ALEX, ALEX_MAIL],
      [SUPPORT, SUPPORT_MAIL],
      [SALES, SALES_MAIL],
    ]) {
      const server = servers[owner.email];
      await expect
        .poll(() => mail.every((m) => server.get(m.id).flags.includes('\\Seen')))
        .toBe(true);
      expect(
        server.log.filter((e) => e.method !== 'GET').every((e) => e.auth === basic(owner)),
      ).toBe(true);
    }

    // Two of two accounts are made unread again.
    await check(page, 'support 8');
    await check(page, 'sales 9');
    await bulk(page).getByRole('button', { name: 'Mark selected as unread' }).click();
    await expect
      .poll(() => servers[SUPPORT.email].get('support-8').flags.includes('\\Seen'))
      .toBe(false);
    await expect
      .poll(() => servers[SALES.email].get('sales-9').flags.includes('\\Seen'))
      .toBe(false);
    await expect(unifiedRow(page, 'support 8')).toHaveAttribute('data-unread', 'true');
    expect(servers[ALEX.email].get('alex-7').flags).toContain('\\Seen');

    // Delete: asked once, then each goes to its own account's Trash.
    await check(page, 'alex 10');
    await check(page, 'sales 12');
    await bulk(page).getByRole('button', { name: 'Delete selected' }).click();
    await page.getByTestId('confirm-dialog-confirm').click();
    await expect(unifiedRow(page, 'alex 10')).toHaveCount(0);
    await expect(unifiedRow(page, 'sales 12')).toHaveCount(0);
    await expect.poll(() => folderOf(servers[ALEX.email], 'alex-10')).toBe('Trash');
    await expect.poll(() => folderOf(servers[SALES.email], 'sales-12')).toBe('Trash');
    expect(changes(servers[SUPPORT.email]).some(([, path]) => /alex|sales/.test(path))).toBe(false);
    expect(await accountOnScreen(page)).toBe(ALEX.email);
  });

  test('Report spam moves or deletes each message as its own account is set to', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.addInitScript((email) => {
      localStorage.setItem(`webmail_spam_report_delete_${email}`, 'true');
    }, SUPPORT.email);
    const { servers, sends } = await three(page);
    await openAllInboxes(page, 'alex 1', ALL.length);

    await check(page, 'support 2');
    await check(page, 'sales 3');
    await bulk(page).getByRole('button', { name: 'Report spam' }).click();

    // Deleted (to Trash) in one account, moved to Spam in the other. The
    // account on screen moves to Spam, and that went for all of them.
    await expect.poll(() => folderOf(servers[SUPPORT.email], 'support-2')).toBe('Trash');
    await expect.poll(() => folderOf(servers[SALES.email], 'sales-3')).toBe('Spam');
    await expect
      .poll(() => sends.map((s) => s.auth).sort())
      .toEqual([basic(SUPPORT), basic(SALES)].sort());
  });

  test('Move offers one account its folders, and several accounts the folders they share', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const { servers } = await signIn(page, [
      { account: ALEX, messages: ALEX_MAIL },
      {
        account: SUPPORT,
        messages: SUPPORT_MAIL,
        folders: [
          { path: 'INBOX', name: 'INBOX' },
          { path: 'Archive', name: 'Archive', special_use: '\\Archive' },
          { path: 'Junk', name: 'Junk', special_use: '\\Junk' },
          { path: 'Bin', name: 'Bin', special_use: '\\Trash' },
          { path: 'Tickets', name: 'Tickets' },
        ],
      },
    ]);
    await openAllInboxes(page, 'alex 1', 8);
    const targets = () => page.getByTestId('bulk-move-target').allTextContents();
    const trimmed = async () => (await targets()).map((text) => text.trim());

    // One account's messages: that account's own folders, whichever account
    // is on screen. Alex has no "Tickets".
    await check(page, 'support 2');
    await check(page, 'support 5');
    await bulk(page).getByRole('button', { name: 'Move selected' }).click();
    await expect.poll(trimmed).toEqual(['Archive', 'Junk', 'Bin', 'Tickets']);
    await page.getByTestId('bulk-move-target').filter({ hasText: 'Tickets' }).click();
    await expect.poll(() => folderOf(servers[SUPPORT.email], 'support-2')).toBe('Tickets');
    await expect.poll(() => folderOf(servers[SUPPORT.email], 'support-5')).toBe('Tickets');
    await expect(unifiedRow(page, 'support 2')).toHaveCount(0);
    expect(changes(servers[ALEX.email])).toEqual([]);

    // Two accounts: only the kinds of folder both have. Trash is "Bin" in
    // Support and "Trash" in Alex, and each message goes to its own.
    await check(page, 'alex 4');
    await check(page, 'support 8');
    await bulk(page).getByRole('button', { name: 'Move selected' }).click();
    await expect.poll(trimmed).toEqual(['Archive', 'Spam', 'Trash']);
    await page.getByTestId('bulk-move-target').filter({ hasText: 'Trash' }).click();
    await expect.poll(() => folderOf(servers[ALEX.email], 'alex-4')).toBe('Trash');
    await expect.poll(() => folderOf(servers[SUPPORT.email], 'support-8')).toBe('Bin');
    await expect(page.getByText(/2 .*moved|Moved 2/i).first()).toBeVisible();
  });

  test('keys act on the open message and on the checked rows, in their own accounts', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    // Three panes: the list stays beside the reader.
    await page.addInitScript(() => localStorage.setItem('webmail_layout_mode', 'classic'));
    const { servers } = await three(page);
    await openAllInboxes(page, 'alex 1', ALL.length);

    // Down and Up move through every account's rows in the list's order.
    await unifiedRow(page, 'support 2').click();
    await expect(reader(page).getByText('support 2').first()).toBeVisible({ timeout: 20_000 });
    await page.keyboard.press('ArrowDown');
    await expect(reader(page).getByText('sales 3').first()).toBeVisible({ timeout: 20_000 });
    await page.keyboard.press('ArrowUp');
    await expect(reader(page).getByText('support 2').first()).toBeVisible({ timeout: 20_000 });

    // S stars it, on Support's server.
    await page.keyboard.press('s');
    await expect.poll(() => servers[SUPPORT.email].get('support-2').flags).toContain('\\Flagged');
    // M marks it unread again.
    await expect.poll(() => servers[SUPPORT.email].get('support-2').flags).toContain('\\Seen');
    await page.keyboard.press('m');
    await expect
      .poll(() => servers[SUPPORT.email].get('support-2').flags.includes('\\Seen'))
      .toBe(false);
    await expect(unifiedRow(page, 'support 2')).toHaveAttribute('data-unread', 'true');
    // E archives it and the reader moves on to the next row, another account's.
    await page.keyboard.press('e');
    await expect.poll(() => folderOf(servers[SUPPORT.email], 'support-2')).toBe('Archive');
    await expect(reader(page).getByText('sales 3').first()).toBeVisible({ timeout: 20_000 });
    await expect(unifiedRow(page, 'support 2')).toHaveCount(0);
    // Delete deletes that one, in Sales.
    await page.keyboard.press('Delete');
    await expect.poll(() => folderOf(servers[SALES.email], 'sales-3')).toBe('Trash');
    await expect(unifiedRow(page, 'sales 3')).toHaveCount(0);
    await expect(reader(page).getByText('alex 4').first()).toBeVisible({ timeout: 20_000 });

    // X checks the current row, Shift+Down extends over the next accounts.
    await page.keyboard.press('x');
    await page.keyboard.press('Shift+ArrowDown');
    await page.keyboard.press('Shift+ArrowDown');
    await expect.poll(() => checkedCount(page)).toBe(3);
    await page.keyboard.press('e');
    await expect.poll(() => folderOf(servers[ALEX.email], 'alex-4')).toBe('Archive');
    await expect.poll(() => folderOf(servers[SUPPORT.email], 'support-5')).toBe('Archive');
    await expect.poll(() => folderOf(servers[SALES.email], 'sales-6')).toBe('Archive');

    // Ctrl+A checks every row left, of every account; Escape lets go.
    await page.keyboard.press('Control+a');
    await expect.poll(() => checkedCount(page)).toBe(ALL.length - 5);
    await page.keyboard.press('Escape');

    // Every change went out with the credentials of the account it was for.
    for (const owner of [ALEX, SUPPORT, SALES]) {
      const name = owner.email.split('@')[0];
      const changed = servers[owner.email].log.filter((e) => e.method !== 'GET');
      expect(changed.every((e) => e.auth === basic(owner))).toBe(true);
      expect(changed.every((e) => e.path.startsWith(`/v1/messages/${name}-`))).toBe(true);
    }
    expect(await accountOnScreen(page)).toBe(ALEX.email);
    await expect(panel(page)).toBeVisible();
  });

  test('a message is dragged to a folder of its own account, and other accounts refuse it', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.addInitScript(() => localStorage.setItem('webmail_layout_mode', 'classic'));
    const { servers } = await three(page);
    await openAllInboxes(page, 'alex 1', ALL.length);
    const folder = (owner, path) =>
      page.locator(
        `[data-testid="unified-sidebar-folder"][data-account="${owner.email}"][data-folder-path="${path}"]`,
      );
    await expect(folder(SUPPORT, 'Archive')).toBeVisible({ timeout: 15_000 });
    await expect(folder(SALES, 'Archive')).toBeVisible({ timeout: 15_000 });

    // Dragging a Support message: Support's folders take it, the others
    // show that they do not.
    const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
    const source = unifiedRow(page, 'support 5');
    await source.dispatchEvent('dragstart', { dataTransfer });
    await expect(folder(SALES, 'Archive').locator('xpath=..')).toHaveAttribute(
      'data-drop-refused',
      '',
    );
    await expect(folder(ALEX, 'Archive').locator('xpath=..')).toHaveAttribute(
      'data-drop-refused',
      '',
    );
    await expect(folder(SUPPORT, 'Archive').locator('xpath=..')).not.toHaveAttribute(
      'data-drop-refused',
      '',
    );

    // Dropped on another account's folder: nothing moves anywhere.
    await folder(SALES, 'Archive').dispatchEvent('dragover', { dataTransfer });
    await folder(SALES, 'Archive').dispatchEvent('drop', { dataTransfer });
    await page.waitForTimeout(500);
    expect(changes(servers[SALES.email])).toEqual([]);
    expect(folderOf(servers[SUPPORT.email], 'support-5')).toBe('INBOX');
    await expect(source).toBeVisible();

    // Dropped on its own account's Archive: moved there, on its own server.
    await source.dispatchEvent('dragstart', { dataTransfer });
    await folder(SUPPORT, 'Archive').dispatchEvent('dragenter', { dataTransfer });
    await folder(SUPPORT, 'Archive').dispatchEvent('dragover', { dataTransfer });
    await folder(SUPPORT, 'Archive').dispatchEvent('drop', { dataTransfer });
    await expect.poll(() => folderOf(servers[SUPPORT.email], 'support-5')).toBe('Archive');
    await expect(unifiedRow(page, 'support 5')).toHaveCount(0);
    // (this layout opens the first message of the inbox underneath, Alex's)
    expect(changes(servers[ALEX.email]).filter(([, path]) => !path.endsWith('/alex-1'))).toEqual(
      [],
    );
    expect(changes(servers[SALES.email])).toEqual([]);
    expect(await accountOnScreen(page)).toBe(ALEX.email);
  });

  test('Escape closes an open menu first, then lets go of the checked rows', async ({ page }) => {
    test.setTimeout(60_000);
    await three(page);
    await openAllInboxes(page, 'alex 1', ALL.length);
    // Rows checked with Ctrl+click, Cmd+click on a Mac (no checkboxes shown), and with checkboxes.
    await unifiedRow(page, 'support 2').click({ modifiers: ['ControlOrMeta'] });
    await unifiedRow(page, 'sales 3').click({ modifiers: ['ControlOrMeta'] });
    await expect.poll(() => checkedCount(page)).toBe(2);
    await page.keyboard.press('Escape');
    await expect.poll(() => checkedCount(page)).toBe(0);

    await check(page, 'alex 4');
    await check(page, 'support 5');
    await bulk(page).getByRole('button', { name: 'Move selected' }).click();
    await expect(page.getByTestId('bulk-move-target').first()).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('bulk-move-target')).toHaveCount(0);
    expect(await checkedCount(page)).toBe(2);
    await page.keyboard.press('Escape');
    await expect.poll(() => checkedCount(page)).toBe(0);
    await expect(bulk(page)).toBeHidden();
  });

  test('a label goes on each account that has it, and the others are named as not labelled', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    // Alex and Support have a "Work" label; Sales has none.
    const work = { keyword: 'work', name: 'Work', color: '#2563eb' };
    const { servers } = await three(page);
    // (after sign-in, so it answers before the default account mock)
    await page.route('**/v1/account**', async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const auth = route.request().headers().authorization || '';
      const owner = [ALEX, SUPPORT, SALES].find((each) => basic(each) === auth);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: `id-${owner?.email || 'x'}`,
          email: owner?.email || 'x@example.com',
          settings: { labels: owner && owner !== SALES ? [work] : [] },
        }),
      });
    });
    // Support's labels are known on this device once it has been opened.
    await openAllInboxes(page, 'alex 1', ALL.length);
    await page.getByTestId('account-rail').locator(`[data-account="${SUPPORT.email}"]`).click();
    await expect(
      page.locator('[data-testid="message-row"]').filter({ hasText: 'support 2' }).first(),
    ).toBeVisible({
      timeout: 15_000,
    });
    await page.getByTestId('account-rail').locator(`[data-account="${ALEX.email}"]`).click();
    await expect(
      page.locator('[data-testid="message-row"]').filter({ hasText: 'alex 1' }).first(),
    ).toBeVisible({
      timeout: 15_000,
    });
    await page.getByTestId('account-rail-unified').click();
    await expect(panel(page).getByTestId('message-row')).toHaveCount(ALL.length, {
      timeout: 15_000,
    });

    await check(page, 'alex 4');
    await check(page, 'support 5');
    await check(page, 'sales 6');
    await page.locator('[data-labels-toggle] button').first().click();
    await page.locator('[data-labels-dropdown]').getByRole('button', { name: 'Work' }).click();

    await expect.poll(() => servers[ALEX.email].get('alex-4').labels).toContain('work');
    await expect.poll(() => servers[SUPPORT.email].get('support-5').labels).toContain('work');
    expect(servers[SALES.email].get('sales-6').labels).toEqual([]);
    expect(changes(servers[SALES.email])).toEqual([]);
    await expect(
      page.getByText(/Not labelled: 1 in accounts that have no “Work” label/),
    ).toBeVisible();
    // Each change went to its own account, with its own credentials.
    for (const owner of [ALEX, SUPPORT]) {
      const changed = servers[owner.email].log.filter((e) => e.method !== 'GET');
      expect(changed.every((e) => e.auth === basic(owner))).toBe(true);
    }
    expect(await accountOnScreen(page)).toBe(ALEX.email);
  });
});

test.describe('All inboxes: a message is acted on in its own account', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop');

  const two = (page) =>
    signIn(page, [
      { account: ALEX, messages: [buildMessage(1, { id: 'same-id', subject: 'alex 1' })] },
      {
        account: SUPPORT,
        folders: [
          { path: 'INBOX', name: 'INBOX', special_use: '\\Inbox' },
          { path: 'Junk mail', name: 'Junk mail', special_use: '\\Junk' },
          { path: 'Trash', name: 'Trash', special_use: '\\Trash' },
        ],
        messages: [buildMessage(2, { id: 'same-id', subject: 'support 2' })],
      },
    ]);

  test('without conversations, checking one of two messages with one id deletes only that one', async ({
    page,
  }) => {
    await page.addInitScript(() => localStorage.setItem('webmail_conversation_view', 'false'));
    const { servers } = await two(page);
    await openAllInboxes(page, 'alex 1', 2);

    await check(page, 'support 2');
    await expect.poll(() => checkedCount(page)).toBe(1);
    await bulk(page).getByRole('button', { name: 'Delete selected' }).click();
    await page.getByTestId('confirm-dialog-confirm').click();

    await expect.poll(() => folderOf(servers[SUPPORT.email], 'same-id')).toBe('Trash');
    await expect(unifiedRow(page, 'support 2')).toHaveCount(0);
    await expect(unifiedRow(page, 'alex 1')).toBeVisible();
    expect(changes(servers[ALEX.email])).toEqual([]);
  });

  test('Block sender writes the filter and moves the message in the account it is in', async ({
    page,
  }) => {
    const writes = [];
    const { servers } = await two(page);
    await page.route('**/v1/sieve-scripts**', (route) => {
      const request = route.request();
      if (request.method() === 'GET') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
      }
      writes.push({ auth: request.headers().authorization, body: request.postDataJSON() });
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: '{"id":"s1","name":"x","is_active":true}',
      });
    });
    await openAllInboxes(page, 'alex 1', 2);
    // (Support's folders are read when its account is first shown)
    await expect.poll(() => servers[SUPPORT.email].folderLists().length).toBeGreaterThan(0);
    await unifiedRow(page, 'support 2').click();
    await expect(reader(page).getByText('support 2').first()).toBeVisible({ timeout: 20_000 });
    await reader(page).getByRole('button', { name: 'Message actions' }).first().click();
    await page.getByTestId('action-menu-block-sender').click();
    await page.getByTestId('block-sender-confirm').click();

    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0].auth).toBe(basic(SUPPORT));
    expect(writes[0].body.content).toContain('"Junk mail"');
    await expect.poll(() => folderOf(servers[SUPPORT.email], 'same-id')).toBe('Junk mail');
    expect(changes(servers[ALEX.email])).toEqual([]);
  });

  test('the AI entries follow the settings of the account the message is in', async ({ page }) => {
    await page.addInitScript((account) => {
      localStorage.setItem(
        `webmail_ai_config_${account}`,
        JSON.stringify({
          enabled: true,
          provider: 'openai-compatible',
          baseUrl: 'https://ai.example.test/v1',
          model: 'test-model',
          features: { compose: true, chat: false, autoDraft: true, summary: true, voice: false },
        }),
      );
      localStorage.setItem(`webmail_ai_key_${account}`, 'sk-test-not-a-key');
    }, ALEX.email);
    await two(page);
    await openAllInboxes(page, 'alex 1', 2);
    // The toolbar shows it too where there is room
    const entry = page.getByRole('button', { name: 'Draft reply with AI' }).first();
    const menu = () => reader(page).getByRole('button', { name: 'Message actions' }).first();

    await unifiedRow(page, 'alex 1').click();
    await expect(reader(page).getByText('alex 1').first()).toBeVisible({ timeout: 20_000 });
    await menu().click();
    await expect(entry).toBeVisible();
    await page.keyboard.press('Escape');

    await openAllInboxes(page, 'alex 1', 2);
    await unifiedRow(page, 'support 2').click();
    await expect(reader(page).getByText('support 2').first()).toBeVisible({ timeout: 20_000 });
    await menu().click();
    await expect(page.getByTestId('action-menu-block-sender')).toBeVisible();
    await expect(entry).toHaveCount(0);
  });

  test('the assistant is asked about the open message only when it is of the account on screen', async ({
    page,
  }) => {
    await page.addInitScript((account) => {
      localStorage.setItem(
        `webmail_ai_config_${account}`,
        JSON.stringify({
          enabled: true,
          provider: 'ollama',
          baseUrl: 'http://127.0.0.1:9/v1',
          model: 'test-model',
          features: { compose: true, chat: true, autoDraft: false, summary: false, voice: false },
        }),
      );
      localStorage.setItem('webmail_layout_mode', 'classic');
    }, ALEX.email);
    await two(page);
    await openAllInboxes(page, 'alex 1', 2);
    await page.getByTestId('ai-chat-button').click();
    const about = page.getByTestId('ai-chat-focus');

    await unifiedRow(page, 'alex 1').click();
    await expect(about).toContainText('alex 1');
    await unifiedRow(page, 'support 2').click();
    await expect(reader(page).getByText('support 2').first()).toBeVisible({ timeout: 20_000 });
    await expect(about).toHaveCount(0);
  });
});
