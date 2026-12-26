import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get, writable } from 'svelte/store';

// --- hoisted mocks --------------------------------------------------------

const hoisted = vi.hoisted(() => {
  const localStore = new Map<string, string>();
  return {
    isTauriMobile: false,
    syncPushNotifications: vi.fn(),
    initPushNotifications: vi.fn(),
    localStore,
    localGet: vi.fn((key: string) => localStore.get(key) ?? null),
    localSet: vi.fn((key: string, value: string) => {
      localStore.set(key, value);
    }),
    accountsGetAll: vi.fn(() => []),
    accountsSetActive: vi.fn(() => true),
    remoteRequest: vi.fn(),
    requestPgpSignatureCheck: vi.fn(),
    gpgEnabled: false,
    verifyWithSystemGpg: vi.fn(),
    queueMutation: vi.fn().mockResolvedValue({}),
    isOnline: vi.fn(() => true),
    warn: vi.fn(),
    invalidateFolderInMemCache: vi.fn(),
    addPendingFlagMutation: vi.fn(),
    updateFolderUnreadCounts: vi.fn(),
    messagesModify: vi.fn().mockResolvedValue(undefined),
    resetSyncWorkerReady: vi.fn(),
    clearMailServiceState: vi.fn(),
    decryptRawMessage: vi.fn(async () => ''),
    decryptedAttachments: vi.fn(async (): Promise<unknown[]> => []),
    getSetting: vi.fn((): unknown => undefined),
    queueEmail: vi.fn(async () => ({})),
    resetForAccount: vi.fn(),
    clearFolderMessageCache: vi.fn(),
    applySettings: vi.fn(),
    createInboxUpdater: vi.fn(() => ({
      start: vi.fn(),
      destroy: vi.fn(),
    })),
    loadFolders: vi.fn().mockResolvedValue(undefined),
    hydrateFoldersFromCache: vi.fn().mockResolvedValue(false),
    loadMessages: vi.fn().mockResolvedValue(undefined),
    startInitialSync: vi.fn(),
    queueBodiesForFolder: vi.fn(),
    foldersToArray: vi.fn().mockResolvedValue([]),
    settingsGet: vi.fn().mockResolvedValue(null),
    settingsLabelsGet: vi.fn().mockResolvedValue(null),
    messagesToArray: vi.fn().mockResolvedValue([]),
    messagesPickFields: vi.fn(),
    labelsToArray: vi.fn().mockResolvedValue([]),
    labelsBulkPut: vi.fn().mockResolvedValue(undefined),
    fetchLabelsWithSource: vi.fn().mockResolvedValue({
      labels: [{ keyword: 'work', name: 'Work', color: '#abc' }],
      authoritative: true,
    }),
    buildFolderList: vi.fn((f: unknown) => f),
    toastShow: vi.fn(),
  };
});

vi.mock('../../src/utils/storage', () => ({
  Local: {
    get: (k: string) => hoisted.localGet(k),
    set: (k: string, v: string) => hoisted.localSet(k, v),
    remove: vi.fn(),
  },
  Session: { get: vi.fn(), set: vi.fn(), remove: vi.fn() },
  Accounts: {
    getAll: () => hoisted.accountsGetAll(),
    setActive: (email: string) => hoisted.accountsSetActive(email),
    get: vi.fn(),
    set: vi.fn(),
    remove: vi.fn(),
  },
}));

vi.mock('../../src/utils/remote', () => ({
  Remote: { request: (...a: unknown[]) => hoisted.remoteRequest(...a) },
}));

vi.mock('../../src/utils/auth', () => ({
  getAuthHeader: vi.fn(() => ''),
  getAuthHeaderForAccount: vi.fn((account: string) =>
    account ? `Basic ${Buffer.from(`${account}:secret`).toString('base64')}` : '',
  ),
}));

vi.mock('../../src/utils/mutation-queue', () => ({
  queueMutation: (...a: unknown[]) => hoisted.queueMutation(...a),
  supersedeQueuedMutations: vi.fn().mockResolvedValue([]),
  initMutationQueue: vi.fn(),
  mutationQueueCount: writable(0),
  mutationQueueProcessing: writable(false),
  processMutationQueue: vi.fn(),
  getMutationQueueCount: vi.fn().mockResolvedValue(0),
  clearCompletedMutations: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/utils/network-status', () => ({
  isOnline: (...a: unknown[]) => hoisted.isOnline(...a),
}));

vi.mock('../../src/utils/logger.ts', () => ({
  warn: (...a: unknown[]) => hoisted.warn(...a),
  log: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../../src/utils/platform.js', () => ({
  isTauriMacOS: false,
  isTauri: false,
  isTauriDesktop: false,
  get isTauriMobile() {
    return hoisted.isTauriMobile;
  },
  swReadyWithTimeout: vi.fn().mockResolvedValue(null),
}));

vi.mock('../../src/utils/push-notifications.js', () => ({
  syncPushNotifications: (...a: unknown[]) => hoisted.syncPushNotifications(...a),
  initPushNotifications: (...a: unknown[]) => hoisted.initPushNotifications(...a),
  deregisterAccountPush: vi.fn().mockResolvedValue(true),
  cleanupPushNotifications: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/utils/download', () => ({
  downloadFile: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/utils/sync-controller', () => ({
  startInitialSync: (...a: unknown[]) => hoisted.startInitialSync(...a),
  queueBodiesForFolder: (...a: unknown[]) => hoisted.queueBodiesForFolder(...a),
}));

vi.mock('../../src/utils/sync-worker-client.js', () => ({
  resetSyncWorkerReady: (...a: unknown[]) => hoisted.resetSyncWorkerReady(...a),
  requestPgpSignatureCheck: (...a: unknown[]) => hoisted.requestPgpSignatureCheck(...a),
}));

vi.mock('../../src/utils/pgp-system-gpg', () => ({
  systemGpgEnabled: () => hoisted.gpgEnabled,
  verifyWithSystemGpg: (...a: unknown[]) => hoisted.verifyWithSystemGpg(...a),
}));

vi.mock('../../src/utils/websocket-updater', () => ({
  createInboxUpdater: (...a: unknown[]) => hoisted.createInboxUpdater(...a),
}));

vi.mock('../../src/utils/search-body-indexing.js', () => ({
  resolveSearchBodyIndexing: vi.fn(() => false),
}));

vi.mock('../../src/utils/threading', () => ({
  parseReferences: vi.fn(() => []),
  normalizeSubject: vi.fn((s: string) => s),
}));

vi.mock('../../src/utils/sync-helpers', () => ({
  getMessageApiId: vi.fn((m: { id?: string; apiId?: string }) => m?.apiId ?? m?.id ?? null),
}));

vi.mock('../../src/utils/i18n', async () => {
  // English, as the app shows it
  const { readable } = await import('svelte/store');
  const en = (await import('../../src/locales/en.json')).default as Record<string, unknown>;
  const t = (key: string, params: Record<string, unknown> = {}) =>
    String(
      key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], en) ?? key,
    ).replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m));
  return { i18n: { getFormattingLocale: () => 'en-US', t }, t: readable(t) };
});

vi.mock('../../src/utils/labels.js', () => ({
  LABEL_PALETTE: ['#fff'],
  canonicalizeLabelKeyword: (value: unknown) =>
    String(value ?? '')
      .trim()
      .toLowerCase(),
}));

vi.mock('../../src/utils/label-validation.ts', () => ({
  validateLabelName: vi.fn((name: string) => ({ ok: true, value: (name || '').trim() })),
}));

vi.mock('../../src/config', () => ({
  config: { apiBase: 'https://api.test' },
}));

// Dexie import shim — we just need Dexie.minKey/maxKey symbols.
vi.mock('dexie', () => {
  class Dexie {
    static minKey = -Infinity;
    static maxKey = Infinity;
  }
  return { default: Dexie };
});

// mailboxStore — comprehensive fake.
vi.mock('../../src/stores/mailboxStore', () => {
  const state = {
    folders: writable<unknown[]>([]),
    messages: writable<Array<Record<string, unknown>>>([]),
    loading: writable(false),
    error: writable<string | null>(null),
    selectedFolder: writable<string | null>(null),
    selectedMessage: writable<Record<string, unknown> | null>(null),
    messageBody: writable(''),
    attachments: writable<unknown[]>([]),
    page: writable(1),
    query: writable(''),
    searchResults: writable<unknown[]>([]),
    searchActive: writable(false),
    messageLoading: writable(false),
    hasNextPage: writable(false),
    unreadOnly: writable(false),
    hasAttachmentsOnly: writable(false),
    starredOnly: writable(false),
    selectedConversationIds: writable<string[]>([]),
    filterByLabel: writable<string[]>([]),
  };
  return {
    mailboxStore: {
      state,
      actions: {
        loadFolders: (...a: unknown[]) => hoisted.loadFolders(...a),
        hydrateFoldersFromCache: (...a: unknown[]) => hoisted.hydrateFoldersFromCache(...a),
        loadMessages: (...a: unknown[]) => hoisted.loadMessages(...a),
        addPendingFlagMutation: (...a: unknown[]) => hoisted.addPendingFlagMutation(...a),
        updateFolderUnreadCounts: (...a: unknown[]) => hoisted.updateFolderUnreadCounts(...a),
        invalidateFolderInMemCache: (...a: unknown[]) => hoisted.invalidateFolderInMemCache(...a),
        resetForAccount: (...a: unknown[]) => hoisted.resetForAccount(...a),
        clearFolderMessageCache: (...a: unknown[]) => hoisted.clearFolderMessageCache(...a),
        buildFolderList: (...a: unknown[]) => hoisted.buildFolderList(...a),
        archiveMessage: vi.fn().mockResolvedValue(undefined),
        deleteMessage: vi.fn().mockResolvedValue(undefined),
        move: vi.fn().mockResolvedValue(undefined),
      },
    },
  };
});

vi.mock('../../src/stores/searchStore', () => ({
  searchStore: {
    actions: {
      setIncludeBody: vi.fn().mockResolvedValue(undefined),
      rebuildFromCache: vi.fn().mockResolvedValue(undefined),
      resetSearchConnection: vi.fn(),
      terminateWorker: vi.fn(),
      ensureInitialized: vi.fn().mockResolvedValue(undefined),
      indexMessages: vi.fn().mockResolvedValue(undefined),
    },
  },
}));

vi.mock('../../src/stores/mailService', () => ({
  clearMailServiceState: (...a: unknown[]) => hoisted.clearMailServiceState(...a),
  decryptRawMessage: (...a: unknown[]) => hoisted.decryptRawMessage(...a),
  decryptedAttachments: (...a: unknown[]) => hoisted.decryptedAttachments(...a),
}));

const draftReplyWithAi = vi.hoisted(() => vi.fn(async () => ({ draftId: 'd1', existing: false })));
vi.mock('../../src/utils/ai/reply-draft', () => ({ draftReplyWithAi }));

vi.mock('../../src/utils/outbox-service.js', () => ({
  queueEmail: (...a: unknown[]) => hoisted.queueEmail(...a),
}));

vi.mock('../../src/stores/tabStore', () => ({
  resetTabs: vi.fn(),
}));

vi.mock('../../src/stores/settingsRegistry', () => ({
  normalizeLayoutMode: (m: string) => m ?? 'list',
}));

vi.mock('../../src/utils/search-body-indexing.js', () => ({
  resolveSearchBodyIndexing: () => false,
}));

vi.mock('../../src/stores/settingsStore', () => {
  const stubReadable = writable('default');
  return {
    syncSettings: vi.fn().mockResolvedValue(undefined),
    clearSettings: vi.fn(),
    applySettings: (...a: unknown[]) => hoisted.applySettings(...a),
    createLabel: vi.fn().mockResolvedValue({}),
    updateLabel: vi.fn().mockResolvedValue({}),
    deleteLabel: vi.fn().mockResolvedValue({}),
    // Returning a label keeps loadLabels' labelMap non-empty so it skips the
    // first-load message scan and proceeds to the folder-flag fetch path.
    fetchLabels: vi.fn().mockResolvedValue([{ keyword: 'work', name: 'Work', color: '#abc' }]),
    fetchLabelsWithSource: (...a: unknown[]) => hoisted.fetchLabelsWithSource(...a),
    settingsActions: { setBodyIndexing: vi.fn() },
    bodyIndexing: writable(false),
    loadProfileName: vi.fn(),
    loadProfileImage: vi.fn(),
    settingsLabels: writable<unknown[]>([]),
    fetchAccountData: vi.fn().mockResolvedValue({}),
    effectiveLayoutMode: stubReadable,
    setSettingValue: vi.fn().mockResolvedValue(undefined),
    // (the spam report address: unset, so the default)
    getEffectiveSettingValue: (...a: unknown[]) => hoisted.getSetting(...a),
  };
});

