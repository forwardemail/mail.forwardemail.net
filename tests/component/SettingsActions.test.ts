/**
 * Settings actions that remove something, or that can fail to save.
 *
 * In the desktop and iOS apps window.confirm() is replaced by the dialog
 * plugin with an async function whose command does not exist: it asks nothing
 * and its promise is truthy, so `if (!confirm(...)) return` always went on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { get, writable } from 'svelte/store';

const mocks = vi.hoisted(() => ({
  request: vi.fn(async (_action: string, _body?: unknown): Promise<unknown> => ({})),
  generate: vi.fn(),
  removeCatchall: vi.fn(),
  pickers: [] as { value: string; onValueChange: (value: string) => void }[],
}));

// Opening a real select takes jsdom most of a minute on this page: the tests
// use what Settings hands to it.
vi.mock('$lib/components/ui/select', () => {
  const nothing = () => {};
  return {
    Root: (_anchor: unknown, props: (typeof mocks.pickers)[number]) => mocks.pickers.push(props),
    Trigger: nothing,
    Content: nothing,
    Item: nothing,
  };
});

vi.mock('../../src/utils/remote', () => ({ Remote: { request: mocks.request } }));
// No IndexedDB in jsdom: every table reads as empty.
vi.mock('../../src/utils/db', async (original) => {
  const table = new Proxy(
    {},
    {
      get: (_, method) =>
        ['where', 'equals', 'anyOf', 'startsWith', 'orderBy', 'filter', 'limit'].includes(
          String(method),
        )
          ? () => table
          : async () => (['toArray', 'bulkGet', 'keys'].includes(String(method)) ? [] : undefined),
    },
  ) as Record<string, unknown>;
  return { ...((await original()) as object), db: new Proxy({}, { get: () => table }) };
});
vi.mock('../../src/utils/pgp-keygen', () => ({
  generatePgpKeyPair: mocks.generate,
  MIN_PASSPHRASE_LENGTH: 8,
}));
vi.mock('../../src/utils/catchall-credentials', async (original) => ({
  ...((await original()) as object),
  listCatchallCredentials: () => [{ domain: 'example.com', addresses: [] }],
  removeCatchallCredential: mocks.removeCatchall,
}));

import Settings from '../../src/svelte/Settings.svelte';
import CatchallPasswordsCard from '../../src/svelte/components/CatchallPasswordsCard.svelte';
import { mailboxStore } from '../../src/stores/mailboxStore';
import { currentAccount } from '../../src/stores/mailboxActions';
import { remoteSettings } from '../../src/stores/settingsStore';
import { keyboardShortcuts } from '../../src/utils/keyboard-shortcuts';
import { Accounts, Local } from '../../src/utils/storage';

const A = 'a@example.com';
const B = 'b@example.com';
const toast = vi.fn();
const applyFont = vi.fn();

const use = (email: string) => {
  Local.set('email', email);
  Local.set('alias_auth', `${email}:synthetic`);
  currentAccount.set(email);
};

const open = async (section: string, active = writable(true)) => {
  history.replaceState(null, '', `/mailbox/settings#${section}`);
  render(Settings, { props: { active, applyFont, toasts: { show: toast } } });
  await tick();
};

const storedKeys = (email: string) =>
  JSON.parse(Local.get(`pgp_keys_${email}`) || '[]').map((key: { name: string }) => key.name);

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.clearAllMocks();
  mocks.pickers.length = 0;
  mocks.request.mockImplementation(async () => ({}));
  Element.prototype.scrollIntoView ||= () => {};
  window.confirm = (async () => {
    throw new Error('Command plugin:dialog|confirm not found');
  }) as never;
  for (const email of [A, B]) Accounts.add(email, { aliasAuth: `${email}:synthetic` });
  use(A);
});

afterEach(() => {
  cleanup();
  keyboardShortcuts.stopCapture();
});

describe('Settings', () => {
  it('deletes a folder only once the dialog is confirmed', async () => {
    const remove = vi
      .spyOn(mailboxStore.actions, 'deleteFolder')
      .mockResolvedValue(undefined as never);
    await open('folders');
    mailboxStore.state.folders.set([{ path: 'Projects', name: 'Projects', count: 2 }] as never);
    await fireEvent.click(await screen.findByRole('button', { name: /delete.*projects/i }));
    await screen.findByTestId('confirm-remove');
    expect(remove).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByTestId('confirm-remove-yes'));
    expect(remove).toHaveBeenCalledWith('Projects');
  });

  it('asks before a complete reset', async () => {
    await open('advanced');
    localStorage.setItem('kept', '1');
    await fireEvent.click(await screen.findByRole('button', { name: 'Complete Reset' }));
    const dialog = await screen.findByTestId('confirm-remove');
    expect(dialog).toHaveTextContent('cannot be undone');
    expect(localStorage.getItem('kept')).toBe('1');
  });

  it('asks before one PGP key is removed', async () => {
    const keys = ['one', 'two'].map((name) => ({ name, value: `key ${name}` }));
    Local.set(`pgp_keys_${A}`, JSON.stringify(keys));
    await open('privacy');
    await fireEvent.click((await screen.findAllByRole('button', { name: 'Remove key' }))[0]);
    await screen.findByTestId('confirm-remove');
    expect(storedKeys(A)).toEqual(['one', 'two']);
    await fireEvent.click(screen.getByTestId('confirm-remove-yes'));
    expect(storedKeys(A)).toEqual(['two']);
  });

  it('keeps the keys of an account left while a key was being made', async () => {
    Local.set(`pgp_keys_${A}`, JSON.stringify([{ name: 'mine', value: 'key a' }]));
    Local.set(`pgp_keys_${B}`, JSON.stringify([{ name: 'other', value: 'key b' }]));
    let made: (pair: unknown) => void = () => {};
    mocks.generate.mockReturnValue(new Promise((resolve) => (made = resolve)));
    await open('privacy');
    await fireEvent.click(await screen.findByRole('button', { name: /create key/i }));
    for (const field of document.querySelectorAll('input[autocomplete="new-password"]')) {
      await fireEvent.input(field, { target: { value: 'synthetic passphrase' } });
    }
    await fireEvent.click(screen.getAllByRole('button', { name: /create key/i }).at(-1)!);
    await waitFor(() => expect(mocks.generate).toHaveBeenCalled());
    use(B);
    made({ privateKey: 'new', publicKey: 'new', fingerprint: 'ABCDEF0123456789' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(storedKeys(A)).toEqual(['mine']);
    expect(storedKeys(B)).toEqual(['other']);
  });

  it('says a folder choice was not saved, and shows the folder still in use', async () => {
    mocks.request.mockImplementation(async (action) => {
      if (action === 'AccountUpdate') throw new Error('Not saved');
      return { settings: { mail: { archive_folder: 'Old' } } };
    });
    await open('folders');
    mailboxStore.state.folders.set([
      { path: 'Old', name: 'Old' },
      { path: 'New', name: 'New' },
    ] as never);
    await waitFor(() => expect(get(remoteSettings).mail.archive_folder).toBe('Old'));
    const picker = await waitFor(() => {
      const found = mocks.pickers.find((props) => props.value === 'Old');
      expect(found).toBeTruthy();
      return found!;
    });
    picker.value = 'New';
    picker.onValueChange('New');
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Not saved', 'error'));
    expect(toast).not.toHaveBeenCalledWith(expect.anything(), 'success');
    await waitFor(() => expect(picker.value).toBe('Old'));
  });

  it('goes back to the system font for an account that uses it', async () => {
    Local.set(`font_${A}`, 'inter');
    await open('appearance');
    use(B);
    await waitFor(() => expect(applyFont).toHaveBeenCalled());
    expect(applyFont.mock.calls.at(-1)![0]).toMatch(/system-ui|sans-serif/);
  });

  it('stops waiting for a new shortcut when the page is left', async () => {
    const active = writable(true);
    await open('shortcuts', active);
    const [edit] = await screen.findAllByRole('button', { name: /^edit/i });
    await fireEvent.click(edit);
    expect(keyboardShortcuts.captureInProgress).toBe(true);
    active.set(false);
    await tick();
    expect(keyboardShortcuts.captureInProgress).toBe(false);
  });
});

describe('Catch-all passwords', () => {
  it('removes a saved password only once the dialog is confirmed', async () => {
    render(CatchallPasswordsCard);
    await fireEvent.click(screen.getByRole('button', { name: /remove.*example\.com/i }));
    await screen.findByTestId('confirm-remove');
    expect(mocks.removeCatchall).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByTestId('confirm-remove-yes'));
    expect(mocks.removeCatchall).toHaveBeenCalledWith('example.com');
  });
});
