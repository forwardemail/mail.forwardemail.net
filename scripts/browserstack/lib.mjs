import fs from 'node:fs';
import { start, webview, sleep } from './wd.mjs';
export { sleep };
export const EMAIL = process.env.TEST_EMAIL;
export const PASSWORD = process.env.TEST_PASSWORD;
/** BS_PLATFORM=ios for an .ipa; Android otherwise. */
export const IOS = (process.env.BS_PLATFORM || '').toLowerCase() === 'ios';
/** Where results and screenshots go. */
export const OUT = process.env.BS_OUT || 'test-results/browserstack';
fs.mkdirSync(OUT, { recursive: true });
for (const name of ['BS_USER', 'BS_KEY', 'BS_APP', 'TEST_EMAIL', 'TEST_PASSWORD']) {
  if (!process.env[name]) throw new Error(`${name} is not set; see docs/device-tests.md`);
}
export async function open(device, os, name, extra) {
  const d = await start({
    device,
    os,
    app: process.env.BS_APP,
    name,
    extra,
    platform: IOS ? 'iOS' : 'Android',
  });
  await sleep(6000);
  // The web view can be listed a moment before it can be entered, and a
  // phone coming back to the app builds it again.
  d.web = async () => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await d.context(await webview(d));
      } catch (err) {
        if (attempt >= 5) throw err;
        await sleep(2000);
      }
    }
  };
  d.native = () => d.context('NATIVE_APP');
  await d.web();
  await d.timeouts({ script: 120000 });
  d.ask = (cmd, args = {}) =>
    d.execAsync(
      'const [c,a,done]=arguments; window.__TAURI_INTERNALS__.invoke(c,a).then(r=>done({ok:true,r}),e=>done({ok:false,e}))',
      [cmd, args],
    );
  d.page = () => d.exec('return document.body.innerText');
  // Wait until the page's text matches, and return the text.
  d.until = async (pattern, timeout = 60000, what = String(pattern)) => {
    const end = Date.now() + timeout;
    let text = '';
    while (Date.now() < end) {
      text = await d.page().catch(() => '');
      if (pattern.test(text)) return text;
      await sleep(1000);
    }
    throw new Error(`timed out waiting for ${what}; page says: ${text.slice(0, 500)}`);
  };
  // Type into a field the way a person does, so the framework hears it.
  d.fill = async (css, value) => {
    const el = await d.find('css selector', css);
    await d.click(el);
    await d.exec(
      'arguments[0].value = ""; arguments[0].dispatchEvent(new Event("input",{bubbles:true}))',
      [{ 'element-6066-11e4-a52e-4f735466cecf': el }],
    );
    await d.type(el, value);
    // A phone's keyboard sometimes drops or changes a character typed this
    // fast. What matters is what the field holds, so it is set right.
    const ref = { 'element-6066-11e4-a52e-4f735466cecf': el };
    const held = await d.exec('return arguments[0].value', [ref]);
    if (held !== value) {
      await d.exec(
        'const [el,v]=arguments; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(el,v); el.dispatchEvent(new Event("input",{bubbles:true}));',
        [ref, value],
      );
      d.retyped = (d.retyped || 0) + 1;
    }
  };
  d.tap = async (text, tag = 'button') => {
    const ok = await d.exec(
      `const [t,tag]=arguments; const el=[...document.querySelectorAll(tag)].find(e=>e.offsetParent!==null && ((e.innerText||'').trim().replace(/\\s+/g,' ').startsWith(t) || (e.getAttribute('aria-label')||'').startsWith(t))); if(!el) return false; el.scrollIntoView({block:'center'}); el.click(); return true;`,
      [text, tag],
    );
    if (!ok) throw new Error(`no visible ${tag} "${text}"`);
  };
  return d;
}
export async function finish(d, results) {
  const failed = results.filter((r) => !r.ok);
  await d
    .status(
      failed.length ? 'failed' : 'passed',
      failed.length ? failed.map((f) => f.name).join('; ') : 'all checks passed',
    )
    .catch(() => {});
  await d.quit().catch(() => {});
}
