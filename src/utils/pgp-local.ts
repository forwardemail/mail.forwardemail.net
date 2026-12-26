/**
 * The one reader and writer for locally stored PGP material.
 *
 * Keys live in `pgp_keys_{account}` (armored privates) and passphrases in
 * `pgp_passphrases_{account}`, KEYED BY THE KEY'S NAME. Both settingsStore's
 * LocalSettings and the QR pairing bundle read these; two independent parsers
 * of the same storage keys is how a shape change ends with the pairing bundle
 * quietly exporting stale or empty private keys to another device.
 */
import { Accounts, Local } from './storage.js';
import { sameAccount } from './account-scope';
import type { PgpKey } from '../types';

const activeAccount = (): string => Local.get('email') || 'default';

const parseJson = <T>(raw: string | null, fallback: T): T => {
  if (!raw) return fallback;
  try {
    const value = JSON.parse(raw);
    return value ?? fallback;
  } catch {
    return fallback;
  }
};

export function readPgpKeys(account?: string): PgpKey[] {
  const keys = parseJson<PgpKey[]>(Local.get(`pgp_keys_${account || activeAccount()}`), []);
  return Array.isArray(keys) ? keys : [];
}

/** False when they could not be saved (a sealed list this session cannot read). */
export function writePgpKeys(keys: PgpKey[], account?: string): boolean {
  return Local.set(`pgp_keys_${account || activeAccount()}`, JSON.stringify(keys || []));
}

export function readPgpPassphrases(account?: string): Record<string, string> {
  const passphrases = parseJson<Record<string, string>>(
    Local.get(`pgp_passphrases_${account || activeAccount()}`),
    {},
  );
  return passphrases && typeof passphrases === 'object' ? passphrases : {};
}

export function writePgpPassphrases(passphrases: Record<string, string>, account?: string): void {
  Local.set(`pgp_passphrases_${account || activeAccount()}`, JSON.stringify(passphrases || {}));
}

/** A key saved in one of the accounts signed in on this device. */
export interface AccountPgpKey {
  account: string;
  key: PgpKey;
}

/**
 * The keys of the other accounts signed in on this device. For offering one
 * to `account`, never for using it there: each account decrypts and signs
 * with its own keys only, so that nobody can learn from outside that two
 * addresses are the same person's. None while App Lock is locked.
 */
export function otherAccountsPgpKeys(account: string): AccountPgpKey[] {
  return (Accounts.getAll() as Array<{ email: string }>)
    .filter(({ email }) => email && !sameAccount(email, account))
    .flatMap(({ email }) =>
      readPgpKeys(email)
        .filter((key) => key?.value)
        .map((key) => ({ account: email, key })),
    );
}

/**
 * Copy a key, with its passphrase if one is saved, from one account to
 * another, under a name `to` does not use yet. Read from storage again, as it
 * may have been removed or locked away since it was offered: then, or when it
 * cannot be saved, the result is null.
 */
export function copyPgpKey({ account: from, key }: AccountPgpKey, to: string): PgpKey | null {
  if (!readPgpKeys(from).some((k) => k.name === key.name && k.value === key.value)) return null;
  const keys = readPgpKeys(to);
  const own = keys.find((k) => k.value === key.value);
  if (own) return own;
  const passphrases = readPgpPassphrases(to);
  const base = key.name || from;
  let name = base;
  for (let n = 2; name in passphrases || keys.some((k) => k.name === name); n += 1) {
    name = `${base} (${n})`;
  }
  const copy = { name, value: key.value };
  if (!writePgpKeys([...keys, copy], to)) return null;
  const passphrase = readPgpPassphrases(from)[key.name];
  if (passphrase) writePgpPassphrases({ ...passphrases, [name]: passphrase }, to);
  return copy;
}
