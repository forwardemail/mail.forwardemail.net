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
import { derived, get, readable, writable, type Readable } from 'svelte/store';
import { getMailBackend } from '../backends';
import { normalizeAccount, sameAccount } from '../utils/account-scope';
import { isVaultLocked } from '../utils/crypto-store.js';
import { db } from '../utils/db';
import { isDemoMode } from '../utils/demo-mode';
import { openNotificationTarget } from '../utils/notification-open';
import {
  accountInboxRows,
  accountsToLoadMore,
  eventTouchesInbox,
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
  type UnifiedPart,
  type UnifiedRow,
} from '../utils/unified-inbox';
import { accounts, currentAccount, switchQuietlyNextTo } from './mailboxActions';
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
/**
 * The sidebar lists every included account with its folders. On with All
 * inboxes, and kept while a folder picked from that sidebar is on screen, so
 * choosing a folder there does not swap the sidebar for one account's. Off
 * when All inboxes is closed or an account is chosen on its own.
 */
export const unifiedTree = writable(false);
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

type LiveInbox = { account: string; rows: UnifiedRow[]; hasMore: boolean } | null;

// The inbox the mailbox has on screen, when it is showing the whole of it.
const liveInboxRaw = derived(
  [
    mailbox.messages,
    mailbox.selectedFolder,
    mailbox.searchActive,
    mailbox.unreadOnly,
    mailbox.starredOnly,
    mailbox.hasAttachmentsOnly,
    mailbox.loading,
    mailbox.hasNextPage,
    currentAccount,
  ],
  ([
    $messages,
    $folder,
    $search,
    $unread,
    $starred,
    $attachments,
    $loading,
    $hasNextPage,
    $current,
  ]): LiveInbox => {
    if (!sameFolderPath($folder, UNIFIED_FOLDER)) return null;
    if ($search || $unread || $starred || $attachments) return null;
    const rows = ($messages || []) as unknown as UnifiedRow[];
    // An empty list while it loads says nothing about the inbox.
    if (!rows.length && $loading) return null;
    // During an account switch the account changes before the list does.
    // The previous account's rows are not this account's inbox: taken as
    // its newer copy they would remove every one of its rows.
    const stamped = [rows[0], rows[rows.length - 1]].filter((row) => row?.account);
    if (stamped.some((row) => !sameAccount(row.account as string, $current))) return null;
    return { account: $current, rows, hasMore: Boolean($hasNextPage) };
  },
);

// The list is merged again only when the inbox on screen really changed, not
// each time the mailbox's loading flag or another of its stores moves.
const liveInbox: Readable<LiveInbox> = readable<LiveInbox>(null, (set) => {
  let last: LiveInbox = null;
  return liveInboxRaw.subscribe((next) => {
    const same =
      last === next ||
      (last != null &&
        next != null &&
        last.rows === next.rows &&
        last.hasMore === next.hasMore &&
        last.account === next.account);
    if (same) return;
    last = next;
    set(next);
  });
});

type AccountPart = UnifiedPart & { loaded: number };

/** Each included account's rows, as the list shows them. */
function accountParts(
  $parts: Record<string, AccountState>,
  $included: string[],
  $current: string,
  $live: LiveInbox,
): AccountPart[] {
  return $included.map((account: string) => {
    const state = stateOf($parts, account);
    const live = $live && sameAccount(account, $current) ? $live : null;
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
    const projected = live ? mailboxStore.actions.projectRows(rows, UNIFIED_FOLDER) : rows;
    return { account, rows: projected, hasMore, loaded: rows.length };
  });
}

