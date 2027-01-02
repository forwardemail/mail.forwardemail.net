#!/usr/bin/env node

/**
 * Detects a stale Cargo build cache after the project directory was renamed or
 * moved, and runs `cargo clean` only then. Tauri's build scripts write absolute
 * paths into target/debug/build/<crate>/output; a path from another project
 * root means the cache was built somewhere else.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PREFIX = 'cargo:rerun-if-changed=';
const SYSTEM_ROOTS = ['/usr', '/tmp', '/nix', '/opt'];

export function isStalePath(file, tauriDir, platform = process.platform) {
  if (platform === 'win32') {
    // Toolchain and registry paths can be on any drive, so only a path inside
    // another src-tauri directory counts. Windows paths ignore case.
    const normalize = (value) =>
      value
        .replace(/^\\\\\?\\/, '')
        .replaceAll('/', '\\')
        .toLowerCase();
    const candidate = normalize(file);
    return (
      /^[a-z]:\\/.test(candidate) &&
      candidate.includes('\\src-tauri\\') &&
      !candidate.startsWith(`${normalize(tauriDir)}\\`)
    );
  }

  return (
    file.startsWith('/') &&
    !file.startsWith(tauriDir) &&
    !SYSTEM_ROOTS.some((root) => file.startsWith(root))
  );
}

export function isStaleCache(tauriDir, platform = process.platform) {
  const buildDir = path.join(tauriDir, 'target', 'debug', 'build');
  if (!existsSync(buildDir)) return false;

  return readdirSync(buildDir).some((name) => {
    const output = path.join(buildDir, name, 'output');
    if (!existsSync(output)) return false;
    return readFileSync(output, 'utf8')
      .split(/\r?\n/)
      .some(
        (line) =>
          line.startsWith(PREFIX) && isStalePath(line.slice(PREFIX.length), tauriDir, platform),
      );
  });
}

function main() {
  const tauriDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src-tauri');
  if (!isStaleCache(tauriDir)) return 0;

  console.log('⚠️  Stale Cargo build cache detected (project was moved/renamed).');
  console.log("   Running 'cargo clean' to rebuild with correct paths...");
  const result = spawnSync('cargo', ['clean'], { cwd: tauriDir, stdio: 'inherit' });
  if (result.error) console.error(`check-cargo-cache: ${result.error.message}`);
  if (result.status !== 0) return result.status ?? 1;
  console.log('   ✅ Cache cleaned. Build will proceed with fresh compilation.');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
