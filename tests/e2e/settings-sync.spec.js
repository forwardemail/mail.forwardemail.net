import { expect, test } from '@playwright/test';
import { isMobileProject, setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import {
  ACCOUNT,
  buildMessage,
  installMockSocket,
  installSharedMailServer,
  row,
} from '../fixtures/state-helpers.js';

// The settings of the mail apps are kept in the account (PUT /v1/account,
// settings.preferences), so that every device signed in to it has them, unless
// a device is set to keep its own (Settings > General > Sync settings). Two
// browsers here are two devices of one person.

// The account endpoint of the API: preferences are merged by name, and null
// removes one.
function accountServer({ keepsPreferences = true } = {}) {
  const state = { preferences: {}, saves: [], failing: false };
  const body = () =>
    JSON.stringify({
      object: 'alias',
      email: ACCOUNT,
      settings: {
        mail: { archive_folder: null, sent_folder: null, drafts_folder: null },
        label_settings: {},
        aliases: { defaults: {} },
        // (an older API has no such field, and ignores one that is sent)
        ...(keepsPreferences ? { preferences: state.preferences } : {}),
      },
    });
  state.attach = (page) =>
    page.route('**/v1/account**', async (route) => {
      const request = route.request();
      if (request.method() === 'PUT') {
        if (state.failing) return route.fulfill({ status: 503, body: '{}' });
        const sent = request.postDataJSON()?.settings?.preferences;
        if (sent && keepsPreferences) {
          state.saves.push(sent);
          for (const [name, value] of Object.entries(sent)) {
            if (value === null) delete state.preferences[name];
            else state.preferences[name] = value;
          }
        }
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: body() });
    });
  return state;
}

const stored = (page, key) => page.evaluate((k) => localStorage.getItem(`webmail_${k}`), key);
const isDark = (page) => page.evaluate(() => document.documentElement.classList.contains('dark'));

async function openInbox(page) {
  await page.goto('/mailbox#INBOX');
  await expect(row(page, 'Message 0001')).toBeVisible({ timeout: 30_000 });
}

async function chooseTheme(page, value) {
  await page.goto('/mailbox/settings#appearance');
  const chip = page.locator(`input[name="theme"][value="${value}"]`);
  await expect(chip).toBeAttached({ timeout: 30_000 });
  await chip.check({ force: true });
  await expect(chip).toBeChecked();
}

async function chooseSync(page, value) {
  await page.goto('/mailbox/settings#general');
  const chip = page.getByTestId('settings-sync').locator(`input[value="${value}"]`);
  await expect(chip).toBeAttached({ timeout: 30_000 });
  await chip.check({ force: true });
  await expect(chip).toBeChecked();
}

