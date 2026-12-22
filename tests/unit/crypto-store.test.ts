/**
 * crypto-store vault tests.
 *
 * The app-lock vault derives a key-encryption-key from the user's PIN via
 * Argon2id and seals the data-encryption-key with libsodium
 * XChaCha20-Poly1305. Security-critical and previously at 0% coverage. Exercise
 * the REAL libsodium (no mocked crypto) end-to-end: PIN setup seals the DEK,
 * the right PIN re-derives the KEK and unseals it (a true encrypt→decrypt
 * round-trip of the DEK envelope), locking clears the key, and a wrong PIN is
 * rejected. Argon2id is intentionally slow, hence the per-test timeouts.
 *
 * NB: encryptValue(<string>) isn't asserted here — libsodium's `from_string`
 * yields a jsdom-realm Uint8Array that its `instanceof` checks reject under the
 * jsdom test environment. The DEK envelope (libsodium-native buffers) is the
 * meaningful crypto path and round-trips fine.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  changePin,
  disableLock,
  getSodium,
  setupWithPasskey,
  setupWithPin,
  unlockWithPasskey,
  unlockWithPin,
  lock,
  encryptValue,
  decryptValue,
  isEncrypted,
  isUnlocked,
  isVaultConfigured,
} from '../../src/utils/crypto-store.js';

// The database side has its own tests (idb-crypto-bridge.test.ts).
vi.mock('../../src/utils/db-crypto-bridge.js', () => ({
  syncDbCryptoState: async () => {},
  encryptAllIdbData: async () => {},
  decryptAllIdbData: async () => {},
}));

const PIN = '135790';

describe('crypto-store vault', () => {
  beforeAll(async () => {
    await setupWithPin(PIN); // seals a fresh DEK under the PIN-derived KEK
  }, 20_000);

  it('reports the vault configured + unlocked after setup', () => {
    expect(isVaultConfigured()).toBe(true);
    expect(isUnlocked()).toBe(true);
  });

  it('isEncrypted only flags encrypted-prefixed strings', () => {
    expect(isEncrypted('plain text')).toBe(false);
    expect(isEncrypted('\x00ENC\x01whatever')).toBe(true);
    expect(isEncrypted(42 as unknown as string)).toBe(false);
  });

  it('passes through null/undefined and non-encrypted values', () => {
    expect(encryptValue(null)).toBeNull();
    expect(encryptValue(undefined)).toBeUndefined();
    expect(decryptValue('not-encrypted')).toBe('not-encrypted');
  });

  it('locking clears the key and blocks encryption', () => {
    lock();
    expect(isUnlocked()).toBe(false);
    expect(() => encryptValue('x')).toThrow(/locked/i);
  });

  it('the right PIN re-derives the KEK and unseals the DEK (real round-trip)', async () => {
    lock();
    expect(isUnlocked()).toBe(false);
    const ok = await unlockWithPin(PIN);
    expect(ok).toBeTruthy();
    expect(isUnlocked()).toBe(true);
  }, 20_000);

  it('rejects a wrong PIN (DEK stays sealed)', async () => {
    lock();
    const ok = await unlockWithPin('000000');
    expect(ok).toBeFalsy();
    expect(isUnlocked()).toBe(false);
  }, 20_000);

  it('keeps the passkey unlock when the PIN changes', async () => {
    const sodium = await getSodium();
    // jsdom's TextEncoder makes arrays libsodium does not take as its own.
    const fromString = vi
      .spyOn(sodium, 'from_string')
      .mockImplementation((text: string) => sodium.from_hex(Buffer.from(text).toString('hex')));
    const prf = sodium.randombytes_buf(32);
    await unlockWithPin(PIN);
    await setupWithPasskey(prf);
    expect(await changePin(PIN, '864209')).toBe(true);

    lock();
    expect(await unlockWithPasskey(prf)).toBe(true);
    lock();
    expect(await unlockWithPin(PIN)).toBe(false);
    expect(await unlockWithPin('864209')).toBe(true);
    fromString.mockRestore();
  }, 60_000);

  // Last: it ends with App Lock off.
  it('turning the lock off decrypts every value, past one it cannot open', async () => {
    const sodium = await getSodium();
    const dek = sodium.from_base64(sessionStorage.getItem('webmail_lock_session_dek')!);
    // from_hex: libsodium accepts only byte arrays it made itself under jsdom.
    const seal = (text: string, key: Uint8Array) => {
      const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
      const box = sodium.crypto_secretbox_easy(
        sodium.from_hex(Buffer.from(text).toString('hex')),
        nonce,
        key,
      );
      return `\x00ENC\x01${sodium.to_base64(
        sodium.from_hex(sodium.to_hex(nonce) + sodium.to_hex(box)),
      )}`;
    };
    const names = ['a', 'b', 'c', 'd', 'e'].map((name) => `webmail_pgp_keys_${name}`);
    for (const name of names) localStorage.setItem(name, seal(`keys ${name}`, dek));
    // One sealed with a key that is gone, stored just before ones that open.
    const stored = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!);
    const first = stored.find((name) => names.includes(name))!;
    localStorage.setItem(first, seal('lost', sodium.crypto_secretbox_keygen()));

    await disableLock();

    for (const name of names) {
      expect(localStorage.getItem(name), name).toBe(name === first ? null : `keys ${name}`);
    }
    expect(isVaultConfigured()).toBe(false);
  });
});
