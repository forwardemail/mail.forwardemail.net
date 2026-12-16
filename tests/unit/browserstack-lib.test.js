import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  checkDevices,
  deviceResult,
  deviceSummary,
  failureAnnotations,
  parseJunit,
  runSummary,
} from '../../e2e-mobile/scripts/browserstack-lib.mjs';

// A report Vitest wrote: one pass, one failure with markup in its name, a
// skip, and a beforeAll that threw (BrowserStack refusing a device name).
const junit = readFileSync(resolve(__dirname, '../fixtures/browserstack/vitest-junit.xml'), 'utf8');

// Entries shaped as GET /app-automate/devices.json returns them.
const offered = [
  { os: 'android', os_version: '14.0', device: 'Google Pixel 8', realMobile: true },
  { os: 'android', os_version: '13.0', device: 'Samsung Galaxy S23', realMobile: true },
  { os: 'android', os_version: '12.0', device: 'Samsung Galaxy A51', realMobile: true },
  { os: 'android', os_version: '13.0', device: 'Samsung Galaxy A54', realMobile: true },
  { os: 'ios', os_version: '17', device: 'iPhone 15', realMobile: true },
];

describe('checkDevices', () => {
  it('passes devices BrowserStack offers, matching names in any case', () => {
    const { valid, invalid } = checkDevices(
      [
        { device: 'Google Pixel 8', os: '14.0' },
        { device: 'samsung galaxy s23', os: '13.0', note: 'kept out of the matrix' },
      ],
      offered,
      'android',
    );
    expect(invalid).toEqual([]);
    expect(valid).toEqual([
      { device: 'Google Pixel 8', os: '14.0' },
      { device: 'samsung galaxy s23', os: '13.0' },
    ]);
  });

  it('suggests the same maker, nearest OS version first, for a device BrowserStack lacks', () => {
    // Samsungs BrowserStack offered on 2026-12-16 (it has no A-series).
    const samsungs = [
      ['Samsung Galaxy M32', '11.0'],
      ['Samsung Galaxy S20', '10.0'],
      ['Samsung Galaxy S21', '11.0'],
      ['Samsung Galaxy S21', '12.0'],
      ['Samsung Galaxy S22', '12.0'],
      ['Samsung Galaxy S24', '16.0'],
      ['Samsung Galaxy Tab S12 Plus', '17.0'],
      ['Motorola Moto G71 5G', '11.0'],
    ].map(([device, version]) => ({ os: 'android', os_version: version, device }));
    const { invalid } = checkDevices(
      [{ device: 'Samsung Galaxy A52', os: '11.0' }],
      samsungs,
      'android',
    );
    expect(invalid).toEqual([
      {
        device: 'Samsung Galaxy A52',
        os: '11.0',
        suggestions: [
          'Samsung Galaxy M32 (11.0)',
          'Samsung Galaxy S21 (11.0)',
          'Samsung Galaxy S20 (10.0)',
          'Samsung Galaxy S21 (12.0)',
          'Samsung Galaxy S22 (12.0)',
        ],
      },
    ]);
  });

  it('offers the versions a known device has when only its version is wrong', () => {
    const { invalid } = checkDevices(
      [{ device: 'Google Pixel 8', os: '15.0' }],
      offered,
      'android',
    );
    expect(invalid[0].suggestions).toEqual(['Google Pixel 8 (14.0)']);
  });

  it('does not take an iPhone for an Android device', () => {
    const { invalid } = checkDevices([{ device: 'iPhone 15', os: '17' }], offered, 'android');
    expect(invalid).toHaveLength(1);
  });
});

describe('parseJunit', () => {
  it('reads every case, with names and messages decoded', () => {
    const cases = parseJunit(junit);
    expect(cases.map((c) => [c.name, c.state])).toEqual([
      ['android app smoke (real device) > runs inside the native WebView', 'passed'],
      ['android app smoke (real device) > loads <the> "frontend" & title', 'failed'],
      ['android app smoke (real device) > skipped one', 'skipped'],
      ['setup fails > never runs', 'skipped'],
      ['setup fails', 'failed'],
    ]);
    expect(cases[1].message).toBe("expected 'a' to be 'b' // Object.is equality");
    expect(cases[1].detail).toContain('Received: "a"');
    expect(cases[1].file).toBe('specs/a.spec.ts');
    expect(cases[4].message).toBe('[BROWSERSTACK_INVALID_DEVICE] Incorrect device name');
  });

  it('finds nothing in an empty or missing report', () => {
    expect(parseJunit('')).toEqual([]);
    expect(parseJunit(undefined)).toEqual([]);
  });
});

