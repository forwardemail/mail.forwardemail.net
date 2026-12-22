/**
 * Android lists an app for "send email to" (ACTION_SENDTO with a mailto:
 * address) and for sharing text (ACTION_SEND) only with an intent filter for it. The generated project is rebuilt
 * from scratch, so scripts/configure-android-mail-app.cjs adds it every build.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

const sourceScript = join(process.cwd(), 'scripts', 'configure-android-mail-app.cjs');
const fixtures = [];

// As Tauri generates it: the launcher filter and the deep-link plugin's VIEW filter.
const MANIFEST = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <application android:label="Mail">
        <activity
            android:name=".MainActivity"
            android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
            <intent-filter >
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="mailto" />
            </intent-filter>
        </activity>
        <activity android:name=".OtherActivity" android:exported="false"></activity>
    </application>
</manifest>
`;

function fixture(manifest = MANIFEST) {
  const root = mkdtempSync(join(tmpdir(), 'forwardemail-mail-app-'));
  fixtures.push(root);
  mkdirSync(join(root, 'scripts'));
  cpSync(sourceScript, join(root, 'scripts', 'configure-android-mail-app.cjs'));
  const dir = join(root, 'src-tauri', 'gen', 'android', 'app', 'src', 'main');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'AndroidManifest.xml');
  writeFileSync(file, manifest);
  const run = () =>
    spawnSync(process.execPath, [join(root, 'scripts', 'configure-android-mail-app.cjs')], {
      encoding: 'utf8',
    });
  return { file, run };
}

afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** The intent filters of one activity, as {actions, schemes}. */
function filtersOf(xml, activity) {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const el = [...doc.getElementsByTagName('activity')].find(
    (a) => a.getAttribute('android:name') === activity,
  );
  return [...el.getElementsByTagName('intent-filter')].map((f) => ({
    actions: [...f.getElementsByTagName('action')].map((a) => a.getAttribute('android:name')),
    categories: [...f.getElementsByTagName('category')].map((c) => c.getAttribute('android:name')),
    schemes: [...f.getElementsByTagName('data')].map((d) => d.getAttribute('android:scheme')),
    types: [...f.getElementsByTagName('data')].map((d) => d.getAttribute('android:mimeType')),
  }));
}

describe('the Android mail app filter', () => {
  it('lets the main activity take "send email to" for mailto: addresses', () => {
    const { file, run } = fixture();
    expect(run().status).toBe(0);
    const xml = readFileSync(file, 'utf8');
    expect(
      new DOMParser().parseFromString(xml, 'application/xml').querySelector('parsererror'),
    ).toBeNull();
    expect(filtersOf(xml, '.MainActivity')).toContainEqual({
      actions: ['android.intent.action.SENDTO'],
      categories: ['android.intent.category.DEFAULT'],
      schemes: ['mailto'],
      types: [null],
    });
    // the browser's VIEW filter and the launcher stay as they were
    expect(filtersOf(xml, '.MainActivity')).toHaveLength(4);
    expect(filtersOf(xml, '.OtherActivity')).toEqual([]);
  });

  it('puts the main activity in the share sheet for text', () => {
    const { file, run } = fixture();
    expect(run().status).toBe(0);
    expect(filtersOf(readFileSync(file, 'utf8'), '.MainActivity')).toContainEqual({
      actions: ['android.intent.action.SEND'],
      categories: ['android.intent.category.DEFAULT'],
      schemes: [null],
      types: ['text/plain'],
    });
  });

  it('adds it once, however many builds run', () => {
    const { file, run } = fixture();
    run();
    const once = readFileSync(file, 'utf8');
    expect(run().status).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(once);
  });

  it('fails the build when the manifest has no main activity to add it to', () => {
    const { run } = fixture('<manifest><application></application></manifest>\n');
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/MainActivity not found/);
  });
});