/** The merged list, and whether older mail can be loaded. Empty while closed. */
export const unifiedList: Readable<{ rows: UnifiedRow[]; hasMore: boolean }> = derived(
  [unifiedOpen, parts, unifiedAccounts, currentAccount, liveInbox],
  ([$open, $parts, $included, $current, $live]) => {
    if (!$open) return { rows: [], hasMore: false };
    return mergeUnified(accountParts($parts, $included, $current, $live));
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

/**
 * First pages from other accounts' servers, kept while the list is closed so
 * opening it again does not ask every account again. An account's realtime
 * events drop its page (see fe:other-account-mail below); an account with no
 * realtime connection (a custom server) is asked again after HEAD_KEPT_MS.
 */
const HEAD_KEPT_MS = 60_000;
const heads = new Map<string, { rows: UnifiedRow[]; hasMore: boolean; at: number }>();

async function refreshAccount(account: string, { force = false }: { force?: boolean } = {}) {
  // The mailbox keeps the account on screen current.
  if (sameAccount(account, get(currentAccount))) return;
  const key = normalizeAccount(account);
  const apply = (rows: UnifiedRow[], pageHasMore: boolean) => {
    const older = stateOf(get(parts), account)?.older || [];
    // Older pages already loaded stay: new mail arriving must not take away
    // the mail the user scrolled down to.
    patch(account, {
      head: rows,
      hasMore: older.length ? Boolean(stateOf(get(parts), account)?.hasMore) : pageHasMore,
      failed: false,
    });
  };
  const kept = heads.get(key);
  if (!force && kept && Date.now() - kept.at < HEAD_KEPT_MS) {
    apply(kept.rows, kept.hasMore);
    return;
  }
  try {
    const page = await fetchInboxPage(account, 1, getMailBackend);
    if (!page) return;
    heads.set(key, { rows: page.rows, hasMore: page.hasMore, at: Date.now() });
    if (usable()) apply(page.rows, page.hasMore);
  } catch {
    if (usable()) patch(account, { failed: true });
  }
}

/** A burst of realtime events for one account is one request. */
export const OTHER_ACCOUNT_REFRESH_DELAY_MS = 1500;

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

const load = (list: string[], { force = false }: { force?: boolean } = {}) =>
  busy(async () => {
    // Cached rows first, so the list is on screen before any server answers.
    await Promise.all(list.map((account) => loadCached(account)));
    await Promise.all(list.map((account) => refreshAccount(account, { force })));
  });

export function openUnified(): void {
  if (!get(unifiedAvailable) || isVaultLocked()) return;
  unifiedTree.set(true);
  if (get(unifiedOpen)) return;
  unifiedOpen.set(true);
  void load(get(unifiedAccounts));
}

/**
 * The combined list gives way to something else. `keepTree`: to a folder
 * picked in the sidebar of every account, which stays as it is.
 */
export function closeUnified({ keepTree = false } = {}): void {
  if (!keepTree) unifiedTree.set(false);
  if (!get(unifiedOpen)) return;
  unifiedOpen.set(false);
  unifiedOpening.set('');
  parts.set({});
}

/** A folder of `account` is about to be opened from the sidebar of every account. */
export function keepUnifiedTreeFor(account: string): void {
  if (!sameAccount(account, get(currentAccount))) expectedSwitch = normalizeAccount(account);
}

/** Ask every included account again. */
export function refreshUnified(): Promise<void> {
  if (!usable()) return Promise.resolve();
  return load(get(unifiedAccounts), { force: true });
}

/** Older mail, from the accounts that hold the list back (accountsToLoadMore). */
export function loadMoreUnified(): Promise<void> {
  if (!usable()) return Promise.resolve();
  const current = get(currentAccount);
  const all = accountParts(get(parts), get(unifiedAccounts), current, get(liveInbox));
  const asked = new Set(accountsToLoadMore(all).map(normalizeAccount));
  return busy(() =>
    Promise.all(
      all
        .filter((part) => asked.has(normalizeAccount(part.account)))
        .map(async ({ account, loaded }) => {
          const state = stateOf(get(parts), account);
          // The page after the rows already here. One that overlaps them
          // (rows were removed since) is merged by id.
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
      switchQuietlyNextTo(target.account);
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
// (The sidebar of every account stays: the folder may have been picked there.)
mailbox.selectedFolder.subscribe((folder: string) => {
  if (folder && !sameFolderPath(folder, UNIFIED_FOLDER)) closeUnified({ keepTree: true });
});
mailbox.searchActive.subscribe((active: boolean) => {
  if (active) closeUnified({ keepTree: true });
});

// The account left behind stops being laid over by the mailbox's list, and
// its cache now holds whatever was done there.
let lastActive = get(currentAccount) || '';
currentAccount.subscribe((email: string) => {
  const previous = lastActive;
  lastActive = email || '';
  if (!previous || sameAccount(previous, email)) return;
  // Changed while it was on screen: a kept page of it is out of date.
  heads.delete(normalizeAccount(previous));
  if (!usable()) return;
  patch(previous, { head: null });
  void loadCached(previous);
});

// Accounts signed out leave the list; ones newly included are loaded. With
// one account left there is nothing to combine.
derived([accounts, unifiedAccounts], (values) => values).subscribe(([$accounts, $included]) => {
  if (!get(unifiedOpen) && !get(unifiedTree)) return;
  if (!accountsAllowUnified($accounts)) {
    closeUnified();
    return;
  }
  if (!get(unifiedOpen)) return;
  const signedIn = new Set(includedAccounts($accounts, []).map(normalizeAccount));
  const all = get(parts);
  for (const key of [...heads.keys()]) if (!signedIn.has(key)) heads.delete(key);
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
  globalThis.addEventListener('fe:vault-locked', () => {
    heads.clear();
    closeUnified();
  });

  // Mail changed in an account that is not on screen (websocket-updater).
  // Its kept page is dropped; while the list is open the account is asked
  // again, once for a burst of events.
  const pendingRefresh = new Map<string, ReturnType<typeof setTimeout>>();
  window.addEventListener('fe:other-account-mail', (event) => {
    const detail = (event as CustomEvent<{ account?: string; folders?: string[] }>).detail || {};
    const account = get(unifiedAccounts).find((email) => sameAccount(email, detail.account));
    if (!account) return;
    const key = normalizeAccount(account);
    void (async () => {
      let known: Array<{ path?: unknown; id?: unknown; _id?: unknown }> = [];
      if (detail.folders?.length) {
        try {
          known = await db.folders.where('account').equals(account).toArray();
        } catch {
          known = [];
        }
      }
      if (!eventTouchesInbox(detail.folders || [], known)) return;
      heads.delete(key);
      if (!usable() || pendingRefresh.has(key)) return;
      pendingRefresh.set(
        key,
        setTimeout(() => {
          pendingRefresh.delete(key);
          if (usable()) void refreshAccount(account, { force: true });
        }, OTHER_ACCOUNT_REFRESH_DELAY_MS),
      );
    })();
  });
}
