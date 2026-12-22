import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const workflowPath = path.join(process.cwd(), '.github/workflows/release-mobile.yml');
const workflow = readFileSync(workflowPath, 'utf8');
const androidStart = workflow.indexOf('\n  android:');
const androidFdroidStart = workflow.indexOf('\n  android-fdroid:', androidStart);
const iosStart = workflow.indexOf('\n  ios:', androidFdroidStart);
const androidJob = workflow.slice(androidStart, androidFdroidStart);
const androidFdroidJob = workflow.slice(androidFdroidStart, iosStart);
const iosJob = workflow.slice(iosStart);

describe('mobile release workflow contract', () => {
  it('publishes one dual-provider Android release without profile matrices', () => {
    expect(androidStart).toBeGreaterThan(-1);
    expect(androidFdroidStart).toBeGreaterThan(androidStart);
    expect(iosStart).toBeGreaterThan(androidFdroidStart);
    expect(androidJob).toContain('ANDROID_PUSH_PROVIDER: both');
    expect(androidJob).not.toContain('matrix.profile');
    expect(androidJob).not.toContain('profile: [play, fdroid]');
    expect(androidJob).toContain('forwardemail-mail_${VERSION}_android.apk');
    expect(androidJob).toContain('forwardemail-mail_${VERSION}_android.aab');
    expect(androidJob).not.toContain('android-play');
    expect(androidJob).not.toContain('android-fdroid');
  });

  it('publishes a separately signed Google-free UnifiedPush APK for F-Droid and Obtainium', () => {
    expect(androidFdroidStart).toBeGreaterThan(-1);
    expect(androidFdroidJob).toContain('Build signed UnifiedPush-only Android APK');
    expect(androidFdroidJob).toContain('pnpm tauri:android:build:fdroid');
    expect(androidFdroidJob).toContain('forwardemail-mail_${VERSION}_fdroid.apk');
    expect(androidFdroidJob).toContain('ANDROID_KEYSTORE_BASE64');
    expect(androidFdroidJob).toContain('VAPID_PUBLIC_KEY');
    expect(androidFdroidJob).not.toContain('GOOGLE_SERVICES_JSON_BASE64');
  });

  it('fails before toolchain setup when dual-provider release inputs are missing', () => {
    const preflight = androidJob.indexOf('Preflight Android release configuration');
    const toolchain = androidJob.indexOf('Install Rust stable');

    expect(preflight).toBeGreaterThan(-1);
    expect(toolchain).toBeGreaterThan(preflight);
    expect(androidJob).toContain('GOOGLE_SERVICES_JSON_BASE64');
    expect(androidJob).toContain('VAPID_PUBLIC_KEY');
  });

  it('saves the iOS dSYMs, since the archived app binary is stripped', () => {
    const build = iosJob.indexOf('pnpm tauri ios build');
    const upload = iosJob.indexOf('- name: Upload iOS dSYMs');
    expect(build).toBeGreaterThan(-1);
    expect(upload).toBeGreaterThan(build);
    const step = iosJob.slice(upload, iosJob.indexOf('\n\n', upload));
    expect(step).toContain('uses: actions/upload-artifact@');
    expect(step).toContain(
      'path: src-tauri/gen/apple/build/forwardemail-desktop_iOS.xcarchive/dSYMs',
    );
    // A diagnostics artifact that is missing must not fail the release.
    expect(step).toContain('if-no-files-found: warn');
    expect(step).toContain('retention-days: 90');
  });

  it('keeps Symbols/ when repacking the re-signed IPA', () => {
    expect(iosJob).not.toContain('zip -qry -X "$REPACK" Payload)');
    expect(iosJob).toContain('if [ -d "$WORK/Symbols" ]; then CONTENTS+=(Symbols); fi');
    expect(iosJob).toContain('zip -qry -X "$REPACK" "${CONTENTS[@]}"');
  });

  it('stops the release when the built app lacks the scene delegate', () => {
    const start = iosJob.indexOf('- name: Verify scene delegate (built IPA)');
    expect(start).toBeGreaterThan(iosJob.indexOf('- name: Rename IPA with version'));
    expect(start).toBeLessThan(iosJob.indexOf('- name: Attest iOS build provenance'));
    const step = iosJob.slice(start, iosJob.indexOf('\n      - name:', start));
    expect(step).toContain(
      'UIApplicationSceneManifest:UISceneConfigurations:UIWindowSceneSessionRoleApplication:0:UISceneDelegateClassName',
    );
    expect(step).toContain('xcrun otool -v -s __TEXT __objc_classname');
    expect(step).toContain('for CLASS in TaoSceneDelegate TaoWindowCapture; do');
    expect(step).toContain('exit 1');
  });

  it('finds the release for the tag as a manual run or a release gives it', () => {
    const action = readFileSync(
      path.join(process.cwd(), '.github/actions/resolve-release/action.yml'),
      'utf8',
    );
    const script = action
      .slice(action.indexOf('run: |\n') + 'run: |\n'.length)
      .replaceAll(/^ {8}/gm, '');
    const tags = [
      ...workflow.matchAll(/uses: \.\/\.github\/actions\/resolve-release\n\s+with:\n\s+tag: (.+)/g),
    ].map((match) => match[1]);
    expect(tags).toHaveLength(3);

    const dir = mkdtempSync(path.join(os.tmpdir(), 'resolve-release-'));
    try {
      // Answers as GitHub does when v0.2.0 is the only release.
      writeFileSync(
        path.join(dir, 'gh'),
        '#!/bin/sh\ncase "$*" in *\'"v0.2.0"\'*) echo 42 ;; esac\n',
      );
      chmodSync(path.join(dir, 'gh'), 0o755);
      for (const tag of tags) {
        for (const given of ['v0.2.0', '0.2.0']) {
          const output = path.join(dir, 'output');
          writeFileSync(output, '');
          const result = spawnSync('bash', ['-c', script], {
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              GH_REPO: 'example/mail',
              GITHUB_OUTPUT: output,
              TAG_IN: tag.replace(/\$\{\{.*\}\}/, given),
            },
          });
          expect(result.status, `${tag} with ${given}: ${result.stdout}${result.stderr}`).toBe(0);
          expect(readFileSync(output, 'utf8')).toContain('release_id=42\n');
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('iOS 27 SDK (ITMS-90725)', () => {
    const start = iosJob.indexOf('- name: Check Apple toolchain versions');
    const step = iosJob.slice(start, iosJob.indexOf('\n      - name:', start));
    // The step's shell script, as the runner gets it.
    const script = step
      .slice(step.indexOf('run: |\n') + 'run: |\n'.length)
      .split('\n')
      .map((line) => line.slice(10))
      .join('\n');

    // Runs the step with stand-ins for xcodebuild and xcrun that report the
    // given iPhoneOS SDK version.
    const runCheck = (sdkVersion) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'ios-sdk-check-'));
      try {
        writeFileSync(path.join(dir, 'xcodebuild'), '#!/bin/sh\necho "Xcode 27.2"\n');
        writeFileSync(path.join(dir, 'xcrun'), `#!/bin/sh\nprintf '%s\\n' '${sdkVersion}'\n`);
        chmodSync(path.join(dir, 'xcodebuild'), 0o755);
        chmodSync(path.join(dir, 'xcrun'), 0o755);
        return spawnSync('bash', ['-c', script], {
          encoding: 'utf8',
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it('builds on the Xcode 27 image and checks the SDK before building', () => {
      expect(iosJob).toContain('\n    runs-on: xcode-27\n');
      expect(start).toBeGreaterThan(iosJob.indexOf('- name: Select Xcode 27+ toolchain'));
      expect(start).toBeLessThan(iosJob.indexOf('- name: Install Rust stable'));
      expect(start).toBeLessThan(iosJob.indexOf('pnpm tauri ios build'));
      expect(script).toContain('xcrun --sdk iphoneos --show-sdk-version');
    });

    it('passes with the iOS 27 SDK or later', () => {
      for (const version of ['27.0', '27.2', '28.0']) {
        const result = runCheck(version);
        expect(result.status, `${version}: ${result.stdout}${result.stderr}`).toBe(0);
        expect(result.stdout).toContain(`iPhoneOS SDK ${version}`);
      }
    });

    it('stops the release with an older, missing or unreadable SDK version', () => {
      for (const version of ['26.5', '18.5', '', 'unknown']) {
        const result = runCheck(version);
        expect(result.status, `"${version}" was accepted`).not.toBe(0);
      }
      expect(runCheck('26.5').stdout).toContain('::error::iPhoneOS SDK 26.5 is older than 27');
    });
  });
});
