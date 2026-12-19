import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { setupAuthenticatedMailbox } from '../fixtures/mailbox-helpers.js';
import {
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
} from '../fixtures/state-helpers.js';
import { writePst } from '../unit/helpers/pst-writer.ts';

// Settings > Import & export: a backup of the account as .mbox, and .mbox
// and .eml files brought into it.

const mboxOf = (...messages) =>
  messages
    .map(
      ({ id, state = '' }) =>
        `From someone@example.org Mon Jan  1 12:00:00 +0000 2024\n` +
        `From: Someone <someone@example.org>\nTo: test@example.com\nSubject: Imported ${id}\n` +
        `Message-ID: <${id}@example.org>\nDate: Mon, 1 Jan 2024 12:00:00 +0000\n${state}\n` +
        `Body of ${id}\n>From a quoted line\n\n`,
    )
    .join('');

async function openSettings(page, created = []) {
  await setupAuthenticatedMailbox(page);
  await installMockSocket(page);
  await installMailServer(page, {
    messages: [buildMessage(1, { subject: 'First' }), buildMessage(2, { subject: 'Second' })],
  });
  let failures = 0;
  await page.route(/\/v1\/messages(\?|$)/, async (route) => {
    const request = route.request();
    if (request.method() !== 'POST') return route.fallback();
    const body = request.postDataJSON();
    // The server is busy once: the import tries again.
    if (body.raw && failures++ === 0) {
      return route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
    }
    created.push(body);
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: `new-${created.length}`, folder_path: body.folder }),
    });
  });
  await openMailbox(page, 'First');
  await page.goto('/mailbox/settings#backup');
  await expect(page.getByTestId('mail-transfer')).toBeVisible();
}

test.describe('import and export', () => {
  test('backs up a folder as an .mbox that holds every message', async ({ page }) => {
    await openSettings(page);
    await page.getByTestId('export-everything').uncheck();
    await expect(page.getByTestId('export-start')).toBeDisabled();
    await page.locator('[data-export-folder="INBOX"]').check();
    const downloading = page.waitForEvent('download');
    await page.getByTestId('export-start').click();
    const download = await downloading;
    expect(download.suggestedFilename()).toMatch(
      /^test at example\.com INBOX \d{4}-\d\d-\d\d\.mbox$/,
    );
    const text = await readFile(await download.path(), 'utf8');
    expect(text.match(/^From MAILER-DAEMON /gm)).toHaveLength(2);
    expect(text).toContain('Subject: First');
    expect(text).toContain('Subject: Second');
    expect(text).toContain('\nStatus: RO\n');
    await expect(page.getByTestId('transfer-summary')).toContainText('2 messages saved');
  });

  test('imports an .mbox once per message, byte for byte, with its state', async ({ page }) => {
    const created = [];
    await openSettings(page, created);
    await page.getByTestId('import-files').setInputFiles({
      name: 'Projects.mbox',
      mimeType: 'application/mbox',
      buffer: Buffer.from(
        mboxOf(
          { id: 'a', state: 'Status: RO\nX-Status: F\n' },
          { id: 'b', state: 'Status: O\n' },
          { id: 'a', state: 'Status: RO\n' },
          { id: 'gone', state: 'X-Mozilla-Status: 0009\n' },
        ),
      ),
    });
    await expect(page.getByTestId('import-chosen')).toHaveText('Projects.mbox');
    await page.getByTestId('import-start').click();
    await expect(page.getByTestId('transfer-summary')).toContainText(
      '2 imported, 2 already here or left out, 0 failed',
      { timeout: 20_000 },
    );
    expect(created).toHaveLength(2);
    expect(created[0]).toMatchObject({
      folder: 'Projects',
      flags: ['\\Seen', '\\Flagged'],
      received_at: '2024-01-01T12:00:00.000Z',
    });
    // UTF-8, so text and not base64
    expect(created[0].raw_encoding).toBeUndefined();
    const { raw } = created[0];
    expect(raw).toContain('Subject: Imported a\r\n');
    expect(raw).toContain('\r\nFrom a quoted line\r\n');
    expect(created[1]).toMatchObject({ folder: 'Projects', flags: [] });
  });

  test('imports an Outlook data file into its folders, once', async ({ page }) => {
    const created = [];
    await openSettings(page, created);
    const S = 0x1f;
    const pst = writePst(
      [
        { nid: 0x8022, parent: 0x122, name: 'Top of Outlook data file' },
        { nid: 0x8042, parent: 0x8022, name: 'Sent Items' },
      ],
      [1, 2].map((n) => ({
        nid: 0x200004 + n * 0x20,
        parent: 0x8042,
        props: [
          { id: 0x001a, type: S, value: 'IPM.Note' },
          { id: 0x0037, type: S, value: `From Outlook ${n}` },
          { id: 0x0c1a, type: S, value: 'Me' },
          { id: 0x5d01, type: S, value: 'test@example.com' },
          // the same message twice: saved once
          { id: 0x1035, type: S, value: '<outlook-1@example.org>' },
          { id: 0x1000, type: S, value: 'Sent from Outlook' },
          { id: 0x0e07, type: 3, value: 1 },
        ],
      })),
    );
    await page.getByTestId('import-files').setInputFiles({
      name: 'Outlook.pst',
      mimeType: 'application/vnd.ms-outlook',
      buffer: Buffer.from(pst),
    });
    await page.getByTestId('import-start').click();
    await expect(page.getByTestId('transfer-summary')).toContainText('1 imported, 1 already here', {
      timeout: 20_000,
    });
    expect(created).toHaveLength(1);
    // Outlook's Sent Items is the account's Sent folder.
    expect(created[0]).toMatchObject({ folder: 'Sent Mail', flags: ['\\Seen'] });
    expect(created[0].raw).toContain('Subject: From Outlook 1');
  });

  test('says which files it cannot read, and why', async ({ page }) => {
    await openSettings(page);
    await page
      .getByTestId('import-files')
      .setInputFiles([
        { name: 'Broken.pst', mimeType: 'application/octet-stream', buffer: Buffer.from('!BDN') },
      ]);
    await page.getByTestId('import-start').click();
    await expect(page.getByTestId('transfer-summary')).toContainText('1 failed');
    await page.getByText('1 not done').click();
    await expect(page.getByTestId('transfer-problems')).toContainText('Broken.pst');
  });
});
