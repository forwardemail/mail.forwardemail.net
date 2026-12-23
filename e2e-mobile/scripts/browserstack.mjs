#!/usr/bin/env node
/**
 * The BrowserStack workflow's steps that talk to BrowserStack or write to the
 * GitHub run page. Run from e2e-mobile/.
 *
 *   node scripts/browserstack.mjs check-devices <android|ios> [--all]
 *     Checks browserstack-devices.json against the devices BrowserStack
 *     offers, before anything is built. Writes the matrix to GITHUB_OUTPUT as
 *     `devices`, or fails naming the closest devices it does offer. Without
 *     --all, the devices marked "when": "nightly" are left out.
 *
 *   node scripts/browserstack.mjs report
 *     After a device run: reads reports/junit.xml and the session ids the
 *     specs wrote, one for each spec file, asks BrowserStack for the sessions,
 *     writes the job summary and one annotation per failed test, saves
 *     reports/result.json for the run table, and downloads the video and logs
 *     of the specs that failed into reports/browserstack/<spec>/ (uploaded
 *     with the reports artifact).
 *
 *   node scripts/browserstack.mjs stop
 *     Ends the last session the specs started, for a run that was cancelled.
 *
 *   node scripts/browserstack.mjs summary <dir>
 *     Gathers every result.json under <dir> into one table for the run.
 *
 * Credentials come from BROWSERSTACK_USERNAME and BROWSERSTACK_ACCESS_KEY and
 * are only ever sent as the Authorization header. The run page gets the
 * session's public_url, the link BrowserStack makes for sharing a session; the
 * token-bearing video and log links are downloaded, never printed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkDevices,
  deviceResult,
  deviceSummary,
  devicesFor,
  failedSessions,
  failureAnnotations,
  parseJunit,
  runSummary,
} from './browserstack-lib.mjs';

// (overridable only so the script can be run against a local stand-in)
const API = process.env.BROWSERSTACK_API_BASE || 'https://api-cloud.browserstack.com/app-automate';
const HUB = process.env.BROWSERSTACK_HUB_BASE || 'https://hub-cloud.browserstack.com/wd/hub';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPORTS = path.join(ROOT, 'reports');
const SESSIONS_FILE = path.join(REPORTS, 'browserstack-sessions.json');

function authHeader() {
  const user = process.env.BROWSERSTACK_USERNAME;
  const key = process.env.BROWSERSTACK_ACCESS_KEY;
  if (!user || !key)
    throw new Error('BROWSERSTACK_USERNAME and BROWSERSTACK_ACCESS_KEY are required');
  return `Basic ${Buffer.from(`${user}:${key}`).toString('base64')}`;
}

async function api(pathname) {
  const res = await fetch(`${API}${pathname}`, { headers: { Authorization: authHeader() } });
  if (!res.ok) throw new Error(`BrowserStack ${pathname} answered ${res.status}`);
  return res.json();
}

const appendTo = (envName, text) => {
  const file = process.env[envName];
  if (file) fs.appendFileSync(file, `${text}\n`);
  else console.log(text);
};

const readIf = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');

async function checkDevicesCommand(platform, flag) {
  if (platform !== 'android' && platform !== 'ios')
    throw new Error('platform must be android or ios');
  const matrix = JSON.parse(fs.readFileSync(path.join(ROOT, 'browserstack-devices.json'), 'utf8'));
  const wanted = devicesFor(matrix[platform], { all: flag === '--all' });
  const available = await api('/devices.json');
  const { valid, invalid } = checkDevices(wanted, available, platform);
  for (const d of invalid) {
    const hint = d.suggestions.length ? ` BrowserStack offers: ${d.suggestions.join('; ')}` : '';
    console.log(
      `::error file=e2e-mobile/browserstack-devices.json,title=Unknown BrowserStack device::${d.device} (${d.os}) is not an App Automate device.${hint}`,
    );
  }
  if (invalid.length) {
    const offered = available
      .filter((d) => d.os === platform)
      .map((d) => `${d.device} (${d.os_version})`)
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    console.log(`All ${platform} devices BrowserStack offers:\n  ${offered.join('\n  ')}`);
    process.exitCode = 1;
    return;
  }
  appendTo('GITHUB_OUTPUT', `devices=${JSON.stringify(valid)}`);
  console.log(`Running on ${valid.map((d) => `${d.device} (${d.os})`).join(', ')}.`);
}

// Videos are processed after the session ends, so a missing one is retried.
async function download(url, file) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(url, { headers: { Authorization: authHeader() } }).catch(() => null);
    if (res?.ok) {
      fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
      return true;
    }
    await new Promise((r) => setTimeout(r, 10_000));
  }
  return false;
}

async function reportCommand() {
  const platform = process.env.E2E_PLATFORM || '';
  const device = process.env.BS_DEVICE || '';
  const os = process.env.BS_OS_VERSION || '';
  const stepFailed = process.env.TEST_OUTCOME !== 'success';
  const cases = parseJunit(readIf(path.join(REPORTS, 'junit.xml')));
  const recorded = JSON.parse(readIf(SESSIONS_FILE) || '[]');

  const sessions = await Promise.all(
    recorded.map(async ({ name, sessionId, error }) => {
      if (!sessionId) return { name, startError: error || '' };
      try {
        const found = (await api(`/sessions/${encodeURIComponent(sessionId)}.json`))
          .automation_session;
        return { name, publicUrl: found.public_url, status: found.status, found };
      } catch (err) {
        console.log(`::warning::Could not read the BrowserStack session ${name}: ${err.message}`);
        return { name };
      }
    }),
  );

  const result = deviceResult({ platform, device, os, cases, stepFailed, sessions });
  fs.mkdirSync(REPORTS, { recursive: true });
  fs.writeFileSync(path.join(REPORTS, 'result.json'), JSON.stringify(result, null, 2));
  appendTo('GITHUB_STEP_SUMMARY', deviceSummary(result, cases));
  for (const line of failureAnnotations(cases, `${device} (${os})`)) console.log(line);
  if (result.startError && !cases.some((c) => c.state === 'failed')) {
    console.log(
      `::error title=${device} (${os}) did not start::${result.startError.split('\n')[0]}`,
    );
  }

  if (result.state !== 'failed') return;
  const wanted = [
    ['video_url', 'video.mp4'],
    ['device_logs_url', 'device.log'],
    ['appium_logs_url', 'appium.log'],
    ['crash_logs_url', 'crash.log'],
  ];
  for (const { name, found } of failedSessions(sessions, cases)) {
    if (!found) continue;
    const dir = path.join(REPORTS, 'browserstack', name);
    fs.mkdirSync(dir, { recursive: true });
    for (const [field, file] of wanted) {
      if (!found[field]) continue;
      const ok = await download(found[field], path.join(dir, file));
      console.log(
        ok ? `Saved ${name}/${file}` : `::warning::Could not download the ${file} of ${name}`,
      );
    }
  }
}

// The spec files run one after the other, so only the last can still be open.
async function stopCommand() {
  const last = JSON.parse(readIf(SESSIONS_FILE) || '[]').at(-1);
  if (!last?.sessionId) return console.log('No session to end.');
  const res = await fetch(`${HUB}/session/${encodeURIComponent(last.sessionId)}`, {
    method: 'DELETE',
    headers: { Authorization: authHeader() },
    signal: AbortSignal.timeout(20_000),
  });
  console.log(`Ending the session of ${last.name}: BrowserStack answered ${res.status}.`);
}

function summaryCommand(dir) {
  const results = [];
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === 'result.json')
        results.push(JSON.parse(fs.readFileSync(full, 'utf8')));
    }
  };
  walk(dir);
  appendTo('GITHUB_STEP_SUMMARY', runSummary(results));
}

const [command, arg, flag] = process.argv.slice(2);
const commands = {
  'check-devices': () => checkDevicesCommand(arg, flag),
  report: reportCommand,
  stop: stopCommand,
  summary: () => summaryCommand(arg || '.'),
};
if (!commands[command]) {
  console.error(
    'usage: browserstack.mjs check-devices <android|ios> [--all] | report | stop | summary <dir>',
  );
  process.exit(2);
}
try {
  await commands[command]();
} catch (err) {
  console.log(`::error::${err.message}`);
  process.exit(1);
}
