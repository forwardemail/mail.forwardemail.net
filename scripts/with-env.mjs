#!/usr/bin/env node

/**
 * Runs a command with extra environment variables on any platform. The POSIX
 * form (`NAME=value command`) is a syntax error in cmd.exe, which pnpm uses to
 * run scripts on Windows.
 *
 * Usage: node scripts/with-env.mjs NAME=value [NAME=value...] command [args...]
 */
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const env = { ...process.env };
while (/^[A-Za-z_]\w*=/.test(args[0] ?? '')) {
  const [assignment] = args.splice(0, 1);
  const separator = assignment.indexOf('=');
  env[assignment.slice(0, separator)] = assignment.slice(separator + 1);
}

if (args.length === 0) {
  console.error('with-env: needs a command to run');
  process.exit(2);
}

// pnpm and the programs in node_modules/.bin are .cmd files on Windows, which
// only a shell can start, so quote what the shell would otherwise split.
const quote = (arg) => (/^[\w@%+=:,./\\-]+$/.test(arg) ? arg : `"${arg.replaceAll('"', '\\"')}"`);
const result =
  process.platform === 'win32'
    ? spawnSync(args.map(quote).join(' '), { env, shell: true, stdio: 'inherit' })
    : spawnSync(args[0], args.slice(1), { env, stdio: 'inherit' });

if (result.error) console.error(`with-env: ${result.error.message}`);
process.exitCode = result.status ?? 1;