// db mock — provides a chainable query builder.
vi.mock('../../src/utils/db', () => {
  const chain = {
    where: vi.fn().mockReturnThis(),
    equals: vi.fn().mockReturnThis(),
    between: vi.fn().mockReturnThis(),
    reverse: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    modify: (...a: unknown[]) => hoisted.messagesModify(...a),
    toArray: () => hoisted.messagesToArray(),
    get: vi.fn(),
    put: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
  };
  return {
    db: {
      messages: {
        where: () => ({
          equals: () => {
            // offset/limit/pickFields: the label scan reads the labels field
            // a page at a time (see loadLabels)
            const page = { offset: 0, limit: Infinity };
            const query = {
              modify: (...a: unknown[]) => hoisted.messagesModify(...a),
              toArray: () => hoisted.messagesToArray(),
              offset: (n: number) => ((page.offset = n), query),
              limit: (n: number) => ((page.limit = n), query),
              pickFields: async (fields: string[]) => {
                hoisted.messagesPickFields(fields);
                const rows = ((await hoisted.messagesToArray()) || []) as Array<
                  Record<string, unknown>
                >;
                return rows.slice(page.offset, page.offset + page.limit).map((row) => {
                  const picked: Record<string, unknown> = {};
                  for (const f of fields) if (row[f] !== undefined) picked[f] = row[f];
                  return picked;
                });
              },
            };
            return query;
          },
          between: () => ({
            reverse: () => ({
              limit: () => ({
                toArray: () => hoisted.messagesToArray(),
              }),
            }),
          }),
        }),
      },
      messageBodies: {
        get: vi.fn().mockResolvedValue(null),
        delete: vi.fn().mockResolvedValue(undefined),
      },
      folders: {
        where: () => ({
          equals: () => ({ toArray: () => hoisted.foldersToArray() }),
        }),
      },
      settings: { get: () => hoisted.settingsGet() },
      settingsLabels: { get: () => hoisted.settingsLabelsGet() },
      labels: {
        where: () => ({
          equals: () => ({
            toArray: () => hoisted.labelsToArray(),
            delete: vi.fn().mockResolvedValue(undefined),
          }),
        }),
        bulkPut: (...a: unknown[]) => hoisted.labelsBulkPut(...a),
      },
      drafts: chain,
    },
  };
});

// --- import the module under test -----------------------------------------

import {
  draftReplyWithAssistant,
  computeReplyTargets,
  buildReplyPrefill,
  pickOwnAddress,
  toggleRead,
  toggleStar,
  switchAccount,
  load,
  addReplyPrefix,
  addForwardPrefix,
  buildForwardQuotedBody,
  buildReplyQuotedBody,
  getForwardAttachments,
  forwardMessage,
  openServerDraft,
  replyTo,
  setComposeModal,
  setToasts,
  stripQuoteCollapseMarkup,
  getMessageBodyForReply,
  loadLabels,
  mergeNewLabels,
  adoptDiscoveredLabel,
  removeDiscoveredLabel,
  FOLDER_FLAG_FETCH_CONCURRENCY,
  availableLabels,
  currentAccount,
  accountMenuOpen,
  downloadOriginal,
  viewOriginal,
  reportSpamMessage,
  shouldDeleteReportedSpam,
  checkOpenSignature,
  verifySignedMessage,
} from '../../src/stores/mailboxActions.ts';
import { downloadFile } from '../../src/utils/download';
import { mailboxStore } from '../../src/stores/mailboxStore';
import { db } from '../../src/utils/db';

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.localStore.clear();
  hoisted.localStore.set('email', 'user@example.com');
  hoisted.isOnline.mockReturnValue(true);
  hoisted.accountsGetAll.mockReturnValue([]);
  hoisted.accountsSetActive.mockReturnValue(true);
  mailboxStore.state.messages.set([]);
  mailboxStore.state.folders.set([]);
  mailboxStore.state.selectedMessage.set(null);
  currentAccount.set('user@example.com');
});

describe('another address the account sends from', () => {
  // user@example.com is on a custom server and also answers to sales@.
  beforeEach(() => {
    hoisted.localStore.set(
      'identities_user@example.com',
      JSON.stringify([{ email: 'sales@example.com', name: 'Example Sales' }]),
    );
  });

  it('is what a reply goes out from, when the mail was sent to it', () => {
    const msg = { from: ['client@else.test'], to: ['Sales <SALES@example.com>'] };
    expect(pickOwnAddress(msg)).toBe('sales@example.com');
  });

  it('is not written to on a reply to all', () => {
    const msg = {
      from: ['client@else.test'],
      to: ['sales@example.com', 'partner@else.test'],
      cc: ['user@example.com'],
    };
    expect(computeReplyTargets(msg, { replyAll: true })).toMatchObject({
      to: ['client@else.test', 'partner@else.test'],
      cc: [],
    });
  });

  it('is not taken for an own address once it is removed', () => {
    hoisted.localStore.delete('identities_user@example.com');
    const msg = { from: ['client@else.test'], to: ['sales@example.com'] };
    expect(pickOwnAddress(msg)).toBe('user@example.com');
  });
});

describe('pickOwnAddress (reply and forward From)', () => {
  const catchall = (domain: string, addresses: string[] = []) =>
    hoisted.localStore.set(
      'catchall_credentials',
      JSON.stringify([{ domain, password: 'catchall-secret', addresses }]),
    );

  it('replies from the alias on a catch-all domain the message was sent to', () => {
    catchall('domain.test');
    const msg = { from: ['client@else.test'], to: ['contact@domain.test'] };
    expect(pickOwnAddress(msg)).toBe('contact@domain.test');
  });

  it('prefers an account signed in here over a catch-all alias', () => {
    catchall('example.com');
    const msg = { from: ['client@else.test'], to: ['sales@example.com', 'user@example.com'] };
    expect(pickOwnAddress(msg)).toBe('user@example.com');
  });

  it('uses X-Original-To or Delivered-To for mail that came by Bcc', () => {
    catchall('domain.test');
    const msg = {
      from: ['list@else.test'],
      to: ['list@else.test'],
      headers: { 'x-original-to': 'hidden@domain.test' },
    };
    expect(pickOwnAddress(msg)).toBe('hidden@domain.test');
  });

  it('falls back to the account being viewed, and never picks the sender', () => {
    const msg = { from: ['contact@domain.test'], to: ['someone@else.test'] };
    expect(pickOwnAddress(msg)).toBe('user@example.com');
  });

  it('ignores an address on a domain with no saved catch-all password', () => {
    catchall('other.test');
    const msg = { from: ['client@else.test'], to: ['contact@domain.test'] };
    expect(pickOwnAddress(msg)).toBe('user@example.com');
  });

  it('a reply from Sent keeps the From it was sent with, not a recipient on the domain', () => {
    catchall('example.com');
    const msg = { from: ['user@example.com'], to: ['bob@example.com'] };
    expect(pickOwnAddress(msg)).toBe('user@example.com');
    catchall('domain.test', ['contact@domain.test']);
    const fromAlias = { from: ['contact@domain.test'], to: ['bob@domain.test'] };
    expect(pickOwnAddress(fromAlias)).toBe('contact@domain.test');
  });

  it('with several catch-all recipients, picks one sent from before, else does not guess', () => {
    catchall('domain.test', ['contact@domain.test']);
    const msg = {
      from: ['client@else.test'],
      to: ['colleague@domain.test', 'contact@domain.test'],
    };
    expect(pickOwnAddress(msg)).toBe('contact@domain.test');
    catchall('domain.test');
    expect(pickOwnAddress(msg)).toBe('user@example.com');
  });

  it('reply-all leaves out the alias being replied from, and keeps colleagues', () => {
    catchall('domain.test', ['contact@domain.test']);
    const msg = {
      from: ['client@else.test'],
      to: ['colleague@domain.test', 'contact@domain.test'],
    };
    const fromAddress = pickOwnAddress(msg);
    const out = computeReplyTargets(msg, { replyAll: true, fromAddress });
    expect(fromAddress).toBe('contact@domain.test');
    expect(out.to).toEqual(['client@else.test', 'colleague@domain.test']);
  });

  it('replyTo opens compose from the alias, and forward does too', async () => {
    catchall('domain.test');
    const reply = vi.fn();
    const forward = vi.fn();
    setComposeModal({ reply, forward, updateReplyBody: vi.fn() } as never);
    const msg = { id: 'm1', from: ['client@else.test'], to: ['contact@domain.test'] };
    await replyTo(msg);
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ from: 'contact@domain.test' }));
    await forwardMessage(msg);
    expect(forward).toHaveBeenCalledWith(expect.objectContaining({ from: 'contact@domain.test' }));
  });
});

describe('computeReplyTargets', () => {
  it('replies to a sender whose stored name holds a comma', () => {
    const msg = { from: 'Doe, John <john@corp.test>', folder: 'INBOX' };
    expect(computeReplyTargets(msg).to).toEqual(['Doe, John <john@corp.test>']);
  });

  it('picks the sender for simple reply', () => {
    const msg = { from: ['alice@example.com'], to: ['user@example.com'] };
    const out = computeReplyTargets(msg);
    expect(out.to).toEqual(['alice@example.com']);
    expect(out.cc).toEqual([]);
  });

  it('replies to TO recipients when message was sent by the user', () => {
    const msg = {
      from: ['user@example.com'],
      to: ['bob@example.com', 'carol@example.com'],
    };
    const out = computeReplyTargets(msg);
    expect(out.to).toEqual(['bob@example.com']);
  });

  it('reply-all includes non-self CC and TO', () => {
    const msg = {
      from: ['alice@example.com'],
      to: ['user@example.com', 'dave@example.com'],
      cc: ['eve@example.com', 'user@example.com'],
    };
    const out = computeReplyTargets(msg, { replyAll: true });
    expect(out.to).toEqual(['alice@example.com', 'dave@example.com']);
    expect(out.cc).toEqual(['eve@example.com']);
  });

  it('honors reply-to over from when present', () => {
    const msg = {
      from: ['noreply@example.com'],
      replyTo: ['contact@example.com'],
      to: ['user@example.com'],
    };
    const out = computeReplyTargets(msg);
    expect(out.to).toEqual(['contact@example.com']);
  });

  it('honors reply-to even when from/to both match self, for a message not known to be in Sent', () => {
    // Reported bug: a system notification with From == To == an address the
    // user also manages as one of their own accounts (e.g. support@ on their
    // own domain) landed in the Inbox with a Reply-To pointing elsewhere.
    // Address-only "own message" detection treated it as a sent copy and
    // redirected reply to self instead of honoring Reply-To.
    hoisted.localStore.set('email', 'support@example.com');
    currentAccount.set('support@example.com');
    const msg = {
      from: ['support@example.com'],
      to: ['support@example.com'],
      replyTo: ['mwrightx@gmail.com'],
      folder: 'INBOX',
    };
    const out = computeReplyTargets(msg);
    expect(out.to).toEqual(['mwrightx@gmail.com']);
  });

  describe('mail from a support form, in the inbox of support@', () => {
    beforeEach(() => {
      hoisted.localStore.set('email', 'support@example.com');
      currentAccount.set('support@example.com');
    });

    it('answers the customer it was sent to, not support@ that sent it', () => {
      const msg = {
        from: 'Example Support <support@example.com>',
        to: 'ana@customer.test',
        cc: 'support@example.com',
        reply_to: null,
        folder: 'INBOX',
      };
      expect(computeReplyTargets(msg).to).toEqual(['ana@customer.test']);
      expect(computeReplyTargets(msg, { replyAll: true })).toMatchObject({
        to: ['ana@customer.test'],
        cc: [],
      });
    });

    it('answers the customer in From when Reply-To is support@ itself', () => {
      const msg = {
        from: 'Ana <ana@customer.test>',
        to: 'support@example.com',
        reply_to: 'support@example.com',
        folder: 'INBOX',
      };
      expect(computeReplyTargets(msg).to.join()).toContain('ana@customer.test');
    });

    it('still answers a note to self', () => {
      const msg = { from: 'support@example.com', to: 'support@example.com', folder: 'INBOX' };
      expect(computeReplyTargets(msg).to).toEqual(['support@example.com']);
    });
  });

  it('still redirects reply to TO recipients for a message genuinely in the Sent folder', () => {
    const msg = {
      from: ['user@example.com'],
      to: ['bob@example.com'],
      folder: 'Sent',
    };
    const out = computeReplyTargets(msg);
    expect(out.to).toEqual(['bob@example.com']);
  });
});

