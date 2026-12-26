/**
 * All inboxes, as stores (the logic is in utils/unified-inbox.ts).
 *
 * Nothing is read until the list is opened. Then each included account's
 * inbox comes from its own cache, and every account but the one on screen is
 * asked for its first page through its own backend. The account on screen is
 * not fetched: its mailbox is already keeping it current, and the list the
 * mailbox shows is laid over its cached rows.
 *
 * While it is open its rows are the message list's rows (listOverride), so
 * the list, its selection, its toolbar and the reader are the mailbox's own.
 * The account on screen does not change: a message is read, starred, moved
 * or deleted through the backend of the account it names, and the store
 * tells this file what changed (fe:account-mail-changed) so the row follows
 * at once.
 *
 * A search looks in every account of the list (listAccounts), and the list
 * stays open under its results, so clearing it brings the list back.
 *
 * The rows live in memory only. Nothing is written to any account's cache
 * here. They are kept while the list is closed, so coming back to it shows
 * them at once while each account is asked again, and dropped when an
 * account signs out or App Lock locks.
 */
import Dexie from 'dexie';
import { derived, get, readable, writable, type Readable } from 'svelte/store';
import { getMailBackend } from '../backends';
import { normalizeAccount, sameAccount } from '../utils/account-scope';
import { isVaultLocked } from '../utils/crypto-store.js';
import { db } from '../utils/db';
import { isDemoMode } from '../utils/demo-mode';
import {
  accountInboxRows,
  accountsToLoadMore,
  changeAccountRows,
  eventTouchesInbox,
  fetchInboxPage,
  includedAccounts,
  mergeSorted,
  mergeUnified,
  normalizeExcluded,
  unifiedAvailable as accountsAllowUnified,
  UNIFIED_FOLDER,
  UNIFIED_PAGE_SIZE,
  withAccountIncluded,
  type UnifiedPart,
  type UnifiedRow,
} from '../utils/unified-inbox';
import { compareBy } from '../utils/sort-order';
import { normalizeSortDate } from '../utils/message-sort';
import { otherAccountFolders } from './folderStore';
import {
  accounts,
  currentAccount,
  setAccountSnapshotSource,
  switchRequestedAt,
} from './mailboxActions';
import { sameFolderPath } from './mailbox-store-helpers';
import { mailboxStore } from './mailboxStore';
import { listAccounts, listOverride } from './messageStore';
import { getEffectiveSettingValue, localSettingsVersion, setSettingValue } from './settingsStore';
import { sortOrder } from './viewStore';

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

// Rows fetched or read from a cache, with the changes still on their way to
// the account's server laid over them: a page listed before a message was
// archived must not bring it back.
const project = (account: string, rows: UnifiedRow[]) =>
  mailboxStore.actions.projectRows(rows, UNIFIED_FOLDER, account);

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
    sortOrder,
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
    $sortOrder,
  ]): LiveInbox => {
    if (!sameFolderPath($folder, UNIFIED_FOLDER)) return null;
    // A filtered or re-sorted list is not the top of the inbox.
    if ($search || $unread || $starred || $attachments || $sortOrder !== 'newest') return null;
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

// One account's rows are put together again only when that account changed:
// new mail in one of five accounts leaves the other four as they were.
const builtParts = new Map<string, { state: unknown; live: unknown; part: AccountPart }>();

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
    const key = normalizeAccount(account);
    const built = builtParts.get(key);
    if (built && built.state === state && built.live === live) return built.part;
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
    const part = {
      account,
      rows: live ? project(account, rows) : rows,
      hasMore,
      loaded: rows.length,
    };
    builtParts.set(key, { state, live, part });
    return part;
  });
}

/**
 * Sorted by anything but the date (a column of the table view, the sort
 * menu), the list covers every account's whole cached inbox: each account's
 * first rows in that order come from its cache, which the database worker
 * sorts, and are merged. `sortedLimit` grows as the list is scrolled.
 */
