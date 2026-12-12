/**
 * Other addresses an account on a custom mail server can send from.
 *
 * A mailbox often answers to more than one address: aliases the server
 * delivers to it, or a shared address like support@. The server takes mail
 * from those addresses with the account's own sign-in, so an identity is no
 * more than a From line: an address, the name to show with it, and
 * optionally where replies should go. The message still goes out through the
 * account's outgoing server and its copy is filed in the account's Sent.
 *
 * They are kept on this device, under a key of the account's own that is
 * removed when the account is signed out (ACCOUNT_LOCAL_KEY_PREFIXES in
 * storage.js). A Forward Email account has none
 * here: its API takes a From address only with that address's own sign-in or
 * the domain's catch-all password (send-as.ts).
 */
import { normalizeEmail } from './address';
import { Local } from './storage.js';

export interface Identity {
  email: string;
  name?: string;
  replyTo?: string;
}

export const IDENTITIES_KEY_PREFIX = 'identities_';
const keyFor = (account: string) => `${IDENTITIES_KEY_PREFIX}${normalizeEmail(account)}`;
/** More than anyone keeps by hand, and a bound on what the From menu shows. */
export const IDENTITY_LIMIT = 30;

const ADDRESS_PATTERN = /^[^\s@<>(),;:"[\]\\]+@[^\s@<>(),;:"[\]\\]+\.[^\s@<>(),;:"[\]\\]+$/;

const cleanAddress = (value: unknown): string => {
  const address = String(value ?? '').trim();
  return ADDRESS_PATTERN.test(address) && address.length <= 254 ? address : '';
};

// A line break in a name would start another header.
const cleanName = (value: unknown): string =>
  String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 200);

type Stored = Record<string, Identity[]>;

// What the main window handed a compose window that cannot read storage
// itself (WebView2 keeps storage per window). See compose-window.ts.
let handedOver: Stored | null = null;

function clean(list: unknown, account: string): Identity[] {
  const out: Identity[] = [];
  const seen = new Set<string>([normalizeEmail(account)]);
  for (const entry of Array.isArray(list) ? list : []) {
    const email = cleanAddress((entry as Identity)?.email);
    const key = normalizeEmail(email);
    // The account's own address is already in the From menu.
    if (!email || seen.has(key)) continue;
    seen.add(key);
    const name = cleanName((entry as Identity)?.name);
    const replyTo = cleanAddress((entry as Identity)?.replyTo);
    out.push({ email, ...(name ? { name } : {}), ...(replyTo ? { replyTo } : {}) });
    if (out.length >= IDENTITY_LIMIT) break;
  }
  return out;
}

/** The identities of each of these accounts, to hand to a compose window. */
export function identitiesOf(accounts: string[]): Stored {
  const out: Stored = {};
  for (const account of accounts) {
    const identities = listIdentities(account);
    if (identities.length) out[normalizeEmail(account)] = identities;
  }
  return out;
}

/** Compose window: use what the main window read. */
export function setHandedOverIdentities(all: unknown): void {
  handedOver = all && typeof all === 'object' && !Array.isArray(all) ? (all as Stored) : null;
}

export function listIdentities(account: string | null | undefined): Identity[] {
  const key = normalizeEmail(account || '');
  if (!key) return [];
  if (handedOver) return clean(handedOver[key], key);
  try {
    return clean(JSON.parse(Local.get(keyFor(key)) || '[]'), key);
  } catch {
    return [];
  }
}

/**
 * Replace an account's identities. Returns what was kept: entries that are
 * not an address, repeat another, or are the account itself are dropped.
 */
export function saveIdentities(account: string, list: Identity[]): Identity[] {
  const key = normalizeEmail(account);
  if (!key) return [];
  const kept = clean(list, key);
  if (kept.length) Local.set(keyFor(key), JSON.stringify(kept));
  else Local.remove(keyFor(key));
  return kept;
}

/**
 * The identity an address is, among the accounts given, and the account it
 * belongs to. The first account listed wins when two have the same address.
 */
export function findIdentity(
  address: string | null | undefined,
  accounts: string[],
): { account: string; identity: Identity } | null {
  const wanted = normalizeEmail(address || '');
  if (!wanted) return null;
  for (const account of accounts) {
    const identity = listIdentities(account).find((i) => normalizeEmail(i.email) === wanted);
    if (identity) return { account, identity };
  }
  return null;
}
