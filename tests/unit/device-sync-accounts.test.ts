/**
 * Pairing several accounts at once, on Forward Email and on other providers.
 *
 * What is guarded here: an account on another provider goes into the code
 * with its server settings (it used to be refused outright), the sender's
 * choice of accounts is the whole of what the code carries, a provider
 * sign-in token never leaves the device, the previous bundle version still
 * opens, and the import is reported account by account. The whole trip is
 * also run with every network API replaced by a trap: the code is the only
 * thing that moves.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';

beforeAll(() => {
  if (!globalThis.crypto?.subtle) {
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
  }
});

type Row = Record<string, unknown> & { email: string };

const localMap = new Map<string, string>();
let accountRows: Row[] = [];
let refuseAdd = new Set<string>();
const addSpy = vi.fn();
const setActiveSpy = vi.fn();

vi.mock('../../src/utils/storage.js', () => ({
  Local: {
    get: (key: string) => (localMap.has(key) ? localMap.get(key)! : null),
    set: (key: string, value: string) => localMap.set(key, value),
    remove: (key: string) => localMap.delete(key),
  },
  Accounts: {
    getAll: () => accountRows,
    add: (email: string, credentials: Record<string, unknown>, staySignedIn: boolean) => {
      addSpy(email, credentials, staySignedIn);
      if (refuseAdd.has(email)) return false;
      accountRows = [...accountRows.filter((a) => a.email !== email), { email, ...credentials }];
      return true;
    },
    setActive: (email: string) => {
      setActiveSpy(email);
      return true;
    },
  },
}));

vi.mock('../../src/utils/db', () => ({
  db: {
    meta: {
      where: () => ({ startsWith: () => ({ toArray: async () => [] }) }),
      put: async () => {},
    },
  },
}));

const { applyBundleImport, bundleEntries, collectBundle, listShareableAccounts, planBundleImport } =
  await import('../../src/utils/device-sync/bundle');
const { BUNDLE_VERSION, DeviceSyncError, openSealedBundle, sealBundle } =
  await import('../../src/utils/device-sync/seal');
const { FrameCollector, MAX_FRAMES, encodeFrames } =
  await import('../../src/utils/device-sync/frames');
import type { DeviceSyncBundle } from '../../src/utils/device-sync/types';

const SOURCE = { app: 'desktop' as const, os: 'macos', name: 'test-mbp' };
const INCLUDE = { account: true, pgp: true, settings: true };

const ALICE = 'alice@example.com';
const BOB = 'bob@example.org';
const CAROL = 'carol@example.net';
const DAVE = 'dave@example.com';

const BOB_IMAP = {
  host: 'imap.example.org',
  port: 993,
  security: 'tls',
  username: BOB,
  password: 'bob-imap-Pa55',
};
const BOB_SMTP = {
  host: 'smtp.example.org',
  port: 465,
  security: 'tls',
  username: BOB,
  password: 'bob-smtp-Pa55',
};
const CAROL_TOKEN = 'carol-refresh-token-0001';

const aliceRow = (): Row => ({ email: ALICE, aliasAuth: `${ALICE}:alice-Pa55`, apiKey: null });
const bobRow = (): Row => ({ email: BOB, kind: 'imap', imap: BOB_IMAP, smtp: BOB_SMTP });
const carolRow = (): Row => ({
  email: CAROL,
  kind: 'imap',
  imap: {
    host: 'imap.gmail.com',
    port: 993,
    security: 'tls',
    username: CAROL,
    password: '',
    auth: 'xoauth2',
  },
  oauth: { provider: 'google', refreshToken: CAROL_TOKEN },
});

const key = (letter: string) =>
  `-----BEGIN PGP PRIVATE KEY BLOCK-----\n${letter.repeat(8)}\n-----END PGP PRIVATE KEY BLOCK-----`;

/** The other device: nothing signed in, nothing stored. */
const moveToFreshDevice = () => {
  accountRows = [];
  localMap.clear();
  addSpy.mockClear();
  setActiveSpy.mockClear();
};

/** Seal, split into frames, collect in a scrambled order, open: the wire. */
const overTheWire = async (bundle: DeviceSyncBundle): Promise<DeviceSyncBundle> => {
  const { key: sealKey, sealed } = await sealBundle(bundle);
  const frames = encodeFrames({ sealed, key: sealKey });
  const collector = new FrameCollector();
  for (const frame of [...frames].reverse()) collector.accept(frame);
  const assembled = collector.assemble();
  return openSealedBundle(assembled.sealed, assembled.key);
};

