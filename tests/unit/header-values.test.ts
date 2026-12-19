// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  pages: [] as number[],
  fail: false,
  raws: {} as Record<string, string>,
  imap: null as null | { asked: unknown[][]; fail: boolean },
}));

vi.mock('../../src/backends', () => ({
  getMailBackend: () =>
    h.imap
      ? {
          kind: 'imap',
          headerFields: async (ids: string[], names: string[]) => {
            h.imap!.asked.push([ids, names]);
            if (h.imap!.fail) throw new Error('unknown command');
            return new Map(
              ids.map((id) => [id, `X-Mailer: From ${id}\r\nList-Id: <l.example.test>\r\n\r\n`]),
            );
          },
        }
      : fe,
}));
const fe = {
  ...{
    kind: 'forwardemail',
    requestMessageList: async ({ page, limit }: { page: number; limit: number }) => {
      h.pages.push(page);
      if (h.fail) throw new Error('offline');
      // a folder of 400 messages, ids m0..m399 in list order
      return Array.from({ length: limit }, (_, i) => (page - 1) * limit + i)
        .filter((n) => n < 400)
        .map((n) => ({ id: `m${n}`, header_fields: { 'x-mailer': `Mailer ${n}` } }));
    },
  },
};
vi.mock('../../src/utils/db', () => ({
  db: {
    messageBodies: {
      get: async ([, id]: string[]) => (h.raws[id] ? { raw: h.raws[id] } : undefined),
    },
  },
}));

import { clearHeaderValues, headerValueOf, loadHeaderValues } from '../../src/utils/header-values';

const ids = (count: number) => Array.from({ length: count }, (_, i) => `m${i}`);

beforeEach(() => {
  clearHeaderValues();
  h.pages = [];
  h.fail = false;
  h.raws = {};
  h.imap = null;
});

describe('header column values', () => {
  it('asks only for the pages the new rows are on', async () => {
    await loadHeaderValues('me@example.test', 'INBOX', ids(50), ['x-mailer']);
    expect(h.pages).toEqual([1]);
    expect(headerValueOf('me@example.test', 'm49', 'x-mailer')).toBe('Mailer 49');
    // the list grew by a page: that page, not the ones above it again
    h.pages = [];
    await loadHeaderValues('me@example.test', 'INBOX', ids(350), ['x-mailer']);
    await loadHeaderValues('me@example.test', 'INBOX', ids(400), ['x-mailer']);
    expect(h.pages.slice(-1)).toEqual([8]);
    expect(h.pages).not.toContain(1);
    h.pages = [];
    await loadHeaderValues('me@example.test', 'INBOX', ids(400), ['x-mailer']);
    expect(h.pages).toEqual([]);
  });

  it('works through a long list, past its first 200 rows', async () => {
    await loadHeaderValues('me@example.test', 'INBOX', ids(400), ['x-mailer']);
    expect(headerValueOf('me@example.test', 'm399', 'x-mailer')).toBe('Mailer 399');
    expect(h.pages).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('asks again later for what it could not get, and reads what is saved here', async () => {
    h.fail = true;
    h.raws.m1 = 'X-Mailer: Saved\r\nSubject: x\r\n\r\nbody';
    await loadHeaderValues('me@example.test', 'INBOX', ids(3), ['x-mailer']);
    expect(headerValueOf('me@example.test', 'm1', 'x-mailer')).toBe('Saved');
    expect(headerValueOf('me@example.test', 'm0', 'x-mailer')).toBe('');
    h.fail = false;
    await loadHeaderValues('me@example.test', 'INBOX', ids(3), ['x-mailer']);
    expect(headerValueOf('me@example.test', 'm0', 'x-mailer')).toBe('Mailer 0');
  });

  it('asks an IMAP server for those fields of those messages', async () => {
    h.imap = { asked: [], fail: false };
    await loadHeaderValues('me@example.test', 'INBOX', ['a', 'b'], ['x-mailer', 'list-id']);
    expect(h.imap.asked).toEqual([
      [
        ['a', 'b'],
        ['x-mailer', 'list-id'],
      ],
    ]);
    expect(headerValueOf('me@example.test', 'b', 'x-mailer')).toBe('From b');
    expect(headerValueOf('me@example.test', 'a', 'list-id')).toBe('<l.example.test>');
    // a name the message has no field for, and one every object has
    expect(headerValueOf('me@example.test', 'a', 'x-other')).toBe('');
    expect(headerValueOf('me@example.test', 'a', 'constructor')).toBe('');
  });

  it('falls back to what is saved here when the engine cannot answer', async () => {
    h.imap = { asked: [], fail: true };
    h.raws.a = 'X-Mailer: Saved\r\n\r\nbody';
    await loadHeaderValues('me@example.test', 'INBOX', ['a', 'b'], ['x-mailer']);
    expect(headerValueOf('me@example.test', 'a', 'x-mailer')).toBe('Saved');
    expect(headerValueOf('me@example.test', 'b', 'x-mailer')).toBe('');
  });
});