test.describe('Settings kept in the account', () => {
  let account;
  let contexts;
  let a;
  let b;

  test.beforeEach(async ({ browser }, testInfo) => {
    test.skip(isMobileProject(testInfo), 'Desktop settings layout');
    test.setTimeout(120_000);
    const { baseURL } = testInfo.project.use;
    account = accountServer();
    contexts = [await browser.newContext({ baseURL }), await browser.newContext({ baseURL })];
    a = await contexts[0].newPage();
    b = await contexts[1].newPage();
    for (const page of [a, b]) {
      await setupAuthenticatedMailbox(page);
      await installMockSocket(page);
      await account.attach(page);
    }
    await installSharedMailServer([a, b], { messages: [buildMessage(1)] });
  });

  test.afterEach(async () => {
    for (const context of contexts || []) await context.close();
  });

  test('a setting chosen on one device is on the next one that signs in', async () => {
    await openInbox(a);
    await chooseTheme(a, 'dark');
    await expect.poll(() => account.preferences.theme).toBe('dark');

    // The other device never chose a theme: it has this one as soon as it opens
    await openInbox(b);
    await expect.poll(() => isDark(b)).toBe(true);
    expect(await stored(b, 'theme')).toBe('dark');

    // and a change made there comes back to the first, without it asking
    await chooseTheme(b, 'light');
    await expect.poll(() => account.preferences.theme).toBe('light');
    await openInbox(a);
    await expect.poll(() => isDark(a)).toBe(false);
    await expect(a.getByText('Settings from your account were applied')).toBeVisible();
  });

  test('the signature and how mail is written go along, keys and device settings do not', async () => {
    await a.addInitScript((email) => {
      try {
        if (localStorage.getItem('webmail_seeded')) return;
        localStorage.setItem('webmail_seeded', '1');
        localStorage.setItem(`webmail_signature_${email}`, 'Kind regards,\nAlex');
        localStorage.setItem(`webmail_signature_enabled_${email}`, 'true');
        localStorage.setItem('webmail_undo_send_delay', '10');
        // of this device only
        localStorage.setItem('webmail_layout_mode', 'classic');
        localStorage.setItem('webmail_text_size', '1.25');
        localStorage.setItem(
          `webmail_pgp_keys_${email}`,
          '[{"name":"k","value":"armored-key-material"}]',
        );
        localStorage.setItem(`webmail_pgp_passphrases_${email}`, '{"k":"hunter2"}');
        localStorage.setItem(
          'webmail_mail_templates',
          '[{"id":"t","name":"Thanks","body":"Thank you"}]',
        );
      } catch {
        // sandboxed frame
      }
    }, ACCOUNT);
    await openInbox(a);
    await expect.poll(() => account.preferences.signature).toBe('Kind regards,\nAlex');
    expect(account.preferences).toMatchObject({ signature_enabled: 'true', undo_send_delay: '10' });

    // Nothing of the keys, the passwords or this device's own settings was sent
    const sent = JSON.stringify(account.saves);
    for (const secret of [
      'PGP',
      'hunter2',
      'mock-password',
      'Thank you',
      'classic',
      'text_size',
      'layout',
    ])
      expect(sent).not.toContain(secret);

    await openInbox(b);
    await expect.poll(() => stored(b, `signature_${ACCOUNT}`)).toBe('Kind regards,\nAlex');
    expect(await stored(b, `signature_enabled_${ACCOUNT}`)).toBe('true');
    expect(await stored(b, 'undo_send_delay')).toBe('10');
    expect(await stored(b, `pgp_keys_${ACCOUNT}`)).toBeNull();
    expect(await stored(b, 'layout_mode')).not.toBe('classic');
    // (a device with no settings of its own is not told about it)
    await expect(b.getByText('Settings from your account were applied')).toHaveCount(0);
  });

  test('a device set to keep its own settings neither sends nor takes them', async () => {
    await openInbox(a);
    await chooseTheme(a, 'dark');
    await expect.poll(() => account.preferences.theme).toBe('dark');

    await b.addInitScript(() => {
      try {
        if (!localStorage.getItem('webmail_settings_sync'))
          localStorage.setItem('webmail_settings_sync', 'false');
      } catch {
        // sandboxed frame
      }
    });
    await openInbox(b);
    await b.goto('/mailbox/settings#general');
    await expect(b.getByTestId('settings-sync').locator('input[value="device"]')).toBeChecked({
      timeout: 30_000,
    });
    expect(await isDark(b)).toBe(false);
    const saves = account.saves.length;
    await chooseTheme(b, 'light');
    await b.waitForTimeout(2500);
    expect(account.saves.length).toBe(saves);
    expect(account.preferences.theme).toBe('dark');

    // Turned on, it is compared with the account at once: what the account
    // holds comes first, here as on a new device
    await chooseSync(b, 'all');
    await expect(b.getByText('Settings are synced with your account')).toBeVisible();
    await expect.poll(() => isDark(b)).toBe(true);
    expect(account.preferences.theme).toBe('dark');

    // and turned off again it stays as it is, whatever the account then holds
    await chooseSync(b, 'device');
    await chooseTheme(a, 'light');
    await expect.poll(() => account.preferences.theme).toBe('light');
    await openInbox(b);
    await b.waitForTimeout(1500);
    expect(await isDark(b)).toBe(true);
  });

  test('a change made while the server cannot be reached is saved once it can', async () => {
    await openInbox(a);
    await chooseTheme(a, 'dark');
    await expect.poll(() => account.preferences.theme).toBe('dark');

    account.failing = true;
    await chooseTheme(a, 'light');
    await a.goto('/mailbox/settings#general');
    await expect(a.getByTestId('settings-sync-pending')).toBeVisible({ timeout: 15_000 });
    // kept on this device meanwhile
    expect(await stored(a, 'theme')).toBe('light');
    expect(account.preferences.theme).toBe('dark');

    account.failing = false;
    await openInbox(a);
    await expect.poll(() => account.preferences.theme).toBe('light');
    expect(await isDark(a)).toBe(false);
  });
});

