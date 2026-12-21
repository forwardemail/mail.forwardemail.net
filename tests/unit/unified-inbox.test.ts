import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getSettingDefinition } from '../../src/stores/settingsRegistry';
import { getEffectiveSettingValue, setSettingValue } from '../../src/stores/settingsStore';
import {
  accountInboxRows,
  accountsToLoadMore,
  eventTouchesInbox,
  fetchInboxPage,
  includedAccounts,
  mergeUnified,
  changeAccountRows,
  mergeSorted,
  normalizeExcluded,
  unifiedAvailable,
  unifiedRowKey,
  unifiedUnread,
  withAccountIncluded,
  type UnifiedRow,
} from '../../src/utils/unified-inbox';

const ALEX = 'alex@example.com';
const SUPPORT = 'support@example.org';
const SALES = 'Sales@example.org';
const ACCOUNTS = [{ email: ALEX }, { email: SUPPORT }, { email: SALES }];

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 9, 1, 12);

// A cached inbox row: `age` days old, so a smaller age is newer.
const row = (account: string, id: string, age: number, extra: Partial<UnifiedRow> = {}) =>
  ({
    id,
    account,
    folder: 'INBOX',
    date: NOW - age * DAY,
    subject: `${id}`,
    ...extra,
  }) as UnifiedRow;

const ids = (rows: UnifiedRow[]) => rows.map((r) => `${r.account}:${r.id}`);

describe('which accounts are in All inboxes', () => {
  it('includes every signed-in account until one is left out', () => {
    expect(includedAccounts(ACCOUNTS, [])).toEqual([ALEX, SUPPORT, SALES]);
    expect(includedAccounts(ACCOUNTS, undefined)).toEqual([ALEX, SUPPORT, SALES]);
    expect(includedAccounts(ACCOUNTS, [SUPPORT])).toEqual([ALEX, SALES]);
  });

  it('matches the account whatever case the setting or the sign-in used', () => {
    expect(includedAccounts(ACCOUNTS, ['sales@EXAMPLE.org'])).toEqual([ALEX, SUPPORT]);
    expect(normalizeExcluded([' Alex@Example.com ', ALEX, '', null, 7])).toEqual([ALEX]);
  });

  it('includes an account added after the setting was saved', () => {
    const later = [...ACCOUNTS, { email: 'new@example.com' }];
    expect(includedAccounts(later, [SUPPORT])).toContain('new@example.com');
  });

  it('ignores a setting that is not a list, and an account listed twice', () => {
    expect(includedAccounts(ACCOUNTS, 'support@example.org')).toEqual([ALEX, SUPPORT, SALES]);
    expect(includedAccounts([{ email: ALEX }, { email: 'ALEX@example.com' }, null], [])).toEqual([
      ALEX,
    ]);
  });

  it('takes an account out and puts it back', () => {
    const out = withAccountIncluded([], SALES, false);
    expect(out).toEqual(['sales@example.org']);
    expect(withAccountIncluded(out, SALES, false)).toEqual(['sales@example.org']);
    expect(withAccountIncluded(out, 'sales@example.org', true)).toEqual([]);
  });

  it('is offered with two accounts and not with one', () => {
    expect(unifiedAvailable([{ email: ALEX }])).toBe(false);
    expect(unifiedAvailable([])).toBe(false);
    expect(unifiedAvailable(null)).toBe(false);
    expect(unifiedAvailable([{ email: ALEX }, { email: SUPPORT }])).toBe(true);
    // The same account twice is still one account
    expect(unifiedAvailable([{ email: ALEX }, { email: 'Alex@Example.com' }])).toBe(false);
  });
});

describe('the setting', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('is kept on this device and leaves nobody out to begin with', () => {
    const def = getSettingDefinition('unified_inbox_excluded');
    expect(def?.scope).toBe('device');
    expect(def?.portable).not.toBe(true);
    expect(getEffectiveSettingValue('unified_inbox_excluded')).toEqual([]);
    expect(includedAccounts(ACCOUNTS, getEffectiveSettingValue('unified_inbox_excluded'))).toEqual([
      ALEX,
      SUPPORT,
      SALES,
    ]);
  });

  it('remembers an account left out, whichever account is on screen', async () => {
    await setSettingValue('unified_inbox_excluded', withAccountIncluded([], SALES, false), {
      account: ALEX,
    });
    const saved = getEffectiveSettingValue('unified_inbox_excluded', { account: SUPPORT });
    expect(saved).toEqual(['sales@example.org']);
    expect(includedAccounts(ACCOUNTS, saved)).toEqual([ALEX, SUPPORT]);
  });

  it('reads a damaged saved value as nobody left out', () => {
    localStorage.setItem('webmail_unified_inbox_excluded', '{not json');
    expect(includedAccounts(ACCOUNTS, getEffectiveSettingValue('unified_inbox_excluded'))).toEqual([
      ALEX,
      SUPPORT,
      SALES,
    ]);
  });
});

