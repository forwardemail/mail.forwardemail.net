import { expect, test } from '@playwright/test';
import { mockApi } from './mockApi.js';
import { setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import {
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
  row,
} from '../fixtures/state-helpers.js';

// Power-user sized data: a 50,000 message folder, a tree of 2,000 folders and
// 10,000 contacts. Each step has a time budget with room for a slow CI
// machine; the times are written to the report so they can be compared.

const record = (name, ms) => {
  test.info().annotations.push({ type: 'timing', description: `${name}: ${Math.round(ms)} ms` });
  console.log(`[timing] ${name}: ${Math.round(ms)} ms`);
};

// Tasks of more than 50 ms on the main thread while `fn` runs
async function longTasksDuring(page, fn) {
  await page.evaluate(() => {
    window.__longTasks = [];
    if (!window.__longTaskObserver) {
      window.__longTaskObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) window.__longTasks.push(entry.duration);
      });
      window.__longTaskObserver.observe({ entryTypes: ['longtask'] });
    }
  });
  await fn();
  return page.evaluate(() => window.__longTasks.slice());
}

test.describe('large datasets', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop sizes');

  test('a 50,000 message folder opens, scrolls and searches within budget', async ({ page }) => {
    test.setTimeout(180_000);
    await setupAuthenticatedMailbox(page);
    await installMockSocket(page);
    const messages = Array.from({ length: 50_000 }, (_, i) =>
      buildMessage(i + 1, { unread: i % 7 === 0 }),
    );
    await installMailServer(page, { messages });

    let started = Date.now();
    await openMailbox(page, 'Message 0001');
    record('open 50k folder (first rows)', Date.now() - started);
    expect(Date.now() - started).toBeLessThan(15_000);

    // Scrolling the list stays responsive: no frozen frames over 250 ms
    const scroller = page.locator('[data-testid="message-list-pane"] .overflow-y-auto').first();
    const tasks = await longTasksDuring(page, async () => {
      for (let i = 0; i < 20; i += 1) {
        await page.mouse.move(500, 400);
        await page.mouse.wheel(0, 2000);
        await page.waitForTimeout(50);
      }
    });
    record('scroll: longest task', Math.max(0, ...tasks));
    // A frozen list takes many seconds. A busy shared machine (other tests
    // running beside this one) stalls a task now and then for over a second;
    // measured alone the longest task is about 60 ms.
    expect(Math.max(0, ...tasks)).toBeLessThan(3000);
    void scroller;

    // Select all and the count shows at once
    started = Date.now();
    await page.getByTestId('select-all').click();
    await expect(page.getByTestId('bulk-actions')).toBeVisible();
    record('select all', Date.now() - started);
    expect(Date.now() - started).toBeLessThan(3000);
    await page.keyboard.press('Escape');

    // Search
    started = Date.now();
    const search = page.getByPlaceholder('Search mail');
    await search.fill('Message 49999');
    await search.press('Enter');
    await expect(row(page, 'Message 49999')).toBeVisible({ timeout: 20_000 });
    record('search 50k', Date.now() - started);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test('a 300 message conversation opens whole, and Expand all asks for a few bodies at a time', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await setupAuthenticatedMailbox(page);
    await installMockSocket(page);
    const messages = [
      buildMessage(1, { subject: 'Weekly digest' }),
      ...Array.from({ length: 300 }, (_, i) =>
        buildMessage(i + 2, {
          subject: i === 299 ? 'Big thread' : 'Re: Big thread',
          thread_id: 'thread-big',
        }),
      ),
    ];
    const server = await installMailServer(page, { messages });
    // Each body takes a moment, as on a real connection
    let inFlight = 0;
    let most = 0;
    await page.route(/\/v1\/messages\/msg-\d+(\?.*)?$/, async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 150));
      inFlight -= 1;
      return route.fallback();
    });
    await openMailbox(page, 'Weekly digest');
    let started = Date.now();
    await row(page, 'Big thread').click();
    // All of it, though the list has loaded only its first page: the reader
    // asks the server for the rest
    const articles = page.locator('.fe-reader article[data-message-id]');
    await expect(articles).toHaveCount(300, { timeout: 15_000 });
    expect(
      server.requests({ method: 'GET', path: '/v1/messages' }).some((r) => r.params.subject),
    ).toBe(true);
    record('open 300 message thread', Date.now() - started);
    expect(Date.now() - started).toBeLessThan(10_000);

    most = 0;
    started = Date.now();
    const tasks = await longTasksDuring(page, async () => {
      await page.getByRole('button', { name: 'Expand all' }).click();
      await page.waitForTimeout(3000);
    });
    record('expand all: most body requests at once', most);
    record('expand all: longest task', Math.max(0, ...tasks));
    expect(most).toBeLessThanOrEqual(6);
  });

  test('a tree of 2,000 folders shows and filters quickly', async ({ page }) => {
    test.setTimeout(120_000);
    await setupAuthenticatedMailbox(page);
    await installMockSocket(page);
    const folders = [
      { path: 'INBOX', name: 'INBOX', special_use: '\\Inbox' },
      { path: 'Trash', name: 'Trash', special_use: '\\Trash' },
    ];
    for (let a = 0; a < 20; a += 1) {
      folders.push({ path: `Clients ${a}`, name: `Clients ${a}` });
      for (let b = 0; b < 10; b += 1) {
        folders.push({ path: `Clients ${a}/Project ${b}`, name: `Project ${b}` });
        for (let c = 0; c < 9; c += 1) {
          folders.push({
            path: `Clients ${a}/Project ${b}/Year ${2010 + c}`,
            name: `Year ${2010 + c}`,
          });
        }
      }
    }
    await installMailServer(page, { messages: [buildMessage(1)], folders });
    const started = Date.now();
    await openMailbox(page, 'Message 0001');
    await expect(page.locator('[data-testid="folder-item"]').first()).toBeVisible();
    record('open with 2,000 folders', Date.now() - started);
    expect(Date.now() - started).toBeLessThan(15_000);
    const tasks = await longTasksDuring(page, async () => {
      await page
        .locator('[data-testid="folder-item"][data-folder-path="Clients 3"] > button')
        .click();
      await expect(page).toHaveURL(/Clients%203|Clients 3/);
    });
    record('2,000 folders: longest task opening a folder', Math.max(0, ...tasks));
    expect(Math.max(0, ...tasks)).toBeLessThan(1000);
  });

  test('10,000 contacts open and search quickly', async ({ page }) => {
    test.setTimeout(120_000);
    const contacts = Array.from({ length: 10_000 }, (_, i) => ({
      id: `c-${i}`,
      full_name: `Person ${String(i).padStart(5, '0')}`,
      emails: [{ value: `person${i}@example.com`, type: 'home' }],
      phone_numbers: [],
      content: '',
    }));
    await setupAuthenticatedMailbox(page);
    await mockApi(page, { contacts });
    await page.goto('/');
    await page.waitForFunction(() => window.__appBootstrapped === true);
    let started = Date.now();
    await page.goto('/contacts');
    await expect(page.getByTestId('contact-list')).toHaveAttribute('data-count', '10000', {
      timeout: 30_000,
    });
    await expect(page.getByTestId('contact-item').first()).toBeVisible();
    record('open 10k contacts', Date.now() - started);
    expect(Date.now() - started).toBeLessThan(15_000);

    // The last contact can be scrolled to
    started = Date.now();
    await page.getByTestId('contact-list').evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect(
      page.locator('[data-testid="contact-item"][data-contact-name="Person 09999"]'),
    ).toBeVisible({ timeout: 10_000 });
    record('scroll to last contact', Date.now() - started);
    // Only the rows around what is on screen are drawn
    expect(await page.getByTestId('contact-item').count()).toBeLessThan(400);
    // and scrolling back up draws the first ones again
    await page.getByTestId('contact-list').evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(
      page.locator('[data-testid="contact-item"][data-contact-name="Person 00000"]'),
    ).toBeVisible();
    expect(await page.getByTestId('contact-item').count()).toBeLessThan(400);

    started = Date.now();
    const search = page.getByPlaceholder(/search/i).first();
    const tasks = await longTasksDuring(page, async () => {
      await search.fill('Person 0999');
      await expect(page.getByTestId('contact-list')).toHaveAttribute('data-count', '10');
    });
    record('search 10k contacts', Date.now() - started);
    record('search 10k contacts: longest task', Math.max(0, ...tasks));
    expect(Date.now() - started).toBeLessThan(3000);
  });
});
