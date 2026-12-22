/**
 * Settings > Import & export: what it says after a save in the apps, where the
 * user picks the place and the write can fail, and choosing files again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';

const h = vi.hoisted(() => ({
  save: vi.fn(),
  writeFile: vi.fn(),
  exportMail: vi.fn(),
  importMail: vi.fn(),
}));

vi.mock('../../src/utils/platform.js', async (original) => ({
  ...(await original<object>()),
  isTauri: true,
}));
vi.mock('../../src/utils/file-picker', () => ({ isMacOSPlatform: false }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: h.save }));
vi.mock('@tauri-apps/plugin-fs', () => ({ writeFile: h.writeFile }));
vi.mock('../../src/utils/mail-transfer', () => ({
  exportMail: h.exportMail,
  importMail: h.importMail,
}));

import MailTransferCard from '../../src/svelte/components/MailTransferCard.svelte';

const byId = <T extends HTMLElement>(id: string) =>
  document.querySelector<T>(`[data-testid="${id}"]`)!;
const summary = async () => {
  await vi.waitFor(() => {
    flushSync();
    expect(byId<HTMLButtonElement>('import-choose').disabled).toBe(false);
  });
  return byId('transfer-summary')?.textContent ?? '';
};
const result = (extra: object) => ({
  imported: 0,
  skipped: 0,
  failed: 0,
  problems: [],
  cancelled: false,
  ...extra,
});

let card: ReturnType<typeof mount>;
beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  h.save.mockReset().mockResolvedValue('/tmp/backup.mbox');
  h.writeFile.mockReset().mockResolvedValue(undefined);
  h.exportMail.mockReset().mockResolvedValue(
    result({
      imported: 12,
      fileName: 'backup.mbox',
      // (jsdom's Blob has no arrayBuffer)
      file: { type: 'application/mbox', arrayBuffer: async () => new ArrayBuffer(8) },
    }),
  );
  h.importMail.mockReset();
  card = mount(MailTransferCard, {
    target: document.body,
    props: { account: 'me@example.com', folders: ['INBOX'] },
  });
  await tick();
});
afterEach(() => {
  unmount(card);
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('after an export in the apps', () => {
  it('says the mail was saved once it is written', async () => {
    byId('export-start').click();
    expect(await summary()).toBe('12 messages saved.');
    expect(h.writeFile).toHaveBeenCalledTimes(1);
  });

  it('says the file could not be saved', async () => {
    h.writeFile.mockRejectedValue(new Error('No space left on device'));
    byId('export-start').click();
    const text = await summary();
    expect(text).toContain('Could not save "backup.mbox"');
    expect(text).not.toContain('12 messages saved');
  });

  it('does not say it was saved when the user cancelled the dialog', async () => {
    h.save.mockResolvedValue(null);
    byId('export-start').click();
    expect(await summary()).toBe('');
    expect(h.save).toHaveBeenCalled();
    expect(h.writeFile).not.toHaveBeenCalled();
  });
});

describe('choosing files to import', () => {
  const choose = (name: string) => {
    const input = byId<HTMLInputElement>('import-files');
    // As a browser's file input: setting value to '' forgets the files.
    let files: File[] = [new File(['x'], name)];
    Object.defineProperty(input, 'files', { configurable: true, get: () => files });
    Object.defineProperty(input, 'value', {
      configurable: true,
      get: () => (files.length ? `C:\\fakepath\\${name}` : ''),
      set: () => {
        files = [];
      },
    });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    return input;
  };

  it('keeps the choice after a cancel, and takes the same file again when done', async () => {
    const start = byId<HTMLButtonElement>('import-start');
    expect(choose('mail.mbox').value).toBe('');
    expect(byId('import-chosen').textContent).toContain('mail.mbox');

    h.importMail.mockResolvedValue(result({ cancelled: true, imported: 1 }));
    start.click();
    await summary();
    expect(start.disabled).toBe(false);

    h.importMail.mockResolvedValue(result({ imported: 1 }));
    start.click();
    await summary();
    expect(h.importMail.mock.calls[1][0].files).toHaveLength(1);
    expect(start.disabled).toBe(true);

    expect(choose('mail.mbox').value).toBe('');
    expect(start.disabled).toBe(false);
  });
});