const sorted = writable<{ order: string; rows: UnifiedRow[]; hasMore: boolean } | null>(null);
let sortedLimit = UNIFIED_PAGE_SIZE;
let sortedRun = 0;

const dateOf = (row: UnifiedRow) => normalizeSortDate(row?.dateMs ?? row?.date);

async function loadSorted(): Promise<void> {
  const order = get(sortOrder);
  const run = ++sortedRun;
  if (!get(unifiedOpen) || order === 'newest') {
    sorted.set(null);
    return;
  }
  const limit = sortedLimit;
  const included = get(unifiedAccounts);
  const compare = compareBy(order, dateOf);
  const loaded = accountParts(get(parts), included, get(currentAccount), get(liveInbox));
  const lists = await Promise.all(
    included.map(async (account, index) => {
      let cached: UnifiedRow[] = [];
      try {
        cached = project(
          account,
          ((await db.messages.sortedPage('[account+folder]', [account, UNIFIED_FOLDER], {
            order,
            offset: 0,
            limit: limit + 1,
          })) as UnifiedRow[]) || [],
        );
      } catch {
        cached = [];
      }
      // An account whose inbox is not all cached here (one never opened on
      // this device) still has the rows the list loaded from its server.
      const known = new Set(cached.map((row) => String(row.id)));
      const extra = loaded[index].rows.filter((row) => !known.has(String(row.id)));
      return extra.length ? [...cached, ...extra].sort(compare) : cached;
    }),
  );
  if (run !== sortedRun || !usable()) return;
  const merged = mergeSorted(lists, compare);
  sorted.set({
    order,
    rows: merged.slice(0, limit),
    hasMore: lists.some((rows) => rows.length > limit),
  });
}

/** The merged list, and whether older mail can be loaded. Empty while closed. */
export const unifiedList: Readable<{ rows: UnifiedRow[]; hasMore: boolean }> = derived(
  [unifiedOpen, parts, unifiedAccounts, currentAccount, liveInbox, sortOrder, sorted],
  ([$open, $parts, $included, $current, $live, $sortOrder, $sorted]) => {
    if (!$open) return { rows: [], hasMore: false };
    if ($sortOrder !== 'newest' && $sorted?.order === $sortOrder) {
      return { rows: $sorted.rows, hasMore: $sorted.hasMore };
    }
    return mergeUnified(accountParts($parts, $included, $current, $live));
  },
);

/** Accounts whose last refresh failed, so the list can say so. */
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

async function loadCached(account: string, limit?: number) {
  // As many rows as are already shown for it, so a row scrolled to stays.
  const before = stateOf(get(parts), account);
  const wanted = limit ?? Math.max(UNIFIED_PAGE_SIZE, before?.cached.length || 0);
  const cached = project(account, await readCachedInbox(account, wanted));
  if (!usable()) return;
  const known = stateOf(get(parts), account);
  const hasMore = known?.head ? known.hasMore : cached.length >= wanted;
  // Reopened with nothing changed: the list on screen stays as it is, so a
  // row checked or opened right away is not drawn again under the click.
  if (known && known.hasMore === hasMore && sameRows(known.cached, cached)) return;
  patch(account, { cached, hasMore });
}

const sameValue = (a: unknown, b: unknown) =>
  a === b ||
  (typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b));

const sameRows = (a: UnifiedRow[], b: UnifiedRow[]) =>
  a.length === b.length &&
  a.every((row, i) => {
    const other = b[i] as Record<string, unknown>;
    const keys = Object.keys(row);
    return (
      keys.length === Object.keys(other).length &&
      keys.every((key) => sameValue((row as Record<string, unknown>)[key], other[key]))
    );
  });

/**
 * First pages from other accounts' servers, kept while the list is closed so
 * opening it again does not ask every account again. An account's realtime
 * events drop its page (see fe:other-account-mail below); an account with no
 * realtime connection (a custom server) is asked again after HEAD_KEPT_MS.
 */
