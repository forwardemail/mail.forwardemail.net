/**
 * Pure helpers for the BrowserStack workflow: checking the device matrix,
 * reading the JUnit report, and writing what GitHub shows on the run page.
 * No network or file access here, so tests/unit/browserstack-lib.test.js can
 * cover all of it. browserstack.mjs does the fetching and the writing.
 */

const lower = (s) => String(s ?? '').toLowerCase();

/**
 * Check the matrix against GET /app-automate/devices.json.
 * Returns { valid, invalid }, where each invalid entry carries up to five
 * suggestions on the same platform: the same device on another OS version,
 * else the same maker (the device's first word), nearest OS version first.
 */
export function checkDevices(wanted, available, platform) {
  const offered = (available || []).filter((d) => lower(d.os) === lower(platform));
  const valid = [];
  const invalid = [];
  for (const entry of wanted || []) {
    const match = offered.some(
      (d) => lower(d.device) === lower(entry.device) && String(d.os_version) === String(entry.os),
    );
    if (match) {
      valid.push({ device: entry.device, os: String(entry.os) });
      continue;
    }
    // Closest first: the same device on another version, then the same
    // maker, each nearest in OS version (what a device stands in for).
    const maker = lower(entry.device).split(/\s+/)[0];
    const version = parseFloat(entry.os);
    const rank = (d) => [
      lower(d.device) === lower(entry.device) ? 0 : 1,
      lower(d.device).split(/\s+/)[0] === maker ? 0 : 1,
      Number.isFinite(version) ? Math.abs((parseFloat(d.os_version) || 99) - version) : 0,
    ];
    const suggestions = offered
      .map((d) => ({ d, r: rank(d) }))
      .filter(({ r }) => r[0] === 0 || r[1] === 0)
      .sort(
        (a, b) =>
          a.r[0] - b.r[0] ||
          a.r[1] - b.r[1] ||
          a.r[2] - b.r[2] ||
          a.d.device.localeCompare(b.d.device, 'en', { numeric: true }),
      )
      .slice(0, 5)
      .map(({ d }) => `${d.device} (${d.os_version})`);
    invalid.push({ device: entry.device, os: String(entry.os), suggestions });
  }
  return { valid, invalid };
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s) =>
  String(s ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code) => {
    if (code[0] === '#') {
      const n =
        code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`));
  return m ? decode(m[1]) : '';
};

/**
 * The test cases in a JUnit report (as Vitest writes it): name, file, time
 * in seconds, state (passed, failed or skipped) and, for a failure, its
 * message and the first lines of its detail.
 */
export function parseJunit(xml) {
  const cases = [];
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  let m;
  while ((m = re.exec(String(xml ?? '')))) {
    const head = `<testcase${m[1]}>`;
    const body = m[3] || '';
    const failure = body.match(/<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/);
    const skipped = /<skipped\b/.test(body);
    cases.push({
      name: attr(head, 'name'),
      file: attr(head, 'classname'),
      time: Number(attr(head, 'time')) || 0,
      state: failure ? 'failed' : skipped ? 'skipped' : 'passed',
      message: failure ? attr(`<x${failure[2]}>`, 'message') : '',
      detail: failure
        ? decode(failure[3] || '')
            .trim()
            .split('\n')
            .slice(0, 8)
            .join('\n')
        : '',
    });
  }
  return cases;
}

// GitHub workflow command escaping (data, and properties such as title).
const escapeData = (s) =>
  String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeProperty = (s) => escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

/** One ::error annotation per failed test, marked on the spec file. */
export function failureAnnotations(cases, where) {
  return cases
    .filter((c) => c.state === 'failed')
    .map((c) => {
      const file = c.file ? `e2e-mobile/${c.file.replace(/^\.?\/?/, '')}` : '';
      const props = [
        file && `file=${escapeProperty(file)}`,
        `title=${escapeProperty(`${where}: ${c.name}`)}`,
      ]
        .filter(Boolean)
        .join(',');
      return `::error ${props}::${escapeData(c.message || c.detail || 'Failed')}`;
    });
}

// (escaped, since the summary is Markdown that also reads HTML)
const cell = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '\\|')
    .replace(/\n/g, ' ');
const icon = (state) => ({ passed: '✅', failed: '❌', skipped: '⏭️' })[state] || '❔';

/**
 * The outcome of one device run, from its test cases, whether the test step
 * failed, and the BrowserStack session (null when none was created, as when
 * BrowserStack refused the capabilities).
 */
export function deviceResult({ platform, device, os, cases, stepFailed, session, startError }) {
  const failed = cases.filter((c) => c.state === 'failed').length;
  const passed = cases.filter((c) => c.state === 'passed').length;
  return {
    platform,
    device,
    os,
    state: stepFailed || failed ? 'failed' : passed ? 'passed' : 'failed',
    passed,
    failed,
    skipped: cases.filter((c) => c.state === 'skipped').length,
    seconds: Math.round(cases.reduce((sum, c) => sum + c.time, 0)),
    publicUrl: session?.public_url || '',
    sessionStatus: session?.status || '',
    startError: startError || '',
  };
}

/** The job summary for one device. */
export function deviceSummary(result, cases) {
  const lines = [
    `### ${icon(result.state)} ${result.platform} · ${result.device} (${result.os})`,
    '',
  ];
  if (result.publicUrl)
    lines.push(`[BrowserStack session: video and logs](${result.publicUrl})`, '');
  else lines.push('No BrowserStack session was created.', '');
  if (result.startError) lines.push('```', result.startError.slice(0, 1500), '```', '');
  if (cases.length) {
    lines.push('| | Test | Time |', '|---|---|---|');
    for (const c of cases)
      lines.push(`| ${icon(c.state)} | ${cell(c.name)} | ${c.time.toFixed(1)}s |`);
    lines.push('');
    for (const c of cases.filter((x) => x.state === 'failed')) {
      lines.push(
        `<details><summary>❌ ${cell(c.name)}</summary>`,
        '',
        '```',
        c.detail || c.message,
        '```',
        '</details>',
        '',
      );
    }
  }
  return lines.join('\n');
}

/** The table for the whole run, one row per device. */
export function runSummary(results) {
  const sorted = [...results].sort(
    (a, b) => a.platform.localeCompare(b.platform) || a.device.localeCompare(b.device),
  );
  const bad = sorted.filter((r) => r.state !== 'passed').length;
  const headline = !sorted.length
    ? 'no results'
    : bad
      ? `${bad} of ${sorted.length} failed`
      : `all ${sorted.length} passed`;
  const lines = [
    `## BrowserStack real devices: ${headline}`,
    '',
    '| | Platform | Device | Tests | Time | Session |',
    '|---|---|---|---|---|---|',
  ];
  for (const r of sorted) {
    const tests = `${r.passed} passed${r.failed ? `, ${r.failed} failed` : ''}${r.skipped ? `, ${r.skipped} skipped` : ''}`;
    const link = r.publicUrl ? `[open](${r.publicUrl})` : r.startError ? 'did not start' : '';
    lines.push(
      `| ${icon(r.state)} | ${r.platform} | ${cell(r.device)} (${r.os}) | ${tests} | ${r.seconds}s | ${link} |`,
    );
  }
  if (!sorted.length) lines.push('| ❔ | | No device results were uploaded. | | | |');
  return lines.join('\n');
}