describe('toggleRead', () => {
  it('performs optimistic update and hits the server when online', async () => {
    const msg = {
      id: '1',
      apiId: 'srv-1',
      is_unread: true,
      flags: [],
      folder: 'INBOX',
    };
    mailboxStore.state.messages.set([msg]);
    hoisted.remoteRequest.mockResolvedValueOnce({});

    await toggleRead(msg);

    // Optimistic flip: unread → read
    const updated = get(mailboxStore.state.messages);
    expect(updated[0].is_unread).toBe(false);
    expect(updated[0].flags as string[]).toContain('\\Seen');

    // Hits the API with the right path
    expect(hoisted.remoteRequest).toHaveBeenCalledTimes(1);
    const [, , opts] = hoisted.remoteRequest.mock.calls[0];
    expect(opts.method).toBe('PUT');
    expect(opts.pathOverride).toContain('srv-1');

    // Did not need to queue
    expect(hoisted.queueMutation).not.toHaveBeenCalled();
  });

  // the flags here can be out of date: only \Seen is changed on the server,
  // so a flag another client set in the meantime is not undone, and no
  // folder is sent, which would move back a message moved elsewhere
  it('sends what changed with the whole list, and no folder', async () => {
    const msg = { id: '1', apiId: 'srv-1', is_unread: false, flags: ['\\Seen'], folder: 'INBOX' };
    mailboxStore.state.messages.set([msg]);
    hoisted.remoteRequest.mockResolvedValueOnce({});

    await toggleRead(msg);

    expect(hoisted.remoteRequest.mock.calls[0][1]).toEqual({
      flags: [],
      flags_remove: ['\\Seen'],
    });
  });

  it('queues the mutation when offline', async () => {
    hoisted.isOnline.mockReturnValue(false);
    const msg = {
      id: '2',
      apiId: 'srv-2',
      is_unread: false,
      flags: ['\\Seen'],
      folder: 'INBOX',
    };
    mailboxStore.state.messages.set([msg]);

    await toggleRead(msg);

    expect(hoisted.remoteRequest).not.toHaveBeenCalled();
    expect(hoisted.queueMutation).toHaveBeenCalledTimes(1);
    const [type, payload] = hoisted.queueMutation.mock.calls[0];
    expect(type).toBe('toggleRead');
    expect(payload.messageId).toBe('srv-2');
  });

  it('falls back to the queue when the server call fails', async () => {
    const msg = { id: '3', apiId: 'srv-3', is_unread: true, flags: [], folder: 'INBOX' };
    mailboxStore.state.messages.set([msg]);
    hoisted.remoteRequest.mockRejectedValueOnce(new Error('5xx'));

    await toggleRead(msg);

    expect(hoisted.queueMutation).toHaveBeenCalledTimes(1);
    expect(hoisted.queueMutation.mock.calls[0][0]).toBe('toggleRead');
  });

  it('reverts the optimistic update if the message has no api id', async () => {
    const msg = { id: 'bad', is_unread: true, flags: [], folder: 'INBOX' };
    mailboxStore.state.messages.set([msg]);

    // sync-helpers mock returns null when apiId/id missing — force that.
    const { getMessageApiId } = await import('../../src/utils/sync-helpers');
    (getMessageApiId as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce(null);

    await toggleRead(msg);

    expect(hoisted.remoteRequest).not.toHaveBeenCalled();
    expect(hoisted.queueMutation).not.toHaveBeenCalled();
    // message should be restored to its original state
    expect(get(mailboxStore.state.messages)[0].is_unread).toBe(true);
  });

  it('is a no-op when msg.id is missing', async () => {
    await toggleRead({} as never);
    expect(hoisted.remoteRequest).not.toHaveBeenCalled();
    expect(hoisted.queueMutation).not.toHaveBeenCalled();
  });
});

describe('toggleStar', () => {
  it('toggles the \\Flagged flag optimistically', async () => {
    const msg = {
      id: '1',
      apiId: 'srv-1',
      is_starred: false,
      flags: [],
      folder: 'INBOX',
    };
    mailboxStore.state.messages.set([msg]);
    hoisted.remoteRequest.mockResolvedValueOnce({});

    await toggleStar(msg);

    const updated = get(mailboxStore.state.messages)[0];
    expect(updated.is_starred).toBe(true);
    expect(updated.flags as string[]).toContain('\\Flagged');

    // only \Flagged is changed on the server
    expect(hoisted.remoteRequest.mock.calls[0][1]).toEqual({
      flags: ['\\Flagged'],
      flags_add: ['\\Flagged'],
    });
  });

  it('propagates the change to selectedMessage when it matches', async () => {
    const msg = {
      id: '1',
      apiId: 'srv-1',
      is_starred: false,
      flags: [],
      folder: 'INBOX',
    };
    mailboxStore.state.messages.set([msg]);
    mailboxStore.state.selectedMessage.set(msg);
    hoisted.remoteRequest.mockResolvedValueOnce({});

    await toggleStar(msg);

    const sel = get(mailboxStore.state.selectedMessage);
    expect(sel?.is_starred).toBe(true);
  });
});

describe('switchAccount leading-edge debounce', () => {
  // Each test waits past the 300ms cooldown window so module-level debounce
  // state doesn't leak between tests.
  const flushCooldown = () => new Promise((resolve) => setTimeout(resolve, 310));

  it('is a no-op when switching to the already-active account', async () => {
    await switchAccount({ email: 'user@example.com' });
    expect(hoisted.accountsSetActive).not.toHaveBeenCalled();
    await flushCooldown();
  });

  it('executes immediately on the leading edge', async () => {
    hoisted.localStore.set('email', 'user@example.com');
    currentAccount.set('user@example.com');
    hoisted.accountsSetActive.mockReturnValueOnce(true);

    switchAccount({ email: 'other-1@example.com' });
    // setActive is called synchronously (leading edge, before the first await).
    expect(hoisted.accountsSetActive).toHaveBeenCalledWith('other-1@example.com');
    await flushCooldown();
  });

  it('closes the account menu as part of the switch', async () => {
    currentAccount.set('user@example.com');
    accountMenuOpen.set(true);
    hoisted.accountsSetActive.mockReturnValue(true);

    switchAccount({ email: 'other-2@example.com' });
    await vi.waitFor(() => expect(get(accountMenuOpen)).toBe(false));
    await flushCooldown();
  });
});

describe('switchAccount on a slow connection', () => {
  const flushCooldown = () => new Promise((resolve) => setTimeout(resolve, 310));

  beforeEach(() => {
    // Accounts.setActive swaps the tab-scoped email that load() reads.
    hoisted.accountsSetActive.mockImplementation((email: string) => {
      hoisted.localStore.set('email', email);
      return true;
    });
    // The network folder fetch never answers within the test.
    hoisted.loadFolders.mockImplementation(() => new Promise(() => {}));
    hoisted.foldersToArray.mockResolvedValue([{ path: 'INBOX' }]);
  });

  it('keeps the list loading when the account has cached folders but no cached messages', async () => {
    hoisted.messagesToArray.mockResolvedValue([]);

    switchAccount({ email: 'slow-1@example.com' });

    await vi.waitFor(() => expect(get(mailboxStore.state.selectedFolder)).toBe('INBOX'));
    expect(get(mailboxStore.state.loading)).toBe(true);
    await flushCooldown();
  });

  it('shows cached messages without a loading state', async () => {
    hoisted.messagesToArray.mockResolvedValue([{ id: 'm1', folder: 'INBOX' }]);

    switchAccount({ email: 'slow-2@example.com' });

    await vi.waitFor(() => expect(get(mailboxStore.state.messages)).toHaveLength(1));
    expect(get(mailboxStore.state.loading)).toBe(false);
    await flushCooldown();
  });

  it('starts loading messages without waiting for the network folder list', async () => {
    hoisted.messagesToArray.mockResolvedValue([]);

    switchAccount({ email: 'slow-3@example.com' });

    await vi.waitFor(() => expect(hoisted.loadFolders).toHaveBeenCalled());
    await vi.waitFor(() => expect(hoisted.loadMessages).toHaveBeenCalledTimes(1));
    await flushCooldown();
  });
});

describe('switchAccount when the local cache stops answering', () => {
  beforeEach(() => {
    hoisted.accountsSetActive.mockImplementation((email: string) => {
      hoisted.localStore.set('email', email);
      return true;
    });
    hoisted.loadFolders.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    hoisted.foldersToArray.mockReset();
    hoisted.foldersToArray.mockResolvedValue([]);
  });

  it('still switches and loads the new account', async () => {
    // After iOS suspends or kills the web process, IndexedDB can stop
    // answering. The switch waited on it before doing anything, so the old
    // account stayed on screen and nothing loaded.
    vi.useFakeTimers();
    hoisted.loadFolders.mockClear();
    hoisted.foldersToArray.mockImplementation(() => new Promise(() => {}));

    const switched = switchAccount({ email: 'stalled-1@example.com' });
    await vi.advanceTimersByTimeAsync(4500);

    expect(get(mailboxStore.state.messages)).toEqual([]);
    await vi.waitFor(() => expect(hoisted.loadFolders).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(400);
    await switched;
  });
});

describe('switchAccount search startup', () => {
  beforeEach(() => {
    hoisted.accountsSetActive.mockImplementation((email: string) => {
      hoisted.localStore.set('email', email);
      return true;
    });
    hoisted.loadFolders.mockResolvedValue(undefined);
  });

  it('starts the new account search only after the mailbox has loaded', async () => {
    const { searchStore } = await import('../../src/stores/searchStore');
    const ensure = searchStore.actions.ensureInitialized as ReturnType<typeof vi.fn>;
    ensure.mockClear();
    let finishFolders!: () => void;
    hoisted.loadFolders.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishFolders = resolve;
        }),
    );

    const switched = switchAccount({ email: 'search-1@example.com' });
    await vi.waitFor(() => expect(finishFolders).toBeTypeOf('function'));
    // the switch is still loading: no second search index in memory yet
    expect(ensure).not.toHaveBeenCalled();

    finishFolders();
    await switched;
    await vi.waitFor(() => expect(ensure).toHaveBeenCalledWith('search-1@example.com'));
    await new Promise((resolve) => setTimeout(resolve, 310));
  });
});

describe('switchAccount and push registration', () => {
  beforeEach(() => {
    hoisted.accountsSetActive.mockImplementation((email: string) => {
      hoisted.localStore.set('email', email);
      return true;
    });
    hoisted.loadFolders.mockResolvedValue(undefined);
  });

  afterEach(() => {
    hoisted.isTauriMobile = false;
  });

  it('syncs push for the new account without waiting on it', async () => {
    // Registration can wait on the permission prompt and the APNs/FCM token
    // for many seconds; a tapped notification waits for the switch to open
    // its message, so the switch must not wait on registration.
    hoisted.isTauriMobile = true;
    hoisted.syncPushNotifications.mockReset();
    hoisted.syncPushNotifications.mockImplementation(() => new Promise(() => {}));
    hoisted.initPushNotifications.mockReset();

    await switchAccount({ email: 'push-1@example.com' });

    await vi.waitFor(() => expect(hoisted.syncPushNotifications).toHaveBeenCalledTimes(1));
    // The authenticated guard, never a bare init.
    expect(hoisted.initPushNotifications).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 310));
  });
});

