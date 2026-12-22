import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const kData = Symbol('data');

const SEALED_MARK = 'forwardemail-sealed-v1';

/** Whether a storage file's text is sealed (seal()). */
export function isSealed(text: string): boolean {
  return text.startsWith(`{"${SEALED_MARK}"`);
}

/** `text` sealed with `key` (32 bytes): AES-256-GCM, as one line of JSON. */
export function seal(text: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return JSON.stringify({
    [SEALED_MARK]: {
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    },
  });
}

/** The text seal() was given. Throws when the key is not the one it was sealed with. */
export function unseal(sealed: string, key: Buffer): string {
  const { iv, tag, data } = (JSON.parse(sealed) as Record<string, Record<string, string>>)[
    SEALED_MARK
  ];
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString(
    'utf8',
  );
}

/**
 * Web Storage backed by a JSON file, so `localStorage` survives between runs
 * the way it does in a browser profile. The file is private to the user
 * (0600) because the webmail keeps its session in localStorage.
 *
 * Writes are coalesced and flushed synchronously on exit, so a burst of
 * setItem() calls costs one write.
 *
 * With a key the file is written sealed (seal() above). The client turns
 * that on when an account at another provider is added, with a key the
 * system's keychain holds (engine.ts), so that account's password is never
 * on disk as it is.
 */
export class FileStorage {
  [kData]: Map<string, string>;
  #file: string | null;
  #key: Buffer | null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  /** Whether something was changed since the file was last written. */
  #changed = false;

  constructor(file: string | null, key: Buffer | null = null) {
    this.#file = file;
    this.#key = key;
    this[kData] = new Map();
    if (file) {
      try {
        const text = fs.readFileSync(file, 'utf8');
        // (a sealed file is only opened with its key: app.ts gets it first)
        const parsed = JSON.parse(isSealed(text) && key ? unseal(text, key) : text);
        if (parsed && typeof parsed === 'object') {
          for (const [key, value] of Object.entries(parsed)) {
            this[kData].set(key, String(value));
          }
        }
      } catch {
        // missing or unreadable file starts empty, like a fresh profile
      }

      // Only what is still unsaved: another client (a second window, or the
      // instance that replaced this one) may have written the file since.
      process.once('exit', () => {
        if (this.#changed) this.flush();
      });
    }
  }

  get length(): number {
    return this[kData].size;
  }

  /** Whether the file is written sealed. */
  get sealed(): boolean {
    return this.#key !== null;
  }

  /** Write the file sealed with `key` from now on, starting now. */
  seal(key: Buffer): void {
    this.#key = key;
    this.flush();
  }

  key(index: number): string | null {
    return [...this[kData].keys()][index] ?? null;
  }

  getItem(key: string): string | null {
    const value = this[kData].get(String(key));
    return value === undefined ? null : value;
  }

  setItem(key: string, value: unknown): void {
    this[kData].set(String(key), String(value));
    this.#schedule();
  }

  removeItem(key: string): void {
    if (this[kData].delete(String(key))) this.#schedule();
  }

  clear(): void {
    if (this[kData].size === 0) return;
    this[kData].clear();
    this.#schedule();
  }

  flush(): void {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }

    if (!this.#file) return;
    const dir = path.dirname(this.#file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.#file}.${process.pid}.tmp`;
    const text = JSON.stringify(Object.fromEntries(this[kData]));
    fs.writeFileSync(tmp, this.#key ? seal(text, this.#key) : text, { mode: 0o600 });
    fs.renameSync(tmp, this.#file);
    this.#changed = false;
  }

  #schedule(): void {
    this.#changed = true;
    if (!this.#file || this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      try {
        this.flush();
      } catch (error) {
        console.error('[forwardemail] could not save local storage:', error);
      }
    }, 50);
    this.#timer.unref?.();
  }
}

/**
 * Browsers expose stored keys as properties (`localStorage.foo`); a Proxy
 * gives the file-backed storage the same shape.
 */
export function createStorage(file: string | null, key: Buffer | null = null): Storage {
  const storage = new FileStorage(file, key);
  return new Proxy(storage, {
    get(target, prop) {
      if (typeof prop === 'symbol' || prop in target) {
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return target.getItem(prop) ?? undefined;
    },
    set(target, prop, value) {
      if (typeof prop === 'symbol' || prop in target) return Reflect.set(target, prop, value);
      target.setItem(prop, value);
      return true;
    },
    deleteProperty(target, prop) {
      if (typeof prop === 'string') target.removeItem(prop);
      return true;
    },
    has(target, prop) {
      return typeof prop === 'string' ? target[kData].has(prop) || prop in target : prop in target;
    },
    ownKeys(target) {
      return [...target[kData].keys()];
    },
    getOwnPropertyDescriptor(target, prop) {
      if (typeof prop === 'string' && target[kData].has(prop)) {
        return { value: target[kData].get(prop), enumerable: true, configurable: true };
      }
      return undefined;
    },
  }) as unknown as Storage;
}
