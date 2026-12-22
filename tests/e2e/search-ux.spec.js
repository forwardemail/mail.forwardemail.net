import { expect, test } from '@playwright/test';
import { mockApi } from './mockApi.js';
import {
  ACCOUNT,
  PASSWORD,
  buildMessage,
  installAccountServers,
  installMailServer,
  installMockSocket,
  openMailbox,
  row,
} from '../fixtures/state-helpers.js';
import { setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';

// The app's service worker fetches API requests itself once it controls the
// page, and WebKit's routes do not see those, so a search could reach the real
// API and come back 401. Without it every request goes through the mocks.
test.use({ serviceWorkers: 'block' });

// A search stays in view: on a phone the list shows the query in a bar that
// opens it for editing, and every list marks the words searched for in the
// rows it found.

const XSS_SUBJECT = '<img src=x onerror="window.__xss=1"> invoice <b>bold</b>';

const MESSAGES = [
  buildMessage(1, {
    subject: 'Invoice for March',
    from: [{ address: 'zoe@example.org', name: 'Zoe Billing' }],
    snippet: 'Your invoice is attached. Résumé of charges inside.',
  }),
  buildMessage(2, {
    subject: 'Lunch plans',
    from: [{ address: 'mia@example.org', name: 'Mia' }],
    snippet: 'Shall we eat at noon?',
  }),
  buildMessage(3, {
    subject: 'Reinvoiced: April',
    from: [{ address: 'adam@example.org', name: 'Adam Invoice' }],
    snippet: 'The April figures changed.',
  }),
  buildMessage(4, {
    subject: XSS_SUBJECT,
    from: [{ address: 'eve@example.org', name: 'Eve' }],
    snippet: 'Please pay this <script>window.__xss=2</script> invoice',
  }),
  buildMessage(5, { folder: 'Archive', subject: 'Old holiday photos', snippet: 'From the beach' }),
  buildMessage(6, { folder: 'Archive', subject: 'Archived invoice', snippet: 'Paid last year' }),
];

const bar = (page) => page.getByTestId('mobile-search-bar');
const overlayInput = (page) => page.locator('.fe-search-overlay-input');
const marks = (page) => page.locator('[data-conversation-row] mark');
const markTexts = (page, within = '[data-conversation-row]') =>
  page.locator(`${within} mark`).allTextContents();

async function open(page) {
  await setupAuthenticatedMailbox(page);
  await installMockSocket(page);
  await installMailServer(page, { messages: MESSAGES });
  await openMailbox(page, 'Invoice for March');
}

// Search the way each layout offers it: the search screen behind the Search
// tab on a phone, the search field above the list elsewhere.
async function search(page, isMobile, text) {
  if (isMobile) {
    await page.locator('.fe-mobile-tabbar').getByLabel('Search').click();
    await overlayInput(page).fill(text);
    await overlayInput(page).press('Enter');
    await expect(page.locator('.fe-search-overlay')).toHaveCount(0);
  } else {
    await page.getByPlaceholder('Search mail').fill(text);
  }
}

test.describe('the search in effect, on a phone', () => {
  test.skip(({ isMobile }) => !isMobile, 'Phone layout');

  test('the list shows the query, and a tap opens it for editing', async ({ page }) => {
    await open(page);
    await expect(bar(page)).toHaveCount(0);
    const toolbarBefore = await page.getByTestId('select-all').boundingBox();

    await search(page, true, 'invoice');
    await expect(bar(page)).toBeVisible();
    await expect(page.getByTestId('mobile-search-bar-query')).toHaveText('invoice');
    await expect(row(page, 'Invoice for March')).toBeVisible();
    await expect(row(page, 'Lunch plans')).toHaveCount(0);

    // The bar sits between the list's toolbar and its first row, moving neither
    // the toolbar nor covering a row.
    const toolbar = await page.getByTestId('select-all').boundingBox();
    const barBox = await bar(page).boundingBox();
    const firstRow = await page.locator('[data-conversation-row]').first().boundingBox();
    expect(toolbar.y).toBe(toolbarBefore.y);
    expect(barBox.y).toBeGreaterThanOrEqual(toolbar.y + toolbar.height);
    expect(firstRow.y).toBeGreaterThanOrEqual(barBox.y + barBox.height);
    expect(barBox.x + barBox.width).toBeLessThanOrEqual(page.viewportSize().width);

    // A tap on the query: the search screen, holding the query, ready to type
    await page.getByRole('button', { name: 'Edit search: invoice' }).click();
    await expect(overlayInput(page)).toHaveValue('invoice');
    await expect(overlayInput(page)).toBeFocused();
    // The caret is after the query: typing adds to it, Backspace takes from it
    await page.keyboard.type('s');
    await expect(overlayInput(page)).toHaveValue('invoices');
    for (let i = 0; i < 4; i += 1) await page.keyboard.press('Backspace');
    await expect(overlayInput(page)).toHaveValue('invo');
    await overlayInput(page).press('Enter');

    await expect(page.getByTestId('mobile-search-bar-query')).toHaveText('invo');
    await expect(row(page, 'Invoice for March')).toBeVisible();
    await expect(row(page, 'Lunch plans')).toHaveCount(0);
  });

  test('a long query is cut short, not wrapped or pushed off screen', async ({ page }) => {
    await open(page);
    const long = `invoice ${'from:zoe@example.org '.repeat(12)}`.trim();
    await search(page, true, long);
    const barBox = await bar(page).boundingBox();
    const clear = await page.getByTestId('mobile-search-bar-clear').boundingBox();
    expect(barBox.height).toBeLessThan(60);
    expect(clear.x + clear.width).toBeLessThanOrEqual(page.viewportSize().width);
    expect(clear.width).toBeGreaterThanOrEqual(44);
  });

  test('the clear button ends the search and shows the folder again', async ({ page }) => {
    await open(page);
    await search(page, true, 'invoice');
    await expect(row(page, 'Lunch plans')).toHaveCount(0);
    await expect(marks(page).first()).toBeVisible();

    await page.getByRole('button', { name: 'Clear search' }).click();
    await expect(bar(page)).toHaveCount(0);
    await expect(row(page, 'Lunch plans')).toBeVisible();
    await expect(marks(page)).toHaveCount(0);
    // (nothing of the search is left on the search screen either)
    await page.locator('.fe-mobile-tabbar').getByLabel('Search').click();
    await expect(overlayInput(page)).toHaveValue('');
  });

  test('a search that finds nothing still shows the query to change or clear', async ({ page }) => {
    await open(page);
    await search(page, true, 'zzzunfindable');
    // The rows go as soon as the query is typed (the loaded list is filtered
    // by it at once); the search itself answers a moment later. Cleared
    // before that answer, the test raced it.
    await expect(page.getByText('No results found')).toBeVisible();
    await expect(page.locator('[data-conversation-row]')).toHaveCount(0);
    await expect(page.getByTestId('mobile-search-bar-query')).toHaveText('zzzunfindable');
    await page.getByTestId('mobile-search-bar-clear').click();
    await expect(row(page, 'Invoice for March')).toBeVisible();
    await expect(bar(page)).toHaveCount(0);
  });

  test('the selection toolbar opens under the bar, not over it', async ({ page }) => {
    await open(page);
    await search(page, true, 'invoice');
    await expect(row(page, 'Invoice for March')).toBeVisible();
    await page.getByTestId('select-all').click();
    const bulk = page.getByTestId('bulk-actions');
    await expect(bulk).toBeVisible();
    const barBox = await bar(page).boundingBox();
    const bulkBox = await bulk.boundingBox();
    expect(bulkBox.y).toBeGreaterThanOrEqual(barBox.y + barBox.height);
    await expect(bar(page)).toBeVisible();
  });

  test('picking another folder leaves the search', async ({ page }) => {
    await open(page);
    await search(page, true, 'invoice');
    await expect(bar(page)).toBeVisible();

    await page.getByLabel('Toggle sidebar').click();
    const sidebar = page.getByTestId('mailbox-sidebar');
    await sidebar.getByRole('button', { name: 'Archive' }).first().click();

    // The whole folder, not the search carried into it
    await expect(row(page, 'Old holiday photos')).toBeVisible();
    await expect(row(page, 'Archived invoice')).toBeVisible();
    await expect(bar(page)).toHaveCount(0);
    await expect(marks(page)).toHaveCount(0);
  });

  test('switching accounts leaves the search', async ({ page }) => {
    const OTHER = { email: 'other@example.net', password: 'other-Pa55word' };
    await mockApi(page);
    await installMockSocket(page);
    await installAccountServers(page, {
      [ACCOUNT]: { password: PASSWORD, messages: MESSAGES },
      [OTHER.email]: {
        password: OTHER.password,
        messages: [
          buildMessage(1, { subject: 'Their invoice' }),
          buildMessage(2, { subject: 'Their newsletter' }),
        ],
      },
    });
    await page.addInitScript(
      ({ first, second }) => {
        try {
          localStorage.setItem(
            'webmail_accounts',
            JSON.stringify([
              { email: first.email, aliasAuth: `${first.email}:${first.password}` },
              { email: second.email, aliasAuth: `${second.email}:${second.password}` },
            ]),
          );
          if (!localStorage.getItem('webmail_email')) {
            localStorage.setItem('webmail_email', first.email);
            localStorage.setItem('webmail_alias_auth', `${first.email}:${first.password}`);
          }
        } catch {
          // sandboxed frame
        }
      },
      { first: { email: ACCOUNT, password: PASSWORD }, second: OTHER },
    );
    await openMailbox(page, 'Invoice for March');
    await search(page, true, 'invoice');
    await expect(bar(page)).toBeVisible();

    await page.getByLabel('Toggle sidebar').click();
    const sidebar = page.getByTestId('mailbox-sidebar');
    await sidebar.getByRole('button', { name: ACCOUNT }).first().click();
    await sidebar.getByRole('button', { name: OTHER.email }).click();

    await expect(row(page, 'Their newsletter')).toBeVisible({ timeout: 15_000 });
    await expect(bar(page)).toHaveCount(0);
    await expect(marks(page)).toHaveCount(0);
  });

  // The account switch clears the search, but a search still waiting on the
  // server used to finish afterwards and turn it back on, with nothing found,
  // over the new account's inbox (seen on CI WebKit, where searches are slow).
  test('a search still running when the account switches does not come back', async ({ page }) => {
    const OTHER = { email: 'other@example.net', password: 'other-Pa55word' };
    await mockApi(page);
    await installMockSocket(page);
    await installAccountServers(page, {
      [ACCOUNT]: {
        password: PASSWORD,
        messages: MESSAGES,
        listDelay: (params) => (params.search ? 2_500 : 0),
      },
      [OTHER.email]: {
        password: OTHER.password,
        messages: [
          buildMessage(1, { subject: 'Their invoice' }),
          buildMessage(2, { subject: 'Their newsletter' }),
        ],
      },
    });
    await page.addInitScript(
      ({ first, second }) => {
        try {
          localStorage.setItem(
            'webmail_accounts',
            JSON.stringify([
              { email: first.email, aliasAuth: `${first.email}:${first.password}` },
              { email: second.email, aliasAuth: `${second.email}:${second.password}` },
            ]),
          );
          if (!localStorage.getItem('webmail_email')) {
            localStorage.setItem('webmail_email', first.email);
            localStorage.setItem('webmail_alias_auth', `${first.email}:${first.password}`);
          }
        } catch {
          // sandboxed frame
        }
      },
      { first: { email: ACCOUNT, password: PASSWORD }, second: OTHER },
    );
    await openMailbox(page, 'Invoice for March');
    await search(page, true, 'invoice');
    await expect(bar(page)).toBeVisible();

    await page.getByLabel('Toggle sidebar').click();
    const sidebar = page.getByTestId('mailbox-sidebar');
    await sidebar.getByRole('button', { name: ACCOUNT }).first().click();
    await sidebar.getByRole('button', { name: OTHER.email }).click();

    await expect(row(page, 'Their newsletter')).toBeVisible({ timeout: 15_000 });
    await expect(bar(page)).toHaveCount(0);
    await expect(marks(page)).toHaveCount(0);
  });

  test('the rows found have the words searched for marked', async ({ page }) => {
    await open(page);
    await search(page, true, 'invoice');
    await expect(row(page, 'Reinvoiced: April')).toBeVisible();
    await expect(marks(page).first()).toBeVisible();
    const texts = await markTexts(page);
    expect(texts.length).toBeGreaterThanOrEqual(4);
    expect(new Set(texts.map((t) => t.toLowerCase()))).toEqual(new Set(['invoice']));
  });
});

test.describe('the words of a search, marked in the rows found', () => {
  test.skip(({ isMobile }) => isMobile, 'Lists of a wide screen');

  async function chooseView(page, style) {
    await page.getByTestId('view-menu-toggle').click();
    await page.getByTestId('view-menu').locator(`[data-list-style="${style}"]`).click();
    await expect(page.getByTestId('view-menu')).toHaveCount(0);
  }

  test('a wide screen has no query bar: its search field shows the query', async ({ page }) => {
    await open(page);
    await search(page, false, 'invoice');
    await expect(marks(page).first()).toBeVisible();
    await expect(page.getByPlaceholder('Search mail')).toHaveValue('invoice');
    await expect(bar(page)).toHaveCount(0);
  });

  for (const style of ['lines', 'cards']) {
    test(`${style}: subject, sender and preview are marked, and unmarked after`, async ({
      page,
    }) => {
      await open(page);
      await chooseView(page, style);
      await expect(marks(page)).toHaveCount(0);

      await search(page, false, 'invoice');
      await expect(row(page, 'Lunch plans')).toHaveCount(0);
      await expect(row(page, 'Reinvoiced: April')).toBeVisible();

      // Subject (in the middle of a word too), preview and sender
      const march = row(page, 'Invoice for March');
      await expect(march.locator('mark').first()).toHaveText('Invoice');
      await expect(march.locator('mark', { hasText: /^invoice$/ })).toHaveCount(1);
      await expect(row(page, 'Reinvoiced: April').locator('mark').first()).toBeVisible();
      await expect(row(page, 'Adam Invoice').locator('mark', { hasText: /^Invoice$/ })).toHaveCount(
        1,
      );
      expect(await markTexts(page, '[data-conversation-row]:has-text("Reinvoiced")')).toContain(
        'invoice',
      );
      // Marking adds no spaces: the row still reads as it did
      await expect(row(page, 'Reinvoiced: April')).toContainText('Reinvoiced: April');

      // The mark is visibly a highlight, and keeps the row's text colour
      const style_ = await march
        .locator('mark')
        .first()
        .evaluate((el) => {
          const own = getComputedStyle(el);
          return {
            background: own.backgroundColor,
            color: own.color,
            parent: getComputedStyle(el.parentElement).color,
          };
        });
      expect(style_.background).not.toBe('rgba(0, 0, 0, 0)');
      expect(style_.color).toBe(style_.parent);

      await page.getByPlaceholder('Search mail').fill('');
      await expect(row(page, 'Lunch plans')).toBeVisible();
      await expect(marks(page)).toHaveCount(0);
    });
  }

  test('table: the subject and sender cells are marked, and unmarked after', async ({ page }) => {
    await open(page);
    await chooseView(page, 'table');
    await expect(page.getByTestId('message-table-header')).toBeVisible();

    await search(page, false, 'invoice');
    await expect(row(page, 'Lunch plans')).toHaveCount(0);
    await expect(row(page, 'Invoice for March').locator('[data-cell="subject"] mark')).toHaveText(
      'Invoice',
    );
    await expect(row(page, 'Adam Invoice').locator('[data-cell="sender"] mark')).toHaveText(
      'Invoice',
    );
    await expect(row(page, 'Reinvoiced: April').locator('[data-cell="subject"]')).toHaveText(
      'Reinvoiced: April',
    );

    await page.getByPlaceholder('Search mail').fill('');
    await expect(row(page, 'Lunch plans')).toBeVisible();
    await expect(marks(page)).toHaveCount(0);
  });

  test('a subject that looks like markup stays text when marked', async ({ page }) => {
    await open(page);
    await search(page, false, 'invoice');
    const evil = page.locator('[data-conversation-row]', { hasText: 'onerror' });
    await expect(evil).toBeVisible();
    await expect(evil).toContainText(XSS_SUBJECT);
    await expect(evil.locator('mark').first()).toHaveText('invoice');
    await expect(evil.locator('img[src="x"], b, script')).toHaveCount(0);
    expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  });

  test('an operator marks its value in its own field only', async ({ page }) => {
    await open(page);
    await search(page, false, 'subject:march');
    const march = row(page, 'Invoice for March');
    await expect(march).toBeVisible();
    await expect(row(page, 'Lunch plans')).toHaveCount(0);
    await expect(march.locator('mark')).toHaveText(['March']);

    // A sender filter marks the sender, not the same word elsewhere, and
    // is:/has: mark nothing.
    await search(page, false, 'from:zoe is:read');
    await expect(row(page, 'Lunch plans')).toHaveCount(0);
    await expect(march.locator('mark')).toHaveText(['Zoe']);
  });

  test('accents are ignored the way the search ignores them', async ({ page }) => {
    await open(page);
    await search(page, false, 'resume');
    const march = row(page, 'Invoice for March');
    await expect(march).toBeVisible();
    await expect(march.locator('mark')).toHaveText(['Résumé']);
  });
});

// in:all (and Starred) lists mail of every folder, whichever folder is open
// underneath: what a row offers and how it opens go by the message's folder.
test.describe('a search of every folder, from another folder', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop');

  let server;
  test.beforeEach(async ({ page }) => {
    // Three panes: the list stays beside the reader.
    await page.addInitScript(() => {
      try {
        localStorage.setItem('webmail_layout_mode', 'classic');
      } catch {
        // sandboxed frame
      }
    });
    await setupAuthenticatedMailbox(page);
    await installMockSocket(page);
    server = await installMailServer(page, {
      messages: [
        buildMessage(1, { subject: 'Plain inbox mail' }),
        buildMessage(2, { subject: 'Report received' }),
        buildMessage(3, { subject: 'Report draft', folder: 'Drafts' }),
        buildMessage(4, { subject: 'Report in trash', folder: 'Trash' }),
      ],
    });
    await openMailbox(page, 'Plain inbox mail');
  });
  const openFolder = async (page, path, subject) => {
    await page.evaluate((hash) => (window.location.hash = hash), path);
    await expect(row(page, subject)).toBeVisible({ timeout: 15_000 });
  };
  const searchEverywhere = async (page) => {
    await page.getByPlaceholder('Search mail').fill('subject:report in:all');
    for (const subject of ['Report received', 'Report draft', 'Report in trash']) {
      await expect(row(page, subject)).toBeVisible({ timeout: 15_000 });
    }
  };
  const composer = (page) => page.getByTestId('compose-modal');
  const menu = (page) => page.locator('[data-context-menu]');

  test('with Drafts open, received mail opens to read and only a draft opens to edit', async ({
    page,
  }) => {
    await openFolder(page, 'Drafts', 'Report draft');
    await searchEverywhere(page);
    await row(page, 'Report received').click();
    await expect(page.locator('.fe-reader').getByText('Report received').first()).toBeVisible({
      timeout: 15_000,
    });
    await expect(composer(page)).toHaveCount(0);
    await row(page, 'Report received').dblclick();
    await expect(composer(page)).toHaveCount(0);
    expect(server.changesFor('msg-2')).toEqual([]);

    await row(page, 'Report draft').click();
    await expect(composer(page)).toBeVisible();
  });

  test('the row menu offers what fits the folder of the message', async ({ page }) => {
    await searchEverywhere(page);
    await row(page, 'Report in trash').click({ button: 'right' });
    await expect(menu(page).getByText('Delete permanently')).toBeVisible();
    // (a click beside the menu closes it)
    await page.mouse.click(5, 5);
    await expect(menu(page)).toHaveCount(0);

    await openFolder(page, 'Trash', 'Report in trash');
    await searchEverywhere(page);
    await row(page, 'Report received').click({ button: 'right' });
    await expect(menu(page).getByText('Report spam')).toBeVisible();
    await expect(menu(page).getByText('Delete permanently')).toHaveCount(0);
  });
});