describe('the unread badge', () => {
  it('adds up the included accounts only', () => {
    const unread = { [ALEX]: 3, [SUPPORT]: 4, 'sales@example.org': 10 };
    expect(unifiedUnread(unread, [ALEX, SUPPORT, SALES])).toBe(17);
    expect(unifiedUnread(unread, [ALEX, SUPPORT])).toBe(7);
    expect(unifiedUnread(unread, [])).toBe(0);
  });

  it('counts an account with no number, or a bad one, as none', () => {
    expect(unifiedUnread({ [ALEX]: 2, [SUPPORT]: Number.NaN }, [ALEX, SUPPORT, SALES])).toBe(2);
    expect(unifiedUnread({ [ALEX]: -5 }, [ALEX])).toBe(0);
    expect(unifiedUnread(null, [ALEX])).toBe(0);
  });
});

describe("one account's rows", () => {
  it('drops rows of another account, another folder, or with no id', () => {
    const rows = accountInboxRows(ALEX, {
      cached: [
        row(ALEX, 'a1', 1),
        row(SUPPORT, 's1', 2),
        row(ALEX, 'a2', 3, { folder: 'Archive' }),
        row(ALEX, '', 4),
        { account: ALEX, folder: 'INBOX', date: NOW },
      ],
    });
    expect(ids(rows)).toEqual([`${ALEX}:a1`]);
  });

  it('removes a cached row the server no longer lists in the same window', () => {
    const rows = accountInboxRows(ALEX, {
      cached: [row(ALEX, 'a1', 1), row(ALEX, 'a2', 2), row(ALEX, 'a3', 3), row(ALEX, 'a4', 4)],
      // a new message arrived, a2 was deleted elsewhere, a4 is past the page
      head: [row(ALEX, 'a0', 0), row(ALEX, 'a1', 1), row(ALEX, 'a3', 3)],
    });
    expect(ids(rows)).toEqual([`${ALEX}:a0`, `${ALEX}:a1`, `${ALEX}:a3`, `${ALEX}:a4`]);
  });

  it('takes the newer copy of a row, so a message read elsewhere shows as read', () => {
    const rows = accountInboxRows(ALEX, {
      cached: [row(ALEX, 'a1', 1, { is_unread: true })],
      head: [row(ALEX, 'a1', 1, { is_unread: false })],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].is_unread).toBe(false);
  });

  it('shows only what the server listed when that is the whole inbox', () => {
    const rows = accountInboxRows(ALEX, {
      cached: [row(ALEX, 'a1', 1), row(ALEX, 'a2', 2)],
      head: [],
      headComplete: true,
    });
    expect(rows).toEqual([]);
  });

  it('adds older pages after the first, each message once', () => {
    const rows = accountInboxRows(ALEX, {
      head: [row(ALEX, 'a1', 1), row(ALEX, 'a2', 2)],
      older: [row(ALEX, 'a2', 2), row(ALEX, 'a3', 3)],
    });
    expect(ids(rows)).toEqual([`${ALEX}:a1`, `${ALEX}:a2`, `${ALEX}:a3`]);
  });
});

