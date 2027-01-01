import { expect, test } from '@playwright/test';
import { setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import {
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
  row,
} from '../fixtures/state-helpers.js';

// Layout details found in the visual sweep: what stays readable and where
// things stay put.

const prefs = (page, values) =>
  page.addInitScript((entries) => {
    try {
      for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value);
    } catch {
      // sandboxed email frame
    }
  }, values);

const SUBJECT = 'Budget review';

async function mailbox(page) {
  await setupAuthenticatedMailbox(page);
  await installMockSocket(page);
  await installMailServer(page, {
    messages: [
      buildMessage(1, {
        subject: SUBJECT,
        snippet: 'A long preview of the message body that goes on and on. '.repeat(6),
      }),
      buildMessage(2),
    ],
  });
}

test.describe('the message list', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop layouts');

  test('single lines beside the reader show the subject before the preview', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await prefs(page, { 'fe:card-view': 'false', webmail_layout_mode: 'classic' });
    await mailbox(page);
    await openMailbox(page, SUBJECT);
    const subject = row(page, SUBJECT).getByText(SUBJECT, { exact: true });
    await expect(subject).toBeVisible();
    // The preview gives way to the subject. The subject is whole, unless
    // the preview has already given up all of its room: the fixture's date
    // is in another year from 2027 on, and a date with its year is wider.
    const { cut, preview } = await subject.evaluate((el) => ({
      cut: el.scrollWidth > el.clientWidth + 1,
      preview: el.nextElementSibling?.getBoundingClientRect().width ?? 0,
    }));
    expect(cut && preview > 0).toBe(false);
  });

  test('a search that finds nothing keeps the list header where it was', async ({ page }) => {
    await mailbox(page);
    await openMailbox(page, SUBJECT);
    const title = page.getByTestId('list-title');
    await expect(title).toBeVisible();
    const search = page.getByRole('searchbox').first();
    await search.click();
    const before = await search.boundingBox();
    await search.fill('zzqqnothingmatches');
    await page.keyboard.press('Enter');
    await expect(page.getByText('No results found')).toBeVisible();
    await expect(title).toBeVisible();
    const after = await search.boundingBox();
    expect(Math.abs(after.y - before.y)).toBeLessThan(2);
    expect(Math.abs(after.x - before.x)).toBeLessThan(2);
  });

  test('the reader with nothing open says so in the middle, as the list does', async ({ page }) => {
    await prefs(page, { webmail_layout_mode: 'classic' });
    await mailbox(page);
    // A folder with nothing selected
    await page.goto('/');
    await page.goto('/mailbox#Archive');
    const empty = page.getByTestId('reader-empty');
    await expect(empty).toBeVisible();
    const pane = await page.getByTestId('reader-pane').boundingBox();
    const box = await empty.boundingBox();
    // Centred across the pane
    const centre = box.x + box.width / 2;
    expect(Math.abs(centre - (pane.x + pane.width / 2))).toBeLessThan(24);
  });
});

test.describe('settings on a phone', () => {
  test('a link to the keyboard shortcuts shows them, not an empty page', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mailbox(page);
    await openMailbox(page, SUBJECT);
    await page.goto('/mailbox/settings#shortcuts');
    await expect(page.getByText('Keyboard shortcuts', { exact: true }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reset to defaults' })).toBeVisible();
  });
});

test.describe('calendar in the dark theme', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop calendar');

  test('the date field uses the app surface, not the library near-black', async ({ page }) => {
    const { mockApi } = await import('./mockApi.js');
    await prefs(page, { webmail_theme: 'dark' });
    await setupAuthenticatedMailbox(page);
    await mockApi(page);
    await page.goto('/');
    await page.goto('/calendar');
    const input = page.locator('.sx__date-input').first();
    await expect(input).toBeVisible({ timeout: 15_000 });
    const background = await input.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(background).not.toBe('rgb(20, 18, 24)');
  });
});

