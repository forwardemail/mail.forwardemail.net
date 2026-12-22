/**
 * The Contacts screen stays mounted while other pages show and while the user
 * switches account, so an import or an edit under way has to survive what
 * happens around it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { writable } from 'svelte/store';

const ADA = 'ada@example.com';
const BOB = 'bob@example.org';

interface Row {
  id: string;
  full_name: string;
  emails: { value: string }[];
  phone_numbers: { value: string }[];
  content: string;
}

const h = vi.hoisted(() => ({
  active: '',
  books: {} as Record<string, unknown[]>,
  created: [] as string[],
  updated: [] as [string, string][],
  onCreate: null as null | (() => void | Promise<void>),
}));

const currentAccount = writable('');

vi.mock('../../src/stores/mailboxActions', () => ({
  get currentAccount() {
    return currentAccount;
  },
}));
vi.mock('../../src/utils/storage', () => ({
  Local: { get: (key: string) => (key === 'email' ? h.active : null) },
  Accounts: { getAll: () => [] },
}));
vi.mock('../../src/utils/contact-cache', () => ({
  removeContactFromCache: vi.fn(async () => {}),
  upsertContactInCache: vi.fn(async () => {}),
  upsertMultipleContactsInCache: vi.fn(async () => {}),
}));
vi.mock('../../src/backends/contacts', () => ({
  contactsBackendFor: (account: string) => ({
    listContacts: async () => structuredClone(h.books[account] || []),
    createContact: async () => {
      h.created.push(account);
      await h.onCreate?.();
      return {};
    },
    updateContact: async (id: string, { content }: { content: string }) => {
      h.updated.push([id, content]);
      return {};
    },
    deleteContact: async () => {},
  }),
}));

const Contacts = (await import('../../src/svelte/Contacts.svelte')).default;

const contact = (id: string, name: string, phone = ''): Row => ({
  id,
  full_name: name,
  emails: [{ value: `${id}@example.net` }],
  phone_numbers: phone ? [{ value: phone }] : [],
  content: `BEGIN:VCARD\r\nVERSION:3.0\r\nFN:${name}\r\nEMAIL:${id}@example.net\r\nEND:VCARD\r\n`,
});

const switchTo = (account: string) => {
  h.active = account;
  currentAccount.set(account);
};

const field = (id: string) => document.getElementById(id) as HTMLInputElement;
const row = (name: string) => document.querySelector(`[data-contact-name="${name}"]`);
const changedElsewhere = () => window.dispatchEvent(new CustomEvent('fe:contacts-changed'));

beforeEach(() => {
  h.books = { [ADA]: [contact('ann', 'Ann'), contact('zoe', 'Zoe')], [BOB]: [] };
  h.created = [];
  h.updated = [];
  h.onCreate = null;
  // A desktop window: the first contact opens beside the list.
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  switchTo(ADA);
});

afterEach(() => {
  cleanup();
  history.replaceState(null, '', '/');
});

describe('importing contacts', () => {
  const importCards = async (cards: string[], show: (message: string) => void) => {
    const { container } = render(Contacts, { props: { toasts: { show } } });
    await waitFor(() => expect(document.querySelector('[data-contact-name]')).toBeTruthy());
    const file = new File(cards, 'cards.vcf', { type: 'text/vcard' });
    file.text = async () => cards.join('');
    const input = container.querySelector('input[type="file"][accept*="vcf"]')!;
    await fireEvent.change(input, { target: { files: [file] } });
  };
  const importThree = (show: (message: string) => void) =>
    importCards(
      ['One', 'Two', 'Three'].map(
        (name) => `BEGIN:VCARD\r\nVERSION:3.0\r\nFN:${name}\r\nEND:VCARD\r\n`,
      ),
      show,
    );

  it('keeps people who share an address apart', async () => {
    const card = (name: string, uid = '') =>
      `BEGIN:VCARD\r\nVERSION:3.0\r\n${uid && `UID:${uid}\r\n`}FN:${name}\r\nEMAIL:home@example.com\r\nEND:VCARD`;
    h.books[ADA] = ['John', 'Jane'].map((name) => ({
      ...contact(name.toLowerCase(), name),
      uid: `uid-${name}`,
      emails: [{ value: 'home@example.com' }],
    }));
    const show = vi.fn();
    const cards = [card('John'), card('Jane Doe', 'uid-Jane'), card('Jim')];
    await importCards(cards, show);
    await waitFor(() =>
      expect(show).toHaveBeenCalledWith('Contacts: imported 1, updated 2', 'success'),
    );
    expect(h.updated).toEqual([
      ['john', cards[0]],
      ['jane', cards[1]],
    ]);
  });

  it('updates what an earlier import added', async () => {
    const card = (n: string, name: string, extra = '') =>
      `BEGIN:VCARD\r\nVERSION:3.0\r\n${extra}${n}FN:${name}\r\nEMAIL:home@example.com\r\nEND:VCARD`;
    const N = 'N:Doe;John;;;\r\n';
    // The API: a uid of its own, the name as the card has it but trimmed
    const saved = (id: string, full_name: string, content: string) => ({
      ...contact(id, full_name),
      uid: `random-${id}`,
      emails: [{ value: 'home@example.com' }],
      content,
    });
    const escaped = card(N, 'Doe\\, John');
    const padded = card('', 'Jane ');
    const inFile = card('', 'Jim', 'UID:uid-jim\r\n');
    h.books[ADA] = [
      saved('john', 'Doe\\, John', escaped),
      saved('jane', 'Jane', padded),
      saved('jim', 'James', inFile.replace('FN:Jim', 'FN:James')),
    ];
    const show = vi.fn();
    await importCards([escaped, padded, inFile], show);
    await waitFor(() => expect(show).toHaveBeenCalledWith('Contacts: updated 3', 'success'));
    expect(h.updated.map(([id]) => id)).toEqual(['john', 'jane', 'jim']);
    expect(h.created).toEqual([]);
    expect(row('Doe, John')).toBeTruthy();
  });

  it('puts every card in the account it was started in', async () => {
    const show = vi.fn();
    await importThree(show);
    await waitFor(() => expect(show).toHaveBeenCalledWith('Contacts: imported 3', 'success'));
    expect(h.created).toEqual([ADA, ADA, ADA]);
  });

  it('stops when the user switches account, even there and back', async () => {
    const show = vi.fn();
    h.onCreate = () => {
      h.onCreate = null;
      switchTo(BOB);
      switchTo(ADA);
    };
    await importThree(show);
    await waitFor(() =>
      expect(show).toHaveBeenCalledWith('Contacts: imported 1, skipped 2', 'success'),
    );
    expect(h.created).toEqual([ADA]);
  });

  it('writes nothing into the account switched to', async () => {
    const show = vi.fn();
    h.onCreate = () => switchTo(BOB);
    await importThree(show);
    await waitFor(() =>
      expect(show).toHaveBeenCalledWith('Contacts: imported 1, skipped 2', 'success'),
    );
    expect(h.created).not.toContain(BOB);
  });
});

describe('contacts read again while one is being edited', () => {
  it('keeps what was typed and takes what changed elsewhere', async () => {
    render(Contacts);
    await waitFor(() => expect(field('contact-name')?.value).toBe('Ann'));
    await fireEvent.input(field('contact-name'), { target: { value: 'Ann Lee' } });

    h.books[ADA] = [contact('ann', 'Ann', '+1 555 0100'), contact('zoe', 'Zoe Muller')];
    changedElsewhere();

    await waitFor(() => expect(row('Zoe Muller')).toBeTruthy());
    expect(field('contact-name').value).toBe('Ann Lee');
    expect(field('contact-phone').value).toBe('+1 555 0100');
  });

  it('shows the new values when nothing was typed', async () => {
    render(Contacts);
    await waitFor(() => expect(field('contact-name')?.value).toBe('Ann'));
    h.books[ADA] = [contact('ann', 'Anna')];
    changedElsewhere();
    await waitFor(() => expect(field('contact-name').value).toBe('Anna'));
  });

  it('opens the contact a notification named once, not after every change', async () => {
    history.replaceState(null, '', '/contacts#contact=zoe');
    render(Contacts);
    await waitFor(() => expect(field('contact-name')?.value).toBe('Zoe'));
    expect(window.location.hash).toBe('');

    await fireEvent.click(row('Ann')!);
    await waitFor(() => expect(field('contact-name').value).toBe('Ann'));
    h.books[ADA] = [contact('ann', 'Ann'), contact('zoe', 'Zoe Muller')];
    changedElsewhere();
    await waitFor(() => expect(row('Zoe Muller')).toBeTruthy());
    expect(field('contact-name').value).toBe('Ann');
  });
});