beforeEach(() => {
  localMap.clear();
  accountRows = [aliceRow(), bobRow(), carolRow()];
  refuseAdd = new Set();
  addSpy.mockClear();
  setActiveSpy.mockClear();
});

describe('accounts on other providers', () => {
  it('puts an IMAP account in the code with its servers and password', async () => {
    // The regression: this account was refused with "No sign-in credentials"
    // because only alias passwords and API keys were ever looked for.
    const bundle = await collectBundle({ accounts: [BOB], include: INCLUDE, source: SOURCE });

    expect(bundle.v).toBe(2);
    const [entry] = bundleEntries(bundle);
    expect(entry.account).toEqual({ email: BOB, kind: 'imap', imap: BOB_IMAP, smtp: BOB_SMTP });
    // Nothing that would have Forward Email's API offered this password.
    expect(entry.account?.aliasAuth).toBeUndefined();
    expect(entry.account?.apiKey).toBeUndefined();
  });

  it('signs the receiving device in to the same servers, and never as a Forward Email account', async () => {
    const opened = await overTheWire(
      await collectBundle({ accounts: [BOB], include: INCLUDE, source: SOURCE }),
    );
    moveToFreshDevice();

    const plan = await planBundleImport(opened, { imapSupported: true });
    expect(plan).toMatchObject([{ email: BOB, status: 'new', server: 'imap.example.org' }]);
    expect(addSpy).not.toHaveBeenCalled();

    const { results, activatedAccount } = await applyBundleImport(plan);
    expect(results).toEqual([{ email: BOB, ok: true, added: true }]);
    expect(activatedAccount).toBe(BOB);
    expect(addSpy).toHaveBeenCalledWith(
      BOB,
      { kind: 'imap', imap: BOB_IMAP, smtp: BOB_SMTP },
      true,
    );
  });

  it('leaves a calendar that takes a provider token behind, in and out', async () => {
    const bearer = { url: 'https://dav.example.org/cal/', username: BOB, auth: 'bearer' };
    const contacts = { url: 'https://dav.example.org/card/', username: BOB, password: 'card-Pa55' };
    accountRows = [{ ...bobRow(), caldav: bearer, carddav: contacts }];
    const bundle = await collectBundle({ accounts: [BOB], include: INCLUDE, source: SOURCE });
    const [entry] = bundleEntries(bundle);
    expect(entry.account).toEqual({
      email: BOB,
      kind: 'imap',
      imap: BOB_IMAP,
      smtp: BOB_SMTP,
      carddav: contacts,
    });

    // One from a version that still sent it.
    entry.account!.caldav = bearer;
    moveToFreshDevice();
    await applyBundleImport(await planBundleImport(bundle, { imapSupported: true }));
    expect(addSpy).toHaveBeenCalledWith(
      BOB,
      { kind: 'imap', imap: BOB_IMAP, smtp: BOB_SMTP, carddav: contacts },
      true,
    );
  });

  it('leaves out an IMAP account on a device that cannot use one, and says why', async () => {
    const opened = await overTheWire(
      await collectBundle({ accounts: [ALICE, BOB], include: INCLUDE, source: SOURCE }),
    );
    moveToFreshDevice();

    const plan = await planBundleImport(opened, { imapSupported: false });
    expect(plan.map((item) => item.status)).toEqual(['new', 'skipped']);
    expect(plan[1].reason).toMatch(/other email providers/i);

    const { results } = await applyBundleImport(plan);
    expect(results[0]).toEqual({ email: ALICE, ok: true, added: true });
    expect(results[1]).toMatchObject({ email: BOB, ok: false, added: false });
    expect(addSpy).toHaveBeenCalledTimes(1);
  });

  it('refuses incoming server settings that are incomplete', async () => {
    const now = Math.floor(Date.now() / 1000);
    const bundle: DeviceSyncBundle = {
      v: 2,
      iat: now,
      exp: now + 180,
      src: SOURCE,
      accounts: [
        { email: DAVE, account: { email: DAVE, kind: 'imap', imap: { host: 'imap.example.com' } } },
      ],
    };
    moveToFreshDevice();

    const plan = await planBundleImport(bundle, { imapSupported: true });
    expect(plan).toMatchObject([{ email: DAVE, status: 'skipped' }]);
    await applyBundleImport(plan);
    expect(addSpy).not.toHaveBeenCalled();
  });

  it('never puts a provider sign-in token in the code', async () => {
    localMap.set(`pgp_keys_${CAROL}`, JSON.stringify([{ name: 'carol', value: key('C') }]));

    const bundle = await collectBundle({ accounts: [CAROL], include: INCLUDE, source: SOURCE });
    const [entry] = bundleEntries(bundle);

    expect(entry.email).toBe(CAROL);
    expect(entry.account).toBeUndefined();
    expect(entry.pgp?.keys).toHaveLength(1);
    expect(JSON.stringify(bundle)).not.toContain(CAROL_TOKEN);

    // The sender's list says so before the code is made.
    expect(listShareableAccounts().find((row) => row.email === CAROL)).toMatchObject({
      signIn: false,
      service: 'Gmail',
      pgpKeys: 1,
    });

    // On a device where the account is not signed in there is nothing to
    // attach the keys to, so it is left out with the reason.
    moveToFreshDevice();
    const plan = await planBundleImport(await overTheWire(bundle), { imapSupported: true });
    expect(plan).toMatchObject([{ email: CAROL, status: 'skipped' }]);
    expect(plan[0].reason).toMatch(/sign in to it on this device/i);
  });
});