describe('load() on a cold launch over a slow connection', () => {
  beforeEach(() => {
    mailboxStore.state.selectedFolder.set('');
    // The network folder fetch never answers within the test.
    hoisted.loadFolders.mockImplementation(() => new Promise(() => {}));
    // The cache read fills the store the way the real action does.
    hoisted.hydrateFoldersFromCache.mockImplementation(async () => {
      mailboxStore.state.folders.set([{ path: 'INBOX' }]);
      mailboxStore.state.selectedFolder.set('INBOX');
      return true;
    });
  });

  // The folder fetch never settles, so each test uses its own account: load()
  // hands a second caller for the same account the load already in flight.
  it('loads cached messages without waiting for the network folder list', async () => {
    hoisted.localStore.set('email', 'cold-1@example.com');
    void load();

    await vi.waitFor(() => expect(hoisted.loadMessages).toHaveBeenCalledTimes(1));
    expect(hoisted.hydrateFoldersFromCache).toHaveBeenCalledWith('cold-1@example.com');
  });

  it('skips the cache read when folders are already on screen', async () => {
    hoisted.localStore.set('email', 'cold-2@example.com');
    mailboxStore.state.folders.set([{ path: 'INBOX' }]);
    mailboxStore.state.selectedFolder.set('INBOX');

    void load();

    await vi.waitFor(() => expect(hoisted.loadMessages).toHaveBeenCalledTimes(1));
    expect(hoisted.hydrateFoldersFromCache).not.toHaveBeenCalled();
  });
});

describe('load() starting background sync', () => {
  it('syncs the folder on screen first', async () => {
    hoisted.localStore.set('email', 'sync-1@example.com');
    hoisted.loadFolders.mockResolvedValue(undefined);
    const folders = [{ path: 'INBOX' }, { path: 'Work' }];
    mailboxStore.state.folders.set(folders);
    mailboxStore.state.selectedFolder.set('Work');

    void load();

    await vi.waitFor(() => expect(hoisted.startInitialSync).toHaveBeenCalled());
    expect(hoisted.startInitialSync).toHaveBeenCalledWith(
      'sync-1@example.com',
      folders,
      expect.objectContaining({ folder: 'Work' }),
    );
  });
});

describe('reply / forward helpers', () => {
  it('addReplyPrefix adds and dedupes Re:', () => {
    expect(addReplyPrefix('Hi')).toBe('Re: Hi');
    expect(addReplyPrefix('Re: Hi')).toBe('Re: Hi');
    expect(addReplyPrefix('RE: Hi')).toBe('RE: Hi');
    expect(addReplyPrefix('')).toBe('Re: ');
  });

  it('addForwardPrefix adds and dedupes Fwd:', () => {
    expect(addForwardPrefix('Hi')).toBe('Fwd: Hi');
    expect(addForwardPrefix('Fwd: Hi')).toBe('Fwd: Hi');
  });

  it('stripQuoteCollapseMarkup removes fe-quote wrappers', () => {
    const html =
      '<div class="fe-quote-wrapper"><button class="fe-quote-toggle">x</button>' +
      '<div class="fe-quote-content"><p>Hello</p></div></div>';
    const out = stripQuoteCollapseMarkup(html);
    expect(out).not.toContain('fe-quote');
    expect(out).toContain('<p>Hello</p>');
  });

  it('stripQuoteCollapseMarkup is a no-op when no markup present', () => {
    const html = '<p>Plain body</p>';
    expect(stripQuoteCollapseMarkup(html)).toBe(html);
  });

  it('getMessageBodyForReply preserves real HTML that contains entities', async () => {
    // A normal email body whose visible text contains ">" serializes "&gt;",
    // and inline images use data: URIs. This must NOT be flattened to plain text.
    const msg = { id: 'm-html', from: ['alice@example.com'] };
    const storeBody =
      '<div dir="ltr">Is 5 &gt; 3?<br>Yes.<br>' + '<img src="data:image/png;base64,AAAA"></div>';
    mailboxStore.state.selectedMessage.set(msg);
    mailboxStore.state.messageBody.set(storeBody);

    const out = await getMessageBodyForReply(msg);
    expect(out).toContain('<img');
    expect(out).toContain('<br');
    expect(out).toContain('<div');
    // Regression guard: must not collapse into a tagless wall of text.
    expect(out).not.toBe('Is 5 > 3?Yes.');
  });

  it('getMessageBodyForReply decodes genuinely double-encoded HTML', async () => {
    const msg = { id: 'm-escaped', from: ['alice@example.com'] };
    const storeBody = '&lt;div&gt;Hello&lt;br&gt;World&lt;/div&gt;';
    mailboxStore.state.selectedMessage.set(msg);
    mailboxStore.state.messageBody.set(storeBody);

    const out = await getMessageBodyForReply(msg);
    expect(out).toContain('<div>');
    expect(out).toContain('<br>');
    expect(out).toContain('Hello');
  });
});

describe('loadLabels folder-flag fetch (#2 fan-out)', () => {
  const makeFolders = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `f${i}`, path: `Folder${i}` }));

  // Instrument Remote.request to record the maximum number of folder-detail
  // requests in flight at once. Serial code never exceeds 1; bounded-parallel
  // code reaches the concurrency cap.
  const instrumentConcurrency = () => {
    let inFlight = 0;
    const tracker = { max: 0 };
    hoisted.remoteRequest.mockImplementation(async () => {
      inFlight++;
      if (inFlight > tracker.max) tracker.max = inFlight;
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return { flags: [] };
    });
    return tracker;
  };

  it('fetches every folder but does not serialize the requests', async () => {
    const folders = makeFolders(12);
    mailboxStore.state.folders.set(folders);
    const tracker = instrumentConcurrency();

    await loadLabels({ includeFolderFlags: true });

    // Every folder is still fetched...
    expect(hoisted.remoteRequest).toHaveBeenCalledTimes(folders.length);
    // ...but they overlap rather than running one-at-a-time.
    expect(tracker.max).toBeGreaterThan(1);
  });

  it('bounds concurrency to FOLDER_FLAG_FETCH_CONCURRENCY', async () => {
    mailboxStore.state.folders.set(makeFolders(FOLDER_FLAG_FETCH_CONCURRENCY * 3));
    const tracker = instrumentConcurrency();

    await loadLabels({ includeFolderFlags: true });

    expect(tracker.max).toBeGreaterThan(1);
    expect(tracker.max).toBeLessThanOrEqual(FOLDER_FLAG_FETCH_CONCURRENCY);
  });

  it('still hits the correct per-folder endpoint and merges discovered flags', async () => {
    mailboxStore.state.folders.set([{ id: 'inbox-id', path: 'INBOX' }]);
    hoisted.remoteRequest.mockResolvedValue({ flags: ['ProjectX'] });

    await loadLabels({ includeFolderFlags: true });

    const [, , opts] = hoisted.remoteRequest.mock.calls[0];
    expect(opts.method).toBe('GET');
    expect(opts.pathOverride).toBe('/v1/folders/inbox-id');
    const labels = get(availableLabels);
    // Ids are the lowercase keyword the server stores; the name keeps the
    // casing the folder reported.
    expect(labels.find((l) => l.id === 'projectx')?.name).toBe('ProjectX');
  });
});

// A user reported a "test" label in the mailbox filter dropdown that Settings
// never showed. The labels table was append-only: loadLabels seeded itself from
// its own cache, merged the registry on top, then wrote the union back — so any
// keyword that reached the cache once stayed forever, while Settings (registry
// only) showed nothing.
describe('loadLabels registry reconciliation (phantom label)', () => {
  const registry = (labels: unknown[], authoritative = true) =>
    hoisted.fetchLabelsWithSource.mockResolvedValue({ labels, authoritative });

  beforeEach(() => {
    mailboxStore.state.folders.set([]);
  });

  it('drops a cached label the registry dropped and no message carries', async () => {
    hoisted.labelsToArray.mockResolvedValue([
      { id: 'work', name: 'Work', account: 'user@example.com' },
      { id: 'test', name: 'test', account: 'user@example.com', discovered: true },
    ]);
    hoisted.messagesToArray.mockResolvedValue([{ id: 'm1', labels: ['work'] }]);
    registry([{ keyword: 'work', name: 'Work', color: '#abc' }]);

    await loadLabels();

    const ids = get(availableLabels).map((l) => l.id);
    expect(ids).toContain('work');
    expect(ids).not.toContain('test');
  });

  it('keeps an unregistered label while a message still carries the keyword', async () => {
    hoisted.labelsToArray.mockResolvedValue([
      { id: 'work', name: 'Work', account: 'user@example.com' },
      { id: 'from-thunderbird', name: 'from-thunderbird', account: 'user@example.com' },
    ]);
    hoisted.messagesToArray.mockResolvedValue([{ id: 'm1', labels: ['work', 'from-thunderbird'] }]);
    registry([{ keyword: 'work', name: 'Work' }]);

    await loadLabels();

    const ids = get(availableLabels).map((l) => l.id);
    expect(ids).toContain('from-thunderbird');
  });

  it('never drops a label the registry still returns', async () => {
    hoisted.labelsToArray.mockResolvedValue([]);
    hoisted.messagesToArray.mockResolvedValue([]);
    registry([{ keyword: 'work', name: 'Work' }]);

    await loadLabels();

    expect(get(availableLabels).map((l) => l.id)).toContain('work');
  });

  it('leaves the cache intact when the registry came from cache, not the server', async () => {
    // Offline, or an api_key session whose account response carries no
    // `settings`. Reconciling on a non-authoritative list would delete labels
    // that are perfectly valid server-side.
    hoisted.labelsToArray.mockResolvedValue([
      { id: 'work', name: 'Work', account: 'user@example.com' },
      { id: 'test', name: 'test', account: 'user@example.com', discovered: true },
    ]);
    hoisted.messagesToArray.mockResolvedValue([]);
    registry([{ keyword: 'work', name: 'Work' }], false);

    await loadLabels();

    const ids = get(availableLabels).map((l) => l.id);
    expect(ids).toContain('work');
    expect(ids).toContain('test');
  });

  it('skips the full message scan once nothing is left to verify', async () => {
    hoisted.labelsToArray.mockResolvedValue([
      { id: 'work', name: 'Work', account: 'user@example.com' },
    ]);
    hoisted.messagesToArray.mockResolvedValue([{ id: 'm1', labels: ['work'] }]);
    registry([{ keyword: 'work', name: 'Work' }]);

    await loadLabels();

    // Everything cached is registered, so the expensive whole-table read that
    // verifies unregistered keywords never runs.
    expect(hoisted.messagesToArray).not.toHaveBeenCalled();
  });

  // With App Lock on, a whole-row read of every cached message of the account
  // decrypted each row and copied it to the main thread, at every launch.
  it('reads only the labels of cached messages, a page at a time', async () => {
    hoisted.labelsToArray.mockResolvedValue([
      { id: 'work', name: 'Work', account: 'user@example.com' },
      { id: 'late-keyword', name: 'late-keyword', account: 'user@example.com', discovered: true },
    ]);
    const rows = Array.from({ length: 4500 }, (_, i) => ({
      id: `m${i}`,
      subject: `subject ${i}`,
      labels: i === 4400 ? ['late-keyword'] : ['work'],
    }));
    hoisted.messagesToArray.mockResolvedValue(rows);
    hoisted.messagesPickFields.mockClear();
    registry([{ keyword: 'work', name: 'Work' }]);

    await loadLabels();

    expect(hoisted.messagesPickFields).toHaveBeenCalledTimes(3);
    for (const [fields] of hoisted.messagesPickFields.mock.calls) {
      expect(fields).toEqual(['labels']);
    }
    // a keyword only on a message past the first page still counts
    expect(get(availableLabels).map((l) => l.id)).toContain('late-keyword');
  });

  it('marks keywords found on messages as discovered so they stay reconcilable', async () => {
    hoisted.labelsToArray.mockResolvedValue([]);
    availableLabels.set([]);

    await mergeNewLabels([{ id: 'm1', labels: ['adhoc'] }], 'user@example.com');

    const [written] = hoisted.labelsBulkPut.mock.calls.at(-1) ?? [[]];
    expect(written[0]).toMatchObject({ id: 'adhoc', discovered: true });
  });

  it('names an incrementally discovered keyword the same way the full scan does', async () => {
    // Both discovery paths used to disagree: the scan kept "human-approval"
    // while the incremental merge produced "human approval", so the same
    // keyword showed up under two different names depending on timing.
    hoisted.labelsToArray.mockResolvedValue([]);
    availableLabels.set([]);

    await mergeNewLabels([{ id: 'm1', labels: ['human-approval'] }], 'user@example.com');

    expect(get(availableLabels)[0]).toMatchObject({ id: 'human-approval', name: 'human-approval' });
  });
});

