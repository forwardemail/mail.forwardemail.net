import { expect, test } from '@playwright/test';
import { setupAuthenticatedMailbox, waitForReaderToOpen } from '../fixtures/mailbox-helpers.js';
import {
  ACCOUNT,
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
  row,
} from '../fixtures/state-helpers.js';

// What the reader says about who a message is from, and how it leaves a
// mailing list. The headers are written the way Forward Email's servers and
// real lists send them.

const LIST_MAIL = 'leave+token@lists.example.org';

const authResults = (server, verdict) => ({
  key: 'authentication-results',
  line:
    `Authentication-Results: ${server};\r\n` +
    `\tdkim=${verdict} header.i=@bank.example header.s=s1;\r\n` +
    `\tdmarc=${verdict} (p=REJECT) header.from=bank.example`,
});

const listHeaders = (value, oneClick = false) => [
  { key: 'list-unsubscribe', line: `List-Unsubscribe: ${value}` },
  ...(oneClick
    ? [
        {
          key: 'list-unsubscribe-post',
          line: 'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
        },
      ]
    : []),
];

const MESSAGES = [
  { subject: 'An ordinary message', from: { name: 'Ana', address: 'ana@example.org' } },
  {
    subject: 'Your account is locked',
    // The name shows an address of another domain
    from: { name: 'support@bank.example', address: 'x91@mailer.example.net' },
  },
  {
    subject: 'A list keeps the writer in the name',
    from: { name: 'jane@example.com via Friends', address: 'friends@lists.example.org' },
  },
  {
    subject: 'Failed its check',
    from: { name: 'Bank', address: 'news@bank.example' },
    headerLines: [authResults('mx1.forwardemail.net', 'fail')],
  },
  {
    // A sender can write this header too. Only our own servers' word counts.
    subject: 'Another server says it failed',
    from: { name: 'Bank', address: 'news@bank.example' },
    headerLines: [authResults('mx.attacker.example', 'fail')],
  },
  {
    subject: 'Looks like a name you know',
    from: { name: 'Apple', address: 'id@xn--80ak6aa92e.example' },
  },
  {
    subject: 'List with an address',
    from: { name: 'The list', address: 'news@lists.example.org' },
    headerLines: listHeaders(
      `<https://lists.example.org/leave?t=1>, <mailto:${LIST_MAIL}?subject=leave%20please>`,
    ),
  },
  {
    subject: 'List with only a page',
    from: { name: 'The list', address: 'news@lists.example.org' },
    headerLines: listHeaders('<https://lists.example.org/leave?t=2>'),
  },
  {
    subject: 'List with an unsafe page',
    from: { name: 'The list', address: 'news@lists.example.org' },
    headerLines: listHeaders('<http://lists.example.org/leave?t=3>, <javascript:alert(1)>'),
  },
];

const warning = (page) => page.getByTestId('sender-warning');
const unsubscribe = (page) => page.getByTestId('reader-unsubscribe');

async function open(page, subject, testInfo) {
  await row(page, subject).click();
  await waitForReaderToOpen(page, testInfo);
  await expect(page.locator('.fe-reader').getByText(subject).first()).toBeVisible();
  await expect(page.locator('iframe.fe-email-iframe').first()).toBeVisible({ timeout: 15_000 });
}

test.beforeEach(async ({ page }) => {
  await setupAuthenticatedMailbox(page);
  // The offer to become the default email app lies over the last row of this
  // list, and a click on that row then never lands. It is not what is tested.
  await page.addInitScript(() => localStorage.setItem('fe:mailto-registered', 'registered'));
  await installMockSocket(page);
  await installMailServer(page, {
    messages: MESSAGES.map((message, i) =>
      buildMessage(i + 1, { subject: message.subject, from: [message.from] }),
    ),
    detailBody: (msg) => {
      const { from, headerLines = [] } = MESSAGES.find((m) => m.subject === msg.subject);
      return {
        nodemailer: {
          text: msg.snippet,
          html: `<p>${msg.snippet}</p>`,
          attachments: [],
          headers: { from: { value: [from], text: `"${from.name}" <${from.address}>` } },
          headerLines,
        },
      };
    },
  });
  await openMailbox(page, 'An ordinary message');
});

