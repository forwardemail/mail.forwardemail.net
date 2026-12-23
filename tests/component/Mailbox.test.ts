/**
 * The mailbox page with the real stores, over a stubbed mail server per
 * account: what the keys, the drag and drop, the menus and the reader do.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { get, readable } from 'svelte/store';

type Row = Record<string, unknown>;
type Body = (html: string) => void;

const h = vi.hoisted(() => ({
  inbox: {} as Record<string, Record<string, unknown>[]>,
  lists: [] as Array<Record<string, unknown>>,
  moves: [] as string[],
  details: [] as Array<{ account: string; id: string; onBody: (html: string) => void }>,
  printed: [] as Array<Record<string, unknown>>,
  outbox: [] as Array<Record<string, unknown>>,
  menu: {} as Record<string, () => void>,
  desktop: false,
}));

vi.mock('../../src/utils/db', async () => {
  await import('fake-indexeddb/auto');
  const { default: Dexie } = await import('dexie');
  const db = new Dexie('mailbox-component-test');
  db.version(1).stores({
    folders: '[account+path],account',
    messages:
      '[account+id],account,folder,[account+folder],[account+folder+date],[account+folder+is_unread_index],from',
    messageBodies: '[account+id],account,[account+folder]',
    drafts: '[account+id],account',
    searchIndex: '[account+key],account',
    indexMeta: '[account+key],account',
    meta: 'key',
    syncManifests: '[account+folder],account',
    labels: '[account+id],account',
    settings: 'account',
    settingsLabels: 'account',
    outbox: '[account+id],account',
  });
  return { db };
});
vi.mock('../../src/backends', async (original) => {
  const real = (await original()) as Record<string, unknown>;
  const backend = (account: string) => ({
    kind: 'imap',
    account,
    isReady: () => true,
    requestMessageList: async (query: Row) => {
      h.lists.push({ account, ...query });
      if (query.subject) return [];
      // (older mail stays on its way)
      if (Number(query.page || 1) > 1) return new Promise(() => {});
      return (h.inbox[account] || []).filter((m) => m.folder === query.folder);
    },
    requestFolderList: async () => [],
    listFolders: async () => [],
    changeFlags: async () => {},
    changeLabels: async () => {},
    deleteMessage: async (id: string, opts?: { permanent?: boolean }) => {
      h.moves.push(`${account} ${id} ${opts?.permanent ? 'erased' : 'Trash'}`);
      return {};
    },
    moveMessage: async (id: string, folder: string) => {
      h.moves.push(`${account} ${id} ${folder}`);
      return { [id]: `${id}-in-${folder}` };
    },
  });
  return { ...real, getMailBackend: backend, requireMailBackend: backend };
});
// The app's own menu, whose entries arrive as events
vi.mock('../../src/utils/platform.js', async (original) => ({
  ...((await original()) as Row),
  isTauri: true,
  get isTauriDesktop() {
    return h.desktop;
  },
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: () => void) => {
    h.menu[name] = handler;
    return () => {};
  },
}));
vi.mock('../../src/backends/imap-watch', () => ({ ensureInboxWatch: vi.fn(async () => {}) }));
vi.mock('../../src/utils/remote', () => ({ Remote: { request: vi.fn(async () => null) } }));
vi.mock('../../src/utils/sync-worker-client.js', () => ({
  sendSyncRequest: vi.fn(async () => null),
  sendSyncTask: vi.fn(async () => null),
  onSyncTaskComplete: vi.fn(),
  onSyncProgress: vi.fn(),
  initSyncWorker: vi.fn(),
  onSearchProgress: vi.fn(),
}));
vi.mock('../../src/utils/print-message', () => ({
  printMessage: async (message: Row) => void h.printed.push(message),
}));
vi.mock('../../src/utils/outbox-service', async (original) => ({
  ...((await original()) as Row),
  listOutbox: async () => h.outbox,
  getOutboxStats: async () => ({ total: h.outbox.length }),
}));
vi.mock('../../src/stores/mailService', async (original) => {
  const real = (await original()) as { mailService: Row };
  return {
    ...real,
    mailService: {
      ...real.mailService,
      loadMessageDetail: async (msg: Row, { onBody }: { onBody: Body }) => {
        // (loading until the test gives the body)
        await new Promise<void>((resolve) => {
          h.details.push({
            account: String(msg.account),
            id: String(msg.id),
            onBody: (html) => {
              onBody(html);
              resolve();
            },
          });
        });
      },
    },
  };
});
vi.mock('../../src/svelte/components/EmailIframe.svelte', async () => ({
  default: (await import('./stubs/EmailHtml.svelte')).default,
}));

const ALEX = 'alex@example.com';
const SALES = 'sales@example.org';
localStorage.setItem('webmail_email', ALEX);
Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
Element.prototype.scrollIntoView ||= () => {};

const Mailbox = (await import('../../src/svelte/Mailbox.svelte')).default;
const { __resetPendingDeletesForTests, mailboxStore } =
  await import('../../src/stores/mailboxStore');
const { accounts, currentAccount, selectedConversation } =
  await import('../../src/stores/mailboxActions');
const { replyMessageIndex } = await import('../../src/stores/conversationStore');
const { closeUnified, openUnified } = await import('../../src/stores/unifiedInbox');
const { db } = (await import('../../src/utils/db')) as unknown as {
  db: { messages: { clear: () => Promise<void> } };
};
const { openMessageTab, resetTabs } = await import('../../src/stores/tabStore');
const { configureMoveUndo } = await import('../../src/utils/undo-move');
const { state, actions } = mailboxStore as unknown as {
  state: Record<string, { set: (value: unknown) => void }>;
  actions: Record<string, (...args: unknown[]) => unknown>;
};

// (the store remembers messages that moved, so each test has its own)
let run = 0;
const idOf = (n: number) => `t${run}-${n}`;
const row = (n: number, more: Row = {}): Row => ({
  id: idOf(n),
  uid: n,
  folder: 'INBOX',
  account: ALEX,
  subject: `Subject ${n}`,
  from: `Ann ${n} <ann${n}@example.net>`,
  date: Date.UTC(2026, 0, 20, 12, 60 - n),
  dateMs: Date.UTC(2026, 0, 20, 12, 60 - n),
  flags: ['\\Seen'],
  is_unread: false,
  is_unread_index: 0,
  labels: [],
  ...more,
});
const FOLDERS = ['INBOX', 'Archive', 'Sent', 'Spam', 'Trash', 'Work'].map((path) => ({
  path,
  name: path,
  account: ALEX,
}));

let api: Record<string, (...args: unknown[]) => unknown>;
let toasts: Array<{ text: string; undo: boolean }>;
const show = (text: string, _type?: string, options?: { action?: unknown }) => {
  toasts.push({ text, undo: Boolean(options?.action) });
};

const open = (rows: Row[], { active = true, folder = 'INBOX' } = {}) => {
  h.inbox[ALEX] = rows;
  state.folders.set(FOLDERS);
  state.selectedFolder.set(folder);
  state.messages.set(rows);
  // (the folder in the address is opened: the one of the test before otherwise)
  history.replaceState(null, '', `#${folder}`);
  render(Mailbox, {
    mailboxView: { toasts: { show }, layoutMode: readable('classic') },
    mailboxStore,
    active,
    registerApi: (value: typeof api) => {
      if (value) api = value;
    },
  } as never);
};
const listed = (text: string) =>
  waitFor(() => {
    const found = screen.getAllByTestId('message-row').find((el) => el.textContent?.includes(text));
    if (!found) throw new Error(`no row ${text}`);
    return found;
  });
const check = async (...subjects: string[]) => {
  const ids = [];
  for (const subject of subjects) ids.push((await listed(subject)).getAttribute('data-row-key'));
  actions.setSelectedIds(ids);
};
const confirm = async () =>
  fireEvent.click(await screen.findByTestId('confirm-dialog-confirm', {}, { timeout: 3000 }));
const dragTo = async (subject: string, path: string) => {
  const dataTransfer = { setData() {}, setDragImage() {}, effectAllowed: '', dropEffect: '' };
  await fireEvent.dragStart(await listed(subject), { dataTransfer });
  const folder = screen
    .getAllByTestId('folder-item')
    .find((el) => el.getAttribute('data-folder-path') === path)!;
  await fireEvent.drop(folder, { dataTransfer });
};

beforeEach(async () => {
  run += 1;
  await db.messages.clear();
  // (the list is drawn a moment after it is set: without this, a test could act
  // on the rows of the one before)
  await waitFor(() => {
    // A move the test before started can still write its row, so what comes in
    // meanwhile is cleared again.
    if ((get(state.messages as never) as Row[]).length) state.messages.set([]);
    expect(get(state.messages as never)).toEqual([]);
  });
  h.inbox = {};
  h.lists = [];
  h.moves = [];
  h.details = [];
  h.printed = [];
  h.outbox = [];
  toasts = [];
  __resetPendingDeletesForTests();
  accounts.set([] as never);
  currentAccount.set(ALEX);
  state.selectedMessage.set(null);
  selectedConversation.set(null);
  actions.setToasts({ show });
  actions.setSelectedIds([]);
  configureMoveUndo({
    show: (text, action) => void show(text, 'success', { action }),
    dismiss() {},
    restore: async () => true,
    folderName: (path) => path,
  });
});
afterEach(() => {
  closeUnified();
  cleanup();
  h.desktop = false;
  resetTabs();
});

const openAllInboxes = async (alex: Row[], sales: Row[]) => {
  accounts.set([{ email: ALEX }, { email: SALES }] as never);
  h.inbox[SALES] = sales;
  open(alex);
  openUnified();
  await waitFor(() => expect(get(selectedConversation)).toBeNull());
};
const bulkBar = () => screen.getByTestId('bulk-actions');
const press = (name: string, more?: unknown) => void api[name](more);

describe('keys with messages checked', () => {
  it('Delete deletes the checked messages and leaves the open one', async () => {
    open([row(1), row(2), row(3)]);
    await fireEvent.click(await listed('Subject 1'));
    await check('Subject 2', 'Subject 3');
    press('deleteSelected');
    await confirm();
    await waitFor(() => expect(h.moves).toHaveLength(2));
    expect(h.moves.sort()).toEqual([`${ALEX} ${idOf(2)} Trash`, `${ALEX} ${idOf(3)} Trash`]);
  });

  it('Shift+Delete asks, then erases the checked messages and leaves the open one', async () => {
    open([row(1), row(2), row(3)]);
    await fireEvent.click(await listed('Subject 1'));
    await check('Subject 2', 'Subject 3');
    press('deleteSelected', { permanent: true });
    await confirm();
    await waitFor(() => expect(h.moves).toHaveLength(2));
    expect(h.moves.sort()).toEqual([`${ALEX} ${idOf(2)} erased`, `${ALEX} ${idOf(3)} erased`]);
  });

  it('Delete asks in a message tab too', async () => {
    h.desktop = true;
    open([row(1), row(2), row(3)]);
    await check('Subject 2', 'Subject 3');
    openMessageTab(row(1) as never);
    await waitFor(() => expect(screen.queryAllByTestId('message-row')).toHaveLength(0));
    press('deleteSelected');
    await confirm();
    await waitFor(() => expect(h.moves).toHaveLength(2));
    expect(h.moves.sort()).toEqual([`${ALEX} ${idOf(2)} Trash`, `${ALEX} ${idOf(3)} Trash`]);
  });

  it('M changes the checked messages: read while any is unread, then unread', async () => {
    open([row(1), row(2, { flags: [], is_unread: true, is_unread_index: 1 }), row(3)]);
    await fireEvent.click(await listed('Subject 1'));
    await check('Subject 2', 'Subject 3');
    press('toggleReadSelected');
    const unread = () =>
      screen
        .getAllByTestId('message-row')
        .filter((el) => el.getAttribute('data-unread') === 'true')
        .map((el) => el.textContent?.match(/Subject \d/)?.[0]);
    await waitFor(() => expect(unread()).toEqual([]));
    await check('Subject 2', 'Subject 3');
    press('toggleReadSelected');
    await waitFor(() => expect(unread()).toEqual(['Subject 2', 'Subject 3']));
  });
});

describe('moving messages', () => {
  it('says nothing moved when mail in Sent is dropped on a folder', async () => {
    open([row(1, { folder: 'Sent', subject: 'My reply' })], { folder: 'Sent' });
    await dragTo('My reply', 'Work');
    const said = () => toasts.map((toast) => toast.text);
    await waitFor(() => expect(said()).toContain('Cannot move messages from Sent folder'));
    expect(said()).not.toContain('Moved to Work');
    expect(h.moves).toEqual([]);
  });

  it('unchecks conversations that were dragged to a folder', async () => {
    open([row(1), row(2), row(3)]);
    await check('Subject 1', 'Subject 2');
    await waitFor(() => expect(bulkBar()).not.toHaveClass('hidden'));
    await dragTo('Subject 1', 'Work');
    await waitFor(() => expect(h.moves).toHaveLength(2));
    await waitFor(() => expect(bulkBar()).toHaveClass('hidden'));
  });

  it.each([
    ['Archive', 'Archive', 'Archive'],
    ['Move to', 'Move to…', 'Work'],
  ])('%s in the right-click menu keeps the Undo button', async (_name, item, folder) => {
    open([row(1), row(2)]);
    const menu = await waitFor(async () => {
      await fireEvent.contextMenu(await listed('Subject 1'));
      const found = document.querySelector<HTMLElement>('[data-context-menu]');
      if (!found) throw new Error('no menu');
      return found;
    });
    await fireEvent.click(within(menu).getByText(item));
    if (folder === 'Work') await fireEvent.click(await within(menu).findByText('Work'));
    await waitFor(() => expect(h.moves).toEqual([`${ALEX} ${idOf(1)} ${folder}`]));
    await waitFor(() => expect(toasts.length).toBeGreaterThan(1));
    expect(toasts.at(-1)!.undo).toBe(true);
  });
});

describe('the reader', () => {
  it('offers Archive, Report spam and Block sender for a message already replied to', async () => {
    const received = row(2, { subject: 'Plan', header_message_id: '<plan@example.net>' });
    const reply = row(1, { folder: 'Sent', subject: 'Re: Plan', from: `Alex <${ALEX}>` });
    replyMessageIndex.set(new Map([['<plan@example.net>', [reply]]]) as never);
    open([received]);
    await fireEvent.click(await listed('Plan'));
    // The reader opens on the newest, which is the reply
    await waitFor(() => expect(h.details.at(-1)?.id).toBe(idOf(1)));
    await fireEvent.click((await screen.findAllByRole('button', { name: 'Message actions' }))[0]);
    await screen.findByTestId('action-menu-report-spam');
    await fireEvent.click(screen.getByTestId('action-menu-block-sender'));
    expect(await screen.findByRole('dialog')).toHaveTextContent('ann2@example.net');
  });

  it('shows About and the keyboard shortcuts on another page', async () => {
    h.menu = {};
    open([row(1)], { active: false });
    await waitFor(() => expect(h.menu['menu:about']).toBeTruthy());
    h.menu['menu:about']();
    const about = await screen.findByRole('dialog');
    expect(about).toHaveTextContent('Forward Email');
    await fireEvent.keyDown(about, { key: 'Escape' });
    press('showShortcutsHelp');
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent(/shortcuts/i));
  });
});

describe('the Outbox', () => {
  const openOutbox = async (item: Row) => {
    h.outbox = [{ id: 'o1', status: 'pending', createdAt: Date.now(), ...item }];
    open([row(1)]);
    await fireEvent.click((await screen.findAllByRole('button', { name: 'Outbox' }))[0]);
    await fireEvent.click(await screen.findByText('Queued one'));
  };

  it('shows plain text as written, and keeps it open when Delete is cancelled', async () => {
    await openOutbox({
      emailData: { subject: 'Queued one', to: ['b@example.net'], text: 'a\n<b>c' },
    });
    const body = await waitFor(() => {
      const found = document.querySelector('.fe-reader .whitespace-pre-wrap');
      if (!found) throw new Error('no plain text');
      return found;
    });
    expect(body.textContent?.trim()).toBe('a\n<b>c');
    await fireEvent.click(document.querySelector('.fe-reader button[aria-label="Delete"]')!);
    await fireEvent.click(await screen.findByTestId('confirm-dialog-cancel'));
    expect(document.querySelector('.fe-reader .whitespace-pre-wrap')).toBeTruthy();
  });

  it('names the time of a scheduled message', async () => {
    await openOutbox({
      status: 'scheduled',
      sendAt: new Date(2031, 4, 5, 9, 30).getTime(),
      emailData: { subject: 'Queued one', to: ['b@example.net'], html: '<p>x</p>' },
    });
    await waitFor(() =>
      expect(document.querySelector('.fe-reader')).toHaveTextContent(/May 5.*9:30/),
    );
  });
});

describe('All inboxes', () => {
  const thread = (account: string, name: string) => [
    row(1, { account, subject: `Re: ${name}`, thread_id: name }),
    row(2, { account, subject: name, thread_id: name }),
  ];

  it('asks the account of the conversation for the rest of it', async () => {
    const many = Array.from({ length: 60 }, (_, i) => row(i + 10, { account: SALES }));
    await openAllInboxes([row(5)], [row(1, { account: SALES, subject: 'Re: Lease' }), ...many]);
    await fireEvent.click(await listed('Lease'));
    await waitFor(() => expect(h.lists.some((q) => q.subject)).toBe(true));
    expect(h.lists.filter((q) => q.subject).map((q) => q.account)).toEqual([SALES]);
  });

  it('keeps the bodies of two messages with one id apart', async () => {
    await openAllInboxes(thread(ALEX, 'Rent'), thread(SALES, 'Order'));
    const shown = () => screen.queryAllByTestId('email-html').map((el) => el.textContent);
    // The open message, while the other account's is still loading
    await fireEvent.click(await listed('Rent'));
    await waitFor(() => expect(h.details).toHaveLength(1));
    await fireEvent.click(await listed('Order'));
    await waitFor(() => expect(h.details.at(-1)).toMatchObject({ account: SALES, id: idOf(1) }));
    h.details[0].onBody('from alex');
    h.details.at(-1)!.onBody('from sales');
    await waitFor(() => expect(shown().join()).toContain('from sales'));
    expect(shown().join()).not.toContain('from alex');
    // An older message of the thread
    const expand = async (account: string, text: string) => {
      const asked = h.details.length;
      await fireEvent.click(document.querySelector(`[data-message-id="${idOf(2)}"] button`)!);
      await waitFor(() => expect(h.details.length).toBeGreaterThan(asked));
      expect(h.details.at(-1)).toMatchObject({ account, id: idOf(2) });
      h.details.at(-1)!.onBody(text);
      await waitFor(() => expect(shown().join()).toContain(text));
    };
    await expand(SALES, 'older, sales');
    await fireEvent.click(await listed('Rent'));
    await expand(ALEX, 'older, alex');
    expect(shown().join()).not.toContain('older, sales');
  });

  it('prints the account a message is in, and refreshes every account', async () => {
    await openAllInboxes([row(5)], [row(1, { account: SALES, subject: 'Lease' })]);
    await fireEvent.click(await listed('Lease'));
    await waitFor(() => expect(h.details).not.toHaveLength(0));
    h.details.at(-1)!.onBody('<p>Hello</p>');
    await waitFor(() => expect(screen.getAllByTestId('email-html')).not.toHaveLength(0));
    await api.printOpenMessage();
    expect(h.printed).toMatchObject([{ account: SALES }]);

    for (const refresh of [() => press('refresh'), h.menu['menu:check-mail']]) {
      h.lists = [];
      refresh();
      await waitFor(() => expect(h.lists.map((q) => q.account)).toContain(SALES));
    }
  });
});
