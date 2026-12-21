import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  pages: [] as Array<Record<string, unknown>>,
  rows: [] as unknown[],
}));
vi.mock('../../src/backends', () => ({
  getMailBackend: () => ({
    requestMessageList: async (query: Record<string, unknown>) => {
      h.pages.push(query);
      const page = Number(query.page);
      const limit = Number(query.limit);
      return h.rows.slice((page - 1) * limit, page * limit);
    },
  }),
}));

import { loadWholeConversation } from '../../src/utils/conversation-fill';

const row = (n: number, thread: string, subject = 'Re: Plan') => ({
  id: `m-${n}`,
  uid: n,
  subject,
  thread_id: thread,
  folder_path: 'INBOX',
  date: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(),
  from: 'a@example.com',
  flags: [],
});

describe('loadWholeConversation', () => {
  it('pages through the server and keeps only the same conversation, oldest first', async () => {
    h.pages = [];
    h.rows = [
      ...Array.from({ length: 230 }, (_, i) => row(i + 1, 'plan')),
      row(500, 'other', 'Re: Plan'),
    ];
    const known = [row(229, 'plan'), row(230, 'plan')] as never[];
    const whole = await loadWholeConversation(known, { account: 'a@example.com', folder: 'INBOX' });
    expect(whole).toHaveLength(230);
    expect(String(whole[0].id)).toBe('m-1');
    expect(whole.some((m) => String(m.id) === 'm-500')).toBe(false);
    expect(h.pages.map((p) => p.page)).toEqual([1, 2, 3]);
    expect(h.pages[0]).toMatchObject({ folder: 'INBOX', subject: 'Plan' });
  });

  it('gives back what it had when the reader moved on', async () => {
    h.rows = Array.from({ length: 10 }, (_, i) => row(i + 1, 'plan'));
    const known = [row(9, 'plan'), row(10, 'plan')] as never[];
    const whole = await loadWholeConversation(known, {
      account: 'a@example.com',
      folder: 'INBOX',
      isCurrent: () => false,
    });
    expect(whole).toBe(known);
  });
});
