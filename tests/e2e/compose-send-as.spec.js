import { expect, test } from '@playwright/test';
import {
  setupAuthenticatedMailbox,
  navigateToMailbox,
  isMobileProject,
  openComposeFromSidebar,
  turnOffLayoutPreview,
} from '../fixtures/mailbox-helpers.js';

// Compose From menu: lists the accounts signed in on this device, and sending
// from one authenticates as that account. The API only accepts a From address
// with that alias's own credentials.

const basic = (credential) => `Basic ${Buffer.from(credential).toString('base64')}`;

test.beforeEach(async ({ page }, testInfo) => {
  test.skip(isMobileProject(testInfo), 'Desktop only');
  // page.route does not cover WebSockets, so without this the app connects to
  // the real server with fake credentials. The resulting auth failures can sign
  // the session out mid-test. Accept the socket and stay quiet.
  await page.routeWebSocket(/\/v1\/ws/, () => {});
  await setupAuthenticatedMailbox(page);
  await page.addInitScript(() => {
    try {
      localStorage.setItem(
        'webmail_accounts',
        JSON.stringify([
          { email: 'test@example.com', aliasAuth: 'test@example.com:mock-password' },
          { email: 'alias@example.com', aliasAuth: 'alias@example.com:alias-password' },
          // Signed out: no credentials left, so it cannot send.
          { email: 'gone@example.com' },
        ]),
      );
      localStorage.setItem('webmail_profile_name_alias@example.com', 'Alias Person');
    } catch {
      // sandboxed frame
    }
  });
  await navigateToMailbox(page);
});

test('From menu lists only accounts that can send', async ({ page }) => {
  await openComposeFromSidebar(page);
  const fromRow = page.getByTestId('compose-from');
  await expect(fromRow).toContainText('test@example.com');

  await fromRow.getByRole('button', { name: 'Choose the account to send from' }).click();
  await expect(page.getByRole('menuitem', { name: /test@example\.com/ })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /alias@example\.com/ })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /gone@example\.com/ })).toHaveCount(0);
});

test('sending from another account uses its credentials', async ({ page }) => {
  // (a draft autosaved on the way is filed separately, by the account it
  // was started in)
  const requests = await recordRequests(page);

  await openComposeFromSidebar(page);
  const fromRow = page.getByTestId('compose-from');
  await fromRow.getByRole('button', { name: 'Choose the account to send from' }).click();
  await page.getByRole('menuitem', { name: /alias@example\.com/ }).click();
  await expect(fromRow).toContainText('Alias Person <alias@example.com>');

  const to = page.locator('input[placeholder="To"]').first();
  await to.fill('friend@example.org');
  await to.press('Enter');
  await page.getByPlaceholder('Subject').first().fill('From the alias');
  await page.getByRole('button', { name: 'Send', exact: true }).first().click();

  await expect.poll(() => requests.find((r) => r.kind === 'send')).toBeTruthy();
  const send = requests.find((r) => r.kind === 'send');
  expect(send.auth).toBe(basic('alias@example.com:alias-password'));
  expect(send.body.from).toBe('"Alias Person" <alias@example.com>');

  await expect.poll(() => requests.find((r) => r.kind === 'sent-copy')).toBeTruthy();
  expect(requests.find((r) => r.kind === 'sent-copy').auth).toBe(
    basic('alias@example.com:alias-password'),
  );
});

test('From follows an account switch made after the page loaded', async ({ page }) => {
  await turnOffLayoutPreview(page);
  // Compose stays mounted across account switches, which do not reload the
  // page. The From line used to keep showing the account that was active when
  // it first rendered, and picking the new account in the menu changed nothing.
  await openComposeFromSidebar(page);
  const fromRow = page.getByTestId('compose-from');
  await expect(fromRow).toContainText('test@example.com');

  await page.locator('[data-fe-account] > button').first().click();
  await page.locator('.fe-account-menu').getByRole('button', { name: 'alias@example.com' }).click();
  await expect(page.locator('[data-fe-account] > button').first()).toContainText(
    'alias@example.com',
  );

  await openComposeFromSidebar(page);
  await expect(fromRow).toContainText('alias@example.com');
  await expect(fromRow).not.toContainText('test@example.com');
});