test.describe('a sender that may not be who it says', () => {
  for (const { subject, kind, says } of [
    {
      subject: 'Your account is locked',
      kind: 'display-name',
      says: "The sender's name shows support@bank.example, but the message came from x91@mailer.example.net.",
    },
    {
      subject: 'Failed its check',
      kind: 'dmarc-fail',
      says: 'failed sender verification (DMARC), so it may not really be from bank.example.',
    },
    {
      subject: 'Looks like a name you know',
      kind: 'idn-domain',
      says: "The sender's domain (xn--80ak6aa92e.example) uses international characters",
    },
  ]) {
    test(`warns about ${kind}`, async ({ page }, testInfo) => {
      await open(page, subject, testInfo);
      await expect(warning(page)).toHaveAttribute('data-warning-kinds', kind);
      await expect(warning(page)).toContainText('Be careful with this message');
      await expect(warning(page)).toContainText(says);
    });
  }

  for (const subject of [
    'An ordinary message',
    'A list keeps the writer in the name',
    'Another server says it failed',
  ]) {
    test(`says nothing about "${subject}"`, async ({ page }, testInfo) => {
      await open(page, subject, testInfo);
      await expect(warning(page)).toHaveCount(0);
    });
  }

  test('the warning goes away with the message it is about', async ({ page }, testInfo) => {
    await open(page, 'Your account is locked', testInfo);
    await expect(warning(page)).toBeVisible();
    await page.locator('[data-testid="reader-back"]:visible').first().click();
    await open(page, 'An ordinary message', testInfo);
    await expect(warning(page)).toHaveCount(0);
  });
});

test.describe('leaving a mailing list', () => {
  test('asks first, then writes to the list from this account, not kept in Sent', async ({
    page,
  }, testInfo) => {
    const sent = [];
    await page.route('**/v1/emails**', (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      sent.push(route.request().postDataJSON());
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"id":"e1"}' });
    });
    await open(page, 'List with an address', testInfo);

    await unsubscribe(page).click();
    const dialog = page.getByRole('dialog', { name: 'Unsubscribe from this list?' });
    await expect(dialog).toContainText(`will be sent from ${ACCOUNT} to ${LIST_MAIL}`);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    expect(sent).toEqual([]);

    await unsubscribe(page).click();
    await page.getByTestId('reader-unsubscribe-confirm').click();
    await expect(page.getByTestId('reader-unsubscribe-done')).toHaveText(
      'Unsubscribe request sent',
    );
    await expect(unsubscribe(page)).toHaveCount(0);
    await expect.poll(() => sent.length, { timeout: 15_000 }).toBe(1);
    expect(sent[0]).toMatchObject({ subject: 'leave please', save_sent: false });
    expect([sent[0].to].flat().map((to) => to?.address || to)).toEqual([LIST_MAIL]);
  });

  test("with only a page, it opens the list's page and sends nothing", async ({
    page,
    context,
  }, testInfo) => {
    const asked = [];
    await context.route('https://lists.example.org/**', (route) => {
      asked.push(`${route.request().method()} ${route.request().url()}`);
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<p>Bye</p>' });
    });
    await open(page, 'List with only a page', testInfo);
    await unsubscribe(page).click();
    await expect(page.getByRole('dialog')).toContainText('lists.example.org');
    expect(asked).toEqual([]);

    const popup = context.waitForEvent('page');
    await page.getByTestId('reader-unsubscribe-confirm').click();
    await expect.poll(async () => (await popup).url()).toBe('https://lists.example.org/leave?t=2');
    expect(await (await popup).evaluate(() => window.opener)).toBeNull();
    expect(asked).toEqual(['GET https://lists.example.org/leave?t=2']);
    await expect(page.getByTestId('reader-unsubscribe-done')).toHaveText('Unsubscribe page opened');
  });

  for (const subject of ['An ordinary message', 'List with an unsafe page']) {
    test(`offers nothing for "${subject}"`, async ({ page }, testInfo) => {
      await open(page, subject, testInfo);
      await expect(unsubscribe(page)).toHaveCount(0);
    });
  }
});
