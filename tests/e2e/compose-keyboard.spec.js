import { expect, test } from '@playwright/test';
import {
  setupAuthenticatedMailbox,
  navigateToMailbox,
  isMobileProject,
  selectMessageBySubject,
  waitForReaderToOpen,
} from '../fixtures/mailbox-helpers.js';

// The keyboard in the composer: Ctrl+Enter (Command+Enter on a Mac) sends
// from any field, and a plain text reply or forward starts with the caret at
// the top, above the quote, as a formatted one does.

const SUBJECT = 'Welcome to Webmail';
const compose = (page) => page.getByTestId('compose-modal');

const usePlainText = (page) =>
  page.addInitScript(() => {
    try {
      localStorage.setItem('webmail_compose_plain_default', 'true');
    } catch {
      // sandboxed frame
    }
  });

async function openMailbox(page) {
  await setupAuthenticatedMailbox(page);
  await navigateToMailbox(page);
}

async function openReader(page, testInfo) {
  await openMailbox(page);
  await selectMessageBySubject(page, SUBJECT);
  await waitForReaderToOpen(page, testInfo);
}

// The messages the app sends (POST /v1/emails), as the mock API answers them.
function recordSends(page) {
  const sends = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/v1/emails'))
      sends.push(request.postDataJSON());
  });
  return sends;
}

async function fillNewMessage(page) {
  await page.getByRole('button', { name: 'Compose', exact: true }).first().click();
  await expect(compose(page)).toBeVisible();
  const to = compose(page).getByPlaceholder('To', { exact: true });
  await to.fill('friend@example.org');
  await to.press('Enter');
  await compose(page).getByPlaceholder('Subject').fill('Lunch');
}

test.beforeEach(async ({ page }, testInfo) => {
  test.skip(isMobileProject(testInfo), 'Desktop only');
  // page.route does not cover WebSockets; without this the app connects to
  // the real server with the mock credentials.
  await page.routeWebSocket(/\/v1\/ws/, () => {});
});

for (const modifier of ['Control', 'Meta']) {
  test(`${modifier}+Enter sends from the message body, without breaking the line`, async ({
    page,
  }) => {
    const sends = recordSends(page);
    await openMailbox(page);
    await fillNewMessage(page);
    const editor = compose(page).locator('[contenteditable="true"]').first();
    await editor.click();
    await page.keyboard.type('See you at noon.');
    await page.keyboard.press(`${modifier}+Enter`);

    await expect.poll(() => sends.length).toBe(1);
    expect(sends[0].subject).toBe('Lunch');
    expect(JSON.stringify(sends[0].to)).toContain('friend@example.org');
    // (the rich editor's own Ctrl+Enter is a line break)
    expect(sends[0].html).toContain('See you at noon.');
    expect(sends[0].html).not.toMatch(/See you at noon\.\s*<br/);
    // and only once
    await page.waitForTimeout(1000);
    expect(sends).toHaveLength(1);
  });
}

test('Ctrl+Enter sends from the subject and from a plain text body, and Enter alone does not', async ({
  page,
}) => {
  await usePlainText(page);
  const sends = recordSends(page);
  await openMailbox(page);
  await fillNewMessage(page);
  const body = compose(page).getByPlaceholder('Message');
  await body.click();
  await page.keyboard.type('First line');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Second line');
  await page.waitForTimeout(500);
  expect(sends).toHaveLength(0);
  await expect(body).toHaveValue('First line\nSecond line');

  await compose(page).getByPlaceholder('Subject').focus();
  await page.keyboard.press('Control+Enter');
  await expect.poll(() => sends.length).toBe(1);
  expect(sends[0].text).toContain('First line\nSecond line');
});

test('a plain text reply starts with the caret at the top, above the quote', async ({
  page,
}, testInfo) => {
  await usePlainText(page);
  await openReader(page, testInfo);
  const body = compose(page).getByPlaceholder('Message');
  const caret = () =>
    body.evaluate((el) => ({
      start: el.selectionStart,
      end: el.selectionEnd,
      scrolled: el.scrollTop,
      quoted: el.value.includes('wrote:'),
    }));

  // Reply: the body has the focus, so what is typed goes above the quote.
  await page.keyboard.press('r');
  await expect(body).toBeFocused();
  await expect.poll(async () => (await caret()).quoted).toBe(true);
  await expect.poll(caret).toMatchObject({ start: 0, end: 0, scrolled: 0 });
  await page.keyboard.type('Thanks!');
  expect(await body.inputValue()).toMatch(/^Thanks!\n/);
});

test('a plain text forward keeps the caret at the top while To has the focus', async ({
  page,
}, testInfo) => {
  await usePlainText(page);
  await openReader(page, testInfo);
  await page.keyboard.press('ControlOrMeta+l');
  const body = compose(page).getByPlaceholder('Message');
  await expect(body).toBeVisible();
  await expect(compose(page).getByPlaceholder('To', { exact: true })).toBeFocused();
  await expect.poll(() => body.evaluate((el) => el.value.length)).toBeGreaterThan(20);
  // (a textarea leaves the caret at the end of a value set from code)
  await expect.poll(() => body.evaluate((el) => el.selectionStart)).toBe(0);
  await body.focus();
  await page.keyboard.type('FYI');
  expect(await body.inputValue()).toMatch(/^FYI/);
});