describe('merging the accounts', () => {
  it('orders mail from every account newest first', () => {
    const { rows, hasMore } = mergeUnified([
      { account: ALEX, rows: [row(ALEX, 'a1', 1), row(ALEX, 'a3', 3)], hasMore: false },
      { account: SUPPORT, rows: [row(SUPPORT, 's0', 0), row(SUPPORT, 's2', 2)], hasMore: false },
    ]);
    expect(ids(rows)).toEqual([`${SUPPORT}:s0`, `${ALEX}:a1`, `${SUPPORT}:s2`, `${ALEX}:a3`]);
    expect(hasMore).toBe(false);
  });

  it('keeps two messages with the same id in different accounts apart', () => {
    const { rows } = mergeUnified([
      { account: ALEX, rows: [row(ALEX, 'msg-3', 1)], hasMore: false },
      { account: SUPPORT, rows: [row(SUPPORT, 'msg-3', 2)], hasMore: false },
    ]);
    expect(ids(rows)).toEqual([`${ALEX}:msg-3`, `${SUPPORT}:msg-3`]);
    expect(unifiedRowKey(rows[0])).not.toBe(unifiedRowKey(rows[1]));
  });

  it('shows a message once when an account lists it twice', () => {
    const { rows } = mergeUnified([
      { account: ALEX, rows: [row(ALEX, 'a1', 1), row(ALEX, 'a1', 1)], hasMore: false },
    ]);
    expect(rows).toHaveLength(1);
  });

  it("never shows a row under an account that is not the row's own", () => {
    const { rows } = mergeUnified([
      { account: ALEX, rows: [row(ALEX, 'a1', 1), row(SUPPORT, 's1', 0)], hasMore: false },
    ]);
    expect(ids(rows)).toEqual([`${ALEX}:a1`]);
  });

  it('orders mail of the same minute the same way every time', () => {
    const parts = [
      { account: SUPPORT, rows: [row(SUPPORT, 'b', 1), row(SUPPORT, 'a', 1)], hasMore: false },
      { account: ALEX, rows: [row(ALEX, 'z', 1)], hasMore: false },
    ];
    const first = ids(mergeUnified(parts).rows);
    expect(first).toEqual([`${ALEX}:z`, `${SUPPORT}:a`, `${SUPPORT}:b`]);
    expect(ids(mergeUnified([...parts].reverse()).rows)).toEqual(first);
  });

  it('stops where an account with more to load runs out, so no mail is skipped', () => {
    const { rows, hasMore } = mergeUnified([
      // loaded down to 2 days ago, with older mail still on its server
      { account: ALEX, rows: [row(ALEX, 'a1', 1), row(ALEX, 'a2', 2)], hasMore: true },
      // everything it has, the oldest from last month
      { account: SUPPORT, rows: [row(SUPPORT, 's0', 0), row(SUPPORT, 's30', 30)], hasMore: false },
    ]);
    expect(ids(rows)).toEqual([`${SUPPORT}:s0`, `${ALEX}:a1`, `${ALEX}:a2`]);
    expect(hasMore).toBe(true);
  });

  it('has nothing to show for no accounts', () => {
    expect(mergeUnified([])).toEqual({ rows: [], hasMore: false });
  });
});

describe('"Load more" asks only the accounts that hold the list back', () => {
  it('asks the account whose loaded mail ends where the list stops', () => {
    // Alex: a busy inbox, a page of mail from the last two days.
    // Support: a quiet one, its page already goes back a month.
    const parts = [
      { account: ALEX, rows: [row(ALEX, 'a1', 1), row(ALEX, 'a2', 2)], hasMore: true },
      { account: SUPPORT, rows: [row(SUPPORT, 's0', 0), row(SUPPORT, 's30', 30)], hasMore: true },
    ];
    // Support's mail between 2 and 30 days old is loaded but not shown yet,
    // so a page of even older mail from it would only wait in memory.
    expect(accountsToLoadMore(parts)).toEqual([ALEX]);
  });

  it('asks every account whose loaded mail ends at the same point', () => {
    const parts = [
      { account: ALEX, rows: [row(ALEX, 'a2', 2)], hasMore: true },
      { account: SUPPORT, rows: [row(SUPPORT, 's2', 2)], hasMore: true },
    ];
    expect(accountsToLoadMore(parts)).toEqual([ALEX, SUPPORT]);
  });

  it('asks an account with more to load and nothing loaded, and never one with no more', () => {
    const parts = [
      { account: ALEX, rows: [row(ALEX, 'a1', 1)], hasMore: true },
      { account: SUPPORT, rows: [], hasMore: true },
      { account: SALES, rows: [row(SALES, 'x9', 9)], hasMore: false },
    ];
    expect(accountsToLoadMore(parts)).toEqual([ALEX, SUPPORT]);
  });

  it('asks nobody when no account has more', () => {
    expect(
      accountsToLoadMore([{ account: ALEX, rows: [row(ALEX, 'a1', 1)], hasMore: false }]),
    ).toEqual([]);
  });
});

