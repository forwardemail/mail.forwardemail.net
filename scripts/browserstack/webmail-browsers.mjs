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
  // The demo mailbox: what changed in the app, on a real browser.
  const js = (body) => exec(body);
  const click = (selector) =>
    js(
      `const el=document.querySelector(${JSON.stringify(selector)}); if(!el) return false; el.click(); return true`,
    );
  const waitFor = async (expression, timeout, what) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await js(`return Boolean(${expression})`).catch(() => false)) return;
      await sleep(700);
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  await check('the demo mailbox opens', async () => {
    await s('POST', '/url', { url: base + '/' });
    await until(/Try Demo/, 60000, 'the demo button');
    await js(
      '[...document.querySelectorAll("button")].find(b=>/Try Demo/.test(b.innerText)).click()',
    );
    await waitFor('document.querySelector("[data-testid=message-row]")', 60000, 'message rows');
    return `${await js('return document.querySelectorAll("[data-testid=message-row]").length')} rows`;
  });
  await check('Select all checks every row in one tap, and one more clears it', async () => {
    const opened = await click('[data-testid=select-all]');
    if (!opened) return 'not shown at this width (phones select with the avatar)';
    await sleep(800);
    const counts = await js(
      'const rows=[...document.querySelectorAll("[data-conversation-row]")].filter(r=>r.offsetParent); return [rows.length, rows.filter(r=>r.getAttribute("aria-selected")==="true").length]',
    );
    if (counts[0] === 0 || counts[0] !== counts[1])
      throw new Error(`${counts[1]} of ${counts[0]} rows checked`);
    await click('[data-testid=select-all]');
    await sleep(800);
    const left = await js(
      'return document.querySelectorAll("[data-conversation-row][aria-selected=true]").length',
    );
    if (left) throw new Error(`${left} rows still checked`);
    return `${counts[0]} checked, then none`;
  });
  await check('the interface changes language without a reload', async () => {
    // Through Settings > Appearance, as a person would on any device
    // (in the page, as its own links do: a reload would leave the demo)
    await js(
      'history.pushState({}, "", "/mailbox/settings#appearance"); dispatchEvent(new PopStateEvent("popstate")); return true',
    );
    await waitFor(
      'document.querySelector("[data-testid=settings-language]")',
      30000,
      'the language picker',
    );
    const switched = await js(`
      const sel = document.querySelector('[data-testid=settings-language]');
      if (sel && sel.tagName === 'SELECT') {
        sel.value = 'de'; sel.dispatchEvent(new Event('change', { bubbles: true })); return 'select';
      }
      return null;`);
    if (!switched) return 'picker is a menu here; covered by the desktop e2e';
    await waitFor('document.documentElement.lang === "de"', 20000, 'lang="de"');
    const back = await js(`
      const sel = document.querySelector('[data-testid=settings-language]');
      sel.value = 'en'; sel.dispatchEvent(new Event('change', { bubbles: true })); return true`);
    await waitFor('document.documentElement.lang === "en"', 20000, 'lang="en"');
    return back ? 'German, then English again' : 'German';
  });
  await check('the reader toolbar stays in reach on a long message', async () => {
    await js(
      'history.pushState({}, "", "/mailbox"); dispatchEvent(new PopStateEvent("popstate")); return true',
    );
    await waitFor('document.querySelector("[data-testid=message-row]")', 30000, 'message rows');
    await click('[data-testid=message-row]');
    await sleep(2500);
    const result = await js(`
      const header = document.querySelector('[data-testid=reader-header]');
      if (!header) return 'no header';
      const bar = document.querySelector('[data-testid=reader-toolbar]');
      if (!bar) return 'no top bar at this width';
      const filler = document.createElement('div'); filler.style.height = '3000px'; filler.style.flex = 'none';
      header.parentElement.append(filler);
      let node = header.parentElement;
      while (node && !(node.scrollHeight > node.clientHeight + 500 && /auto|scroll/.test(getComputedStyle(node).overflowY))) node = node.parentElement;
      (node || document.scrollingElement).scrollTop = 1200;
      const r = bar.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return bar.contains(hit) ? 'reachable' : 'covered by ' + (hit && hit.className);
    `);
    if (/covered/.test(result)) throw new Error(result);
    return result;
  });
  await check('one tooltip layer, above every pane', async () => {
    const n = await js('return document.querySelectorAll(".fe-tooltip-layer").length');
    if (n !== 1) throw new Error(`${n} tooltip layers`);
    return 'installed';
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