// Records the sends and the drafts filed on the server, with the credentials
// each was made with.
async function recordRequests(page) {
  const requests = [];
  await page.route('**/v1/emails**', async (route) => {
    const req = route.request();
    requests.push({ kind: 'send', auth: req.headers().authorization, body: req.postDataJSON() });
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"id":"e1"}' });
  });
  await page.route('**/v1/messages', async (route) => {
    const req = route.request();
    if (req.method() !== 'POST') return route.fallback();
    const body = req.postDataJSON();
    const kind = (body.flags || []).includes('\\Draft') ? 'draft' : 'sent-copy';
    requests.push({ kind, auth: req.headers().authorization, body });
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"id":"m1"}' });
  });
  // (the autosaved draft is m1; deleted once the message is sent)
  await page.route('**/v1/messages/m1**', async (route) => {
    const req = route.request();
    if (req.method() !== 'DELETE') return route.fallback();
    requests.push({ kind: 'delete-draft', auth: req.headers().authorization });
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  return requests;
}

async function writeMessage(page, subject) {
  const to = page.locator('input[placeholder="To"]').first();
  await to.fill('friend@example.org');
  await to.press('Enter');
  await page.getByPlaceholder('Subject').first().fill(subject);
}

test('a message being written keeps its sender, and its draft, across an account switch', async ({
  page,
}) => {
  await turnOffLayoutPreview(page);
  const requests = await recordRequests(page);
  await openComposeFromSidebar(page);
  const fromRow = page.getByTestId('compose-from');
  await writeMessage(page, 'Started as test');

  await page.locator('[data-fe-account] > button').first().click();
  await page.locator('.fe-account-menu').getByRole('button', { name: 'alias@example.com' }).click();
  await expect(page.locator('[data-fe-account] > button').first()).toContainText(
    'alias@example.com',
  );
  await expect(fromRow).toContainText('test@example.com');

  // An autosave after the switch files the draft in the account it was
  // started in, not the one switched to.
  await page.getByPlaceholder('Subject').first().fill('Started as test, saved after');
  await expect
    .poll(() => requests.find((r) => r.kind === 'draft'), { timeout: 10_000 })
    .toBeTruthy();
  expect(requests.find((r) => r.kind === 'draft').auth).toBe(
    basic('test@example.com:mock-password'),
  );

  await page.getByRole('button', { name: 'Send', exact: true }).first().click();
  await expect.poll(() => requests.find((r) => r.kind === 'send')).toBeTruthy();
  const send = requests.find((r) => r.kind === 'send');
  expect(send.auth).toBe(basic('test@example.com:mock-password'));
  expect(send.body.from).toContain('test@example.com');

  // Its draft is deleted from the account it was filed in.
  await expect.poll(() => requests.find((r) => r.kind === 'delete-draft')).toBeTruthy();
  expect(requests.filter((r) => r.kind === 'delete-draft').map((r) => r.auth)).toEqual(
    expect.arrayContaining([basic('test@example.com:mock-password')]),
  );
  expect(
    requests.some(
      (r) => r.kind === 'delete-draft' && r.auth === basic('alias@example.com:alias-password'),
    ),
  ).toBe(false);
});

test('a switch that sends no event does not send the message with the new account', async ({
  page,
}) => {
  // Some switches (adding an account, a device sync) change the active
  // account without the event Compose listens for. The From line still said
  // test@example.com, and the message went out with alias's credentials.
  const requests = await recordRequests(page);
  await openComposeFromSidebar(page);
  const fromRow = page.getByTestId('compose-from');
  await expect(fromRow).toContainText('test@example.com');
  await writeMessage(page, 'Who sends this');

  await page.evaluate(() => {
    for (const store of [sessionStorage, localStorage]) {
      store.setItem('webmail_email', 'alias@example.com');
      store.setItem('webmail_alias_auth', 'alias@example.com:alias-password');
    }
  });

  await page.getByRole('button', { name: 'Send', exact: true }).first().click();
  await expect.poll(() => requests.find((r) => r.kind === 'send')).toBeTruthy();
  const send = requests.find((r) => r.kind === 'send');
  expect(send.auth).toBe(basic('test@example.com:mock-password'));
  expect(send.body.from).toContain('test@example.com');
});