describe('discovered labels in Settings', () => {
  const settingsStore = async () => await import('../../src/stores/settingsStore');

  beforeEach(() => {
    hoisted.fetchLabelsWithSource.mockResolvedValue({ labels: [], authoritative: true });
  });

  it('adoptDiscoveredLabel registers the keyword unchanged with the chosen name and color', async () => {
    const { createLabel } = await settingsStore();
    vi.mocked(createLabel).mockResolvedValue({ success: true, label: {} } as never);

    const res = await adoptDiscoveredLabel('need-payment', { name: 'Payment', color: '#123' });

    expect(res.success).toBe(true);
    expect(createLabel).toHaveBeenCalledWith({
      keyword: 'need-payment',
      name: 'Payment',
      color: '#123',
    });
  });

  it('adoptDiscoveredLabel falls back to the keyword as the name', async () => {
    const { createLabel } = await settingsStore();
    vi.mocked(createLabel).mockResolvedValue({ success: true, label: {} } as never);

    await adoptDiscoveredLabel('smtp-upgrade', {});

    expect(createLabel).toHaveBeenCalledWith(
      expect.objectContaining({ keyword: 'smtp-upgrade', name: 'smtp-upgrade' }),
    );
  });

  it('adoptDiscoveredLabel surfaces a registry failure instead of reloading', async () => {
    const { createLabel } = await settingsStore();
    vi.mocked(createLabel).mockResolvedValue({ success: false, error: 'nope' } as never);

    const res = await adoptDiscoveredLabel('x', {});

    expect(res).toEqual({ success: false, error: 'nope' });
    expect(hoisted.fetchLabelsWithSource).not.toHaveBeenCalled();
  });

  it('removeDiscoveredLabel strips the keyword from every carrier and drops it from the store', async () => {
    hoisted.messagesToArray.mockResolvedValue([
      { id: 'm1', uid: 1, labels: ['test-123', 'bug'] },
      { id: 'm2', uid: 2, labels: ['bug'] },
      // Server-side keywords are lowercase; the cached row may not be.
      { id: 'm3', uid: 3, labels: ['TEST-123'] },
    ]);
    hoisted.remoteRequest.mockResolvedValue({});
    hoisted.labelsToArray.mockResolvedValue([]);
    availableLabels.set([
      { id: 'bug', name: 'bug' },
      { id: 'test-123', name: 'test-123', discovered: true },
    ]);

    const res = await removeDiscoveredLabel('test-123');

    expect(res).toEqual({ success: true, removed: 2, failed: 0 });
    const puts = hoisted.remoteRequest.mock.calls
      .filter(([name]) => name === 'MessageUpdate')
      .map(([, body, opts]) => [opts.pathOverride, body.labels]);
    // The other keyword on m1 survives; m2 never carried it and is untouched.
    expect(puts).toEqual(
      expect.arrayContaining([
        ['/v1/messages/m1', ['bug']],
        ['/v1/messages/m3', []],
      ]),
    );
    expect(puts).toHaveLength(2);
    expect(get(availableLabels).map((l) => l.id)).toEqual(['bug']);
  });

  it('removeDiscoveredLabel keeps the label listed when any message update failed', async () => {
    hoisted.messagesToArray.mockResolvedValue([{ id: 'm1', uid: 1, labels: ['test-123'] }]);
    // contextLabel queues a failed PUT for retry rather than throwing, so a
    // hard failure has to come from the queue itself.
    hoisted.remoteRequest.mockRejectedValue(new Error('boom'));
    hoisted.queueMutation.mockRejectedValueOnce(new Error('queue full'));
    availableLabels.set([{ id: 'test-123', name: 'test-123', discovered: true }]);

    const res = await removeDiscoveredLabel('test-123');

    expect(res).toMatchObject({ success: false, failed: 1 });
    expect(get(availableLabels).map((l) => l.id)).toContain('test-123');
  });
});

// The quote header is built from whatever address shape the message happens to
// carry, and those differ by source: a list payload, a detail fetch and a search
// result all disagree. Joining them blind printed "To: [object Object]" into
// every forwarded email.
describe('quote headers', () => {
  it('renders nodemailer-style address objects as readable addresses', () => {
    const html = buildForwardQuotedBody(
      {
        from: [{ name: 'Alice', address: 'alice@example.com' }],
        to: [
          { name: 'Bob', address: 'bob@example.com' },
          { name: '', address: 'carol@example.com' },
        ],
        subject: 'Quarterly report',
      },
      '<p>body</p>',
    );

    expect(html).not.toContain('[object Object]');
    expect(html).toContain('From: Alice &lt;alice@example.com&gt;');
    expect(html).toContain('To: Bob &lt;bob@example.com&gt;, carol@example.com');
  });

  it('unwraps the {value: [...]} header shape', () => {
    const html = buildForwardQuotedBody(
      {
        from: { value: [{ name: 'Alice', address: 'alice@example.com' }] },
        to: { value: [{ address: 'bob@example.com' }] },
      },
      '',
    );

    expect(html).not.toContain('[object Object]');
    expect(html).toContain('To: bob@example.com');
  });

  // <https://github.com/forwardemail/mail.forwardemail.net/issues/114>
  it('lists the Cc recipients of the original, with their addresses', () => {
    const html = buildForwardQuotedBody(
      {
        from: 'Alice <alice@example.com>',
        to: 'Bob <bob@example.com>',
        cc: [{ name: 'Carol', address: 'carol@example.com' }],
      },
      '',
    );

    expect(html).toContain('Cc: Carol &lt;carol@example.com&gt;');
    expect(buildForwardQuotedBody({ from: 'a@x.com', to: 'b@x.com' }, '')).not.toContain('Cc:');
  });

  it('still handles a plain comma-separated string', () => {
    const html = buildForwardQuotedBody(
      { from: 'alice@example.com', to: 'bob@example.com, carol@example.com' },
      '',
    );

    expect(html).toContain('To: bob@example.com, carol@example.com');
  });

  it('renders the reply attribution from an address object', () => {
    const html = buildReplyQuotedBody(
      { from: [{ name: 'Alice', address: 'alice@example.com' }] },
      '',
    );

    expect(html).not.toContain('[object Object]');
    expect(html).toContain('Alice &lt;alice@example.com&gt; wrote:');
  });

  // The header is inserted into the editor as HTML, and the sender picks their
  // own display name.
  it('escapes markup in a sender name and subject', () => {
    const reply = buildReplyQuotedBody({ from: '"<img src=x onerror=alert(1)>" <a@x.com>' }, '');
    const forward = buildForwardQuotedBody({ from: 'a@x.com', subject: '<b>Hi</b> & bye' }, '');

    expect(reply).not.toContain('<img');
    expect(forward).toContain('Subject: &lt;b&gt;Hi&lt;/b&gt; &amp; bye');
  });
});

// Forwarding has to re-attach the original's files, and the body cache holds no
// bytes for them (only inline parts get a data URL), so this goes to the server.
describe('getForwardAttachments', () => {
  const msg = { id: 'm1', apiId: 'srv-1', folder: 'INBOX' };

  it('returns the original files as base64 compose attachments', async () => {
    hoisted.remoteRequest.mockResolvedValueOnce({
      nodemailer: {
        attachments: [
          {
            filename: 'report.pdf',
            contentType: 'application/pdf',
            size: 5,
            content: { type: 'Buffer', data: [72, 101, 108, 108, 111] },
          },
        ],
      },
    });

    const out = await getForwardAttachments(msg);

    expect(out).toEqual([
      {
        name: 'report.pdf',
        filename: 'report.pdf',
        size: 5,
        contentType: 'application/pdf',
        content: 'SGVsbG8=',
      },
    ]);
  });

  // A Content-ID does not mean "embedded image": Outlook and Apple Mail stamp
  // one on ordinary attachments, so treating it as a skip signal dropped the
  // very file the user was forwarding. Everything comes across, and the id is
  // kept so a cid: reference in the quoted body still resolves.
  it('carries attachments that happen to have a Content-ID, keeping the id', async () => {
    hoisted.remoteRequest.mockResolvedValueOnce({
      attachments: [
        { filename: 'report.pdf', cid: '<doc@outlook>', content: 'SGVsbG8=' },
        { filename: 'logo.png', contentDisposition: 'inline', cid: 'logo@x', content: 'SGVsbG8=' },
        { filename: 'real.txt', contentType: 'text/plain', content: 'SGVsbG8=' },
      ],
    });

    const out = await getForwardAttachments(msg);

    expect(out.map((a) => a.filename)).toEqual(['report.pdf', 'logo.png', 'real.txt']);
    // Angle brackets stripped so it matches the cid: form used in the body.
    expect(out[0].cid).toBe('doc@outlook');
    expect(out[2].cid).toBeUndefined();
  });

  it('drops parts whose bytes cannot be decoded rather than attaching empties', async () => {
    hoisted.remoteRequest.mockResolvedValueOnce({
      attachments: [{ filename: 'broken.bin', content: null }],
    });

    expect(await getForwardAttachments(msg)).toEqual([]);
  });

  // The forward is still worth opening without them; the user can re-attach.
  it('returns nothing when the fetch fails instead of blocking the forward', async () => {
    const toasts = { show: vi.fn(), dismiss: vi.fn() };
    setToasts(toasts);
    hoisted.remoteRequest.mockRejectedValueOnce(new Error('offline'));

    expect(await getForwardAttachments(msg)).toEqual([]);
    // Not silently: the user would send it without the files.
    expect(toasts.show).toHaveBeenCalledWith(
      expect.stringContaining("Couldn't load the original attachments"),
      'warning',
    );
  });

  // The server lists the parts of the encrypted envelope, which nobody else
  // can open.
  describe('of a message encrypted with PGP', () => {
    const RAW =
      'From: a@example.com\r\nSubject: Hi\r\n\r\n-----BEGIN PGP MESSAGE-----\r\nx\r\n-----END PGP MESSAGE-----\r\n';
    const encrypted = { ...msg, account: 'me@example.org', pgpEncrypted: true };

    it('takes the files from the decrypted message', async () => {
      hoisted.remoteRequest.mockResolvedValue({
        raw: RAW,
        attachments: [{ filename: 'encrypted.asc', content: 'SGVsbG8=' }],
      });
      hoisted.decryptedAttachments.mockResolvedValueOnce([
        { filename: 'report.pdf', contentType: 'application/pdf', content: 'SGVsbG8=' },
      ]);
      const out = await getForwardAttachments(encrypted);
      expect(out.map((a) => a.filename)).toEqual(['report.pdf']);
      expect(hoisted.decryptedAttachments).toHaveBeenCalledWith(RAW, {
        account: 'me@example.org',
      });
    });

    it('does so for one this device has not decrypted before', async () => {
      const envelope = [
        { filename: 'version.txt', contentType: 'application/pgp-encrypted', content: 'SGVsbG8=' },
        {
          filename: 'encrypted.asc',
          contentType: 'application/octet-stream',
          content: 'SGVsbG8=',
        },
      ];
      const raw = RAW.replace(
        'Subject: Hi',
        'Subject: Hi\r\nContent-Type: multipart/encrypted; protocol="application/pgp-encrypted"',
      );
      hoisted.remoteRequest.mockResolvedValue({ raw, attachments: envelope });
      hoisted.decryptedAttachments.mockResolvedValueOnce([
        { filename: 'report.pdf', contentType: 'application/pdf', content: 'SGVsbG8=' },
      ]);
      const out = await getForwardAttachments({ ...encrypted, pgpEncrypted: undefined });
      expect(out.map((a) => a.filename)).toEqual(['report.pdf']);
    });

    it('keeps an attached .pgp file of a message that is not encrypted', async () => {
      hoisted.remoteRequest.mockResolvedValue({
        raw: 'From: a@example.com\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b--\r\n',
        attachments: [
          { filename: 'plan.pgp', contentType: 'application/pgp-encrypted', content: 'SGVsbG8=' },
        ],
      });
      const out = await getForwardAttachments({ ...encrypted, pgpEncrypted: undefined });
      expect(out.map((a) => a.filename)).toEqual(['plan.pgp']);
    });

    it('attaches nothing and says so when it cannot be decrypted', async () => {
      const toasts = { show: vi.fn(), dismiss: vi.fn() };
      setToasts(toasts);
      hoisted.remoteRequest.mockResolvedValue({ raw: RAW });
      hoisted.decryptedAttachments.mockRejectedValueOnce(new Error('no key'));
      expect(await getForwardAttachments(encrypted)).toEqual([]);
      expect(toasts.show).toHaveBeenCalledWith(expect.any(String), 'warning');
    });
  });
});

