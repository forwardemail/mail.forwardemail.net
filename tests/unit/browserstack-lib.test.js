import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  checkDevices,
  deviceResult,
  deviceSummary,
  devicesFor,
  failedSessions,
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

describe('the device list', () => {
  const newest = {
    device: 'Google Pixel 99',
    os: '99.0',
    or: [
      { device: 'Google Pixel 8', os: '14.0' },
      { device: 'Samsung Galaxy A54', os: '13.0' },
    ],
  };

  it('takes the first one offered when BrowserStack does not have the device', () => {
    const { valid, invalid } = checkDevices([newest], offered, 'android');
    expect(invalid).toEqual([]);
    expect(valid).toEqual([{ device: 'Google Pixel 8', os: '14.0' }]);
  });

  it('never runs one device twice for two entries', () => {
    const pixel = { device: 'Google Pixel 8', os: '14.0' };
    expect(checkDevices([pixel, newest], offered, 'android').valid).toEqual([
      pixel,
      { device: 'Samsung Galaxy A54', os: '13.0' },
    ]);
    // All it could be is running already: nothing to add, and nothing wrong.
    const only = { ...newest, or: [pixel] };
    expect(checkDevices([pixel, only], offered, 'android')).toEqual({
      valid: [pixel],
      invalid: [],
    });
  });

  it('names the device it could not find when none of the others is offered either', () => {
    const { valid, invalid } = checkDevices(
      [{ ...newest, or: [{ device: 'Google Pixel 98', os: '98.0' }] }],
      offered,
      'android',
    );
    expect(valid).toEqual([]);
    expect(invalid[0]).toMatchObject({
      device: 'Google Pixel 99',
      suggestions: ['Google Pixel 8 (14.0)'],
    });
  });

  it('leaves the nightly devices out of a push', () => {
    const entries = [
      { device: 'a', os: '1' },
      { device: 'b', os: '2', when: 'nightly' },
    ];
    expect(devicesFor(entries, { all: false }).map((d) => d.device)).toEqual(['a']);
    expect(devicesFor(entries, { all: true }).map((d) => d.device)).toEqual(['a', 'b']);
  });

  // The file is only read on CI, after the push. A misspelled key there would
  // quietly run a nightly device on every push, or drop its replacements.
  it('is written with the keys the script reads, and has both platforms on every push', () => {
    const matrix = JSON.parse(
      readFileSync(resolve(__dirname, '../../e2e-mobile/browserstack-devices.json'), 'utf8'),
    );
    expect(Object.keys(matrix)).toEqual(['android', 'ios']);
    for (const entries of Object.values(matrix)) {
      expect(devicesFor(entries, { all: false }).length).toBeGreaterThanOrEqual(2);
      for (const { device, os, note, when, or, ...unknown } of entries) {
        expect(unknown, device).toEqual({});
        expect(['string', 'undefined'], device).toContain(typeof note);
        expect([undefined, 'nightly'], device).toContain(when);
        for (const choice of [{ device, os }, ...(or || [])]) {
          expect(choice, device).toEqual({
            device: expect.stringMatching(/\S/),
            os: expect.stringMatching(/^\d+(\.\d+)?$/),
          });
        }
      }
    }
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
  const session = { name: 'reader', status: 'passed', publicUrl: 'https://example.test/s/1' };

  it('passes only when tests passed and the step did not fail', () => {
    const cases = [{ name: 'a', state: 'passed', time: 2.4 }];
    expect(deviceResult({ ...base, cases, stepFailed: false, sessions: [session] })).toMatchObject({
      state: 'passed',
      passed: 1,
      seconds: 2,
      sessions: [session],
    });
    // A step that failed with no failed case (a crash after the report) is a failure.
    expect(deviceResult({ ...base, cases, stepFailed: true, sessions: [session] }).state).toBe(
      'failed',
    );
  });

  it('fails a run with no tests at all, rather than calling it green', () => {
    const result = deviceResult({
      ...base,
      cases: [],
      stepFailed: false,
      sessions: [{ name: 'smoke', startError: 'no device' }],
    });
    expect(result).toMatchObject({
      state: 'failed',
      passed: 0,
      sessions: [],
      startError: 'no device',
    });
  });

  it('says why a spec did not start, when the ones around it did', () => {
    const result = deviceResult({
      ...base,
      cases: [{ name: 'a', state: 'passed', time: 1 }],
      stepFailed: true,
      sessions: [session, { name: 'gestures', startError: 'the queue is full' }],
    });
    expect(result.sessions).toEqual([session]);
    expect(result.startError).toBe('the queue is full');
  });
});

describe('failedSessions', () => {
  const sessions = [
    { name: 'smoke', status: 'passed' },
    { name: 'reader', status: 'passed' },
    { name: 'gestures', status: 'failed' },
  ];
  const failedIn = (file) => [{ name: 'x', file, state: 'failed', time: 1 }];

  it('keeps the evidence of the specs that failed, and of no other', () => {
    expect(failedSessions(sessions, failedIn('specs/reader.spec.ts')).map((s) => s.name)).toEqual([
      'reader',
      'gestures',
    ]);
  });

  it('keeps everything when the run failed and nothing says where', () => {
    const passed = sessions.map((s) => ({ ...s, status: 'passed' }));
    expect(failedSessions(passed, [])).toEqual(passed);
    // A spec whose session never started has no evidence, and is not a reason
    // to download everyone else's.
    expect(failedSessions(passed, failedIn('specs/writing.spec.ts'))).toEqual([]);
  });
});

describe('summaries', () => {
  it('links the sessions and opens the failures for one device', () => {
    const cases = parseJunit(junit);
    const result = deviceResult({
      platform: 'android',
      device: 'Google Pixel 8',
      os: '14.0',
      cases,
      stepFailed: true,
      sessions: [
        { name: 'smoke', publicUrl: 'https://example.test/1' },
        { name: 'reader', publicUrl: 'https://example.test/2' },
      ],
    });
    const md = deviceSummary(result, cases);
    expect(md).toContain('### ❌ android · Google Pixel 8 (14.0)');
    expect(md).toContain('[smoke](https://example.test/1) · [reader](https://example.test/2)');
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
        sessions: [{ name: 'smoke', publicUrl: 'https://example.test/1' }],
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
        sessions: [],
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
        sessions: [{ name: 'smoke', publicUrl: 'https://example.test/2' }],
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
    expect(rows[0]).toContain('[smoke](https://example.test/2)');
    expect(rows[1]).toContain('did not start');
  });

  it('does not report an empty run as passed', () => {
    const md = runSummary([]);
    expect(md).toContain('No device results were uploaded.');
    expect(md).not.toContain('all 0 passed');
  });
});
