import { expect, test } from '@playwright/test';
import * as openpgp from 'openpgp';
import { buildMessage, openMailbox } from '../fixtures/state-helpers.js';
import { account, openAllInboxes, signIn, unifiedRow } from '../fixtures/unified-helpers.js';

// A PGP key saved in one account, offered to another on the same device.
// Nothing is shared without asking: mail to one address, encrypted for the
// other, must not open by itself.

const MAIN = account('main@example.com');
const PEN = account('pen@example.org');
const KEY_NAME = 'My main key';
const SECRET = 'Synthetic decrypted body text';

const makeKey = (...emails) =>
  openpgp.generateKey({
    type: 'ecc',
    curve: 'curve25519Legacy',
    userIDs: emails.map((email) => ({ email })),
    format: 'armored',
  });

async function encryptedTo(publicKey) {
  const armored = await openpgp.encrypt({
    message: await openpgp.createMessage({
      text: `Content-Type: text/plain; charset=utf-8\r\n\r\n${SECRET}`,
    }),
    encryptionKeys: await openpgp.readKey({ armoredKey: publicKey }),
  });
  return [
    'Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="b"',
    'From: Sender <sender@example.net>',
    `To: ${PEN.email}`,
    'Subject: Encrypted mail',
    'MIME-Version: 1.0',
    '',
    '--b',
    'Content-Type: application/pgp-encrypted',
    '',
    'Version: 1',
    '--b',
    'Content-Type: application/octet-stream',
    '',
    armored.trim(),
    '--b--',
  ].join('\r\n');
}

// `onScreen` first; the pen account's first message is encrypted to `publicKey`
async function start(page, { onScreen = PEN, publicKey, keys = {} }) {
  const raw = await encryptedTo(publicKey);
  const inboxes = {
    [PEN.email]: {
      account: PEN,
      messages: [
        buildMessage(1, { id: 'enc-1', subject: 'Encrypted mail' }),
        buildMessage(3, { id: 'pen-2', subject: 'Plain mail' }),
      ],
      detailBody: (msg) => (msg.id === 'enc-1' ? { raw, nodemailer: null } : null),
    },
    [MAIN.email]: {
      account: MAIN,
      messages: [buildMessage(2, { id: 'main-1', subject: 'Main mail' })],
    },
  };
  await signIn(page, [inboxes[onScreen.email], inboxes[onScreen === PEN ? MAIN.email : PEN.email]]);
  await page.addInitScript((saved) => {
    try {
      for (const [email, value] of Object.entries(saved)) {
        if (localStorage.getItem(`webmail_pgp_keys_${email}`) === null) {
          localStorage.setItem(`webmail_pgp_keys_${email}`, JSON.stringify(value));
        }
      }
    } catch {
      // sandboxed email frame
    }
  }, keys);
}

const question = (page) => page.getByRole('alertdialog', { name: 'Use a key you already have?' });
const anyPrompt = (page) => page.getByRole('alertdialog');
const secret = (page) => page.locator('.fe-reader').frameLocator('iframe').getByText(SECRET);
const openMessage = (page, id) =>
  page.evaluate((hash) => {
    window.location.hash = hash;
  }, `#INBOX/${id}`);
const keyNames = (page, email) =>
  page.evaluate(
    (item) => JSON.parse(localStorage.getItem(item) || '[]').map((key) => key.name),
    `webmail_pgp_keys_${email}`,
  );
async function openPrivacy(page) {
  await page.goto('/mailbox/settings#privacy');
  await expect(page.getByRole('button', { name: 'Clear saved data' })).toBeVisible({
    timeout: 15_000,
  });
}
const offeredKey = (page) => page.getByTestId('pgp-other-account-key');

