/**
 * The mail engine program the terminal client's tests run (src-tauri/engine),
 * built with `pnpm test:engine` or `pnpm build:engine`. Null on a machine that
 * has not built it; on CI that is an error.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const ENGINE_NAME =
  process.platform === 'win32' ? 'forwardemail-engine.exe' : 'forwardemail-engine';

export function builtEngine() {
  const candidates = [
    process.env.FORWARDEMAIL_TEST_ENGINE,
    path.join(root, 'src-tauri/engine/target/debug', ENGINE_NAME),
    path.join(root, 'src-tauri/engine/target/release', ENGINE_NAME),
  ];
  const found = candidates.find((file) => file && fs.existsSync(file));
  if (!found && process.env.CI) {
    throw new Error('The mail engine is not built: run pnpm test:engine before these tests.');
  }
  return found ?? null;
}
