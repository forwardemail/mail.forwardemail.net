#!/usr/bin/env node
/**
 * The BrowserStack workflow's steps that talk to BrowserStack or write to the
 * GitHub run page. Run from e2e-mobile/.
 *
 *   node scripts/browserstack.mjs check-devices <android|ios>
 *     Checks browserstack-devices.json against the devices BrowserStack
 *     offers, before anything is built. Writes the matrix to GITHUB_OUTPUT as
 *     `devices`, or fails naming the closest devices it does offer.
 *
 *   node scripts/browserstack.mjs report
 *     After a device run: reads reports/junit.xml and the session id the spec
 *     wrote, asks BrowserStack for the session, writes the job summary and
 *     one annotation per failed test, saves reports/result.json for the run
 *     table, and on a failure downloads the video and logs into
 *     reports/browserstack/ (uploaded with the reports artifact).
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
  failureAnnotations,
  parseJunit,
  runSummary,
} from './browserstack-lib.mjs';

// (overridable only so the script can be run against a local stand-in)
const API = process.env.BROWSERSTACK_API_BASE || 'https://api-cloud.browserstack.com/app-automate';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPORTS = path.join(ROOT, 'reports');
export const SESSION_FILE = path.join(REPORTS, 'browserstack-session.json');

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

async function checkDevicesCommand(platform) {
  if (platform !== 'android' && platform !== 'ios')
    throw new Error('platform must be android or ios');
  const wanted = JSON.parse(fs.readFileSync(path.join(ROOT, 'browserstack-devices.json'), 'utf8'))[
    platform
  ];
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
  console.log(`All ${valid.length} ${platform} devices are offered by BrowserStack.`);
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
  const recorded = JSON.parse(readIf(SESSION_FILE) || '{}');

  let session = null;
  if (recorded.sessionId) {
    try {
      session = (await api(`/sessions/${encodeURIComponent(recorded.sessionId)}.json`))
        .automation_session;
    } catch (err) {
      console.log(`::warning::Could not read the BrowserStack session: ${err.message}`);
    }
  }

  const result = deviceResult({
    platform,
    device,
    os,
    cases,
    stepFailed,
    session,
    startError: recorded.error,
  });
  fs.mkdirSync(REPORTS, { recursive: true });
  fs.writeFileSync(path.join(REPORTS, 'result.json'), JSON.stringify(result, null, 2));
  appendTo('GITHUB_STEP_SUMMARY', deviceSummary(result, cases));
  for (const line of failureAnnotations(cases, `${device} (${os})`)) console.log(line);
  if (result.startError && !cases.some((c) => c.state === 'failed')) {
    console.log(
      `::error title=${device} (${os}) did not start::${result.startError.split('\n')[0]}`,
    );
  }

  if (result.state === 'failed' && session) {
    const dir = path.join(REPORTS, 'browserstack');
    fs.mkdirSync(dir, { recursive: true });
    const wanted = [
      ['video_url', 'video.mp4'],
      ['device_logs_url', 'device.log'],
      ['appium_logs_url', 'appium.log'],
      ['crash_logs_url', 'crash.log'],
    ];
    for (const [field, name] of wanted) {
      if (!session[field]) continue;
      const ok = await download(session[field], path.join(dir, name));
      console.log(ok ? `Saved ${name}` : `::warning::Could not download the session's ${name}`);
    }
  }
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

const [command, arg] = process.argv.slice(2);
const commands = {
  'check-devices': () => checkDevicesCommand(arg),
  report: reportCommand,
  summary: () => summaryCommand(arg || '.'),
};
if (!commands[command]) {
  console.error('usage: browserstack.mjs check-devices <android|ios> | report | summary <dir>');
  process.exit(2);
}
try {
  await commands[command]();
} catch (err) {
  console.log(`::error::${err.message}`);
  process.exit(1);
}