test.describe('a PGP key of another account', () => {
  test.setTimeout(90_000);
  let main;

  test.beforeEach(async ({ isMobile }) => {
    test.skip(isMobile, 'Desktop layout');
    main = await makeKey(MAIN.email);
  });

  test('is asked for once, by keyboard, and then opens the message for good', async ({ page }) => {
    await start(page, {
      publicKey: main.publicKey,
      keys: { [MAIN.email]: [{ name: KEY_NAME, value: main.privateKey }] },
    });
    await openMailbox(page, 'Encrypted mail');
    await openMessage(page, 'enc-1');

    await expect(question(page)).toBeVisible({ timeout: 20_000 });
    await expect(question(page)).toContainText(
      `You have the key for this message in ${MAIN.email}. Use it for ${PEN.email} too?`,
    );
    await expect(secret(page)).toHaveCount(0);
    expect(await keyNames(page, PEN.email)).toEqual([]);
    await expect(page.getByRole('button', { name: 'Not now' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Use key' })).toBeFocused();
    await page.keyboard.press('Enter');

    await expect(secret(page)).toBeVisible({ timeout: 20_000 });
    await expect(anyPrompt(page)).toHaveCount(0);

    // It is the account's own key now
    await openPrivacy(page);
    await expect(page.getByText(KEY_NAME, { exact: true })).toBeVisible();
    await expect(offeredKey(page)).toHaveCount(0);
    await page.goto('/mailbox#INBOX/enc-1');
    await expect(secret(page)).toBeVisible({ timeout: 20_000 });
    await expect(anyPrompt(page)).toHaveCount(0);

    // Removing it here leaves the other account's, and says so
    await openPrivacy(page);
    await page.getByRole('button', { name: 'Remove key' }).click();
    const confirm = page.getByRole('dialog', { name: 'Remove key' });
    await expect(confirm).toContainText(`The key stays in ${MAIN.email}.`);
    await confirm.getByRole('button', { name: 'Remove key' }).click();
    await expect(offeredKey(page)).toBeVisible();
    expect(await keyNames(page, MAIN.email)).toEqual([KEY_NAME]);
  });

  test('stays out after "Not now", until taken over in Settings', async ({ page }) => {
    await start(page, {
      publicKey: main.publicKey,
      keys: { [MAIN.email]: [{ name: KEY_NAME, value: main.privateKey }] },
    });
    await openMailbox(page, 'Encrypted mail');
    await openMessage(page, 'enc-1');
    await question(page).getByRole('button', { name: 'Not now' }).click({ timeout: 20_000 });

    const reader = page.locator('.fe-reader');
    await expect(reader.getByRole('button', { name: 'Add PGP Key' })).toBeVisible();
    await openMessage(page, 'pen-2');
    await expect(reader.getByText('Plain mail').first()).toBeVisible();
    await openMessage(page, 'enc-1');
    await expect(reader.getByRole('button', { name: 'Add PGP Key' })).toBeVisible();
    await expect(anyPrompt(page)).toHaveCount(0);
    await expect(secret(page)).toHaveCount(0);
    expect(await keyNames(page, PEN.email)).toEqual([]);

    await openPrivacy(page);
    await expect(offeredKey(page)).toContainText(`${KEY_NAME} · in ${MAIN.email}`);
    await page.getByRole('button', { name: 'Use here too' }).click();
    await expect(page.getByText(`Key added to ${PEN.email}.`)).toBeVisible();
    await expect(offeredKey(page)).toHaveCount(0);
    expect(await keyNames(page, PEN.email)).toEqual([KEY_NAME]);
    await page.goto('/mailbox#INBOX/enc-1');
    await expect(secret(page)).toBeVisible({ timeout: 20_000 });
  });

  test('is not offered for a message it does not open', async ({ page }) => {
    const elsewhere = await makeKey('elsewhere@example.net');
    await start(page, {
      publicKey: elsewhere.publicKey,
      keys: { [MAIN.email]: [{ name: KEY_NAME, value: main.privateKey }] },
    });
    await openMailbox(page, 'Encrypted mail');
    await openMessage(page, 'enc-1');
    await expect(
      page.getByRole('alertdialog', { name: 'PGP encrypted message detected' }),
    ).toBeVisible({ timeout: 20_000 });
    await expect(question(page)).toHaveCount(0);
  });

  test('is asked for in All inboxes too, for the account the message is in', async ({ page }) => {
    // The key on screen is unlocked and would open it: still not by itself
    await start(page, {
      onScreen: MAIN,
      publicKey: main.publicKey,
      keys: { [MAIN.email]: [{ name: KEY_NAME, value: main.privateKey }] },
    });
    await openAllInboxes(page, 'Main mail', 3);
    await unifiedRow(page, 'Encrypted mail').click();
    await expect(question(page)).toContainText(`Use it for ${PEN.email} too?`, {
      timeout: 20_000,
    });
    await expect(secret(page)).toHaveCount(0);
    await question(page).getByRole('button', { name: 'Use key' }).click();
    await expect(secret(page)).toBeVisible({ timeout: 20_000 });
    expect(await keyNames(page, PEN.email)).toEqual([KEY_NAME]);
  });

  test('is offered on, when added, to the accounts it names', async ({ page }) => {
    const shared = await makeKey(PEN.email, MAIN.email);
    await start(page, { publicKey: main.publicKey });
    const addKey = async (name, value) => {
      await page.getByRole('button', { name: 'Add key' }).click();
      await page.getByPlaceholder('Key name (e.g., Personal)').fill(name);
      await page.getByPlaceholder('PGP private key (ASCII armor)').fill(value);
      await page.getByRole('button', { name: 'Save key' }).click();
      await expect(page.getByText(name, { exact: true })).toBeVisible({ timeout: 15_000 });
    };
    const offer = page.getByRole('button', { name: 'Use in my other accounts' });
    await openPrivacy(page);
    const own = await makeKey(PEN.email);
    await addKey('Only mine', own.privateKey);
    await page.waitForTimeout(1500);
    await expect(offer).toHaveCount(0);

    await addKey('Both of me', shared.privateKey);
    await offer.click();
    await expect(page.getByText(`Key added to ${MAIN.email}.`)).toBeVisible();
    expect(await keyNames(page, MAIN.email)).toEqual(['Both of me']);
  });
});