// The desktop compose window can't take updateReplyBody, so it opens with the
// quote from the prefill. It used to build one from prefill.from, which is the
// user's own sending address, and every reply read "On <date>, <me> wrote:".
describe('replyTo quote', () => {
  const composeRef = { forward: vi.fn(), reply: vi.fn(), open: vi.fn(), updateReplyBody: vi.fn() };

  beforeEach(() => {
    composeRef.reply.mockClear();
    composeRef.updateReplyBody.mockClear();
    setComposeModal(composeRef);
    vi.mocked(db.messageBodies.get).mockReset().mockResolvedValue(null);
  });

  const incoming = {
    id: 'm1',
    apiId: 'srv-1',
    folder: 'INBOX',
    subject: 'Guest booking',
    date: '2026-10-20T09:30:00Z',
    snippet: 'Can you do Tuesday?',
    nodemailer: {
      from: { value: [{ name: 'Jane Guest', address: 'jane@guests.example' }] },
      to: { value: [{ name: '', address: 'user@example.com' }] },
    },
  };

  it('credits the original sender in the quote handed to a compose window', async () => {
    await replyTo(incoming);

    const prefill = composeRef.reply.mock.calls[0][0];
    expect(prefill.from).toBe('user@example.com');
    const quoted = await prefill.quotedBody;
    expect(quoted).toContain('Jane Guest &lt;jane@guests.example&gt; wrote:');
    expect(quoted).not.toContain('user@example.com');
  });

  it('quotes the message replied to or forwarded, not the one that is open', async () => {
    mailboxStore.state.selectedMessage.set({ id: 'open', apiId: 'srv-open', folder: 'INBOX' });
    mailboxStore.state.messageBody.set('<p>Private text of the open message</p>');
    vi.mocked(db.messageBodies.get).mockResolvedValue({ body: '<p>Is Tuesday free?</p>' });
    const quoteIn = (html: string) => {
      const encoded = /data-raw-html="([^"]*)"/.exec(html)?.[1] || '';
      return decodeURIComponent(escape(atob(encoded)));
    };

    await replyTo(incoming);
    const reply = await composeRef.reply.mock.calls[0][0].quotedBody;
    expect(quoteIn(reply)).toBe('<p>Is Tuesday free?</p>');

    composeRef.forward.mockClear();
    await forwardMessage(incoming);
    const forward = composeRef.forward.mock.calls[0][0].html;
    expect(quoteIn(forward)).toBe('<p>Is Tuesday free?</p>');
    expect(forward).toContain('Subject: Guest booking');

    mailboxStore.state.selectedMessage.set(null);
    mailboxStore.state.messageBody.set('');
  });

  it('hands over the quote only once the reply is open', async () => {
    let opened = () => {};
    composeRef.reply.mockReturnValueOnce(new Promise<void>((resolve) => (opened = resolve)));
    const replying = replyTo(incoming);
    await composeRef.reply.mock.calls[0][0].quotedBody;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(composeRef.updateReplyBody).not.toHaveBeenCalled();
    opened();
    await replying;
    expect(composeRef.updateReplyBody).toHaveBeenCalledTimes(1);
  });

  it('credits the original sender in the in-page quote too', async () => {
    await replyTo(incoming);

    const quoted = composeRef.updateReplyBody.mock.calls[0][0];
    expect(quoted).toContain('jane@guests.example');
    expect(quoted).not.toContain('user@example.com wrote:');
  });
});

// What the desktop message tab hands to its compose window. It used to build
// this itself: In-Reply-To could be the id the server keeps the message
// under, there was no References, and reply-all went to the To list alone.
describe('buildReplyPrefill', () => {
  const thread = {
    id: '6718f0c2a1b2c3d4e5f60718',
    folder: 'INBOX',
    subject: 'Q3 numbers',
    date: '2026-10-20T09:30:00Z',
    header_message_id: 'CAF3k9=abc@mail.acme.example',
    references: '<root@acme.example> <second@acme.example>',
    from: 'Jane Lee <jane@acme.example>',
    to: 'user@example.com, Sam Roy <sam@acme.example>',
    cc: 'finance@acme.example',
  };

  // The rest of this file stubs the References parser out; here the real one
  // is what is being relied on.
  beforeEach(async () => {
    const real = await vi.importActual<typeof import('../../src/utils/threading')>(
      '../../src/utils/threading',
    );
    const stubbed = await import('../../src/utils/threading');
    vi.mocked(stubbed.parseReferences).mockImplementation(real.parseReferences);
  });
  afterEach(async () => {
    const stubbed = await import('../../src/utils/threading');
    vi.mocked(stubbed.parseReferences).mockImplementation(() => []);
  });

  it('threads on the Message-ID of the message, in angle brackets', () => {
    const prefill = buildReplyPrefill(thread);
    expect(prefill.inReplyTo).toBe('<CAF3k9=abc@mail.acme.example>');
    expect(prefill.references).toBe(
      '<root@acme.example> <second@acme.example> <CAF3k9=abc@mail.acme.example>',
    );
  });

  it('does not list the Message-ID twice when the references already end in it', () => {
    const references = '<root@acme.example> <CAF3k9=abc@mail.acme.example>';
    expect(buildReplyPrefill({ ...thread, references }).references).toBe(references);
  });

  it('starts the references with the Message-ID when the message has none', () => {
    for (const references of [undefined, null, '']) {
      expect(buildReplyPrefill({ ...thread, references }).references).toBe(
        '<CAF3k9=abc@mail.acme.example>',
      );
    }
  });

  it('never offers the id the server keeps the message under as a Message-ID', () => {
    const prefill = buildReplyPrefill({ ...thread, header_message_id: undefined });
    expect(prefill.inReplyTo).toBe('');
    expect(prefill.references).toBe('<root@acme.example> <second@acme.example>');
    // The id is still how the app finds the message to mark it answered.
    expect(prefill.replyToMessageId).toBe('6718f0c2a1b2c3d4e5f60718');
    expect(prefill.replyToMessageFolder).toBe('INBOX');
  });

  it('answers only the sender on a plain reply', () => {
    const prefill = buildReplyPrefill(thread);
    expect(prefill.to).toEqual(['Jane Lee <jane@acme.example>']);
    expect(prefill.cc).toEqual([]);
    expect(prefill.from).toBe('user@example.com');
    expect(prefill.subject).toBe('Re: Q3 numbers');
  });

  it('on reply-all keeps the sender and everyone else, and leaves the user out', () => {
    const prefill = buildReplyPrefill(thread, { replyAll: true });
    expect(prefill.to).toContain('Jane Lee <jane@acme.example>');
    const everyone = [...prefill.to, ...prefill.cc].join(', ');
    expect(everyone).toContain('sam@acme.example');
    expect(everyone).toContain('finance@acme.example');
    expect(everyone).not.toContain('user@example.com');
  });

  it('answers the Reply-To address when the message names one', () => {
    const prefill = buildReplyPrefill({ ...thread, reply_to: 'desk@acme.example' });
    expect(prefill.to).toEqual(['desk@acme.example']);
  });
});

// A forward has to go out as whichever of the user's own addresses received the
// original, not as the sender's, and it has to carry the original's files.
describe('forwardMessage', () => {
  const composeRef = { forward: vi.fn(), reply: vi.fn(), open: vi.fn(), updateReplyBody: vi.fn() };

  beforeEach(() => {
    composeRef.forward.mockClear();
    setComposeModal(composeRef);
    hoisted.localStore.set('email', 'user@example.com');
  });

  // Found via CC, so this really is scanning the original's recipients rather
  // than just echoing the active account.
  it('sends from the address of the user that received the original', async () => {
    await forwardMessage({
      id: 'm1',
      apiId: 'srv-1',
      folder: 'INBOX',
      subject: 'Report',
      from: [{ name: 'Alice', address: 'alice@example.com' }],
      to: [{ address: 'someone@else.com' }],
      cc: [{ address: 'user@example.com' }],
    });

    const prefill = composeRef.forward.mock.calls[0][0];
    expect(prefill.from).toBe('user@example.com');
    expect(prefill.subject).toBe('Fwd: Report');
  });

  it('carries the original attachments into the prefill', async () => {
    hoisted.remoteRequest.mockResolvedValueOnce({
      attachments: [
        { filename: 'report.pdf', contentType: 'application/pdf', content: 'SGVsbG8=' },
      ],
    });

    await forwardMessage({
      id: 'm1',
      apiId: 'srv-1',
      folder: 'INBOX',
      subject: 'Report',
      has_attachment: true,
      to: [{ address: 'user@example.com' }],
    });

    const prefill = composeRef.forward.mock.calls[0][0];
    expect(prefill.attachments).toEqual([
      {
        name: 'report.pdf',
        filename: 'report.pdf',
        size: 0,
        contentType: 'application/pdf',
        content: 'SGVsbG8=',
      },
    ]);
  });

  // The flag is spelled differently depending on whether the record came from
  // the normalized cache, a conversation row or a raw API payload. Missing one
  // means silently forwarding without the files.
  it.each(['has_attachment', 'has_attachments', 'hasAttachments'])(
    'recognises the %s flag',
    async (flag) => {
      hoisted.remoteRequest.mockResolvedValueOnce({
        attachments: [{ filename: 'a.txt', content: 'SGVsbG8=' }],
      });

      await forwardMessage({ id: 'm1', apiId: 'srv-1', folder: 'INBOX', [flag]: true });

      expect(composeRef.forward.mock.calls[0][0].attachments).toHaveLength(1);
    },
  );

  it('recognises a message that carries its attachment list inline', async () => {
    hoisted.remoteRequest.mockResolvedValueOnce({
      attachments: [{ filename: 'a.txt', content: 'SGVsbG8=' }],
    });

    await forwardMessage({
      id: 'm1',
      apiId: 'srv-1',
      folder: 'INBOX',
      attachments: [{ filename: 'a.txt' }],
    });

    expect(composeRef.forward.mock.calls[0][0].attachments).toHaveLength(1);
  });

  // The fetch is the whole message body, so a forward with nothing to carry
  // must not pay for it.
  it('does not fetch anything when the message has no attachments', async () => {
    await forwardMessage({ id: 'm1', apiId: 'srv-1', folder: 'INBOX', subject: 'Hi' });

    expect(hoisted.remoteRequest).not.toHaveBeenCalled();
    expect(composeRef.forward.mock.calls[0][0].attachments).toEqual([]);
  });
});

