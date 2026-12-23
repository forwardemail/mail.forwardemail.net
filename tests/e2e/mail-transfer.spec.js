import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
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
  test('backs up a folder as an .mbox that holds every message', async ({ page, browserName }) => {
    await openSettings(page);
    await page.getByTestId('export-everything').uncheck();
    await expect(page.getByTestId('export-start')).toBeDisabled();
    await page.locator('[data-export-folder="INBOX"]').check();
    const downloading = page.waitForEvent('download');
    await page.getByTestId('export-start').click();
    const download = await downloading;
    // WebKit on Linux reports the spaces in the app's file name as underscores.
    const fileName = download.suggestedFilename();
    expect(browserName === 'webkit' ? fileName.replaceAll('_', ' ') : fileName).toMatch(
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

  test('saves separate .eml files in one .zip, each readable on its own', async ({ page }) => {
    await openSettings(page);
    await page.getByTestId('export-format-eml').check();
    const downloading = page.waitForEvent('download');
    await page.getByTestId('export-start').click();
    const download = await downloading;
    expect(download.suggestedFilename()).toMatch(/\.zip$/);
    // Read with a tool other than the app's own, as the user's computer will
    const zip = await download.path();
    const unzip = (...args) => execFileSync('unzip', args, { encoding: 'utf8' });
    const names = unzip('-Z1', zip)
      .split('\n')
      .filter((name) => name.endsWith('.eml'));
    expect(names).toHaveLength(2);
    expect(names.every((name) => name.startsWith('INBOX/'))).toBe(true);
    const texts = names.map((name) => unzip('-p', zip, name));
    expect(texts.map((text) => /^Subject: (.*)$/m.exec(text)[1].trim()).sort()).toEqual([
      'First',
      'Second',
    ]);
    // A message, and not an .mbox with its "From " line
    expect(texts.every((text) => !text.startsWith('From '))).toBe(true);
  });

  test('from this device only, it asks the server for no message', async ({ page }) => {
    await openSettings(page);
    const asked = [];
    page.on('request', (request) => {
      if (/\/v1\/messages/.test(request.url())) asked.push(request.url());
    });
    await page.getByTestId('export-device-only').check();
    await page.getByTestId('export-start').click();
    // Nothing was opened, so nothing is saved here, and it says so.
    await expect(page.getByTestId('transfer-summary')).not.toBeEmpty({ timeout: 15_000 });
    expect(asked.filter((url) => url.includes('eml=true'))).toEqual([]);
  });

  test('files dropped on it go into the folder chosen', async ({ page }) => {
    const created = [];
    await openSettings(page, created);
    await page.getByTestId('import-folder').selectOption('Archive');
    const data = await page.evaluateHandle(
      ([one, two]) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([one], 'One.mbox', { type: 'application/mbox' }));
        transfer.items.add(new File([two], 'Two.mbox', { type: 'application/mbox' }));
        return transfer;
      },
      [mboxOf({ id: 'one' }), mboxOf({ id: 'two' })],
    );
    const drop = page.getByTestId('import-drop');
    await drop.dispatchEvent('dragover', { dataTransfer: data });
    await drop.dispatchEvent('drop', { dataTransfer: data });
    await expect(page.getByTestId('import-chosen')).toContainText('2');
    await page.getByTestId('import-start').click();
    await expect(page.getByTestId('transfer-summary')).toContainText('2 imported', {
      timeout: 20_000,
    });
    // Not into folders named after the files
    expect(created.map((body) => body.folder)).toEqual(['Archive', 'Archive']);
  });
});
