#!/usr/bin/env node
/**
 * Lets Android offer the app wherever it asks which mail app to use.
 *
 * The deep-link plugin gives the main activity an intent filter for
 * ACTION_VIEW with mailto: links, which is what a browser sends. Android's
 * own "compose a message to this address" (a contact's address, a "send
 * feedback" button) sends ACTION_SENDTO, and sharing text sends ACTION_SEND.
 * An app without a filter for them is never listed there. MainActivity.kt
 * handles both. src-tauri/gen/ is rebuilt from
 * scratch, so this runs on every Android build (android-build.sh,
 * android-dev.sh).
 */
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const manifestPath = path.join(
  root,
  'src-tauri',
  'gen',
  'android',
  'app',
  'src',
  'main',
  'AndroidManifest.xml',
);

if (!fs.existsSync(manifestPath)) process.exit(0);

const manifest = fs.readFileSync(manifestPath, 'utf8');
const intentFilter = (
  comment,
  action,
  data,
) => `            <!-- ${comment} (scripts/configure-android-mail-app.cjs) -->
            <intent-filter>
                <action android:name="${action}" />
                <category android:name="android.intent.category.DEFAULT" />
                <data ${data} />
            </intent-filter>
`;
const filters = [
  ['"Send email to" from other apps', 'android.intent.action.SENDTO', 'android:scheme="mailto"'],
  ['Text shared from other apps', 'android.intent.action.SEND', 'android:mimeType="text/plain"'],
]
  .filter(([, action]) => !manifest.includes(`"${action}"`))
  .map((filter) => intentFilter(...filter))
  .join('');
if (!filters) process.exit(0);

// Inside the main activity, the one that is launched and takes mailto: links.
const activity = /(<activity\b[^>]*android:name="\.MainActivity"[\s\S]*?)(\s*<\/activity>)/;
if (!activity.test(manifest)) {
  console.error('configure-android-mail-app: MainActivity not found in AndroidManifest.xml');
  process.exit(1);
}
fs.writeFileSync(manifestPath, manifest.replace(activity, `$1\n${filters.trimEnd()}$2`));
console.log('Added the mailto: SENDTO and text SEND intent filters to AndroidManifest.xml');
