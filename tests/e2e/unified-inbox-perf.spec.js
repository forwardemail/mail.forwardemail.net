import { expect, test } from '@playwright/test';
import { buildMessage } from '../fixtures/state-helpers.js';
import { account, accountOnScreen, signIn } from '../fixtures/unified-helpers.js';

// All inboxes with a lot of mail: five accounts of 20,000 messages each.
// What a person does there has a time budget, measured in the page from the
// click to the frame that shows the result. The budgets below are for an
// ordinary laptop; a shared CI runner gets BUDGET_FACTOR times as long.
//
// Run by itself for the numbers: each measurement is printed as "PERF name ms".

const ACCOUNTS = [
  'alex@example.com',
  'support@example.org',
  'sales@example.net',
  'ops@example.net',
  'billing@example.org',
].map(account);
const PER_ACCOUNT = Number(process.env.UNIFIED_PERF_MESSAGES || 20_000);
// (2 locally: a laptop shared with other work; 6 on a shared CI runner)
const BUDGET_FACTOR = Number(process.env.PERF_BUDGET_FACTOR || (process.env.CI ? 6 : 2));
const BUDGET = {
  // All inboxes ↔ an account, rows painted from what is already in memory
  switch: 150,
  // a row checked
  select: 50,
  // a message opened a second time (its body is cached)
  openCached: 150,
  // the longest the page may be busy in one go while the list is scrolled
  longTask: 200,
  // another account from the rail, its folders and rows drawn from memory
  accountSwitch: 200,
};
const within = (name) => BUDGET[name] * BUDGET_FACTOR;

const mailOf = (index) => {
  const name = ACCOUNTS[index].email.split('@')[0];
  return Array.from({ length: PER_ACCOUNT }, (_, i) => {
    const n = i * ACCOUNTS.length + index + 1;
    return buildMessage(n, { id: `${name}-${n}`, subject: `${name} ${n}`, unread: i % 7 === 0 });
  });
};

const ROW = '[data-testid="message-list-pane"][data-unified] [data-testid="message-row"]';
const OWN_ROW = '[data-testid="message-list-pane"]:not([data-unified]) [data-testid="message-row"]';

/**
 * Milliseconds from `act` (run in the page) to the first frame in which
 * `ready` (a selector, or a function body returning true) holds.
 */
const timed = (page, act, ready) =>
  page.evaluate(
    ([actSource, readySource]) =>
      new Promise((resolve) => {
        const isReady =
          readySource.startsWith('return') || readySource.includes(';')
            ? new Function(readySource)
            : () => Boolean(document.querySelector(readySource));
        const started = performance.now();
        new Function(actSource)();
        // (a step that never gets there fails its budget, as Infinity)
        const giveUp = started + 30_000;
        const look = () => {
          if (isReady()) requestAnimationFrame(() => resolve(performance.now() - started));
          else if (performance.now() > giveUp) resolve(Infinity);
          else requestAnimationFrame(look);
        };
        look();
      }),
    [act, ready],
  );
// The checkbox of row `index` is clicked, and the time until it shows checked.
const checkRow = (page, index) =>
  timed(
    page,
    `document.querySelectorAll(${JSON.stringify(ROW)})[${index}].querySelector('[data-slot="checkbox"]').click();`,
    `return document.querySelectorAll(${JSON.stringify(ROW)})[${index}].querySelector('[data-slot="checkbox"]')?.getAttribute('aria-label') === 'Deselect';`,
  );
const click = (selector) => `document.querySelector(${JSON.stringify(selector)}).click();`;
const report = (name, ms) => console.log(`PERF ${name} ${Math.round(ms)}`);

