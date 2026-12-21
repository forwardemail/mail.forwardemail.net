import { expect } from '@playwright/test';
import { mockApi } from '../e2e/mockApi.js';
import { installAccountServers, installMockSocket, openMailbox } from './state-helpers.js';

// All inboxes: several accounts signed in on one device. Each account has
// its own server, picked by the credentials a request carries, so a request
// made as the wrong account shows up in the wrong server's log.

export const account = (email) => ({ email, password: `${email.split('@')[0]}-Pa55word` });
export const basic = ({ email, password }) =>
  `Basic ${Buffer.from(`${email}:${password}`).toString('base64')}`;

/**
 * Sign the accounts in: `accounts` is [{ account, messages, ...server options }].
 * The first is the one on screen. Returns each account's server by address,
 * the messages sent (POST /v1/emails) and the realtime socket.
 */
export async function signIn(page, accounts) {
  await mockApi(page);
  const socket = await installMockSocket(page);
  const servers = await installAccountServers(
    page,
    Object.fromEntries(
      accounts.map(({ account: owner, ...options }) => [
        owner.email,
        { password: owner.password, ...options },
      ]),
    ),
  );
  const sends = [];
  await page.route('**/v1/emails**', async (route) => {
    const request = route.request();
    if (request.method() !== 'POST') return route.fallback();
    sends.push({ auth: request.headers().authorization, body: request.postDataJSON() });
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"id":"sent-1"}' });
  });
  await page.addInitScript(
    (list) => {
      // No offer to become the default mail app: its banner comes up two
      // seconds in and lies over the last rows of the list.
      try {
        delete Navigator.prototype.registerProtocolHandler;
      } catch {
        // not configurable here
      }
      try {
        localStorage.setItem(
          'webmail_accounts',
          JSON.stringify(
            list.map((a) => ({ email: a.email, aliasAuth: `${a.email}:${a.password}` })),
          ),
        );
        if (!localStorage.getItem('webmail_email')) {
          localStorage.setItem('webmail_email', list[0].email);
          localStorage.setItem('webmail_alias_auth', `${list[0].email}:${list[0].password}`);
        }
      } catch {
        // sandboxed email frame
      }
    },
    accounts.map(({ account: owner }) => owner),
  );
  return { servers, sends, socket };
}

/** The message list while it shows All inboxes: the mailbox's own list pane. */
export const panel = (page) => page.locator('[data-testid="message-list-pane"][data-unified]');
export const unifiedRow = (page, subject) =>
  panel(page).getByTestId('message-row').filter({ hasText: subject });
/** The rows on screen in order, as "account|message id". */
export const rowKeys = (page) =>
  panel(page)
    .getByTestId('message-row')
    .evaluateAll((rows) => rows.map((r) => `${r.dataset.account}|${r.dataset.latestMessageId}`));
export const reader = (page) => page.locator('.fe-reader');
/**
 * Check or uncheck a row. In the card view its checkbox takes the avatar's
 * place under the pointer; elsewhere it is always there.
 */
export async function check(page, subject, options = {}) {
  const target = unifiedRow(page, subject);
  await target.hover();
  await target.locator('[data-slot="checkbox"]').click(options);
}
/** The account the app has on screen (underneath All inboxes). */
export const accountOnScreen = (page) => page.evaluate(() => localStorage.getItem('webmail_email'));

/** Open the mailbox, then All inboxes from the account rail (desktop look). */
export async function openAllInboxes(page, firstSubject, expectedRows) {
  await openMailbox(page, firstSubject);
  await page.getByTestId('account-rail-unified').click();
  await expect(panel(page)).toBeVisible();
  if (expectedRows != null) {
    await expect(panel(page).getByTestId('message-row')).toHaveCount(expectedRows, {
      timeout: 15_000,
    });
  }
}

/** Requests that changed something (anything but GET), as [method, path]. */
export const changes = (server) =>
  server.log.filter((e) => e.method !== 'GET').map((e) => [e.method, e.path]);
