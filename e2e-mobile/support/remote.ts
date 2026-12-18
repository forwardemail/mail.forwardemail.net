/**
 * Where the Appium session runs.
 *
 * - `local` (default): an Appium 2 server the workflow started on 127.0.0.1:4723,
 *   driving the CI emulator or simulator. Unchanged behaviour.
 * - `browserstack`: BrowserStack App Automate real devices. The workflow uploads
 *   the build first and passes the returned `bs://…` id as BROWSERSTACK_APP_URL.
 *
 * Selected with E2E_REMOTE=browserstack. Credentials come from
 * BROWSERSTACK_USERNAME and BROWSERSTACK_ACCESS_KEY and never appear in
 * capabilities, logs or reports.
 */
import fs from 'node:fs';
import path from 'node:path';

export type AppiumRemote = 'local' | 'browserstack';

export function appiumRemote(): AppiumRemote {
  const v = (process.env.E2E_REMOTE || 'local').toLowerCase();
  if (v !== 'local' && v !== 'browserstack') {
    throw new Error(`E2E_REMOTE must be "local" or "browserstack" (got "${v}").`);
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
export function browserstackCapabilities(platform: 'ios' | 'android'): Record<string, unknown> {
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
      sessionName: `${platform} smoke · ${device} · ${osVersion}`,
      ...(process.env.BS_APPIUM_VERSION ? { appiumVersion: process.env.BS_APPIUM_VERSION } : {}),
      deviceLogs: true,
      // The smoke spec never signs in, but network capture stays off so a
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
 * Leave the session id (or why no session started) in
 * reports/browserstack-session.json, where scripts/browserstack.mjs report
 * reads it to fetch the session's link, video and logs for the run page.
 * Does nothing on local runs.
 */
export function recordBrowserstackSession(info: { sessionId?: string; error?: string }): void {
  if (!onRealDevice()) return;
  try {
    const dir = path.resolve('./reports');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'browserstack-session.json'), JSON.stringify(info));
  } catch {
    // The report then says no session was found; the test result stands.
  }
}