describe("another account's realtime event and its inbox", () => {
  const FOLDERS = [
    { path: 'INBOX', id: '64a0000000000000000000a1' },
    { path: 'Archive', id: '64a0000000000000000000a2' },
  ];

  it('counts an event that names the inbox, by path or by its id, in any case', () => {
    expect(eventTouchesInbox(['INBOX'], FOLDERS)).toBe(true);
    expect(eventTouchesInbox(['inbox'], [])).toBe(true);
    expect(eventTouchesInbox(['64a0000000000000000000a1'], FOLDERS)).toBe(true);
    expect(eventTouchesInbox(['Archive', 'INBOX'], FOLDERS)).toBe(true);
  });

  it('leaves the inbox alone for an event about folders known to be others', () => {
    expect(eventTouchesInbox(['Archive'], FOLDERS)).toBe(false);
    expect(eventTouchesInbox(['64a0000000000000000000a2'], FOLDERS)).toBe(false);
  });

  it('counts an event that names no folder, or only an id not in the cached list', () => {
    expect(eventTouchesInbox([], FOLDERS)).toBe(true);
    expect(eventTouchesInbox(['64a00000000000000000ffff'], FOLDERS)).toBe(true);
    expect(eventTouchesInbox(['64a0000000000000000000a2'], [])).toBe(true);
  });

  it("goes by the path when the event has one, with or without the account's folders", () => {
    // An account never opened here has no cached folder list.
    expect(eventTouchesInbox(['Archive'], [])).toBe(false);
    expect(eventTouchesInbox(['64a00000000000000000ffff', 'Archive'], [])).toBe(false);
    expect(eventTouchesInbox(['64a00000000000000000ffff', 'INBOX'], [])).toBe(true);
  });
});

describe('refreshing an account goes through its own backend', () => {
  const serverRow = (id: string, minutes: number) => ({
    id,
    folder_path: 'INBOX',
    subject: `Subject ${id}`,
    from: [{ address: 'sender@example.org', name: 'Sender' }],
    date: new Date(NOW - minutes * 60_000).toISOString(),
    flags: [],
  });

  it("asks the account's backend for its inbox and stamps the rows with it", async () => {
    const alex = { requestMessageList: vi.fn(async () => [serverRow('a1', 1)]) };
    const support = { requestMessageList: vi.fn(async () => [serverRow('s1', 2)]) };
    const backendFor = vi.fn((account: string) => (account === ALEX ? alex : support));

    const page = await fetchInboxPage(SUPPORT, 1, backendFor);

    expect(backendFor).toHaveBeenCalledTimes(1);
    expect(backendFor).toHaveBeenCalledWith(SUPPORT);
    expect(alex.requestMessageList).not.toHaveBeenCalled();
    expect(support.requestMessageList).toHaveBeenCalledTimes(1);
    expect(support.requestMessageList.mock.calls[0][0]).toMatchObject({ folder: 'INBOX', page: 1 });
    expect(page?.rows.map((r) => [r.account, r.id, r.folder])).toEqual([[SUPPORT, 's1', 'INBOX']]);
    expect(page?.rows[0].is_unread).toBe(true);
    expect(page?.hasMore).toBe(false);
  });

  it('asks nobody when the account has no backend on this device', async () => {
    // A custom server's account in a browser: no IMAP engine, so no backend.
    const other = { requestMessageList: vi.fn(async () => [serverRow('x', 1)]) };
    const backendFor = vi.fn((account: string) => (account === ALEX ? other : null));

    expect(await fetchInboxPage(SUPPORT, 1, backendFor)).toBeNull();
    expect(other.requestMessageList).not.toHaveBeenCalled();
  });

  it('asks nobody when the account is not signed in to its backend', async () => {
    const backend = { isReady: () => false, requestMessageList: vi.fn(async () => []) };
    expect(await fetchInboxPage(ALEX, 1, () => backend)).toBeNull();
    expect(backend.requestMessageList).not.toHaveBeenCalled();
  });

  it('knows there is more when the page came back full', async () => {
    const full = Array.from({ length: 3 }, (_, i) => serverRow(`m${i}`, i));
    const backend = { requestMessageList: vi.fn(async () => full) };
    const page = await fetchInboxPage(ALEX, 2, () => backend, 3);
    expect(backend.requestMessageList.mock.calls[0][0]).toMatchObject({ page: 2, limit: 3 });
    expect(page?.hasMore).toBe(true);
    expect(page?.rows).toHaveLength(3);
  });
});

