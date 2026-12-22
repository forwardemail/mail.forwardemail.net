import { test, expect } from '@playwright/test';
import { mockApi } from './mockApi.js';
import { setupAuthenticatedSession, uploadICSFile } from '../fixtures/calendar-helpers.js';
import { fileURLToPath } from 'url';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/** The events sent to the server from now on. `refuse` picks the ones it answers 500. */
async function recordPosts(page, refuse = () => false) {
  const posts = [];
  await page.route('**/v1/calendar-events**', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    posts.push(route.request().postDataJSON().ical);
    return refuse(posts.length)
      ? route.fulfill({ status: 500, body: '{"message":"Server error"}' })
      : route.fallback();
  });
  return posts;
}

test.describe('ICS File Upload', () => {
  test.beforeEach(async ({ page }) => {
    await mockApi(page);
    await setupAuthenticatedSession(page);
    await page.goto('/calendar');
    await page.waitForSelector('.sx-svelte-calendar-wrapper', { timeout: 10000 });
  });

  test('should have import file input available', async ({ page }) => {
    // The import button triggers a file input - verify it's available
    const fileInput = page.locator(
      'input[type="file"][accept*="ics"], input[type="file"][accept*="calendar"]',
    );
    await expect(fileInput).toBeAttached();
  });

  for (const [file, count, toast] of [
    ['simple-event.ics', 1, 'Imported 1 event'],
    ['event-with-details.ics', 1, 'Imported 1 event'],
    ['all-day-event.ics', 1, 'Imported 1 event'],
    ['multi-event.ics', 3, 'Imported 3 events'],
  ]) {
    test(`uploads the events of ${file}`, async ({ page }) => {
      const posts = await recordPosts(page);
      const path = join(__dirname, '../fixtures/ics', file);
      await uploadICSFile(page, path);
      await expect(page.getByTestId('toast-message')).toHaveText(toast);
      const summaries = (ical) => ical.match(/^SUMMARY:.*$/gm).map((line) => line.trim());
      expect(posts).toHaveLength(count);
      expect(posts.flatMap(summaries)).toEqual(summaries(readFileSync(path, 'utf8')));
    });
  }

  test('says how many events could not be imported', async ({ page }) => {
    await recordPosts(page, (count) => count === 2);
    await uploadICSFile(page, join(__dirname, '../fixtures/ics/multi-event.ics'));
    await expect(page.getByTestId('toast-message')).toHaveText(
      'Events imported: 2. Not imported: 1.',
    );
  });

  test('is an error when nothing could be imported', async ({ page }) => {
    await recordPosts(page, () => true);
    await uploadICSFile(page, join(__dirname, '../fixtures/ics/multi-event.ics'));
    await expect(page.locator('[data-toast-type="error"]')).toContainText('No events imported');
  });
});
