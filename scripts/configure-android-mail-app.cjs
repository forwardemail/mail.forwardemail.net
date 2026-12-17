#!/usr/bin/env node
/**
 * Lets Android offer the app wherever it asks which mail app to use.
 *
 * The deep-link plugin gives the main activity an intent filter for
 * ACTION_VIEW with mailto: links, which is what a browser sends. Android's
 * own "compose a message to this address" (a contact's address, a "send
 * feedback" button, a share sheet) sends ACTION_SENDTO, and an app without a
 * filter for it is never listed there. src-tauri/gen/ is rebuilt from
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

const MARK = 'android.intent.action.SENDTO';
const manifest = fs.readFileSync(manifestPath, 'utf8');
if (manifest.includes(MARK)) process.exit(0);

const filter = `            <!-- "Send email to" from other apps (scripts/configure-android-mail-app.cjs) -->
            <intent-filter>
                <action android:name="${MARK}" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:scheme="mailto" />
            </intent-filter>
`;

// Inside the main activity, the one that is launched and takes mailto: links.
const activity = /(<activity\b[^>]*android:name="\.MainActivity"[\s\S]*?)(\s*<\/activity>)/;
if (!activity.test(manifest)) {
  console.error('configure-android-mail-app: MainActivity not found in AndroidManifest.xml');
  process.exit(1);
}
fs.writeFileSync(manifestPath, manifest.replace(activity, `$1\n${filter.trimEnd()}$2`));
console.log('Added the mailto: SENDTO intent filter to AndroidManifest.xml');