describe('choosing accounts', () => {
  it('carries exactly the accounts chosen, in order, each with its own keys', async () => {
    accountRows.push({ email: DAVE, aliasAuth: `${DAVE}:dave-Pa55`, apiKey: null });
    localMap.set(`pgp_keys_${ALICE}`, JSON.stringify([{ name: 'alice', value: key('A') }]));
    localMap.set(`pgp_keys_${DAVE}`, JSON.stringify([{ name: 'dave', value: key('D') }]));
    localMap.set(`signature_${DAVE}`, 'Dave');

    const bundle = await collectBundle({
      accounts: [DAVE, BOB],
      include: INCLUDE,
      source: SOURCE,
    });

    const entries = bundleEntries(bundle);
    expect(entries.map((entry) => entry.email)).toEqual([DAVE, BOB]);
    expect(entries[0].pgp?.keys).toEqual([{ name: 'dave', value: key('D') }]);
    expect(entries[0].extras).toEqual({ signature: 'Dave' });
    expect(entries[1].pgp).toBeUndefined();

    const text = JSON.stringify(bundle);
    expect(text).not.toContain(ALICE);
    expect(text).not.toContain('alice-Pa55');
    expect(text).not.toContain(key('A'));
  });

  it('lists every signed-in account for the sender to choose from', () => {
    expect(listShareableAccounts()).toEqual([
      { email: ALICE, service: 'Forward Email', signIn: true, pgpKeys: 0 },
      { email: BOB, service: 'example.org', signIn: true, pgpKeys: 0 },
      { email: CAROL, service: 'Gmail', signIn: false, pgpKeys: 0 },
    ]);
  });

  it('names the account when one of several has no readable sign-in', async () => {
    accountRows.push({ email: DAVE });
    await expect(
      collectBundle({ accounts: [ALICE, DAVE], include: INCLUDE, source: SOURCE }),
    ).rejects.toMatchObject({ code: 'BAD_KEY', message: expect.stringContaining(DAVE) });
  });

  it('finds an account whose address is stored in another case', async () => {
    const bundle = await collectBundle({
      accounts: ['Alice@Example.com'],
      include: { account: true },
      source: SOURCE,
    });
    expect(bundle.account?.aliasAuth).toBe(`${ALICE}:alice-Pa55`);
  });
});