test.describe('calendar words in languages the calendar library lacks', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop calendar');

  for (const [language, today, month] of [
    ['ar', 'اليوم', 'شهر'],
    ['th', 'วันนี้', 'เดือน'],
  ]) {
    test(`in ${language} its buttons are in ${language}`, async ({ page }) => {
      const { mockApi } = await import('./mockApi.js');
      await prefs(page, { webmail_language: language });
      await setupAuthenticatedMailbox(page);
      await mockApi(page);
      await page.goto('/');
      await page.goto('/calendar');
      await expect(page.locator('.sx__today-button').first()).toHaveText(today, {
        timeout: 15_000,
      });
      await expect(page.locator('.sx__view-selection-selected-item').first()).toContainText(month);
    });
  }
});

test.describe('two messages being written', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop windows');

  test('a minimized draft stays in view beside the next message window', async ({ page }) => {
    await mailbox(page);
    await openMailbox(page, SUBJECT);
    await page.getByTestId('compose-button').first().click();
    const compose = page.getByTestId('compose-modal');
    await compose.getByPlaceholder('Subject').fill('First draft');
    await page.getByLabel('Minimize to dock').click();
    const dock = page.getByTestId('minimized-drafts');
    await expect(dock).toContainText('First draft');
    await page.getByTestId('compose-button').first().click();
    await expect(compose).toBeVisible();
    const a = await dock.boundingBox();
    const b = await compose.boundingBox();
    // Side by side, not one under the other
    expect(a.x + a.width).toBeLessThanOrEqual(b.x + 1);
  });
});

test.describe('a dialog over a message being written', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop windows');

  test('dims the message window too, as it does the rest of the app', async ({ page }) => {
    // Wide enough that the message's link is not under the message window
    await page.setViewportSize({ width: 1800, height: 1000 });
    await prefs(page, { webmail_confirm_open_links: 'true', webmail_layout_mode: 'classic' });
    await mailbox(page);
    await page.route(/\/v1\/messages\/msg-1(\?.*)?$/, (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ...{ id: 'msg-1', subject: SUBJECT },
              nodemailer: { html: '<p><a href="https://docs.example.com/">Docs</a></p>' },
            }),
          })
        : route.fallback(),
    );
    await openMailbox(page, SUBJECT);
    await row(page, SUBJECT).click();
    await page.getByTestId('compose-button').first().click();
    const compose = page.getByTestId('compose-modal');
    await expect(compose).toBeVisible();
    await page.frameLocator('iframe.fe-email-iframe').first().getByText('Docs').click();
    await expect(page.getByTestId('link-confirm')).toBeVisible();
    const box = await compose.boundingBox();
    const onTop = await page.evaluate(
      ({ x, y }) =>
        Boolean(document.elementFromPoint(x, y)?.closest('[data-testid="compose-modal"]')),
      { x: box.x + box.width - 20, y: box.y + box.height - 20 },
    );
    expect(onTop).toBe(false);
  });
});

test.describe('calendar week and day', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop calendar');

  test('open at the start of the working day, not at 1 AM', async ({ page }) => {
    const { mockApi } = await import('./mockApi.js');
    await setupAuthenticatedMailbox(page);
    await mockApi(page);
    await page.goto('/');
    await page.goto('/calendar');
    await page.getByTestId('calendar-view-week').click({ timeout: 15_000 });
    const view = page.locator('.sx-wrapper .sx__view-container').first();
    await expect(view.locator('.sx__week-grid')).toBeVisible();
    await expect.poll(() => view.evaluate((el) => el.scrollTop)).toBeGreaterThan(100);
    // and 7 AM is the first hour in sight
    const firstHour = await view.evaluate((el) => {
      const grid = el.querySelector('.sx__week-grid');
      return Math.round((el.scrollTop / grid.offsetHeight) * 24);
    });
    expect(firstHour).toBe(7);
  });
});
