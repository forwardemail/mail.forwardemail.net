import { expect, test } from '@playwright/test';
import {
  setupAuthenticatedMailbox,
  navigateToMailbox,
  isMobileProject,
  waitForAppBoot,
} from '../fixtures/mailbox-helpers.js';

// The language of the interface: the browser's by default, or the one chosen
// in a picker (the sign-in page, the app rail next to the theme button, and
// Settings > Appearance), kept for the next visit.

const signInButton = (page, name) => page.locator('#login-root').getByRole('button', { name });

test.describe('language on the sign-in page', () => {
  test('is English for an English browser', async ({ page }) => {
    await page.goto('/');
    await expect(signInButton(page, 'Sign In')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
    await expect(page.getByTestId('login-language')).toHaveValue('auto');
  });

  test('a chosen language is shown at once and after a reload', async ({ page }) => {
    await page.goto('/');
    await expect(signInButton(page, 'Sign In')).toBeVisible();

    // Each language is listed in its own name.
    const picker = page.getByTestId('login-language');
    await expect(picker.locator('option[value="de"]')).toHaveText('Deutsch');
    await picker.selectOption({ label: '简体中文' });

    await expect(signInButton(page, '登录')).toBeVisible();
    await expect(page.getByPlaceholder('密码')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh');
    await expect(signInButton(page, 'Sign In')).toHaveCount(0);

    await page.reload();
    await expect(signInButton(page, '登录')).toBeVisible();
    await expect(page.getByTestId('login-language')).toHaveValue('zh');
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh');
  });

  test('Arabic is laid out right to left, and English goes back', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('login-language').selectOption('ar');
    await expect(signInButton(page, 'تسجيل الدخول')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.locator('html')).toHaveAttribute('lang', 'ar');

    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(signInButton(page, 'تسجيل الدخول')).toBeVisible();

    await page.getByTestId('login-language').selectOption('en');
    await expect(signInButton(page, 'Sign In')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  });

  test('an error is in the chosen language', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('login-language').selectOption('de');
    await page.getByPlaceholder('you@example.com').fill('someone@example.com');
    await signInButton(page, 'Anmelden').click();
    await expect(page.locator('#login-error')).toContainText(
      'Bitte geben Sie E-Mail-Adresse und Passwort ein.',
    );
  });
});

test.describe('language of the browser', () => {
  test.use({ locale: 'zh-CN' });

  test('is used when none was chosen, and a choice overrides it', async ({ page }) => {
    await page.goto('/');
    await expect(signInButton(page, '登录')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh');
    await expect(page.getByTestId('login-language')).toHaveValue('auto');

    await page.getByTestId('login-language').selectOption('fr');
    await expect(signInButton(page, 'Se connecter')).toBeVisible();
    await page.reload();
    await expect(signInButton(page, 'Se connecter')).toBeVisible();

    // Automatic goes back to the browser's language.
    await page.getByTestId('login-language').selectOption('auto');
    await expect(signInButton(page, '登录')).toBeVisible();
  });
});

test.describe('language of an unsupported browser language', () => {
  test.use({ locale: 'el-GR' });

  test('falls back to English', async ({ page }) => {
    await page.goto('/');
    await expect(signInButton(page, 'Sign In')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  });
});

test.describe('language in the mailbox', () => {
  test.beforeEach(async ({ page }) => {
    await setupAuthenticatedMailbox(page);
  });

  test('the picker next to the theme button changes it without a reload', async ({
    page,
  }, testInfo) => {
    test.skip(isMobileProject(testInfo), 'The rail is on desktop');
    await navigateToMailbox(page);
    const rail = page.getByTestId('app-rail');
    await expect(rail.getByTestId('app-rail-theme')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Compose' }).first()).toBeVisible();

    await rail.getByTestId('app-rail-language').click();
    const menu = page.getByTestId('app-rail-language-menu');
    await expect(menu.getByRole('menuitem')).toHaveCount(26);
    await menu.getByRole('menuitem', { name: 'Deutsch' }).click();

    await expect(page.getByRole('button', { name: 'Verfassen' }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Compose' })).toHaveCount(0);
    await expect(page.locator('html')).toHaveAttribute('lang', 'de');
    // System folders are named in the language; the picker's own label too.
    await expect(page.locator('.fe-folders').getByText('Posteingang').first()).toBeVisible();
    await expect(rail.getByTestId('app-rail-language')).toHaveAttribute('aria-label', 'Sprache');

    await page.reload();
    await expect(page.getByRole('button', { name: 'Verfassen' }).first()).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'de');
  });

  test('Settings shows the choice and changes it', async ({ page }) => {
    await page.addInitScript(() => {
      try {
        if (!sessionStorage.getItem('language-seeded')) {
          localStorage.setItem('webmail_language', 'ja');
          sessionStorage.setItem('language-seeded', '1');
        }
      } catch {
        // sandboxed email frame
      }
    });
    await page.goto('/');
    await waitForAppBoot(page);
    await page.goto('/mailbox/settings#appearance');

    const picker = page.getByTestId('settings-language');
    await expect(picker).toHaveValue('ja');
    await expect(page.getByRole('heading', { name: '設定' })).toBeVisible();

    await picker.selectOption('es');
    await expect(page.getByRole('heading', { name: 'Configuración' })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'es');

    await page.reload();
    await expect(page.getByTestId('settings-language')).toHaveValue('es');
    await expect(page.getByRole('heading', { name: 'Configuración' })).toBeVisible();
  });

  test('Settings has the picker on a phone-sized screen', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto('/');
    await waitForAppBoot(page);
    await page.goto('/mailbox/settings#appearance');

    const picker = page.getByTestId('settings-language');
    await expect(picker).toBeInViewport();
    await picker.selectOption('he');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.getByRole('heading', { name: 'הגדרות' })).toBeVisible();
  });
});