const HEAD_KEPT_MS = 60_000;
const heads = new Map<string, number>();

async function refreshAccount(account: string, { force = false }: { force?: boolean } = {}) {
  // The mailbox keeps the account on screen current.
  if (sameAccount(account, get(currentAccount))) return;
  const key = normalizeAccount(account);
  const at = heads.get(key);
  if (!force && at && Date.now() - at < HEAD_KEPT_MS && stateOf(get(parts), account)?.head) return;
  try {
    const page = await fetchInboxPage(account, 1, getMailBackend);
    if (!page) return;
    heads.set(key, Date.now());
    if (!usable()) return;
    const state = stateOf(get(parts), account);
    // Older pages already loaded stay: new mail arriving must not take away
    // the mail the user scrolled down to.
    patch(account, {
      head: project(account, page.rows),
      hasMore: state?.older.length ? Boolean(state.hasMore) : page.hasMore,
      failed: false,
    });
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
    void loadFolders(list);
    await Promise.all([
      ...list.map((account) => refreshAccount(account, { force })),
      get(sortOrder) === 'newest' ? null : loadSorted(),
    ]);
  });

/**
 * The folders of the accounts that are not on screen, for the sidebar and
 * for moving their mail: what each one's cache holds, or, for an account
 * never opened on this device, what its own server lists (nothing is
 * written to its cache).
 */
async function loadFolders(list: string[]): Promise<void> {
  const current = get(currentAccount);
  const entries = await Promise.all(
    list
      .filter((account) => !sameAccount(account, current))
      .map(async (account) => {
        let rows: unknown[] = await db.folders
          .where('account')
          .equals(account)
          .toArray()
          .catch(() => []);
        if (!rows.length) {
          rows = await (getMailBackend(account)?.listFolders?.() ?? Promise.resolve([])).catch(
            () => [],
          );
        }
        const built = mailboxStore.actions.buildFolderList?.(rows as never) || rows;
        return [normalizeAccount(account), built as never] as const;
      }),
  );
  if (isVaultLocked()) return;
  otherAccountFolders.update((all) => ({ ...all, ...Object.fromEntries(entries) }));
}

// When the list was last opened. An account switch asked for before that
// (still finishing when All inboxes was picked) does not close it.
let openedAt = 0;
export const unifiedOutlivesSwitch = (): boolean =>
  get(unifiedOpen) && openedAt > switchRequestedAt;

export function openUnified(): void {
  if (!get(unifiedAvailable) || isVaultLocked()) return;
  unifiedTree.set(true);
  // (picked again while an account switch finishes: it stays open after it)
  openedAt = performance.now();
  if (get(unifiedOpen)) {
    // Picked again with a search on: back to the whole list.
    if (searchOn()) mailboxStore.actions.selectFolder(UNIFIED_FOLDER, { endSearch: true });
    return;
  }
  // The account on screen shows its inbox underneath, unfiltered, which is
  // where its rows in the list come from.
  if (!sameFolderPath(get(mailbox.selectedFolder), UNIFIED_FOLDER) || get(mailbox.searchActive)) {
    mailboxStore.actions.selectFolder(UNIFIED_FOLDER, { endSearch: true });
  }
  sortedLimit = UNIFIED_PAGE_SIZE;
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
  sorted.set(null);
  if (!searchOn()) return;
  // The search stays, in the account on screen alone. (A folder picked runs
  // it again itself.)
  keepResultsOf([get(currentAccount)]);
  if (!keepTree && !isVaultLocked()) {
    void mailboxStore.actions.searchMessages(get(mailbox.query) || '');
  }
}

const searchOn = () => get(mailbox.searchActive) || get(mailbox.searching);

/** Drops the search results of every account but these. */
function keepResultsOf(kept: string[]): void {
  mailbox.searchResults.update((rows) => {
    const own = rows.filter((row) => kept.some((account) => sameAccount(row.account, account)));
    return own.length === rows.length ? rows : own;
  });
}

