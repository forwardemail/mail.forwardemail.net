/**
 * All inboxes, as stores (the logic is in utils/unified-inbox.ts).
 *
 * Nothing is read until the list is opened. Then each included account's
 * inbox comes from its own cache, and every account but the one on screen is
 * asked for its first page through its own backend. The account on screen is
 * not fetched: its mailbox is already keeping it current, and the list the
 * mailbox shows is laid over its cached rows, so a message read, starred,
 * archived or deleted in the reader changes here at once.
 *
 * The rows live in memory only. Nothing is written to any account's cache,
 * and they are dropped when the list closes, an account signs out, or App
 * Lock locks.
 */
import Dexie from 'dexie';
import { derived, get, writable, type Readable } from 'svelte/store';
import { getMailBackend } from '../backends';
import { normalizeAccount, sameAccount } from '../utils/account-scope';
import { isVaultLocked } from '../utils/crypto-store.js';
import { db } from '../utils/db';
import { isDemoMode } from '../utils/demo-mode';
import { openNotificationTarget } from '../utils/notification-open';
import {
  accountInboxRows,
  fetchInboxPage,
  includedAccounts,
  mergeUnified,
  normalizeExcluded,
  openUnifiedRow,
  unifiedAvailable as accountsAllowUnified,
  UNIFIED_FOLDER,
  UNIFIED_PAGE_SIZE,
  unifiedRowKey,
  withAccountIncluded,
  type UnifiedRow,
} from '../utils/unified-inbox';
import { accounts, currentAccount } from './mailboxActions';
import { sameFolderPath } from './mailbox-store-helpers';
import { mailboxStore } from './mailboxStore';
import { getEffectiveSettingValue, localSettingsVersion, setSettingValue } from './settingsStore';

interface AccountState {
  /** Rows from the account's cache. */
  cached: UnifiedRow[];
  /** The first page its server listed, when it was asked. */
  head: UnifiedRow[] | null;
  /** Pages after the first. */
  older: UnifiedRow[];
  hasMore: boolean;
  /** The refresh failed: the rows shown are the cached ones. */
  failed: boolean;
}

const mailbox = mailboxStore.state;

/** Settings > Accounts > All inboxes: the accounts left out, on this device. */
export const unifiedExcluded: Readable<string[]> = derived(localSettingsVersion, () =>
  normalizeExcluded(getEffectiveSettingValue('unified_inbox_excluded')),
);

/** The accounts in the list, as their addresses are stored. */
export const unifiedAccounts: Readable<string[]> = derived(
  [accounts, unifiedExcluded],
  ([$accounts, $excluded]) => includedAccounts($accounts, $excluded),
);

/** Whether the entry shows: more than one account, and not the demo. */
export const unifiedAvailable: Readable<boolean> = derived(
  accounts,
  ($accounts) => accountsAllowUnified($accounts) && !isDemoMode(),
);

export const unifiedOpen = writable(false);
export const unifiedLoading = writable(false);
/** The key (unifiedRowKey) of the row being opened in another account. */
export const unifiedOpening = writable('');

const parts = writable<Record<string, AccountState>>({});

const stateOf = (all: Record<string, AccountState>, account: string): AccountState | undefined =>
  all[normalizeAccount(account)];

const patch = (account: string, change: Partial<AccountState>) => {
  parts.update((all) => {
    const key = normalizeAccount(account);
    const current = all[key] || {
      cached: [],
      head: null,
      older: [],
      hasMore: false,
      failed: false,
    };
    return { ...all, [key]: { ...current, ...change } };
  });
};

// The inbox the mailbox has on screen, when it is showing the whole of it.
const liveInbox = derived(
  [
    mailbox.messages,
    mailbox.selectedFolder,
    mailbox.searchActive,
    mailbox.unreadOnly,
    mailbox.starredOnly,
    mailbox.hasAttachmentsOnly,
    mailbox.loading,
    mailbox.hasNextPage,
  ],
  ([$messages, $folder, $search, $unread, $starred, $attachments, $loading, $hasNextPage]) => {
    if (!sameFolderPath($folder, UNIFIED_FOLDER)) return null;
    if ($search || $unread || $starred || $attachments) return null;
    const rows = ($messages || []) as unknown as UnifiedRow[];
    // An empty list while it loads says nothing about the inbox.
    if (!rows.length && $loading) return null;
    return { rows, hasMore: Boolean($hasNextPage) };
  },
);