// Drafts written by another client or through the API have no local record,
// so opening one is a fetch-and-map job. The cases below pin what must and
// must not hit the network, and that compose is bound to the server copy.
describe('openServerDraft', () => {
  const composeRef = { forward: vi.fn(), reply: vi.fn(), open: vi.fn(), updateReplyBody: vi.fn() };
  const row = {
    id: 'm1',
    apiId: 'srv-1',
    folder: 'Drafts',
    subject: 'Draft from the API',
    to: 'ada@example.com, bob@example.com',
    in_reply_to: '<orig@example.com>',
  };
  const detail = {
    html: '<p>Hello from the automation</p>',
    text: 'Hello from the automation',
    nodemailer: {
      attachments: [
        { filename: 'brief.pdf', contentType: 'application/pdf', size: 5, content: 'SGVsbG8=' },
      ],
      headers: { references: '<orig@example.com>' },
    },
  };

  beforeEach(() => {
    composeRef.open.mockClear();
    hoisted.remoteRequest.mockReset();
    hoisted.toastShow.mockClear();
    vi.mocked(db.messageBodies.get).mockReset().mockResolvedValue(null);
    setComposeModal(composeRef);
    setToasts({ show: hoisted.toastShow, dismiss: vi.fn() });
    hoisted.localStore.set('email', 'user@example.com');
  });

  it('opens from the cache without a fetch when the body is there and nothing is attached', async () => {
    vi.mocked(db.messageBodies.get).mockResolvedValueOnce({ body: '<p>cached body</p>' });

    await openServerDraft(row);

    expect(hoisted.remoteRequest).not.toHaveBeenCalled();
    const prefill = composeRef.open.mock.calls[0][0];
    expect(prefill.html).toBe('<p>cached body</p>');
    expect(prefill.to).toEqual(['ada@example.com', 'bob@example.com']);
    expect(prefill.inReplyTo).toBe('<orig@example.com>');
    expect(prefill.serverDraftId).toBe('srv-1');
    expect(prefill.sourceMessageId).toBe('m1');
    expect(prefill.attachments).toEqual([]);
  });

  it('fetches the detail once on a cache miss and takes body, files and headers from it', async () => {
    hoisted.remoteRequest.mockResolvedValueOnce(detail);

    await openServerDraft({ ...row, has_attachment: true });

    expect(hoisted.remoteRequest).toHaveBeenCalledTimes(1);
    expect(hoisted.remoteRequest.mock.calls[0][2]).toMatchObject({
      method: 'GET',
      pathOverride: '/v1/messages/srv-1?folder=Drafts&raw=false',
    });
    const prefill = composeRef.open.mock.calls[0][0];
    expect(prefill.html).toContain('Hello from the automation');
    expect(prefill.attachments).toEqual([
      {
        name: 'brief.pdf',
        filename: 'brief.pdf',
        size: 5,
        contentType: 'application/pdf',
        content: 'SGVsbG8=',
      },
    ]);
    expect(prefill.references).toBe('<orig@example.com>');
  });

  // The cache never holds attachment bytes, so a cached body is not enough
  // when the row says there are files.
  it('still fetches when the body is cached but the message reports attachments', async () => {
    vi.mocked(db.messageBodies.get).mockResolvedValueOnce({ body: '<p>cached body</p>' });
    hoisted.remoteRequest.mockResolvedValueOnce(detail);

    await openServerDraft({ ...row, has_attachment: true });

    expect(hoisted.remoteRequest).toHaveBeenCalledTimes(1);
    const prefill = composeRef.open.mock.calls[0][0];
    expect(prefill.html).toBe('<p>cached body</p>');
    expect(prefill.attachments).toHaveLength(1);
  });

  it('sanitizes a body that came straight from the server', async () => {
    hoisted.remoteRequest.mockResolvedValueOnce({
      html: '<p>ok</p><script>alert(1)</script><img src="https://x.test/a.png">',
    });

    await openServerDraft(row);

    const prefill = composeRef.open.mock.calls[0][0];
    expect(prefill.html).not.toContain('<script');
    // The draft's own images are kept; this is outgoing mail, not a message
    // from a stranger, and a placeholder would get autosaved back into it.
    expect(prefill.html).toContain('https://x.test/a.png');
  });

  it('opens with what the row had when the fetch fails, and says so', async () => {
    hoisted.remoteRequest.mockRejectedValueOnce(new Error('offline'));

    await openServerDraft({ ...row, has_attachment: true });

    expect(composeRef.open).toHaveBeenCalledTimes(1);
    const prefill = composeRef.open.mock.calls[0][0];
    expect(prefill.to).toEqual(['ada@example.com', 'bob@example.com']);
    expect(prefill.html).toBeUndefined();
    expect(prefill.attachments).toEqual([]);
    expect(prefill.serverDraftId).toBe('srv-1');
    expect(hoisted.toastShow).toHaveBeenCalledWith(expect.stringContaining('draft'), 'warning');
  });

  it('stays with its account when another is switched to while it loads', async () => {
    hoisted.remoteRequest.mockImplementationOnce(async () => {
      hoisted.localStore.set('email', 'other@example.com');
      return detail;
    });

    await openServerDraft(row);

    expect(composeRef.open.mock.calls[0][0].account).toBe('user@example.com');
  });

  it('does nothing without a server id to bind to', async () => {
    await openServerDraft({ subject: 'no id' });

    expect(composeRef.open).not.toHaveBeenCalled();
    expect(hoisted.remoteRequest).not.toHaveBeenCalled();
  });
});

describe('the original message when its body was never cached', () => {
  // An encrypted message with no key on this device, or one not opened
  // here yet, has no cached body; the server still has its source.
  const RAW = 'From: a@example.com\r\nSubject: Hi\r\n\r\n-----BEGIN PGP MESSAGE-----\r\n';
  const message = { id: 'm1', folder: 'INBOX', subject: 'Hi' };
  let toasts: { show: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    toasts = { show: vi.fn() };
    setToasts(toasts);
    hoisted.remoteRequest.mockResolvedValue(RAW);
  });
  afterEach(() => {
    delete (globalThis as { __FORWARDEMAIL_TERMINAL__?: boolean }).__FORWARDEMAIL_TERMINAL__;
  });

  it('downloads the server copy', async () => {
    await downloadOriginal(message);
    expect(hoisted.remoteRequest).toHaveBeenCalledWith(
      'Message',
      {},
      expect.objectContaining({ pathOverride: expect.stringContaining('/v1/messages/m1?') }),
    );
    expect(downloadFile).toHaveBeenCalledWith(
      RAW,
      expect.stringMatching(/\.eml$/),
      'message/rfc822',
    );
    expect(toasts.show).not.toHaveBeenCalledWith(expect.stringContaining('not available'), 'error');
  });

  it('says so when the server has no copy either', async () => {
    hoisted.remoteRequest.mockRejectedValue(new Error('offline'));
    await downloadOriginal(message);
    expect(downloadFile).not.toHaveBeenCalled();
    expect(toasts.show).toHaveBeenCalledWith('Original message not available to download', 'error');
  });

  it('hands the server copy to the terminal viewer', async () => {
    (globalThis as { __FORWARDEMAIL_TERMINAL__?: boolean }).__FORWARDEMAIL_TERMINAL__ = true;
    const shown: CustomEvent[] = [];
    const listener = (event: Event) => shown.push(event as CustomEvent);
    window.addEventListener('fe:view-original', listener);
    try {
      await viewOriginal(message);
    } finally {
      window.removeEventListener('fe:view-original', listener);
    }
    expect(shown).toHaveLength(1);
    expect(shown[0].detail).toMatchObject({ raw: RAW, subject: 'Hi' });
    expect(shown[0].detail.headers).toContain('Subject: Hi');
  });

  it('shows the headers as written, never a parsed value as [object Object]', async () => {
    (globalThis as { __FORWARDEMAIL_TERMINAL__?: boolean }).__FORWARDEMAIL_TERMINAL__ = true;
    hoisted.remoteRequest.mockResolvedValue({
      raw: RAW,
      headers: { from: { value: [{ address: 'a@example.com' }] }, subject: 'Hi' },
    });
    const shown: CustomEvent[] = [];
    const listener = (event: Event) => shown.push(event as CustomEvent);
    window.addEventListener('fe:view-original', listener);
    try {
      await viewOriginal(message);
    } finally {
      window.removeEventListener('fe:view-original', listener);
    }
    expect(shown[0].detail.headers).toBe('From: a@example.com\nSubject: Hi');
  });

  it("says so in the viewer's place when nothing can be shown", async () => {
    hoisted.remoteRequest.mockRejectedValue(new Error('offline'));
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    await viewOriginal(message);
    expect(open).not.toHaveBeenCalled();
    expect(toasts.show).toHaveBeenCalledWith('Original message not available', 'error');
    // One message, not a warning about the cache as well.
    expect(toasts.show).toHaveBeenCalledTimes(1);
    open.mockRestore();
  });
});

// A mailbox with encryption on stores its mail encrypted, so the server's
// copy of a message is ciphertext. View original offers both copies, and
// Download original and Report spam use the decrypted one: the abuse team,
// and our servers reading a report of mail they delivered, read nothing else.
describe('the original of an encrypted message', () => {
  // (as a mailbox with encryption on stores it, helpers/encrypt-message.js
  //  in forwardemail.net)
  const STORED =
    'From: promo@example.com\r\nSubject: Prize\r\nContent-Type: multipart/encrypted; protocol="application/pgp-encrypted";\r\n boundary="b"\r\nContent-Description: OpenPGP encrypted message\r\n\r\n--b\r\n-----BEGIN PGP MESSAGE-----\r\nxx\r\n-----END PGP MESSAGE-----\r\n--b--\r\n';
  const DECRYPTED =
    'From: promo@example.com\r\nSubject: Prize\r\nContent-Type: text/plain\r\n\r\nClaim it.\r\n';
  const message = { id: 'm2', folder: 'INBOX', subject: 'Prize', from: 'promo@example.com' };

  beforeEach(() => {
    setToasts({ show: vi.fn() });
    hoisted.remoteRequest.mockResolvedValue({ raw: STORED });
    hoisted.decryptRawMessage.mockImplementation(async (raw: string) =>
      raw === STORED ? DECRYPTED : '',
    );
  });
  afterEach(() => {
    hoisted.decryptRawMessage.mockReset().mockResolvedValue('');
    delete (globalThis as { __FORWARDEMAIL_TERMINAL__?: boolean }).__FORWARDEMAIL_TERMINAL__;
  });

  it('reports spam with the decrypted message attached, as an attachment', async () => {
    await reportSpamMessage(message);
    expect(hoisted.queueEmail).toHaveBeenCalledTimes(1);
    const [payload] = hoisted.queueEmail.mock.calls[0] as [Record<string, unknown>][];
    const [attachment] = payload.attachments as Record<string, string>[];
    expect(attachment).toMatchObject({
      filename: 'original.eml',
      contentType: 'message/rfc822',
      contentDisposition: 'attachment',
    });
    expect(atob(attachment.content)).toBe(DECRYPTED);
  });

  it('reports spam with the copy as delivered when its sender encrypted it', async () => {
    // (our servers check a report against the message they delivered, which
    //  was this ciphertext)
    const SENT = STORED.replace('Content-Description: OpenPGP encrypted message\r\n', '');
    hoisted.remoteRequest.mockResolvedValue({ raw: SENT });
    hoisted.decryptRawMessage.mockResolvedValue(DECRYPTED);
    await reportSpamMessage(message);
    const [payload] = hoisted.queueEmail.mock.calls[0] as [Record<string, unknown>][];
    const [attachment] = payload.attachments as Record<string, string>[];
    expect(atob(attachment.content)).toBe(SENT);
  });

  it('reports spam with the stored copy when no key here opens it', async () => {
    hoisted.decryptRawMessage.mockResolvedValue('');
    await reportSpamMessage(message);
    const [payload] = hoisted.queueEmail.mock.calls[0] as [Record<string, unknown>][];
    const [attachment] = payload.attachments as Record<string, string>[];
    expect(atob(attachment.content)).toBe(STORED);
  });

  it('downloads the decrypted message, named as such', async () => {
    await downloadOriginal(message);
    expect(downloadFile).toHaveBeenCalledWith(DECRYPTED, 'Prize-decrypted.eml', 'message/rfc822');
  });

  it('says so when the download could not be saved, and nothing when the user cancelled', async () => {
    const toasts = { show: vi.fn(), dismiss: vi.fn() };
    setToasts(toasts);
    vi.mocked(downloadFile).mockResolvedValueOnce(null);
    await downloadOriginal(message);
    expect(toasts.show).not.toHaveBeenCalled();
    vi.mocked(downloadFile).mockResolvedValueOnce(false);
    await downloadOriginal(message);
    expect(toasts.show).toHaveBeenCalledWith(expect.any(String), 'error');
  });

  it('shows the text kept on this device when the server copy is out of reach', async () => {
    (globalThis as { __FORWARDEMAIL_TERMINAL__?: boolean }).__FORWARDEMAIL_TERMINAL__ = true;
    hoisted.remoteRequest.mockRejectedValue(new Error('offline'));
    vi.mocked(db.messageBodies.get).mockResolvedValueOnce({
      body: '<p>Kept</p>',
      textContent: 'Kept',
    });
    const shown: CustomEvent[] = [];
    const listener = (event: Event) => shown.push(event as CustomEvent);
    window.addEventListener('fe:view-original', listener);
    try {
      await viewOriginal(message);
    } finally {
      window.removeEventListener('fe:view-original', listener);
    }
    expect(shown[0].detail).toMatchObject({ raw: '', decrypted: 'Kept' });
  });

  it('shows both the stored and the decrypted source', async () => {
    (globalThis as { __FORWARDEMAIL_TERMINAL__?: boolean }).__FORWARDEMAIL_TERMINAL__ = true;
    const shown: CustomEvent[] = [];
    const listener = (event: Event) => shown.push(event as CustomEvent);
    window.addEventListener('fe:view-original', listener);
    try {
      await viewOriginal(message);
    } finally {
      window.removeEventListener('fe:view-original', listener);
    }
    expect(shown[0].detail).toMatchObject({ raw: STORED, decryptedRaw: DECRYPTED });
    expect(shown[0].detail.headers).toContain('Content-Type: multipart/encrypted');
  });
});

