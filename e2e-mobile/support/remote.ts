/**
 * Where the Appium session runs.
 *
 * - `local` (default): an Appium 2 server the workflow started on 127.0.0.1:4723,
 *   driving the CI emulator or simulator. Unchanged behaviour.
 * - `browserstack`: BrowserStack App Automate real devices. The workflow uploads
 *   the build first and passes the returned `bs://…` id as BROWSERSTACK_APP_URL.
 * - `web`: no Appium and no phone, a phone-sized browser on the web build
 *   (support/web-phone.ts), to check the specs themselves.
 *
 * Selected with E2E_REMOTE. For BrowserStack, credentials come from
 * BROWSERSTACK_USERNAME and BROWSERSTACK_ACCESS_KEY and never appear in
 * capabilities, logs or reports.
 */
import fs from 'node:fs';
import path from 'node:path';

export type AppiumRemote = 'local' | 'browserstack' | 'web';

export function appiumRemote(): AppiumRemote {
  const v = (process.env.E2E_REMOTE || 'local').toLowerCase();
  if (v !== 'local' && v !== 'browserstack' && v !== 'web') {
    throw new Error(`E2E_REMOTE must be "local", "browserstack" or "web" (got "${v}").`);
  }
  return v;
}

export function onRealDevice(): boolean {
  return appiumRemote() === 'browserstack';
}

/** Connection options for webdriverio's remote(). */
export function appiumConnection() {
  if (appiumRemote() === 'local') {
    return { hostname: '127.0.0.1', port: 4723, path: '/' } as const;
  }
  const user = process.env.BROWSERSTACK_USERNAME;
  const key = process.env.BROWSERSTACK_ACCESS_KEY;
  if (!user || !key) {
    throw new Error(
      'BROWSERSTACK_USERNAME and BROWSERSTACK_ACCESS_KEY are required when E2E_REMOTE=browserstack.',
    );
  }
  return {
    protocol: 'https',
    hostname: 'hub-cloud.browserstack.com',
    port: 443,
    path: '/wd/hub',
    user,
    key,
  } as const;
}

/** BrowserStack-only capabilities, merged into mobileCapabilities(). */
export function browserstackCapabilities(
  platform: 'ios' | 'android',
  name = 'smoke',
): Record<string, unknown> {
  const app = process.env.BROWSERSTACK_APP_URL;
  if (!app?.startsWith('bs://')) {
    throw new Error(
      'BROWSERSTACK_APP_URL must be the bs:// id returned by the App Automate upload.',
    );
  }
  const device = process.env.BS_DEVICE || (platform === 'ios' ? 'iPhone 15' : 'Google Pixel 8');
  const osVersion = process.env.BS_OS_VERSION || (platform === 'ios' ? '17' : '14.0');
  return {
    'appium:app': app,
    'appium:deviceName': device,
    'appium:platformVersion': osVersion,
    // BrowserStack re-signs the iOS app, and the web inspector then reports
    // its bundle id as "*", not net.forwardemail.mail. Appium only looks for
    // the page in apps whose bundle id it was given, so it skipped the app and
    // kept asking WebKit's content process, which lists no pages: "No WebView
    // context appeared" on every iPhone (runs 50312553366 and 50349881415).
    // The page also showed up about 10 seconds in, the whole of Appium's
    // default wait (20 tries, 500ms apart).
    ...(platform === 'ios'
      ? {
          'appium:additionalWebviewBundleIds': ['*'],
          'appium:webviewConnectRetries': 90,
        }
      : {}),
    'bstack:options': {
      projectName: 'mail.forwardemail.net',
      buildName: process.env.BS_BUILD_NAME || `local-${platform}`,
      sessionName: `${platform} ${name} · ${device} · ${osVersion}`,
      ...(process.env.BS_APPIUM_VERSION ? { appiumVersion: process.env.BS_APPIUM_VERSION } : {}),
      deviceLogs: true,
      // The specs only use the demo mailbox, but network capture stays off so a
      // future sign-in spec cannot leak test account credentials to BrowserStack.
      networkLogs: false,
      video: process.env.BS_VIDEO !== 'false',
    },
  };
}

/**
 * Mark the BrowserStack session passed or failed so the dashboard matches CI.
 * Does nothing on local runs. Best effort: it never hides a real failure.
 */
export async function markBrowserstackSession(
  browser: WebdriverIO.Browser | undefined,
  status: 'passed' | 'failed',
  reason = '',
): Promise<void> {
  if (!browser || !onRealDevice()) return;
  const payload = {
    action: 'setSessionStatus',
    arguments: { status, reason: reason.slice(0, 250) },
  };
  try {
    await browser.execute(`browserstack_executor: ${JSON.stringify(payload)}`);
  } catch {
    // The session may already be gone.
  }
}

/**
 * Do the work of ending a session, and wait for it no longer than `ms`.
 * BrowserStack now and then does not answer when a session is marked or
 * ended, and the client waits 5 minutes for it before it asks again. All the
 * tests of gestures.spec.ts had passed when that wait outlasted the hook and
 * failed the file (run 53162175967). A session nobody ended is closed by
 * BrowserStack itself once it has been idle. Says whether the work finished.
 */
export async function atMost(ms: number, work: () => Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const done = work().then(
    () => true,
    () => true,
  );
  try {
    return await Promise.race([done, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Add a spec file's session id (or why no session started) to
 * reports/browserstack-sessions.json, where scripts/browserstack.mjs report
 * reads them to fetch each session's link, video and logs for the run page.
 * The spec files run one after the other, so nothing else writes meanwhile.
 * Does nothing on local runs.
 */
export function recordBrowserstackSession(info: {
  name: string;
  sessionId?: string;
  error?: string;
}): void {
  if (!onRealDevice()) return;
  try {
    const dir = path.resolve('./reports');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'browserstack-sessions.json');
    const known = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
    fs.writeFileSync(file, JSON.stringify([...known, info]));
  } catch {
    // The report then says no session was found; the test result stands.
  }
}