/** The merged list, and whether older mail can be loaded. Empty while closed. */
export const unifiedList: Readable<{ rows: UnifiedRow[]; hasMore: boolean }> = derived(
  [unifiedOpen, parts, unifiedAccounts, currentAccount, liveInbox],
  ([$open, $parts, $included, $current, $live]) => {
    if (!$open) return { rows: [], hasMore: false };
    return mergeUnified(
      $included.map((account: string) => {
        const state = stateOf($parts, account);
        const live = sameAccount(account, $current) ? $live : null;
        const older = state?.older || [];
        const hasMore = live && !older.length ? live.hasMore : Boolean(state?.hasMore);
        const rows = accountInboxRows(account, {
          cached: state?.cached || [],
          head: live ? live.rows : state?.head,
          headComplete: !hasMore && !older.length,
          older,
        });
        // The mailbox lays the changes still on their way to the server over
        // every list it shows; the account on screen gets the same here.
        const project = live ? mailboxStore.actions.projectRows : null;
        return { account, rows: project ? project(rows, UNIFIED_FOLDER) : rows, hasMore };
      }),
    );
  },
);

/** Accounts whose last refresh failed, so the panel can say so. */
export const unifiedFailed: Readable<string[]> = derived(
  [parts, unifiedAccounts],
  ([$parts, $included]) => $included.filter((account) => stateOf($parts, account)?.failed),
);

async function readCachedInbox(account: string, limit: number): Promise<UnifiedRow[]> {
  try {
    return (await db.messages
      .where('[account+folder+date]')
      .between(
        [account, UNIFIED_FOLDER, Dexie.minKey],
        [account, UNIFIED_FOLDER, Dexie.maxKey],
        true,
        true,
      )
      .reverse()
      .limit(limit)
      .toArray()) as UnifiedRow[];
  } catch {
    return [];
  }
}

const usable = () => get(unifiedOpen) && !isVaultLocked();

async function loadCached(account: string, limit = UNIFIED_PAGE_SIZE) {
  const cached = await readCachedInbox(account, limit);
  if (!usable()) return;
  const known = stateOf(get(parts), account);
  patch(account, { cached, hasMore: known?.head ? known.hasMore : cached.length >= limit });
}

async function refreshAccount(account: string) {
  // The mailbox keeps the account on screen current.
  if (sameAccount(account, get(currentAccount))) return;
  try {
    const page = await fetchInboxPage(account, 1, getMailBackend);
    if (!page || !usable()) return;
    patch(account, { head: page.rows, older: [], hasMore: page.hasMore, failed: false });
  } catch {
    if (usable()) patch(account, { failed: true });
  }
}

let loads = 0;
const busy = async (work: () => Promise<unknown>) => {
  loads += 1;
  unifiedLoading.set(true);
  try {
    await work();
  } finally {
    loads -= 1;
    if (!loads) unifiedLoading.set(false);
  }
};

const load = (list: string[]) =>
  busy(async () => {
    // Cached rows first, so the list is on screen before any server answers.
    await Promise.all(list.map((account) => loadCached(account)));
    await Promise.all(list.map(refreshAccount));
  });

export function openUnified(): void {
  if (!get(unifiedAvailable) || isVaultLocked()) return;
  if (get(unifiedOpen)) return;
  unifiedOpen.set(true);
  void load(get(unifiedAccounts));
}

export function closeUnified(): void {
  if (!get(unifiedOpen)) return;
  unifiedOpen.set(false);
  unifiedOpening.set('');
  parts.set({});
}

/** Ask every included account again. */
export function refreshUnified(): Promise<void> {
  if (!usable()) return Promise.resolve();
  return load(get(unifiedAccounts));
}

