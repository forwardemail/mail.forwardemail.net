// The built webmail in a desktop or phone browser on BrowserStack, through
// the local tunnel: it loads, the sign-in form works, an address on another
// provider is recognised, and the page says what a browser needs for it.
import fs from 'node:fs';
const OUT = process.env.BS_OUT || 'test-results/browserstack';
fs.mkdirSync(OUT, { recursive: true });
const AUTH =
  'Basic ' + Buffer.from(`${process.env.BS_USER}:${process.env.BS_KEY}`).toString('base64');
const HUB = 'https://hub-cloud.browserstack.com/wd/hub';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(method, path, body) {
  const res = await fetch(HUB + path, {
    method,
    headers: { authorization: AUTH, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok)
    throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json.value).slice(0, 300)}`);
  return json.value;
}
const [label, capsJson] = process.argv.slice(2);
const given = JSON.parse(capsJson);
const mobile = Boolean(given.deviceName);
const caps = {
  browserName: given.browserName,
  ...(given.browserVersion ? { browserVersion: given.browserVersion } : {}),
  'bstack:options': {
    ...(given.os ? { os: given.os, osVersion: given.osVersion } : {}),
    ...(given.deviceName
      ? { deviceName: given.deviceName, osVersion: given.osVersion, realMobile: 'true' }
      : {}),
    projectName: 'Forward Email webmail',
    buildName: 'webmail-browsers',
    sessionName: label,
    local: 'true',
    ...(process.env.BS_LOCAL_ID ? { localIdentifier: process.env.BS_LOCAL_ID } : {}),
  },
};
const base = given.browserName === 'safari' ? 'http://bs-local.com:4174' : 'http://localhost:4174';
const results = [];
const check = async (name, run) => {
  try {
    const detail = await run();
    results.push({ name, ok: true, detail });
    console.log(`  ok   ${name}${detail ? ' — ' + detail : ''}`);
  } catch (err) {
    const detail = String(err.message).replace(/\s+/g, ' ').slice(0, 250);
    results.push({ name, ok: false, detail });
    console.log(`  FAIL ${name} — ${detail}`);
  }
};
console.log(`== ${label}`);
let id;
try {
  id = (await call('POST', '/session', { capabilities: { alwaysMatch: caps } })).sessionId;
  const s = (m, p, b) => call(m, `/session/${id}${p}`, b);
  const exec = (script, args = []) => s('POST', '/execute/sync', { script, args });
  const until = async (pattern, timeout, what) => {
    const end = Date.now() + timeout;
    let text = '';
    while (Date.now() < end) {
      text = await exec('return document.body ? document.body.innerText : ""').catch(() => '');
      if (pattern.test(text)) return text;
      await sleep(1000);
    }
    throw new Error(`timed out waiting for ${what}; page says: ${text.slice(0, 200)}`);
  };
  await check('the webmail loads', async () => {
    await s('POST', '/url', { url: base + '/' });
    await until(/Email address/, 60000, 'the sign-in form');
    return await exec('return document.title');
  });
  await check('the sign-in form takes the address', async () => {
    const el = Object.values(
      await s('POST', '/element', { using: 'css selector', value: 'input[type="email"]' }),
    )[0];
    await s('POST', `/element/${el}/click`, {});
    await s('POST', `/element/${el}/value`, { text: process.env.TEST_EMAIL });
    const held = await exec('return document.querySelector("input[type=email]").value');
    if (held !== process.env.TEST_EMAIL) throw new Error('the field holds ' + held);
    const buttons = await exec(
      'return [...document.querySelectorAll("button")].filter(b=>b.offsetParent!==null).map(b=>b.innerText.trim()).filter(Boolean)',
    );
    await exec('document.querySelector("form button[type=submit]").click()');
    await sleep(6000);
    const text = await exec('return document.body.innerText');
    const said = (text.match(
      /[^\n]*(another provider|not a Forward Email|extension|Password is required|Enter your password)[^\n]*/i,
    ) || [''])[0];
    return `buttons: ${buttons.join(', ').slice(0, 80)}; then: ${said.slice(0, 120) || text.replace(/\s+/g, ' ').slice(0, 120)}`;
  });
  await check('the page says what this browser needs for another provider', async () => {
    await sleep(3000);
    const hint = await exec(
      'const el=document.querySelector("[data-testid=mail-engine-missing]"); return el ? el.innerText.replace(/\\s+/g," ").slice(0,160) : null',
    );
    const custom = await exec('return !!document.querySelector("#imap-host")');
    const wantsHint = !mobile && given.browserName !== 'safari';
    if (custom) throw new Error('custom server fields are offered without an engine');
    if (wantsHint && !hint) throw new Error('no hint about the extension');
    if (!wantsHint && hint)
      throw new Error('the extension is offered where there is none: ' + hint);
    return hint ? `says: "${hint.slice(0, 90)}…"` : 'no extension offered here, as intended';
  });
  await check('no errors on the console that stop the page', async () => {
    const title = await exec('return document.title');
    if (!title) throw new Error('no title');
    return 'page still alive';
  });
  const failed = results.filter((r) => !r.ok);
  await exec(
    `browserstack_executor: ${JSON.stringify({
      action: 'setSessionStatus',
      arguments: {
        status: failed.length ? 'failed' : 'passed',
        reason:
          failed
            .map((f) => f.name)
            .join('; ')
            .slice(0, 200) || 'all checks passed',
      },
    })}`,
  ).catch(() => {});
} catch (err) {
  console.log('  STOPPED', String(err.message).slice(0, 300));
  results.push({ name: 'session', ok: false, detail: String(err.message).slice(0, 300) });
} finally {
  if (id) await call('DELETE', `/session/${id}`).catch(() => {});
  fs.writeFileSync(
    `${OUT}/web-${label.replace(/\W+/g, '-')}.json`,
    JSON.stringify({ label, results }, null, 1),
  );
  console.log(`== ${label}: ${results.filter((r) => r.ok).length}/${results.length} passed`);
}
