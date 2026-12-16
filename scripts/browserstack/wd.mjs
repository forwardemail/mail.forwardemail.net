// A small W3C WebDriver client for BrowserStack App Automate. Credentials
// come from the environment and are never written anywhere.
import fs from 'node:fs';
const AUTH =
  'Basic ' + Buffer.from(`${process.env.BS_USER}:${process.env.BS_KEY}`).toString('base64');
const HUB = 'https://hub-cloud.browserstack.com/wd/hub';
async function call(method, path, body) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(HUB + path, {
        method,
        headers: { authorization: AUTH, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        json = { value: text };
      }
      if (!res.ok) {
        const err = new Error(
          `${method} ${path}: ${res.status} ${JSON.stringify(json.value).slice(0, 400)}`,
        );
        err.status = res.status;
        err.value = json.value;
        throw err;
      }
      return json.value;
    } catch (err) {
      if (err.status || attempt >= 2) throw err;
      await sleep(2000);
    }
  }
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function start({ device, os, app, name, platform = 'Android', extra = {} }) {
  const caps = {
    platformName: platform,
    'appium:app': app,
    'appium:deviceName': device,
    'appium:platformVersion': os,
    'appium:automationName': platform === 'Android' ? 'UiAutomator2' : 'XCUITest',
    ...(platform === 'Android'
      ? { 'appium:autoGrantPermissions': true }
      : { 'appium:autoAcceptAlerts': true, 'appium:webviewConnectTimeout': 30000 }),
    'appium:newCommandTimeout': 300,
    'bstack:options': {
      projectName: 'Forward Email background mail',
      buildName: process.env.BS_BUILD || 'background-mail',
      sessionName: name,
      ...(platform === 'Android' ? { appiumVersion: '2.19.0' } : {}),
      idleTimeout: 300,
      debug: true,
      networkLogs: false,
      deviceLogs: true,
      ...extra,
    },
  };
  const value = await call('POST', '/session', { capabilities: { alwaysMatch: caps } });
  return attach(value.sessionId);
}
/** Drive a session that is already running, by its id. */
export function attach(id) {
  const s = (m, p, b) => call(m, `/session/${id}${p}`, b);
  const driver = {
    id,
    contexts: () => s('GET', '/contexts'),
    context: (name) => s('POST', '/context', { name }),
    exec: (script, args = []) => s('POST', '/execute/sync', { script, args }),
    execAsync: (script, args = []) => s('POST', '/execute/async', { script, args }),
    timeouts: (t) => s('POST', '/timeouts', t),
    find: (using, value) =>
      s('POST', '/element', { using, value }).then((e) => Object.values(e)[0]),
    findAll: (using, value) =>
      s('POST', '/elements', { using, value }).then((l) => l.map((e) => Object.values(e)[0])),
    click: (el) => s('POST', `/element/${el}/click`, {}),
    text: (el) => s('GET', `/element/${el}/text`),
    type: (el, text) => s('POST', `/element/${el}/value`, { text }),
    source: () => s('GET', '/source'),
    frame: (el) =>
      s('POST', '/frame', {
        id: el === null ? null : { 'element-6066-11e4-a52e-4f735466cecf': el },
      }),
    shot: async (file) =>
      fs.writeFileSync(file, Buffer.from(await s('GET', '/screenshot'), 'base64')),
    mobile: (cmd, args = {}) =>
      s('POST', '/execute/sync', { script: `mobile: ${cmd}`, args: [args] }),
    key: (code) => s('POST', '/appium/device/press_keycode', { keycode: code }),
    status: (status, reason) =>
      s('POST', '/execute/sync', {
        script: `browserstack_executor: ${JSON.stringify({ action: 'setSessionStatus', arguments: { status, reason: reason.slice(0, 250) } })}`,
        args: [],
      }),
    quit: () => s('DELETE', ''),
  };
  return driver;
}
// The webview context of the Tauri app, once it is there.
export async function webview(driver, timeout = 60000) {
  const until = Date.now() + timeout;
  let seen = [];
  while (Date.now() < until) {
    seen = (await driver.contexts()).map((c) => (typeof c === 'string' ? c : c.id));
    const found = seen.find((c) => c.startsWith('WEBVIEW'));
    if (found) return found;
    await sleep(1500);
  }
  throw new Error('no webview context: ' + seen.join(','));
}
