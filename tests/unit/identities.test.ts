/**
 * Other addresses an account on a custom mail server sends from.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ store: new Map<string, string>() }));

vi.mock('../../src/utils/storage.js', () => ({
  Local: {
    get: (key: string) => h.store.get(key) ?? null,
    set: (key: string, value: string) => (h.store.set(key, value), true),
    remove: (key: string) => void h.store.delete(key),
  },
}));

import {
  findIdentity,
  identitiesOf,
  listIdentities,
  saveIdentities,
  setHandedOverIdentities,
} from '../../src/utils/identities';

const ADA = 'ada@example.org';

beforeEach(() => {
  h.store.clear();
  setHandedOverIdentities(null);
});

describe('saving the other addresses of an account', () => {
  it('keeps the address, the name and where replies go', () => {
    saveIdentities(ADA, [
      { email: 'sales@example.org', name: 'Example Sales', replyTo: 'team@example.org' },
      { email: 'ada+lists@example.org' },
    ]);
    expect(listIdentities(ADA)).toEqual([
      { email: 'sales@example.org', name: 'Example Sales', replyTo: 'team@example.org' },
      { email: 'ada+lists@example.org' },
    ]);
    // Under the account's own key, which signing out removes.
    expect([...h.store.keys()]).toEqual(['identities_ada@example.org']);
  });

  it('is by account, however the account is spelled', () => {
    saveIdentities('Ada@Example.org', [{ email: 'sales@example.org' }]);
    expect(listIdentities(ADA)).toHaveLength(1);
    expect(listIdentities('grace@example.org')).toEqual([]);
  });

  it('drops what is not an address, a repeat, and the account itself', () => {
    const kept = saveIdentities(ADA, [
      { email: 'sales@example.org' },
      { email: 'SALES@example.org', name: 'Again' },
      { email: ADA, name: 'Me' },
      { email: 'not an address' },
      { email: 'two@at@example.org' },
      { email: 'Sales <sales2@example.org>' },
    ]);
    expect(kept).toEqual([{ email: 'sales@example.org' }]);
  });

  it('does not let a name or reply address start another header', () => {
    const [kept] = saveIdentities(ADA, [
      {
        email: 'sales@example.org',
        name: 'Sales\r\nBcc: eve@example.net',
        replyTo: 'a@b.c\r\nX: y',
      },
    ]);
    expect(kept.name).toBe('Sales Bcc: eve@example.net');
    expect(kept.replyTo).toBeUndefined();
  });

  it('removes the key when the last one is removed', () => {
    saveIdentities(ADA, [{ email: 'sales@example.org' }]);
    saveIdentities(ADA, []);
    expect(h.store.size).toBe(0);
  });

  it('reads nothing from a stored value that is not a list', () => {
    h.store.set('identities_ada@example.org', '{"email":"x@y.z"}');
    expect(listIdentities(ADA)).toEqual([]);
    h.store.set('identities_ada@example.org', 'not json');
    expect(listIdentities(ADA)).toEqual([]);
  });
});

describe('finding whose address one is', () => {
  beforeEach(() => {
    saveIdentities(ADA, [{ email: 'sales@example.org', name: 'Sales' }]);
    saveIdentities('work@example.net', [
      { email: 'sales@example.org' },
      { email: 'ops@example.net' },
    ]);
  });

  it('gives the account that sends it', () => {
    expect(findIdentity('OPS@example.net', [ADA, 'work@example.net'])).toEqual({
      account: 'work@example.net',
      identity: { email: 'ops@example.net' },
    });
  });

  it('prefers the account listed first when two have the address', () => {
    expect(findIdentity('sales@example.org', [ADA, 'work@example.net'])?.account).toBe(ADA);
    expect(findIdentity('sales@example.org', ['work@example.net', ADA])?.account).toBe(
      'work@example.net',
    );
  });

  it('is nothing for an address no listed account has', () => {
    expect(findIdentity('ops@example.net', [ADA])).toBeNull();
    expect(findIdentity('', [ADA])).toBeNull();
  });
});

describe('a compose window that cannot read storage', () => {
  it('uses what the main window handed it', () => {
    saveIdentities(ADA, [{ email: 'sales@example.org', name: 'Sales' }]);
    const handed = identitiesOf([ADA, 'grace@example.org']);
    expect(handed).toEqual({ [ADA]: [{ email: 'sales@example.org', name: 'Sales' }] });

    h.store.clear();
    setHandedOverIdentities(JSON.parse(JSON.stringify(handed)));
    expect(listIdentities(ADA)).toEqual([{ email: 'sales@example.org', name: 'Sales' }]);
    expect(findIdentity('sales@example.org', [ADA])?.account).toBe(ADA);
  });

  it('does not trust a handed list more than a stored one', () => {
    setHandedOverIdentities({
      [ADA]: [{ email: 'bad' }, { email: 'ok@example.org', name: 'a\nb' }],
    });
    expect(listIdentities(ADA)).toEqual([{ email: 'ok@example.org', name: 'a b' }]);
  });
});
