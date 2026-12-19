import { expect, test } from '@playwright/test';

// Scoped to the login card: the hidden app-lock boot cover in index.html also
// carries the exact text "Forward Email" and strict mode counts hidden matches.
test('shows the login view by default', async ({ page }) => {
  await page.goto('/');

  await expect(
    page.locator('#login-root').getByText('Forward Email', { exact: true }),
  ).toBeVisible();
  await expect(page.getByPlaceholder('you@example.com')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign In' })).toBeEnabled();
});

test('redirects unauthenticated users from mailbox to login', async ({ page }) => {
  await page.goto('/mailbox');

  await expect(page).toHaveURL(/\/$/);
  await expect(
    page.locator('#login-root').getByText('Forward Email', { exact: true }),
  ).toBeVisible();
});

// The page itself never scrolls, so a form taller than the window (a short
// window, or the server fields of another provider) has to scroll by itself.
// The wheel is used because a script can scroll a box the user cannot.
test('the sign-in form scrolls when the window is shorter than it', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 480 });
  await page.goto('/');
  const address = page.getByPlaceholder('you@example.com');
  await expect(address).toBeInViewport();
  const last = page.locator('#login-root a').last();
  await expect(last).not.toBeInViewport();

  await page.mouse.move(550, 240);
  await page.mouse.wheel(0, 3000);
  await expect(last).toBeInViewport();

  await page.mouse.wheel(0, -3000);
  await expect(address).toBeInViewport();
});

// Signed in without "Stay signed in", an account lives in that tab alone and
// is asked for again after the browser or the app is closed. So the box is
// checked until someone unchecks it, and that choice is kept.
test('Stay signed in is checked until it is unchecked', async ({ page }) => {
  await page.goto('/');
  const box = page.locator('#stay-signed');
  await expect(box).toBeChecked();
  await page.evaluate(() => localStorage.setItem('webmail_signMe', '0'));
  await page.reload();
  await expect(box).not.toBeChecked();
});
