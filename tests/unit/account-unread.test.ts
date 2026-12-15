import { describe, it, expect, vi } from 'vitest';

const rowsByAccount: Record<string, unknown[]> = {};
vi.mock('../../src/utils/db', () => ({
  db: {
    folders: {
      where: () => ({
        equals: (account: string) => ({
          toArray: async () => {
            if (account === 'broken@example.com') throw new Error('db worker down');
            return rowsByAccount[account] || [];
          },
        }),
      }),
    },
  },
}));

const { inboxUnreadFrom, cachedInboxUnread, accountInitials, accountColor } =
  await import('../../src/utils/account-unread');

describe('inboxUnreadFrom', () => {
  it('reads the inbox count whichever field the backend used', () => {
    // Forward Email's API and an IMAP STATUS reply name it differently
    expect(inboxUnreadFrom([{ path: 'INBOX', unseen_count: 7 }])).toBe(7);
    expect(inboxUnreadFrom([{ path: 'Inbox', unread: 3 }])).toBe(3);
    expect(inboxUnreadFrom([{ path: 'INBOX', unseenCount: '12' }])).toBe(12);
  });

  it('counts only the inbox, not other folders', () => {
    expect(
      inboxUnreadFrom([
        { path: 'Archive', unread: 40 },
        { path: 'INBOX', unread: 2 },
      ]),
    ).toBe(2);
  });

  it('is 0 with no inbox, no count, or a count that is not a number', () => {
    expect(inboxUnreadFrom([])).toBe(0);
    expect(inboxUnreadFrom(null)).toBe(0);
    expect(inboxUnreadFrom([{ path: 'INBOX' }])).toBe(0);
    expect(inboxUnreadFrom([{ path: 'INBOX', unread: 'lots' }])).toBe(0);
    expect(inboxUnreadFrom([{ path: 'INBOX', unread: -1 }])).toBe(0);
  });
});

describe('cachedInboxUnread', () => {
  it('answers for every account, and 0 for one whose cache cannot be read', async () => {
    rowsByAccount['team@acme.test'] = [{ path: 'INBOX', unseen_count: 4 }];
    rowsByAccount['personal@example.org'] = [];
    expect(
      await cachedInboxUnread(['team@acme.test', 'personal@example.org', 'broken@example.com']),
    ).toEqual({ 'team@acme.test': 4, 'personal@example.org': 0, 'broken@example.com': 0 });
  });
});

describe('accountInitials', () => {
  it('uses the profile name when the account has one, as the Profile page does', () => {
    expect(accountInitials('shaun@forwardemail.net', 'Shaun Warman')).toBe('SW');
    expect(accountInitials('team@acme.test', '  Support  ')).toBe('SU');
  });

  it('never takes a letter from the domain', () => {
    // "SF" for shaun@forwardemail.net read as someone else's initials
    expect(accountInitials('shaun@forwardemail.net')).toBe('SH');
    expect(accountInitials('team@acme.test')).toBe('TE');
  });

  it('takes a letter from each word of a dotted or dashed address', () => {
    expect(accountInitials('alex.kim@example.com')).toBe('AK');
    expect(accountInitials('jo_ann-lee@example.com')).toBe('JA');
  });

  it('skips punctuation and keeps non-Latin letters', () => {
    expect(accountInitials('_xy@example.com')).toBe('XY');
    expect(accountInitials('émile@example.org')).toBe('ÉM');
  });

  it('never returns an empty avatar', () => {
    expect(accountInitials('')).toBe('?');
    expect(accountInitials('x@example.com')).toBe('X');
  });
});

describe('accountColor', () => {
  it('gives an address the same colour every time, whatever its case', () => {
    expect(accountColor('Team@Acme.test')).toBe(accountColor('team@acme.test'));
  });

  it('is always one of the palette colours', () => {
    for (const email of ['a@b.c', 'test@example.com', 'team@acme.test', 'x'.repeat(200)]) {
      expect(accountColor(email)).toMatch(/^#[0-9a-f]{6}$/);
    }
  });
});