describe('bundle versions', () => {
  it('still writes version 1 for one Forward Email account, for phones not yet updated', async () => {
    const bundle = await collectBundle({ accounts: [ALICE], include: INCLUDE, source: SOURCE });
    expect(bundle.v).toBe(1);
    expect(bundle.accounts).toBeUndefined();
    expect(bundle.account).toEqual({
      email: ALICE,
      aliasAuth: `${ALICE}:alice-Pa55`,
      apiKey: null,
    });
  });

  it('opens a version 1 code and imports it', async () => {
    const now = Math.floor(Date.now() / 1000);
    const v1 = {
      v: 1,
      iat: now,
      exp: now + 180,
      src: SOURCE,
      account: { email: DAVE, aliasAuth: `${DAVE}:dave-Pa55`, apiKey: null },
      pgp: { keys: [{ name: 'dave', value: key('D') }], passphrases: { dave: 'pw' } },
    };
    const opened = await overTheWire(v1 as DeviceSyncBundle);
    moveToFreshDevice();

    const plan = await planBundleImport(opened);
    expect(plan).toMatchObject([{ email: DAVE, status: 'new' }]);
    const { activatedAccount } = await applyBundleImport(plan);
    expect(activatedAccount).toBe(DAVE);
    expect(JSON.parse(localMap.get(`pgp_keys_${DAVE}`)!)).toEqual([
      { name: 'dave', value: key('D') },
    ]);
  });

  it('applies a version 1 code without a sign-in to the account signed in here', async () => {
    const now = Math.floor(Date.now() / 1000);
    const v1 = { v: 1, iat: now, exp: now + 180, src: SOURCE, extras: { signature: 'Hello' } };
    accountRows = [aliceRow()];

    const plan = await planBundleImport(v1 as DeviceSyncBundle, { fallbackAccount: ALICE });
    expect(plan).toMatchObject([{ email: ALICE, status: 'existing' }]);
    await applyBundleImport(plan);
    expect(localMap.get(`signature_${ALICE}`)).toBe('Hello');
  });

  it('opens version 2 and refuses a version it does not know', async () => {
    expect(BUNDLE_VERSION).toBe(2);
    const v2 = await collectBundle({ accounts: [ALICE, BOB], include: INCLUDE, source: SOURCE });
    expect((await overTheWire(v2)).accounts).toHaveLength(2);

    const { key: sealKey, sealed } = await sealBundle({ ...v2, v: 3 });
    await expect(openSealedBundle(sealed, sealKey)).rejects.toMatchObject({
      code: 'UNSUPPORTED_VERSION',
    });
  });
});

describe('importing several accounts', () => {
  const sendAll = async () =>
    overTheWire(
      await collectBundle({ accounts: [ALICE, BOB, DAVE], include: INCLUDE, source: SOURCE }),
    );

  beforeEach(() => {
    accountRows.push({ email: DAVE, aliasAuth: `${DAVE}:dave-Pa55`, apiKey: null });
    localMap.set(`pgp_keys_${ALICE}`, JSON.stringify([{ name: 'alice', value: key('A') }]));
    localMap.set(`signature_${BOB}`, 'Bob');
  });

  it('adds every account and shows the first one', async () => {
    const opened = await sendAll();
    moveToFreshDevice();

    const plan = await planBundleImport(opened, { imapSupported: true });
    expect(plan.map((item) => [item.email, item.status])).toEqual([
      [ALICE, 'new'],
      [BOB, 'new'],
      [DAVE, 'new'],
    ]);
    // Planning writes nothing.
    expect(addSpy).not.toHaveBeenCalled();
    expect(localMap.size).toBe(0);

    const { results, activatedAccount } = await applyBundleImport(plan);
    expect(results.every((result) => result.ok && result.added)).toBe(true);
    expect(activatedAccount).toBe(ALICE);
    expect(setActiveSpy.mock.calls).toEqual([[ALICE]]);
    expect(accountRows.map((row) => row.email)).toEqual([ALICE, BOB, DAVE]);
    expect(JSON.parse(localMap.get(`pgp_keys_${ALICE}`)!)).toHaveLength(1);
    expect(localMap.get(`signature_${BOB}`)).toBe('Bob');
  });

  it('keeps the sign-in of an account already here and still merges its keys', async () => {
    const opened = await sendAll();
    moveToFreshDevice();
    accountRows = [{ email: ALICE, aliasAuth: `${ALICE}:newer-Pa55`, apiKey: null }];

    const plan = await planBundleImport(opened, { imapSupported: true });
    expect(plan.map((item) => item.status)).toEqual(['existing', 'new', 'new']);

    const { results, activatedAccount } = await applyBundleImport(plan);
    expect(results[0]).toEqual({ email: ALICE, ok: true, added: false });
    expect(addSpy.mock.calls.map((call) => call[0])).toEqual([BOB, DAVE]);
    expect(accountRows.find((row) => row.email === ALICE)?.aliasAuth).toBe(`${ALICE}:newer-Pa55`);
    expect(JSON.parse(localMap.get(`pgp_keys_${ALICE}`)!)).toHaveLength(1);
    // The first one added, not the one that was already here.
    expect(activatedAccount).toBe(BOB);
  });

  it('reports the account that could not be saved and still adds the rest', async () => {
    const opened = await sendAll();
    moveToFreshDevice();
    refuseAdd = new Set([ALICE]);

    const plan = await planBundleImport(opened, { imapSupported: true });
    const { results, activatedAccount } = await applyBundleImport(plan);

    expect(results[0]).toMatchObject({ email: ALICE, ok: false, added: false });
    expect(results[0].error).toMatch(/unlock/i);
    expect(results.slice(1)).toEqual([
      { email: BOB, ok: true, added: true },
      { email: DAVE, ok: true, added: true },
    ]);
    expect(activatedAccount).toBe(BOB);
    // Nothing of the account that failed was written.
    expect(localMap.has(`pgp_keys_${ALICE}`)).toBe(false);
  });

  it('imports an account listed twice only once', async () => {
    const opened = await sendAll();
    opened.accounts = [...(opened.accounts ?? []), ...(opened.accounts ?? [])];
    moveToFreshDevice();
    const plan = await planBundleImport(opened, { imapSupported: true });
    expect(plan.map((item) => item.email)).toEqual([ALICE, BOB, DAVE]);
  });
});

