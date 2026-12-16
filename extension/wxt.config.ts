import { readFileSync } from 'node:fs';
import { defineConfig } from 'wxt';
import { LOCAL_PAGES, PAGES } from './protocol';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

/**
 * The key gives the extension the same id on every computer when it is
 * loaded from a folder, so the desktop app's registration (host.rs
 * CHROME_DEV_ID) names it. It is a public key: there is nothing secret here.
 * A store gives the published extension an id of its own, which the app
 * learns at build time from FE_EXTENSION_CHROME_IDS.
 */
const DEV_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxyyr5o3axNnNMm3GxYCjtFs7q9gASy/rbwXPcUreKqWqo3iQikU1dJZxEBx/pSAUIv336TkDKifw1l0ev/CNNxaj6TwZds2jkwTKK+m+mJTlALCjSr3AqfEG9nzaFwlJTZEmhboC+BtKRzWnZF0dHkVUJ31jGKX7+YOE3lJA8t7Pb+yagJ16YJdzwYJ2h3H+MpDhYnTSbHe9iEwmx17HjQi183uXsRuqHrOB0Xuj5FwCo9hT8DFggWwiLWPfT0cNKB8/1SZLsnQkl8oLXoxv+rYvLevSW1X3FHuwwVU/tO/HRsNfp6MPlk8QUzQu0ebC+Lc9xML8kFMriyU8S5pLkwIDAQAB'; // gitleaks:allow (a public key)

export default defineConfig({
  outDir: '../dist-extension',
  zip: {
    name: 'forward-email-extension',
    artifactTemplate: '{{name}}-{{version}}-{{browser}}.zip',
    sourcesTemplate: '{{name}}-{{version}}-sources.zip',
  },
  manifest: ({ browser }) => ({
    name: 'Forward Email',
    description:
      'Use Gmail, Outlook, Yahoo or any other mail account in Forward Email webmail. Your mail goes straight from your computer to your provider.',
    version,
    homepage_url: 'https://forwardemail.net',
    // Only what it does: talk to the Forward Email app on this computer.
    permissions: ['nativeMessaging'],
    // A store build has the store's own key. Set FE_EXTENSION_STORE=1 for it.
    ...(browser !== 'firefox' && !process.env.FE_EXTENSION_STORE ? { key: DEV_KEY } : {}),
    ...(browser === 'firefox'
      ? {
          browser_specific_settings: {
            gecko: { id: 'mail-engine@forwardemail.net', strict_min_version: '115.0' },
          },
        }
      : {}),
    // (no host permissions: the pages are named by the content script)
  }),
  hooks: {
    'build:manifestGenerated': (wxt, manifest) => {
      // A developer's build (pnpm extension:build, extension:dev) also runs
      // on localhost. The archives made for a release (production mode) do not.
      const local = wxt.config.mode !== 'production';
      for (const script of manifest.content_scripts ?? []) {
        if (!local) {
          script.matches = (script.matches ?? []).filter((match) => !LOCAL_PAGES.includes(match));
        }
        // Every page it runs on is one of ours, and nothing else is.
        for (const match of script.matches ?? []) {
          if (!PAGES.includes(match)) throw new Error(`Unexpected page in the manifest: ${match}`);
        }
        if (!script.matches?.length) throw new Error('The extension would run on no page');
      }
    },
  },
});