describe('failureAnnotations', () => {
  it('marks each failure on its spec, escaped so a comma or newline cannot end it early', () => {
    const lines = failureAnnotations(parseJunit(junit), 'Galaxy S23, 13.0');
    expect(lines).toEqual([
      "::error file=e2e-mobile/specs/a.spec.ts,title=Galaxy S23%2C 13.0%3A android app smoke (real device) > loads <the> \"frontend\" & title::expected 'a' to be 'b' // Object.is equality",
      '::error file=e2e-mobile/specs/a.spec.ts,title=Galaxy S23%2C 13.0%3A setup fails::[BROWSERSTACK_INVALID_DEVICE] Incorrect device name',
    ]);
  });
});

describe('deviceResult', () => {
  const base = { platform: 'android', device: 'Google Pixel 8', os: '14.0' };
  const session = {
    status: 'passed',
    public_url: 'https://app-automate.browserstack.com/s/x?auth_token=t',
  };

  it('passes only when tests passed and the step did not fail', () => {
    const cases = [{ name: 'a', state: 'passed', time: 2.4 }];
    expect(deviceResult({ ...base, cases, stepFailed: false, session })).toMatchObject({
      state: 'passed',
      passed: 1,
      seconds: 2,
      publicUrl: session.public_url,
    });
    // A step that failed with no failed case (a crash after the report) is a failure.
    expect(deviceResult({ ...base, cases, stepFailed: true, session }).state).toBe('failed');
  });

  it('fails a run with no tests at all, rather than calling it green', () => {
    const result = deviceResult({
      ...base,
      cases: [],
      stepFailed: false,
      session: null,
      startError: 'no device',
    });
    expect(result).toMatchObject({
      state: 'failed',
      passed: 0,
      publicUrl: '',
      startError: 'no device',
    });
  });
});

describe('summaries', () => {
  it('links the session and opens the failures for one device', () => {
    const cases = parseJunit(junit);
    const result = deviceResult({
      platform: 'android',
      device: 'Google Pixel 8',
      os: '14.0',
      cases,
      stepFailed: true,
      session: { public_url: 'https://example.test/s' },
    });
    const md = deviceSummary(result, cases);
    expect(md).toContain('### ❌ android · Google Pixel 8 (14.0)');
    expect(md).toContain('[BrowserStack session: video and logs](https://example.test/s)');
    expect(md).toContain(
      '| ✅ | android app smoke (real device) &gt; runs inside the native WebView |',
    );
    expect(md).toContain('<details><summary>❌ setup fails</summary>');
    // A test name is text, not markup.
    expect(md).toContain('loads &lt;the&gt; "frontend" &amp; title');
    expect(md).not.toContain('<the>');
  });

  it('says plainly when no session was created', () => {
    const result = deviceResult({
      platform: 'ios',
      device: 'iPhone 13',
      os: '16',
      cases: [],
      stepFailed: true,
      session: null,
    });
    expect(deviceSummary(result, [])).toContain('No BrowserStack session was created.');
  });

  it('puts every device in one table and counts the failures', () => {
    const md = runSummary([
      {
        platform: 'ios',
        device: 'iPhone 15',
        os: '17',
        state: 'passed',
        passed: 5,
        failed: 0,
        skipped: 0,
        seconds: 90,
        publicUrl: 'https://example.test/1',
        startError: '',
      },
      {
        platform: 'android',
        device: 'Samsung Galaxy A52',
        os: '11.0',
        state: 'failed',
        passed: 0,
        failed: 1,
        skipped: 0,
        seconds: 0,
        publicUrl: '',
        startError: 'refused',
      },
      {
        platform: 'android',
        device: 'Google Pixel 8',
        os: '14.0',
        state: 'passed',
        passed: 5,
        failed: 0,
        skipped: 0,
        seconds: 80,
        publicUrl: 'https://example.test/2',
        startError: '',
      },
    ]);
    const rows = md.split('\n').filter((l) => /^\| (✅|❌)/.test(l));
    expect(md.split('\n')[0]).toBe('## BrowserStack real devices: 1 of 3 failed');
    expect(rows.map((r) => r.split('|')[3].trim())).toEqual([
      'Google Pixel 8 (14.0)',
      'Samsung Galaxy A52 (11.0)',
      'iPhone 15 (17)',
    ]);
    expect(rows[1]).toContain('did not start');
  });

  it('does not report an empty run as passed', () => {
    const md = runSummary([]);
    expect(md).toContain('No device results were uploaded.');
    expect(md).not.toContain('all 0 passed');
  });
});
