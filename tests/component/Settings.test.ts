import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';

const settings = vi.hoisted(() => ({ fetch: vi.fn(), download: vi.fn() }));
vi.mock('../../src/stores/settingsStore', async (original) => ({
  ...(await original<object>()),
  fetchSettings: () => settings.fetch(),
}));

vi.mock('../../src/utils/download', () => ({
  downloadFile: (...args: unknown[]) => settings.download(...args),
}));
vi.mock('../../src/utils/pgp-keygen', async (original) => ({
  ...(await original<object>()),
  generatePgpKeyPair: async () => ({
    publicKey: 'public',
    privateKey: 'private',
    revocationCertificate: 'revocation',
    fingerprint: 'ABCDEF0123456789',
  }),
}));

import Settings from '../../src/svelte/Settings.svelte';
import { currentAccount } from '../../src/stores/mailboxActions';
import { i18n } from '../../src/utils/i18n';
import { Local } from '../../src/utils/storage.js';

const A = 'ann@example.com';
const B = 'bob@example.net';
const box = () => document.querySelector<HTMLTextAreaElement>('#signature-textarea');
const open = (section: string) => {
  window.location.hash = section;
  window.dispatchEvent(new Event('hashchange'));
  return tick();
};

beforeAll(async () => {
  Element.prototype.scrollIntoView ??= () => {};
  await i18n.setLocale('en');
});
beforeEach(() => {
  localStorage.clear();
  settings.fetch.mockReset().mockResolvedValue(undefined);
  window.history.replaceState(null, '', '/mailbox/settings');
  Local.set('email', A);
  Local.set(`signature_${A}`, 'Ann');
  Local.set(`signature_${B}`, 'Bob');
  currentAccount.set(A);
});
afterEach(cleanup);

describe('the signature', () => {
  it('is there as soon as its section opens, before the settings are fetched', async () => {
    settings.fetch.mockReturnValue(new Promise(() => {}));
    window.history.replaceState(null, '', '/mailbox/settings#appearance');
    render(Settings);
    await waitFor(() => expect(box()).toHaveValue('Ann'));
  });

  it('is the one of the account switched to, and an edit is kept for that one', async () => {
    render(Settings);
    await open('appearance');
    await waitFor(() => expect(box()).toHaveValue('Ann'));
    // Still typing when the account changes: that edit is Ann's.
    await fireEvent.input(box()!, { target: { value: 'Ann!' } });
    settings.fetch.mockReturnValue(new Promise(() => {}));
    Local.set('email', B);
    currentAccount.set(B);
    await waitFor(() => expect(box()).toHaveValue('Bob'));
    await fireEvent.input(box()!, { target: { value: 'Bob?' } });
    cleanup();
    expect(Local.get(`signature_${A}`)).toBe('Ann!');
    expect(Local.get(`signature_${B}`)).toBe('Bob?');
  });
});

it('keeps a template being written while another section is looked at', async () => {
  render(Settings);
  await open('templates');
  await fireEvent.click(await screen.findByTestId('template-new'));
  await fireEvent.input(screen.getByTestId('template-name'), { target: { value: 'Half done' } });
  await open('appearance');
  await open('templates');
  expect(screen.getByTestId('template-name')).toHaveValue('Half done');
});

it('says when a revocation certificate could not be saved', async () => {
  settings.download.mockResolvedValue(false);
  render(Settings);
  await open('privacy');
  await fireEvent.click(await screen.findByRole('button', { name: 'Create key' }));
  const form = screen.getByTestId('pgp-generate-form');
  for (const field of form.querySelectorAll('input[type="password"]')) {
    await fireEvent.input(field, { target: { value: 'a long test passphrase' } });
  }
  await fireEvent.click(within(form).getByRole('button', { name: 'Create key' }));
  await fireEvent.click(
    await screen.findByRole('button', { name: 'Download revocation certificate' }),
  );
  await waitFor(() =>
    expect(document.body.textContent).toContain(`Could not save "${A}.revocation.asc"`),
  );
});
