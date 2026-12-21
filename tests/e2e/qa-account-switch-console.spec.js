import { expect, test } from '@playwright/test';
import { switchAccount } from '../fixtures/mailbox-helpers.js';
import { mockApi } from './mockApi.js';
import {
  buildMessage,
  installAccountServers,
  installMockSocket,
  row,
} from '../fixtures/state-helpers.js';

// Switching accounts while the sync worker is still busy (bodies being
// fetched and cached) used to give it a second database channel, and every
// write still on the first failed with "Database worker reconnected".

const ALICE = { email: 'alice@example.com', password: 'alice-Pa55word' };
const BOB = { email: 'bob@example.net', password: 'bob-Pa55word' };
const mail = (prefix) =>
  Array.from({ length: 40 }, (_, i) =>
    buildMessage(i + 1, { id: `${prefix}-${i + 1}`, subject: `${prefix} mail ${i + 1}` }),
  );

test.describe('switching accounts', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop account controls');

  test('leaves the sync worker writing, with no reconnected database', async ({ page }) => {
    const logged = [];
    page.on('console', (message) => logged.push(message.text()));
    page.on('worker', (worker) => worker.on('console', (message) => logged.push(message.text())));
    await mockApi(page);
    await installMockSocket(page);
    await installAccountServers(page, {
      [ALICE.email]: { password: ALICE.password, messages: mail('Alice') },
      [BOB.email]: { password: BOB.password, messages: mail('Bob') },
    });
    await page.addInitScript(
      ({ a, b }) => {
        try {
          localStorage.setItem(
            'webmail_accounts',
            JSON.stringify([
              { email: a.email, aliasAuth: `${a.email}:${a.password}` },
              { email: b.email, aliasAuth: `${b.email}:${b.password}` },
            ]),
          );
          if (!localStorage.getItem('webmail_email')) {
            localStorage.setItem('webmail_email', a.email);
            localStorage.setItem('webmail_alias_auth', `${a.email}:${a.password}`);
          }
        } catch {
          // sandboxed frame
        }
      },
      { a: ALICE, b: BOB },
    );
    await page.goto('/');
    await page.goto('/mailbox#INBOX');
    await expect(row(page, 'Alice mail 1')).toBeVisible({ timeout: 15_000 });
    // Back and forth while each account's first sync is still running
    for (let i = 0; i < 3; i += 1) {
      await switchAccount(page, BOB.email);
      await expect(row(page, 'Bob mail 1')).toBeVisible({ timeout: 15_000 });
      await switchAccount(page, ALICE.email);
      await expect(row(page, 'Alice mail 1')).toBeVisible({ timeout: 15_000 });
    }
    await page.waitForTimeout(2000);
    expect(logged.filter((text) => /Database worker reconnected/.test(text))).toEqual([]);
  });
});