/** A folder of `account` is about to be opened from the sidebar of every account. */
export function keepUnifiedTreeFor(account: string): void {
  if (!sameAccount(account, get(currentAccount))) expectedSwitch = normalizeAccount(account);
}

/** Ask every included account again, or only `account`. */
export function refreshUnified(account?: string): Promise<void> {
  if (!usable()) return Promise.resolve();
  return load(account ? [account] : get(unifiedAccounts), { force: true });
}

// Older mail is being fetched. A refresh of the accounts' first pages going on
// at the same time does not hold it up, and two of these do not overlap.
let loadingMore: Promise<void> | null = null;

/** Older mail, from the accounts that hold the list back (accountsToLoadMore). */
export function loadMoreUnified(): Promise<void> {
  if (!usable()) return Promise.resolve();
  if (loadingMore) return loadingMore;
  loadingMore = loadOlder().finally(() => {
    loadingMore = null;
  });
  return loadingMore;
}

function loadOlder(): Promise<void> {
  if (get(sortOrder) !== 'newest') {
    sortedLimit += UNIFIED_PAGE_SIZE;
    return loadSorted();
  }
  const current = get(currentAccount);
  const all = accountParts(get(parts), get(unifiedAccounts), current, get(liveInbox));
  const asked = new Set(accountsToLoadMore(all).map(normalizeAccount));
  return Promise.all(
    all
      .filter((part) => asked.has(normalizeAccount(part.account)))
      .map(async ({ account, loaded }) => {
        // The page after the rows already here. One that overlaps them
        // (rows were removed since) is merged by id.
        const next = Math.floor(loaded / UNIFIED_PAGE_SIZE) + 1;
        try {
          const page = await fetchInboxPage(account, next, getMailBackend);
          if (!usable()) return;
          if (page) {
            patch(account, {
              // (read now: a row may have left while the page was on its way)
              older: [
                ...(stateOf(get(parts), account)?.older || []),
                ...project(account, page.rows),
              ],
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
        const cached = project(account, await readCachedInbox(account, limit));
        if (usable()) patch(account, { cached, hasMore: cached.length >= limit });
      }),
  ).then(() => undefined);
}

// An account whose folder was picked in the sidebar of every account: the
// switch to it keeps that sidebar.
let expectedSwitch = '';

/** Settings: put an account in the list or take it out. */
export function setUnifiedIncluded(email: string, included: boolean): Promise<boolean> {
  return setSettingValue(
    'unified_inbox_excluded',
    withAccountIncluded(get(unifiedExcluded), email, included),
  );
}

// An account switched to from here is drawn at once from what the list holds
// for it (its folders and newest rows); its cache and server follow.
setAccountSnapshotSource((account) => {
  const state = stateOf(get(parts), account);
  const folders = get(otherAccountFolders)[normalizeAccount(account)];
  if (!state || !folders?.length) return null;
  const [part] = accountParts(get(parts), [account], get(currentAccount), get(liveInbox));
  return { folders, messages: part.rows.slice(0, UNIFIED_PAGE_SIZE) };
});

// The message list shows these rows while the list is open.
unifiedList.subscribe(({ rows }) => {
  listOverride.set(get(unifiedOpen) ? (rows as never) : null);
});
derived([unifiedOpen, unifiedAccounts], ([$open, $included]) =>
  $open ? $included : null,
).subscribe((included) => listAccounts.set(included));

// Another folder takes the list's place.
// (The sidebar of every account stays: the folder may have been picked there.)
mailbox.selectedFolder.subscribe((folder: string) => {
  if (folder && !sameFolderPath(folder, UNIFIED_FOLDER)) closeUnified({ keepTree: true });
});
sortOrder.subscribe(() => {
  if (!get(unifiedOpen)) return;
  sortedLimit = UNIFIED_PAGE_SIZE;
  void loadSorted();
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
  if (stateOf(get(parts), previous)) patch(previous, { head: null });
  if (usable()) void loadCached(previous);
});

const forget = () => {
  heads.clear();
  builtParts.clear();
  parts.set({});
  otherAccountFolders.set({});
};

// Accounts signed out leave the list; ones newly included are loaded. With
// one account left there is nothing to combine.
derived([accounts, unifiedAccounts], (values) => values).subscribe(([$accounts, $included]) => {
  const signedIn = new Set(includedAccounts($accounts, []).map(normalizeAccount));
  const all = get(parts);
  for (const key of [...heads.keys()]) if (!signedIn.has(key)) heads.delete(key);
  for (const key of [...builtParts.keys()]) if (!signedIn.has(key)) builtParts.delete(key);
  if (Object.keys(all).some((key) => !signedIn.has(key))) {
    parts.set(Object.fromEntries(Object.entries(all).filter(([key]) => signedIn.has(key))));
    otherAccountFolders.update((lists) =>
      Object.fromEntries(Object.entries(lists).filter(([key]) => signedIn.has(key))),
    );
  }
  if (!get(unifiedOpen) && !get(unifiedTree)) return;
  if (!accountsAllowUnified($accounts)) {
    closeUnified();
    return;
  }
  if (!get(unifiedOpen)) return;
  const missing = $included.filter((account) => !stateOf(get(parts), account));
  if (missing.length && usable()) void load(missing);
  // (an account left out, or signed out, leaves the results of a search too)
  if (get(mailbox.searchActive)) keepResultsOf($included);
  if (get(sortOrder) !== 'newest') void loadSorted();
});

if (typeof window !== 'undefined') {
  // A switch to another account (the rail, a shortcut, a notification) goes
  // to that account's own inbox. Nothing in the list itself switches.
  window.addEventListener('fe:account-switched', (event) => {
    const email = (event as CustomEvent<{ email?: string }>).detail?.email || '';
    if (expectedSwitch && expectedSwitch === normalizeAccount(email)) {
      expectedSwitch = '';
      if (get(unifiedTree)) void loadFolders(get(unifiedAccounts));
      return;
    }
    if (unifiedOutlivesSwitch()) {
      // The account underneath changed: its rows come from its own list now.
      void loadFolders(get(unifiedAccounts));
      return;
    }
    closeUnified();
  });
  // Locked: nothing of anyone's mail stays in memory here.
  globalThis.addEventListener('fe:vault-locked', () => {
    if (get(unifiedOpen) && searchOn()) {
      mailbox.query.set('');
      mailbox.searchActive.set(false);
      mailbox.searchResults.set([]);
    }
    closeUnified();
    forget();
  });

  // A message of an account was changed here (mailboxStore tells): its row
  // follows now, in the rows kept for the account, whichever is on screen.
  window.addEventListener('fe:account-mail-changed', (event) => {
    const detail =
      (
        event as CustomEvent<{
          account?: string;
          removed?: unknown[];
          rows?: UnifiedRow[];
          reload?: boolean;
        }>
      ).detail || {};
    const account = get(unifiedAccounts).find((email) => sameAccount(email, detail.account));
    if (!account) return;
    const state = stateOf(get(parts), account);
    if (state && (detail.removed?.length || detail.rows?.length)) {
      const change = (rows: UnifiedRow[], add = false) =>
        changeAccountRows(rows, account, detail, { add });
      const next = {
        // (a message moved back to the inbox, an undo, is listed again: in
        // the server's page too, or the page would say it is still away)
        cached: change(state.cached, true),
        head: state.head && change(state.head, true),
        older: change(state.older),
      };
      if (next.cached !== state.cached || next.head !== state.head || next.older !== state.older) {
        patch(account, next);
      }
    }
    if (detail.reload && usable()) {
      void loadCached(account).then(() => refreshAccount(account, { force: true }));
    }
    if (get(sorted)) void loadSorted();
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
