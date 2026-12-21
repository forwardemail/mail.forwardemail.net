#!/usr/bin/env node
/**
 * The terminal client's mail engine (src-tauri/engine) is the app's engine
 * built as a program of its own, from a lock file of its own. This checks
 * that every crate that lock file names is in the app's lock file at the
 * same version and with the same checksum, so the engine never ships a
 * dependency the app's audit (cargo audit, in CI) has not seen.
 *
 * To update it after the app's dependencies change:
 *   cp src-tauri/Cargo.lock src-tauri/engine/Cargo.lock
 *   (cd src-tauri/engine && cargo build)   # drops what the engine does not use
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function packages(file) {
  const found = new Map();
  for (const block of fs.readFileSync(file, 'utf8').split('[[package]]').slice(1)) {
    const field = (name) => block.match(new RegExp(`^${name} = "([^"]*)"`, 'm'))?.[1] ?? '';
    found.set(`${field('name')} ${field('version')}`, field('checksum'));
  }
  return found;
}

const app = packages(path.join(root, 'src-tauri', 'Cargo.lock'));
const engine = packages(path.join(root, 'src-tauri', 'engine', 'Cargo.lock'));
const wrong = [];
for (const [crate, checksum] of engine) {
  // (the engine's own package)
  if (crate.startsWith('forwardemail-engine ')) continue;
  if (!app.has(crate)) wrong.push(`${crate}: not in the app's Cargo.lock`);
  else if (app.get(crate) !== checksum) wrong.push(`${crate}: another checksum than the app's`);
}
if (wrong.length > 0) {
  console.error(
    `src-tauri/engine/Cargo.lock differs from src-tauri/Cargo.lock:\n  ${wrong.join('\n  ')}`,
  );
  console.error('\nSee scripts/check-engine-lock.mjs for how to update it.');
  process.exit(1);
}
console.log(`${engine.size - 1} crates, all at the app's versions`);