/** Older mail, for every account that has some. */
export function loadMoreUnified(): Promise<void> {
  if (!usable()) return Promise.resolve();
  const current = get(currentAccount);
  const live = get(liveInbox);
  return busy(() =>
    Promise.all(
      get(unifiedAccounts).map(async (account) => {
        const state = stateOf(get(parts), account);
        const isCurrent = sameAccount(account, current);
        const top = isCurrent && live ? live.rows : state?.head;
        const hasMore =
          isCurrent && live && !state?.older.length ? live.hasMore : Boolean(state?.hasMore);
        if (!hasMore) return;
        const loaded = accountInboxRows(account, {
          cached: state?.cached || [],
          head: top,
          older: state?.older || [],
        }).length;
        // The page after the rows already here. One that overlaps them (rows
        // were removed since) is merged by id.
        const next = Math.floor(loaded / UNIFIED_PAGE_SIZE) + 1;
        try {
          const page = await fetchInboxPage(account, next, getMailBackend);
          if (!usable()) return;
          if (page) {
            patch(account, {
              older: [...(state?.older || []), ...page.rows],
              hasMore: page.hasMore,
              failed: false,
            });
            return;
          }
        } catch {
          // fall through to the cache
        }
        // No server to ask (or it failed): whatever more the cache holds.
        const limit = loaded + UNIFIED_PAGE_SIZE;
        const cached = await readCachedInbox(account, limit);
        if (usable()) patch(account, { cached, hasMore: cached.length >= limit });
      }),
    ),
  ).then(() => undefined);
}

// The account a row was clicked for, so the switch to it keeps the list open.
let expectedSwitch = '';

/** Open a row's message in the account that owns it. */
export function openUnifiedMessage(row: UnifiedRow): boolean {
  if (!usable()) return false;
  const opened = openUnifiedRow(row, (target) => {
    if (!sameAccount(target.account, get(currentAccount))) {
      expectedSwitch = normalizeAccount(target.account);
    }
    return openNotificationTarget(target);
  });
  if (opened) unifiedOpening.set(unifiedRowKey(row));
  return opened;
}

/** Settings: put an account in the list or take it out. */
export function setUnifiedIncluded(email: string, included: boolean): Promise<boolean> {
  return setSettingValue(
    'unified_inbox_excluded',
    withAccountIncluded(get(unifiedExcluded), email, included),
  );
}

// The message is on screen: the row is no longer "opening".
mailbox.selectedMessage.subscribe((message) => {
  const opening = get(unifiedOpening);
  if (!opening || !message?.id) return;
  const account = (message as { account?: string }).account || get(currentAccount);
  if (opening === unifiedRowKey({ id: message.id, account })) {
    unifiedOpening.set('');
  }
});

// Another folder or a search takes the list's place.
mailbox.selectedFolder.subscribe((folder: string) => {
  if (folder && !sameFolderPath(folder, UNIFIED_FOLDER)) closeUnified();
});
mailbox.searchActive.subscribe((active: boolean) => {
  if (active) closeUnified();
});

// The account left behind stops being laid over by the mailbox's list, and
// its cache now holds whatever was done there.
let lastActive = get(currentAccount) || '';
currentAccount.subscribe((email: string) => {
  const previous = lastActive;
  lastActive = email || '';
  if (!previous || sameAccount(previous, email) || !usable()) return;
  patch(previous, { head: null });
  void loadCached(previous);
});

// Accounts signed out leave the list; ones newly included are loaded. With
// one account left there is nothing to combine.
derived([accounts, unifiedAccounts], (values) => values).subscribe(([$accounts, $included]) => {
  if (!get(unifiedOpen)) return;
  if (!accountsAllowUnified($accounts)) {
    closeUnified();
    return;
  }
  const signedIn = new Set(includedAccounts($accounts, []).map(normalizeAccount));
  const all = get(parts);
  if (Object.keys(all).some((key) => !signedIn.has(key))) {
    parts.set(Object.fromEntries(Object.entries(all).filter(([key]) => signedIn.has(key))));
  }
  const missing = $included.filter((account) => !stateOf(get(parts), account));
  if (missing.length && usable()) void load(missing);
});

if (typeof window !== 'undefined') {
  // A switch the list did not ask for (the rail, a shortcut, a notification)
  // goes to that account's own inbox.
  window.addEventListener('fe:account-switched', (event) => {
    const email = (event as CustomEvent<{ email?: string }>).detail?.email || '';
    if (expectedSwitch && expectedSwitch === normalizeAccount(email)) {
      expectedSwitch = '';
      return;
    }
    closeUnified();
  });
  // Locked: nothing of anyone's mail stays in memory here.
  globalThis.addEventListener('fe:vault-locked', closeUnified);
}