describe('frame limits', () => {
  /** Armor-sized text that does not compress, like real key material. */
  const bigKey = (bytes: number) => {
    const raw = new Uint8Array(bytes);
    for (let i = 0; i < bytes; i += 65536) crypto.getRandomValues(raw.subarray(i, i + 65536));
    return `-----BEGIN PGP PRIVATE KEY BLOCK-----\n${Buffer.from(raw).toString('base64')}\n-----END PGP PRIVATE KEY BLOCK-----`;
  };

  const withAccounts = (count: number, keyBytes: number) => {
    const emails = Array.from({ length: count }, (_, i) => `user${i + 1}@example.com`);
    accountRows = emails.map((email) => ({ email, aliasAuth: `${email}:Pa55-${email}` }));
    for (const email of emails) {
      // About the size of an armored RSA-4096 private key.
      localMap.set(
        `pgp_keys_${email}`,
        JSON.stringify([{ name: 'main', value: bigKey(keyBytes) }]),
      );
    }
    return emails;
  };

  it('fits ten accounts, each with a large private key', async () => {
    const emails = withAccounts(10, 5000);
    const bundle = await collectBundle({ accounts: emails, include: INCLUDE, source: SOURCE });
    const { key: sealKey, sealed } = await sealBundle(bundle);
    const frames = encodeFrames({ sealed, key: sealKey });

    expect(frames.length).toBeGreaterThan(1);
    expect(frames.length).toBeLessThan(MAX_FRAMES / 2);
    expect((await overTheWire(bundle)).accounts).toHaveLength(10);
  });

  it('says plainly when the choice is too much for one code', async () => {
    const emails = withAccounts(4, 40_000);
    const bundle = await collectBundle({ accounts: emails, include: INCLUDE, source: SOURCE });
    const { key: sealKey, sealed } = await sealBundle(bundle);

    let thrown: unknown;
    try {
      encodeFrames({ sealed, key: sealKey });
    } catch (cause) {
      thrown = cause;
    }
    expect(thrown).toBeInstanceOf(DeviceSyncError);
    expect((thrown as InstanceType<typeof DeviceSyncError>).code).toBe('TOO_LARGE');
    expect((thrown as Error).message).toMatch(/fewer accounts/i);
    expect((thrown as Error).message).toContain(String(MAX_FRAMES));
  });
});

describe('nothing leaves the device but the code', () => {
  const trap = (name: string) =>
    vi.fn(() => {
      throw new Error(`${name} was used during pairing`);
    });
  const fetchTrap = trap('fetch');
  const xhrTrap = trap('XMLHttpRequest');
  const socketTrap = trap('WebSocket');
  const beaconTrap = trap('sendBeacon');
  const eventSourceTrap = trap('EventSource');

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchTrap);
    vi.stubGlobal('XMLHttpRequest', xhrTrap);
    vi.stubGlobal('WebSocket', socketTrap);
    vi.stubGlobal('EventSource', eventSourceTrap);
    Object.defineProperty(navigator, 'sendBeacon', { value: beaconTrap, configurable: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('builds, moves and imports a code without touching a network API', async () => {
    localMap.set(`pgp_keys_${BOB}`, JSON.stringify([{ name: 'bob', value: key('B') }]));

    const opened = await overTheWire(
      await collectBundle({ accounts: [ALICE, BOB, CAROL], include: INCLUDE, source: SOURCE }),
    );
    moveToFreshDevice();
    const plan = await planBundleImport(opened, { imapSupported: true });
    const { results } = await applyBundleImport(plan);

    expect(results.map((result) => result.ok)).toEqual([true, true, false]);
    for (const spy of [fetchTrap, xhrTrap, socketTrap, beaconTrap, eventSourceTrap]) {
      expect(spy).not.toHaveBeenCalled();
    }
  });
});