describe('verifySignedMessage', () => {
  const SIGNED_RAW = [
    'From: a@x.com',
    'Content-Type: multipart/signed; micalg="pgp-sha512"; protocol="application/pgp-signature"; boundary="b"',
    '',
    '--b',
    'Content-Type: text/plain',
    '',
    'hello',
    '',
    '--b',
    'Content-Type: application/pgp-signature',
    '',
    '-----BEGIN PGP SIGNATURE-----',
    'sig',
    '-----END PGP SIGNATURE-----',
    '',
    '--b--',
    '',
  ].join('\r\n');
  const msg = { id: 'm1', folder: 'INBOX' } as never;

  beforeEach(() => {
    // The mail parser needs the ArrayBuffer its bytes are made of; jsdom has another
    vi.stubGlobal('ArrayBuffer', new TextEncoder().encode('').buffer.constructor);
    hoisted.gpgEnabled = false;
    hoisted.messagesModify.mockResolvedValue(1);
    hoisted.requestPgpSignatureCheck.mockResolvedValue({
      success: true,
      signature: { status: 'unverified', signers: [] },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads the source out of the JSON the API answers raw=true with', async () => {
    hoisted.remoteRequest.mockResolvedValue(JSON.stringify({ id: 'm1', raw: SIGNED_RAW }));
    const res = await verifySignedMessage(msg);
    expect(res).toEqual({ status: 'unverified', signers: [] });
    expect(hoisted.requestPgpSignatureCheck).toHaveBeenCalledWith({ raw: SIGNED_RAW });
  });

  it('still takes a plain RFC 822 answer', async () => {
    hoisted.remoteRequest.mockResolvedValue(SIGNED_RAW);
    await verifySignedMessage(msg);
    expect(hoisted.requestPgpSignatureCheck).toHaveBeenCalledWith({ raw: SIGNED_RAW });
  });

  it('takes an earlier result back when the signature does not cover what is shown', async () => {
    hoisted.remoteRequest.mockResolvedValue(SIGNED_RAW);
    hoisted.messagesModify.mockClear();
    hoisted.requestPgpSignatureCheck.mockResolvedValue({ success: false, reason: 'not_signed' });
    expect(await verifySignedMessage(msg)).toBeNull();
    expect(hoisted.messagesModify).toHaveBeenCalledWith({ pgpSignature: null });
  });

  it('leaves an earlier result alone when the check could not run', async () => {
    hoisted.remoteRequest.mockResolvedValue(SIGNED_RAW);
    hoisted.messagesModify.mockClear();
    hoisted.requestPgpSignatureCheck.mockRejectedValue(new Error('worker gone'));
    expect(await verifySignedMessage(msg)).toBeUndefined();
    // (an encrypted message: decrypting it found what there is to say)
    hoisted.remoteRequest.mockResolvedValue(
      SIGNED_RAW.replace('hello', '-----BEGIN PGP MESSAGE-----'),
    );
    expect(await verifySignedMessage(msg)).toBeUndefined();
    expect(hoisted.messagesModify).not.toHaveBeenCalled();
  });

  it("checks with the user's gpg keyring when the YubiKey option is on", async () => {
    hoisted.gpgEnabled = true;
    hoisted.remoteRequest.mockResolvedValue(SIGNED_RAW);
    hoisted.verifyWithSystemGpg.mockResolvedValue({ status: 'verified', signers: ['a@x.com'] });
    const res = await verifySignedMessage(msg);
    expect(res).toEqual({ status: 'verified', signers: ['a@x.com'] });
    expect(hoisted.verifyWithSystemGpg).toHaveBeenCalledWith(
      expect.objectContaining({ signed: 'Content-Type: text/plain\r\n\r\nhello\r\n' }),
    );
    expect(hoisted.requestPgpSignatureCheck).not.toHaveBeenCalled();
  });

  it("falls back to the app's keys when gpg does not know the signer", async () => {
    hoisted.gpgEnabled = true;
    hoisted.remoteRequest.mockResolvedValue(SIGNED_RAW);
    hoisted.verifyWithSystemGpg.mockResolvedValue({ status: 'unverified', signers: [] });
    hoisted.requestPgpSignatureCheck.mockResolvedValue({
      success: true,
      signature: { status: 'verified', signers: ['a@x.com'] },
    });
    const res = await verifySignedMessage(msg);
    expect(res?.status).toBe('verified');
    expect(hoisted.requestPgpSignatureCheck).toHaveBeenCalled();
  });

  it("lets the app's check of a pinned key decide when gpg calls the signature invalid", async () => {
    // gpg gets the signed part as text. A body with Latin-1 bytes is changed
    // on the way, so gpg reports a real signature as invalid.
    hoisted.gpgEnabled = true;
    hoisted.remoteRequest.mockResolvedValue(SIGNED_RAW);
    hoisted.verifyWithSystemGpg.mockResolvedValue({ status: 'invalid', signers: [] });
    hoisted.requestPgpSignatureCheck.mockResolvedValue({
      success: true,
      signature: { status: 'verified', signers: ['a@x.com'] },
    });

    const res = await verifySignedMessage(msg);

    expect(res).toEqual({ status: 'verified', signers: ['a@x.com'] });
  });

  it('keeps invalid when nothing verifies the signature', async () => {
    hoisted.gpgEnabled = true;
    hoisted.remoteRequest.mockResolvedValue(SIGNED_RAW);
    hoisted.verifyWithSystemGpg.mockResolvedValue({ status: 'invalid', signers: [] });

    // The app does not know the signer
    hoisted.requestPgpSignatureCheck.mockResolvedValue({
      success: true,
      signature: { status: 'unverified', signers: [] },
    });
    expect((await verifySignedMessage(msg))?.status).toBe('invalid');

    // The app's own check could not run at all
    hoisted.requestPgpSignatureCheck.mockRejectedValue(new Error('worker gone'));
    expect((await verifySignedMessage(msg))?.status).toBe('invalid');
  });

  it('shows a result only on the message it is of, when two accounts share an id', async () => {
    const id = 'imap-1-7-INBOX';
    const first = { id, folder: 'INBOX', account: 'one@example.com' };
    const second = { id, folder: 'INBOX', account: 'two@example.com' };
    const open = mailboxStore.state.selectedMessage;
    const verified = { status: 'verified', signers: ['a@x.com'] };
    const unverified = { status: 'unverified', signers: [] };
    hoisted.remoteRequest.mockResolvedValue(SIGNED_RAW);
    const answers: ((signature: unknown) => void)[] = [];
    hoisted.requestPgpSignatureCheck.mockReset().mockImplementation(
      () =>
        new Promise((resolve) => {
          answers.push((signature) => resolve({ success: true, signature }));
        }),
    );

    open.set(first);
    const checks = [checkOpenSignature(first as never), checkOpenSignature(first as never)];
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    // The other account's message is opened while the first is being checked
    open.set(second);
    checks.push(checkOpenSignature(second as never));
    await vi.waitFor(() => expect(answers).toHaveLength(2));

    answers[0](verified);
    await checks[0];
    expect(get(open)).toEqual(second);
    answers[1](unverified);
    await Promise.all(checks);
    expect(get(open)).toEqual({ ...second, pgpSignature: unverified });
  });
});

describe('draftReplyWithAssistant', () => {
  it('writes and opens the draft as the account the message is in', async () => {
    const open = vi.fn();
    setComposeModal({ open });
    hoisted.localStore.set('email', 'user@example.com');

    await draftReplyWithAssistant({ id: '3', account: 'other@example.org', folder: 'INBOX' });

    expect(draftReplyWithAi.mock.calls[0][0]).toMatchObject({ account: 'other@example.org' });
    expect(open).toHaveBeenCalledWith({ draftId: 'd1', account: 'other@example.org' });
  });
});

// All inboxes: the row acted on names its own account, and another one is on
// screen (user@example.com, on Forward Email).
describe('a message of an account that is not on screen', () => {
  const IMAP = 'me@example.org';
  const id = 'imap-1-57-SU5CT1g';
  const message = { id, account: IMAP, folder: 'INBOX', subject: 'Hi', from: 'x@example.net' };
  const source = (who: string) => `From: x@example.net\r\nSubject: Hi\r\n\r\nFor ${who}\r\n`;
  const setting = (values: Record<string, unknown>) =>
    hoisted.getSetting.mockImplementation(
      ((key: string, { account }: { account: string }) => values[`${key}:${account}`]) as never,
    );

  beforeEach(() => {
    hoisted.accountsGetAll.mockReturnValue([
      { email: 'user@example.com' },
      {
        email: IMAP,
        kind: 'imap',
        imap: {
          host: 'imap.example.org',
          port: 993,
          security: 'tls',
          username: IMAP,
          auth: 'xoauth2',
        },
      },
    ] as never);
    vi.mocked(db.messageBodies.get).mockImplementation((async ([account]: [string]) => ({
      raw: source(account),
      body: `<p>For ${account}</p>`,
    })) as never);
  });
  afterEach(() => {
    hoisted.accountsGetAll.mockReturnValue([]);
    hoisted.getSetting.mockReset();
    vi.mocked(db.messageBodies.get)
      .mockReset()
      .mockResolvedValue(null as never);
  });

  it("is not sent to Forward Email's abuse address when its server is another", async () => {
    expect(await reportSpamMessage(message)).toEqual({ address: null });
    expect(hoisted.queueEmail).not.toHaveBeenCalled();
  });

  it("is reported to its own account's address, with its own source", async () => {
    setting({
      [`spam_report_address:${IMAP}`]: 'abuse@example.org',
      'spam_report_address:user@example.com': 'other@example.com',
    });
    expect(await reportSpamMessage(message)).toEqual({ address: 'abuse@example.org' });
    const [payload, options] = hoisted.queueEmail.mock.calls[0] as unknown as [
      { to: string[]; attachments: Array<{ content: string }> },
      { sendAs: string },
    ];
    expect(payload.to).toEqual(['abuse@example.org']);
    expect(options.sendAs).toBe(IMAP);
    // Both accounts can hold a message with this id
    expect(atob(payload.attachments[0].content)).toBe(source(IMAP));
  });

  it("is deleted or moved as its own account's setting says", () => {
    setting({ [`spam_report_delete:${IMAP}`]: true });
    expect(shouldDeleteReportedSpam(IMAP)).toBe(true);
    expect(shouldDeleteReportedSpam('user@example.com')).toBe(false);
  });

  it('is quoted with its own body, not that of the open message with the same id', async () => {
    mailboxStore.state.selectedMessage.set({ id, account: 'user@example.com' });
    mailboxStore.state.messageBody.set('<p>Private</p>');
    expect(await getMessageBodyForReply(message)).toContain(`For ${IMAP}`);
    mailboxStore.state.selectedMessage.set(null);
    mailboxStore.state.messageBody.set('');
  });
});