test('a server that keeps no preferences leaves the settings of the device alone', async ({
  page,
}, testInfo) => {
  test.skip(isMobileProject(testInfo), 'Desktop settings layout');
  test.setTimeout(90_000);
  // An API from before preferences were kept: it answers without them. Taken
  // as an account that holds none, the next read cleared every setting.
  const account = accountServer({ keepsPreferences: false });
  await setupAuthenticatedMailbox(page);
  await installMockSocket(page);
  await account.attach(page);
  await installSharedMailServer([page], { messages: [buildMessage(1)] });
  await openInbox(page);
  await chooseTheme(page, 'dark');
  for (let i = 0; i < 3; i += 1) {
    await openInbox(page);
    await page.waitForTimeout(1500);
    expect(await stored(page, 'theme')).toBe('dark');
    expect(await isDark(page)).toBe(true);
  }
});

test.describe('Text size', () => {
  test('the size chosen in Settings scales the text of the app, on this device', async ({
    page,
  }, testInfo) => {
    test.skip(isMobileProject(testInfo), 'Desktop settings layout');
    const account = accountServer();
    await setupAuthenticatedMailbox(page);
    await installMockSocket(page);
    await account.attach(page);
    await installSharedMailServer([page], { messages: [buildMessage(1)] });
    await openInbox(page);
    const subject = row(page, 'Message 0001').getByText('Message 0001').first();
    const size = () => subject.evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
    const before = await size();

    await page.goto('/mailbox/settings#appearance');
    const card = page.getByTestId('text-size');
    await expect(card).toBeVisible({ timeout: 30_000 });
    const label = card.getByText('App', { exact: true });
    const labelBefore = await label.evaluate((el) =>
      Number.parseFloat(getComputedStyle(el).fontSize),
    );
    await card.locator('input[name="text-size"][value="1.4"]').check({ force: true });
    await expect(page.getByText('Text size updated')).toBeVisible();
    // The settings themselves grow at once
    await expect
      .poll(() => label.evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize)))
      .toBeCloseTo(labelBefore * 1.4, 0);

    // and so does the list, also after a reload
    await openInbox(page);
    await expect.poll(size).toBeCloseTo(before * 1.4, 0);
    await page.reload();
    await expect(row(page, 'Message 0001')).toBeVisible({ timeout: 30_000 });
    await expect.poll(size).toBeCloseTo(before * 1.4, 0);

    // The size of the messages read is chosen next to it (Ctrl and + in the
    // desktop app)
    await page.goto('/mailbox/settings#appearance');
    await page
      .getByTestId('text-size')
      .locator('input[name="message-size"][value="1.5"]')
      .check({ force: true });
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('webmail_reader_zoom')))
      .toBe('1.5');

    // Neither is a setting of the account: another device has its own
    await page.waitForTimeout(1500);
    expect(JSON.stringify(account.saves)).not.toContain('1.4');
    expect(account.preferences.text_size).toBeUndefined();
  });
});
