import { test, expect } from '@playwright/test';
import { mockApi } from './mockApi.js';
import { setupAuthenticatedSession, openNewEventModal } from '../fixtures/calendar-helpers.js';

test.describe('Event Creation', () => {
  test.beforeEach(async ({ page }) => {
    await mockApi(page);
    await setupAuthenticatedSession(page);
    await page.goto('/calendar');
    await page.waitForSelector('.sx-svelte-calendar-wrapper', { timeout: 10000 });
  });

  test('should open new event modal from the Calendar header', async ({ page }) => {
    const modal = await openNewEventModal(page);
    await expect(modal).toBeVisible();
    await expect(modal.getByRole('heading', { name: 'New event' })).toBeVisible();
    await expect(modal.getByLabel('Title')).toBeFocused();
  });

  test('should create basic timed event', async ({ page }) => {
    const modal = await openNewEventModal(page);
    await modal.getByLabel('Title').fill('Project Kickoff');
    await modal.getByLabel('Start date').fill('2026-01-25');

    // Verify Save button becomes enabled with valid input
    const saveButton = modal.locator('button:has-text("Save")');
    await expect(saveButton).toBeEnabled();
  });

  test('should create all-day event', async ({ page }) => {
    const modal = await openNewEventModal(page);
    await modal.getByLabel('Title').fill('Holiday');
    await modal.getByLabel('Start date').fill('2026-01-30');

    // Click the All-day checkbox
    await modal.getByLabel('All-day').check();

    // Verify time inputs are hidden when all-day is checked
    await expect(modal.getByText('Start time')).not.toBeVisible();
    await expect(modal.getByText('End time')).not.toBeVisible();

    // Verify Save button is enabled
    const saveButton = modal.locator('button:has-text("Save")');
    await expect(saveButton).toBeEnabled();
  });

  test('should create event with optional fields', async ({ page }) => {
    const modal = await openNewEventModal(page);
    await modal.getByLabel('Title').fill('Client Demo');
    await modal.getByLabel('Start date').fill('2026-01-26');
    await modal.getByLabel('Description').fill('Demonstrate new features to client');

    // Expand optional fields
    await modal.locator('button:has-text("More details")').click();

    // Verify optional fields are visible and can be filled
    await expect(modal.locator('input[placeholder="Add location"]')).toBeVisible();
    await modal.locator('input[placeholder="Add location"]').fill('Conference Room A');
    await modal.locator('input[type="url"][placeholder="https://"]').fill('https://zoom.us/j/123');

    // Verify Save button is enabled
    const saveButton = modal.locator('button:has-text("Save")');
    await expect(saveButton).toBeEnabled();
  });

  test('should validate required title field', async ({ page }) => {
    const modal = await openNewEventModal(page);

    // Title starts empty, Save should be disabled
    const saveButton = modal.locator('button:has-text("Save")');
    await expect(saveButton).toBeDisabled();

    // Fill title to verify button becomes enabled
    await modal.getByLabel('Title').fill('Test Event');
    await expect(saveButton).toBeEnabled();

    await expect(modal).toBeVisible();
  });

  test('should close modal on Cancel button', async ({ page }) => {
    const modal = await openNewEventModal(page);
    await modal.getByLabel('Title').fill('Test Event');

    await modal.locator('button:has-text("Cancel")').click();

    // A dirty form asks "Discard changes?" first
    await page.getByTestId('confirm-remove-yes').click();

    // Wait for the dialog to close
    await page.waitForSelector('div[role="dialog"]', { state: 'hidden', timeout: 5000 });
  });

  test('should close modal on Escape key', async ({ page }) => {
    await openNewEventModal(page);
    await page.keyboard.press('Escape');

    const modal = page.getByRole('dialog');
    await expect(modal).not.toBeVisible();
  });
});

// An event made after 11 PM defaults to 11:30 PM - 12:30 AM. Its end date has
// to be the next day, or Save refuses it as ending before it starts.
test.describe('Events past midnight', () => {
  test.use({ timezoneId: 'UTC', serviceWorkers: 'block' });

  async function openLateAtNight(page, posts) {
    await page.clock.install({ time: new Date('2026-11-12T23:10:00.000Z') });
    await setupAuthenticatedSession(page);
    await page.routeWebSocket(/\/v1\/ws/, () => {});
    await mockApi(page);
    await page.route('**/v1/calendar-events**', (route) => {
      if (route.request().method() === 'POST') posts.push(route.request().postData() || '');
      return route.fallback();
    });
    await page.goto('/calendar');
    await expect(page.getByTestId('calendar-ready')).toBeVisible({ timeout: 15_000 });
    return openNewEventModal(page);
  }

  test('a new event at 11:30 PM ends at 12:30 AM the next day and saves', async ({ page }) => {
    const posts = [];
    const modal = await openLateAtNight(page, posts);
    await expect(modal.getByLabel('End date')).toHaveValue('2026-11-13');
    await modal.getByLabel('Title').fill('Late call');
    await modal.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(() => posts.length).toBe(1);
    await expect(modal).toBeHidden();
  });

  test('moving the end back before midnight ends it the same day', async ({ page }) => {
    const posts = [];
    const modal = await openLateAtNight(page, posts);
    // Start time, then end time
    await modal.locator('input[type="time"]').nth(1).fill('23:45');
    await expect(modal.getByLabel('End date')).toHaveValue('2026-11-12');
  });
});
