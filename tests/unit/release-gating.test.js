/**
 * Contracts for the release-pipeline hardening of 2026-09-13. Each rule here
 * closes a way a red run could still ship or a secret could leak; see
 * docs/release-readiness.md ("Pipeline hardening completed").
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = process.cwd();
const readWorkflow = (name) => readFileSync(path.join(root, '.github', 'workflows', name), 'utf8');

const releaseWorkflow = readWorkflow('release.yml');
const desktopWorkflow = readWorkflow('release-desktop.yml');
const mobileWorkflow = readWorkflow('release-mobile.yml');
const ciWorkflow = readWorkflow('ci.yml');
const deployWorkflow = readWorkflow('deploy.yml');

const jobBlock = (workflow, jobName) => {
  const start = workflow.indexOf(`\n  ${jobName}:\n`);
  expect(start).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
};

describe('release gating contracts', () => {
  it('deploys the web app only when every release gate succeeded', () => {
    const deploy = jobBlock(releaseWorkflow, 'deploy');
    expect(deploy).toContain(
      'needs: [create-release, e2e-webview, ci-gate, build-desktop, publish]',
    );
    expect(deploy).toContain("needs.e2e-webview.result == 'success'");
    expect(deploy).toContain("needs.ci-gate.result == 'success'");
    expect(deploy).toContain("needs.build-desktop.result == 'success'");
    // A skipped publish is still fine (np may have published first) but only
    // once the gates above have passed.
    expect(deploy).toContain("needs.publish.result == 'skipped'");
  });

  it('promotes the release from the orchestrator only, after mobile assets and checksums', () => {
    const publishRelease = jobBlock(desktopWorkflow, 'publish-release');
    expect(publishRelease).toContain("inputs.release_id == ''");
    const publish = jobBlock(releaseWorkflow, 'publish');
    expect(publish).toContain('needs: [create-release, build-desktop, build-mobile, checksums]');
  });

  it('runs the release CI gate with the non-mutating unit script', () => {
    const gate = jobBlock(releaseWorkflow, 'ci-gate');
    expect(gate).toContain('run: pnpm test:unit');
    expect(gate).not.toContain('pnpm test --');
  });

  it('does not hand the signing secrets to workflows that reference none', () => {
    // Match the YAML key on its own line; the explanatory comments in those
    // jobs mention the phrase and must not satisfy or fail this check.
    const inheritLine = /^ {4}secrets: inherit\s*$/m;
    for (const job of ['e2e-webview', 'release-screenshots']) {
      expect(jobBlock(releaseWorkflow, job)).not.toMatch(inheritLine);
    }
    expect(jobBlock(desktopWorkflow, 'e2e-webview-gate')).not.toMatch(inheritLine);
    // The builds still need the signing set, and get it by name: each called
    // workflow receives the secrets it declares and no others.
    expect(releaseWorkflow).not.toMatch(inheritLine);
    expect(jobBlock(releaseWorkflow, 'build-desktop')).toContain(
      'TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}',
    );
  });

  it('keeps secrets and untrusted text out of rendered commands', () => {
    expect(mobileWorkflow).not.toContain('echo "${{ secrets.ANDROID_KEYSTORE_BASE64 }}"');
    expect(mobileWorkflow).toContain('printf \'%s\' "$ANDROID_KEYSTORE_BASE64" | base64 -d');
    expect(ciWorkflow).toContain('const body = process.env.CLEAR_WARNING;');
    expect(ciWorkflow).not.toContain(
      'const body = `${{ steps.clear_check.outputs.clear_warning }}`;',
    );
  });

  it('binds the Worker to whatever bucket the assets were synced to', () => {
    for (const workflow of [releaseWorkflow, deployWorkflow]) {
      expect(workflow).not.toContain('myselfhosted-webmail-test-1');
      expect(workflow).toContain(
        'sed -i -E "s/^bucket_name = \\".*\\"/bucket_name = \\"${R2_BUCKET}\\"/"',
      );
      expect(workflow).toContain('R2_BUCKET variable is not set');
    }
  });
});

describe('release version', () => {
  const step = releaseWorkflow.slice(
    releaseWorkflow.indexOf('- name: Extract and validate version'),
    releaseWorkflow.indexOf('# Reuse the release that `np` already created'),
  );
  const script = step
    .slice(step.indexOf('run: |\n') + 'run: |\n'.length)
    .replaceAll(/^ {10}/gm, '');
  const validate = (tag) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'release-version-'));
    const output = path.join(dir, 'output');
    try {
      writeFileSync(output, '');
      const { status } = spawnSync('bash', ['-c', script], {
        env: {
          ...process.env,
          INPUT_VERSION: '',
          GITHUB_REF: `refs/tags/${tag}`,
          GITHUB_OUTPUT: output,
        },
      });
      return { status, output: readFileSync(output, 'utf8') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('accepts a release tag', () => {
    expect(validate('v1.3.0')).toEqual({ status: 0, output: 'version=1.3.0\n' });
  });

  it('stops at a prerelease, which would reach every user as Latest', () => {
    for (const tag of ['v1.3.0-beta.1', 'v1.3.0-1', 'v1.3']) {
      expect(validate(tag), tag).toEqual({ status: 1, output: '' });
    }
  });
});

describe('pull request checks', () => {
  it('goes on when the comment on a pull request from a fork is refused', () => {
    const start = ciWorkflow.indexOf('- name: Comment clear-manifest warning');
    expect(start).toBeGreaterThan(-1);
    const step = ciWorkflow.slice(start, ciWorkflow.indexOf('\n      - name:', start));
    expect(step).toMatch(/^ {8}continue-on-error: true$/m);
  });

  it('keeps Dependabot off exactly the packages that are patched', () => {
    const { pnpm } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    const patched = Object.keys(pnpm.patchedDependencies).map((key) =>
      key.slice(0, key.lastIndexOf('@')),
    );
    const dependabot = readFileSync(path.join(root, '.github', 'dependabot.yml'), 'utf8');
    const app = dependabot.slice(0, dependabot.indexOf('directory: /e2e-webview'));
    // An entry without update-types ignores every version.
    const ignored = [...app.matchAll(/- dependency-name: '([^']+)'\n(?!\s+update-types:)/g)].map(
      (match) => match[1],
    );
    expect(ignored.sort()).toEqual(patched.sort());
  });
});

describe('release asset upload resilience', () => {
  const uploadAction = readFileSync(
    path.join(root, '.github', 'actions', 'upload-release-asset', 'action.yml'),
    'utf8',
  );
  const buildDesktopWorkflow = readWorkflow('build-desktop.yml');

  it('lets tauri-action retry builds and uploads inside the job', () => {
    // v0.6.2 is the first pinned release with `retryAttempts`. GitHub's upload
    // endpoint failed three rows of v0.13.9 with transient 5xx responses.
    expect(desktopWorkflow).toMatch(
      /tauri-apps\/tauri-action@84b9d35b5fc46c1e45415bdb6144030364f7ebc5 # v0\.6\.2/,
    );
    expect(buildDesktopWorkflow).toMatch(
      /tauri-apps\/tauri-action@84b9d35b5fc46c1e45415bdb6144030364f7ebc5 # v0\.6\.2/,
    );
    expect(jobBlock(desktopWorkflow, 'build-and-release')).toContain('retryAttempts: 3');
  });

  it('routes every first-party asset upload through the retrying action', () => {
    for (const [name, workflow] of [
      ['release-desktop.yml', desktopWorkflow],
      ['release-mobile.yml', mobileWorkflow],
    ]) {
      expect(workflow, `${name} still uploads directly`).not.toContain('uploads.github.com');
      expect(workflow).toContain('uses: ./.github/actions/upload-release-asset');
    }
    // Snap, APK, AAB, Google-free APK, IPA, checksums and their signature,
    // and the browser extension's two archives.
    const uses = [desktopWorkflow, mobileWorkflow, releaseWorkflow]
      .join('\n')
      .match(/uses: \.\/\.github\/actions\/upload-release-asset/g);
    expect(uses).toHaveLength(9);
    expect(jobBlock(releaseWorkflow, 'build-extension')).not.toContain('uploads.github.com');
    // The only remaining direct upload is the draft-to-published migration
    // loop, which carries its own retry.
    const migration = jobBlock(releaseWorkflow, 'publish');
    expect(migration).toContain('uploads.github.com');
    expect(migration).toContain('for attempt in 1 2 3 4 5');
  });

  it('retries with backoff, clobbers partial assets, and verifies the size', () => {
    expect(uploadAction).toContain("default: '5'");
    expect(uploadAction).toContain('delete_existing');
    expect(uploadAction).toContain('sleep $(( attempt * attempt * 5 ))');
    expect(uploadAction).toContain('[ "$remote" = "$size" ]');
    expect(uploadAction).toContain('&& verify; then');
  });
});

describe('latest release promotion', () => {
  it('publishes first and marks Latest in a separate call', () => {
    // make_latest sent on the PATCH that flips draft=false is silently
    // dropped (GitHub validates it against the draft), which is how v0.14.0
    // through v0.14.4 all published without becoming Latest.
    const publish = jobBlock(releaseWorkflow, 'publish');
    expect(publish).not.toContain('-f draft=false -f make_latest=true');
    expect(publish).toContain('releases/${RELEASE_ID}" -f draft=false');
    expect(publish).toContain('releases/${TARGET_ID}" -f make_latest=true');
    // Both branches feed the same make_latest call.
    expect(publish).toContain('TARGET_ID="$OTHER_PUBLISHED"');
    expect(publish).toContain('TARGET_ID="$RELEASE_ID"');
  });

  it('does not report publish as done until releases/latest reflects the tag', () => {
    const publish = jobBlock(releaseWorkflow, 'publish');
    expect(publish).toContain("releases/latest\" --jq '.tag_name'");
    expect(publish).toContain('if [ "$latest" = "$TAG" ]; then');
    expect(publish).toContain('after marking it latest');
    expect(publish).toContain('exit 1');
  });

  it('repairs Latest from the summary before failing a green run', () => {
    const summary = jobBlock(releaseWorkflow, 'release-summary');
    expect(summary).toContain('- name: Verify the release is published and Latest');
    expect(summary).toContain("releases/tags/${TAG}\" --jq '.draft'");
    expect(summary).toContain("releases/latest\" --jq '.tag_name'");
    // Self-heal covers the np-published path, where the publish job is skipped.
    expect(summary).toContain('releases/${release_id}" -f make_latest=true');
    expect(summary).toContain('even after marking it latest');
  });
});