test.describe('All inboxes with five accounts of 20,000 messages', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop');
  test.describe.configure({ mode: 'serial' });

  test('opening, switching, selecting, opening a message and scrolling stay within budget', async ({
    page,
  }) => {
    test.setTimeout(300_000);
    // Three panes, so a message opens beside the list.
    await page.addInitScript(() => localStorage.setItem('webmail_layout_mode', 'classic'));
    const { servers } = await signIn(
      page,
      ACCOUNTS.map((owner, index) => ({ account: owner, messages: mailOf(index) })),
    );
    await page.goto('/');
    await page.goto('/mailbox#INBOX');
    await expect(page.locator(OWN_ROW).first()).toBeVisible({ timeout: 30_000 });
    await page.evaluate(() => {
      window.__longTasks = [];
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) window.__longTasks.push(entry.duration);
      }).observe({ entryTypes: ['longtask'] });
    });
    const longest = () => page.evaluate(() => Math.max(0, ...window.__longTasks.splice(0)));
    const unified = '[data-testid="account-rail-unified"]';
    const firstOther = `[data-testid="account-rail"] [data-account="${ACCOUNTS[1].email}"]`;

    // The first time: every account's cache is read and its server asked.
    report('open-first', await timed(page, click(unified), ROW));
    // Rows of all five accounts, newest first.
    await expect
      .poll(
        () =>
          page.locator(ROW).evaluateAll((rows) => new Set(rows.map((r) => r.dataset.account)).size),
        { timeout: 30_000 },
      )
      .toBe(ACCOUNTS.length);
    const order = await page
      .locator(ROW)
      .evaluateAll((rows) => rows.map((r) => Number(r.dataset.latestMessageId.split('-')[1])));
    expect(order.slice(0, 10)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Only what is listed is in memory and in the page, not 100,000 rows.
    expect(order.length).toBeLessThanOrEqual(500);

    // Back to the account's own inbox, and to All inboxes again: both are
    // already in memory.
    const closed = await timed(page, click('[data-testid="unified-close"]'), OWN_ROW);
    report('close-to-account', closed);
    const reopened = await timed(page, click(unified), ROW);
    report('reopen', reopened);
    expect(closed).toBeLessThan(within('switch'));
    expect(reopened).toBeLessThan(within('switch'));

    // A row is checked. The first check also brings out the checkboxes of
    // every row (the list's checkbox mode); the next ones only check.
    const firstCheck = await checkRow(page, 3);
    report('select-first-row', firstCheck);
    expect(firstCheck).toBeLessThan(within('switch'));
    const selected = await checkRow(page, 5);
    report('select-row', selected);
    expect(selected).toBeLessThan(within('select'));
    await page.getByTestId('bulk-actions').getByRole('button', { name: 'Clear selection' }).click();
    await expect(page.locator(`${ROW} [data-slot="checkbox"][aria-label="Deselect"]`)).toHaveCount(
      0,
    );
    // Every loaded row at once, and none.
    const all = await timed(
      page,
      click('[data-testid="select-all"]'),
      `return document.querySelectorAll(${JSON.stringify(ROW)}).length === document.querySelectorAll(${JSON.stringify(`${ROW} [data-slot="checkbox"][aria-label="Deselect"]`)}).length;`,
    );
    report('select-all', all);
    expect(all).toBeLessThan(within('switch'));
    await page.getByTestId('bulk-actions').getByRole('button', { name: 'Clear selection' }).click();
    await expect(page.locator(`${ROW} [data-slot="checkbox"][aria-label="Deselect"]`)).toHaveCount(
      0,
    );

    // A message of another account: the first time its body is fetched, the
    // second time it comes from the cache.
    const openRow = (index) =>
      `document.querySelectorAll(${JSON.stringify(ROW)})[${index}].click();`;
    const readerShows = (index) =>
      `const row = document.querySelectorAll(${JSON.stringify(ROW)})[${index}]; const text = [...document.querySelectorAll('.fe-reader, [data-testid="reader-pane"]')].map((el) => el.textContent).join(' '); return Boolean(row && text.includes(row.dataset.latestMessageId.replace('-', ' ')) && [...document.querySelectorAll('.fe-reader iframe, [data-testid="reader-pane"] iframe')].some((frame) => /Body of message/.test(frame.srcdoc || '')));`;
    const first = await timed(page, openRow(1), readerShows(1));
    report('open-message-first', first);
    if (first === Infinity) {
      // What the reader shows instead, to tell why.
      console.log(
        'PERF-DEBUG',
        await page.evaluate(
          (rowSelector) => ({
            row: document.querySelectorAll(rowSelector)[1]?.outerHTML.slice(0, 400),
            reader: [...document.querySelectorAll('.fe-reader, [data-testid="reader-pane"]')]
              .map((el) => el.textContent.slice(0, 300))
              .join(' | '),
          }),
          ROW,
        ),
      );
    }
    expect(first).toBeLessThan(Infinity);
    report('open-message-next', await timed(page, openRow(2), readerShows(2)));
    const cached = await timed(page, openRow(1), readerShows(1));
    report('open-message-cached', cached);
    expect(cached).toBeLessThan(within('openCached'));
    expect(await accountOnScreen(page)).toBe(ACCOUNTS[0].email);

    // Scrolling down loads older mail of the accounts that hold the list
    // back, a page at a time, and the page stays responsive throughout.
    await longest();
    const scroller = page.locator('.fe-message-list-wrapper');
    // How many rows the list holds: it draws the ones around the screen, and
    // is as high as all of them.
    const held = () =>
      scroller.evaluate((el) => {
        const [first, second] = el.querySelectorAll('.fe-msg-row');
        if (!first || !second) return 0;
        const each = second.getBoundingClientRect().top - first.getBoundingClientRect().top;
        return each > 0 ? Math.round(el.scrollHeight / each) : 0;
      });
    let rows = await held();
    for (let pass = 0; pass < 8; pass += 1) {
      await scroller.evaluate(async (el) => {
        // Down to the end of the list, a screen at a time, as a person scrolls.
        for (let i = 0; i < 200 && el.scrollTop + el.clientHeight < el.scrollHeight - 2; i += 1) {
          el.scrollTop += el.clientHeight * 0.8;
          await new Promise((resolve) => requestAnimationFrame(resolve));
        }
      });
      try {
        await expect.poll(held, { timeout: 20_000 }).toBeGreaterThan(rows);
      } catch (error) {
        // Which pages each account was asked for, and where the list's end is.
        console.log(
          'PERF-DEBUG',
          JSON.stringify(
            Object.fromEntries(
              Object.entries(servers).map(([email, server]) => [
                email,
                server
                  .requests({ method: 'GET', path: '/v1/messages' })
                  .slice(-12)
                  .map((e) => `${e.params.page}/${e.params.limit}/${e.params.raw}`)
                  .join(' '),
              ]),
            ),
          ),
          await scroller.evaluate((el) => ({
            top: el.scrollTop,
            height: el.scrollHeight,
            client: el.clientHeight,
          })),
        );
        throw error;
      }
      rows = await held();
    }
    const scrollTask = await longest();
    report('scroll-longest-task', scrollTask);
    report('rows-after-scroll', rows);
    expect(rows).toBeGreaterThan(400);
    expect(scrollTask).toBeLessThan(within('longTask'));
    // Still in order after eight more pages from five accounts.
    const after = await page
      .locator(ROW)
      .evaluateAll((list) => list.map((r) => Number(r.dataset.latestMessageId.split('-')[1])));
    expect([...after].sort((a, b) => a - b)).toEqual(after);

    // With that many rows loaded: a row checked, and the switch both ways.
    // (the last rows drawn are the last of the list, which is at its end)
    const drawn = await page.locator(ROW).count();
    expect(drawn).toBeLessThan(300);
    const firstDeep = await checkRow(page, drawn - 5);
    report('select-first-row-many-loaded', firstDeep);
    expect(firstDeep).toBeLessThan(within('switch'));
    const selectedDeep = await checkRow(page, drawn - 3);
    report('select-row-many-loaded', selectedDeep);
    expect(selectedDeep).toBeLessThan(within('select'));
    await page.getByTestId('bulk-actions').getByRole('button', { name: 'Clear selection' }).click();
    const closedDeep = await timed(page, click('[data-testid="unified-close"]'), OWN_ROW);
    const reopenedDeep = await timed(page, click(unified), ROW);
    report('close-to-account-many-loaded', closedDeep);
    report('reopen-many-loaded', reopenedDeep);
    expect(closedDeep).toBeLessThan(within('switch'));
    expect(reopenedDeep).toBeLessThan(within('switch'));
    // The rows scrolled to are still there (the end of the list is in view,
    // so more may follow).
    await expect.poll(held, { timeout: 5_000 }).toBeGreaterThanOrEqual(rows);

    // To another account from the rail: drawn at once from what is in memory,
    // with none of the previous list's rows, while its cache and server are
    // read behind.
    const onlyOwnRows = (name) =>
      `const rows = [...document.querySelectorAll('[data-testid="message-row"]')]; return !document.querySelector('[data-testid="message-list-pane"][data-unified]') && rows.length > 0 && rows.every((r) => r.textContent.includes('${name} '));`;
    const switched = await timed(page, click(firstOther), onlyOwnRows('support'));
    report('switch-to-other-account', switched);
    expect(switched).toBeLessThan(within('accountSwitch'));
    // and back to the first account, which this window has shown already
    await page.waitForTimeout(1500);
    const back = await timed(
      page,
      click(`[data-testid="account-rail"] [data-account="${ACCOUNTS[0].email}"]`),
      onlyOwnRows('alex'),
    );
    report('switch-back-to-account', back);
    expect(back).toBeLessThan(within('accountSwitch'));
    await page.waitForTimeout(1500);
    await page
      .locator(`[data-testid="account-rail"] [data-account="${ACCOUNTS[1].email}"]`)
      .click();
    await expect(page.locator(OWN_ROW).first()).toContainText('support 2', { timeout: 30_000 });
    const reopenedAfter = await timed(page, click(unified), ROW);
    report('reopen-after-account-switch', reopenedAfter);
    expect(reopenedAfter).toBeLessThan(within('switch'));

    // No account was asked for more than the pages shown: nobody downloaded
    // 20,000 rows to show a few hundred.
    for (const owner of ACCOUNTS.slice(2)) {
      const pages = servers[owner.email]
        .requests({ method: 'GET', path: '/v1/messages' })
        .filter((e) => e.params.raw === 'false');
      expect(pages.length).toBeLessThan(40);
    }
  });
});
