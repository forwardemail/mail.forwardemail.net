/**
 * The package scripts developers run must work in cmd.exe as well as in a
 * POSIX shell, because pnpm runs scripts with cmd.exe on Windows.
 */
// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { isStaleCache, isStalePath } from '../../scripts/check-cargo-cache.mjs';

const root = process.cwd();
const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const dirs = [];

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'cross-platform-scripts-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop(), { recursive: true, force: true });
});

describe('package scripts', () => {
  it.each([
    'clean:vite',
    'predev',
    'dev',
    'prebuild',
    'build',
    'build:e2e',
    'preview',
    'analyze',
    'test:e2e:perf',
    'tauri:check-cache',
    'tauri:dev',
    'tauri:build',
    'tauri:build:debug',
  ])('%s uses no POSIX-only syntax', (name) => {
    expect(scripts[name]).toBeTruthy();
    expect(scripts[name]).not.toMatch(/(?:^|&&\s*)(?:rm|bash|sh|[A-Z_]+=\S*)\s/);
  });
});

describe('with-env', () => {
  const run = (...args) =>
    spawnSync(process.execPath, [join(root, 'scripts', 'with-env.mjs'), ...args], {
      encoding: 'utf8',
    });

  it('sets the variables, keeps the arguments and passes on the exit status', () => {
    const script = join(tempDir(), 'echo.cjs');
    writeFileSync(
      script,
      'console.log(JSON.stringify([process.env.FE_A, process.env.FE_B, ...process.argv.slice(2)]));process.exit(3);',
    );
    const result = run('FE_A=1', 'FE_B=x=y', 'node', script, 'a b', '--workers=1');
    expect(JSON.parse(result.stdout)).toEqual(['1', 'x=y', 'a b', '--workers=1']);
    expect(result.status).toBe(3);
  });

  it('fails without a command', () => {
    expect(run('FE_A=1').status).toBe(2);
  });
});

describe('check-cargo-cache', () => {
  it('flags only another project root on POSIX', () => {
    const tauriDir = '/home/me/app/src-tauri';
    expect(isStalePath('/home/me/old/src-tauri/tauri.conf.json', tauriDir, 'linux')).toBe(true);
    expect(isStalePath(`${tauriDir}/tauri.conf.json`, tauriDir, 'linux')).toBe(false);
    expect(isStalePath('/usr/include/x.h', tauriDir, 'linux')).toBe(false);
    expect(isStalePath('build.rs', tauriDir, 'linux')).toBe(false);
  });

  it('flags only another project root on Windows', () => {
    const tauriDir = 'C:\\code\\app\\src-tauri';
    expect(isStalePath('C:\\code\\old\\src-tauri\\tauri.conf.json', tauriDir, 'win32')).toBe(true);
    expect(isStalePath('\\\\?\\c:\\Code\\app\\src-tauri\\x', tauriDir, 'win32')).toBe(false);
    expect(isStalePath('C:\\Users\\me\\.cargo\\registry\\x', tauriDir, 'win32')).toBe(false);
    expect(isStalePath('build.rs', tauriDir, 'win32')).toBe(false);
  });

  it('reads the build script output files', () => {
    const tauriDir = join(tempDir(), 'src-tauri');
    expect(isStaleCache(tauriDir, 'linux')).toBe(false);
    const crate = join(tauriDir, 'target', 'debug', 'build', 'app-123');
    mkdirSync(crate, { recursive: true });
    writeFileSync(join(crate, 'output'), 'cargo:rerun-if-changed=build.rs\n');
    expect(isStaleCache(tauriDir, 'linux')).toBe(false);
    writeFileSync(join(crate, 'output'), 'cargo:rerun-if-changed=/old/src-tauri/x\n');
    expect(isStaleCache(tauriDir, 'linux')).toBe(true);
  });
});