describe("a change made here is laid over an account's rows", () => {
  const rows = [
    row(SUPPORT, 'a', 1, { is_unread: true }),
    row(SUPPORT, 'b', 2),
    row(SUPPORT, 'c', 3),
  ];

  it('takes out the messages that left the inbox', () => {
    expect(ids(changeAccountRows(rows, SUPPORT, { removed: ['b'] }))).toEqual([
      `${SUPPORT}:a`,
      `${SUPPORT}:c`,
    ]);
  });

  it('lays the fields given over the row with that id, and keeps the other rows as they are', () => {
    const next = changeAccountRows(rows, SUPPORT, { rows: [{ id: 'a', is_unread: false }] });
    expect(next[0]).toMatchObject({ id: 'a', account: SUPPORT, subject: 'a', is_unread: false });
    expect(next[1]).toBe(rows[1]);
    expect(next[2]).toBe(rows[2]);
  });

  it('returns the same list when nothing changes, so nothing is drawn again', () => {
    expect(changeAccountRows(rows, SUPPORT, { removed: ['zzz'] })).toBe(rows);
    expect(changeAccountRows(rows, SUPPORT, { rows: [{ id: 'a', is_unread: true }] })).toBe(rows);
    // a change to a message that is not listed adds nothing by itself
    expect(changeAccountRows(rows, SUPPORT, { rows: [{ id: 'new', is_unread: true }] })).toBe(rows);
  });

  it('puts back a whole message whose move was undone, under its own account', () => {
    const back = { ...row(ALEX, 'd', 0), account: undefined } as UnifiedRow;
    const next = changeAccountRows(rows, SUPPORT, { rows: [back] }, { add: true });
    expect(next).toHaveLength(4);
    expect(next[3]).toMatchObject({ id: 'd', account: SUPPORT });
    // only a message of the inbox
    const elsewhere = { ...back, id: 'e', folder: 'Archive' };
    expect(changeAccountRows(rows, SUPPORT, { rows: [elsewhere] }, { add: true })).toBe(rows);
  });
});

describe('lists already in order are merged without sorting them again', () => {
  const byNumber = (a: number, b: number) => a - b;

  it('merges in order and keeps equal rows in the order of their lists', () => {
    expect(mergeSorted([[1, 4, 9], [2, 3, 10], [], [5]], byNumber)).toEqual([1, 2, 3, 4, 5, 9, 10]);
    const tagged = mergeSorted(
      [
        [
          { n: 1, from: 'a' },
          { n: 2, from: 'a' },
        ],
        [
          { n: 1, from: 'b' },
          { n: 2, from: 'b' },
        ],
      ],
      (x, y) => x.n - y.n,
    );
    expect(tagged.map((entry) => `${entry.n}${entry.from}`)).toEqual(['1a', '1b', '2a', '2b']);
  });

  it('compares each row a bounded number of times: five accounts of 20,000 rows', () => {
    const lists = Array.from({ length: 5 }, (_, account) =>
      Array.from({ length: 20_000 }, (_unused, i) => i * 5 + account),
    );
    let comparisons = 0;
    const merged = mergeSorted(lists, (a, b) => {
      comparisons += 1;
      return a - b;
    });
    expect(merged).toHaveLength(100_000);
    expect(merged.every((value, i) => value === i)).toBe(true);
    // at most (lists - 1) comparisons a row; a full sort needs about 17
    expect(comparisons).toBeLessThanOrEqual(100_000 * 4);
  });

  it('the merged list of five large inboxes is newest first, each account in its own order', () => {
    const accounts = [ALEX, SUPPORT, SALES, 'ops@example.net', 'hr@example.net'];
    const parts = accounts.map((account, a) => ({
      account,
      rows: Array.from({ length: 4000 }, (_unused, i) => row(account, `m${i}`, (i * 5 + a) / 1000)),
      hasMore: false,
    }));
    const { rows: merged } = mergeUnified(parts);
    expect(merged).toHaveLength(20_000);
    for (let i = 1; i < merged.length; i++) {
      expect(Number(merged[i - 1].date)).toBeGreaterThanOrEqual(Number(merged[i].date));
    }
  });
});
