import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const screenshotWorkflow = readFileSync(
  join(repositoryRoot, '.github/workflows/readme-screenshots.yml'),
  'utf8',
);
const releaseWorkflow = readFileSync(join(repositoryRoot, '.github/workflows/release.yml'), 'utf8');
const screenshotScript = readFileSync(
  join(repositoryRoot, 'scripts/update-readme-screenshots.mjs'),
  'utf8',
);
const releaseAssetPublisher = join(repositoryRoot, 'scripts/publish-release-screenshots.sh');

describe('release screenshot workflow', () => {
  it('runs after the deploy from the exact release revision without gating a shipped release', () => {
    expect(screenshotWorkflow).toContain('workflow_call:');
    expect(screenshotWorkflow).not.toContain('workflow_run:');
    expect(screenshotWorkflow).toContain('ref: ${{ inputs.source_ref }}');
    expect(screenshotWorkflow).toContain('pnpm screenshots:readme "${args[@]}"');
    expect(screenshotWorkflow).not.toContain('pnpm screenshots:readme --');
    expect(screenshotWorkflow).not.toContain('continue-on-error:');

    expect(releaseWorkflow).toContain('release-screenshots:');
    expect(releaseWorkflow).toContain('uses: ./.github/workflows/readme-screenshots.yml');
    expect(releaseWorkflow).toContain("base_url: 'https://mail.forwardemail.net'");
    expect(releaseWorkflow).toContain('source_ref: ${{ github.sha }}');
    expect(releaseWorkflow).toContain('needs: [create-release, deploy]');

    // By the time screenshots run the binaries and web app have shipped. A
    // failed gallery refresh (a concurrent merge on main, a layout change)
    // must surface as a warning to rerun, not turn a good release red.
    expect(releaseWorkflow).not.toContain('"release-screenshots:$SHOTS"');
    expect(releaseWorkflow).toContain('::warning::release-screenshots result=$SHOTS');
    expect(releaseWorkflow).not.toContain("needs.release-screenshots.result == 'success'");
  });

  it('publishes the complete tracked screenshot set through README.md', () => {
    expect(screenshotWorkflow).toContain("screenshot_root='docs/screenshots'");
    expect(screenshotWorkflow).toContain('Expected 64 screenshots');
    expect(screenshotWorkflow).toContain('<!-- readme-screenshots:start -->');
    expect(screenshotWorkflow).toContain('<!-- readme-screenshots:end -->');
    expect(screenshotWorkflow).toContain('README does not reference $image');
    expect(screenshotWorkflow).toContain('Expected 64 unique README screenshot references');
    expect(screenshotWorkflow).toContain('git status --porcelain -- README.md docs/screenshots');
    expect(screenshotWorkflow).toContain('git add README.md docs/screenshots');
    // A re-run replays a second capture over the first; binary JPEGs cannot
    // merge, so the freshly captured set must win the rebase.
    expect(screenshotWorkflow).toContain('git rebase -X theirs origin/main');
    // The checkout keeps no push token in .git/config; the one push
    // authenticates explicitly with the job's GITHUB_TOKEN.
    expect(screenshotWorkflow).toContain('persist-credentials: false');
    expect(screenshotWorkflow).not.toContain('git push origin HEAD:main');
    expect(screenshotWorkflow).toContain(
      'git push "https://x-access-token:${GITHUB_TOKEN}@github.com/${GITHUB_REPOSITORY}.git" HEAD:main',
    );

    expect(screenshotScript).toContain("const DEFAULT_OUTPUT_DIRECTORY = 'docs/screenshots'");
    expect(screenshotScript).toContain('replaceScreenshotGallery');
    expect(screenshotScript).toContain('pnpm screenshots:readme [options]');
    expect(screenshotScript).not.toContain('pnpm screenshots:readme -- [options]');
  });

  it('formats generated README Markdown before validation and commit', () => {
    const generationIndex = screenshotWorkflow.indexOf('pnpm screenshots:readme "${args[@]}"');
    const formattingIndex = screenshotWorkflow.indexOf('pnpm exec prettier README.md --write');
    const validationIndex = screenshotWorkflow.indexOf(
      '- name: Validate the complete README screenshot set',
    );
    const changeDetectionIndex = screenshotWorkflow.indexOf(
      'git status --porcelain -- README.md docs/screenshots',
    );
    const stagingIndex = screenshotWorkflow.indexOf('git add README.md docs/screenshots');

    expect(screenshotWorkflow).toContain(
      '- name: Format generated README Markdown\n        if: ${{ !inputs.dry_run }}',
    );
    expect(generationIndex).toBeGreaterThanOrEqual(0);
    expect(formattingIndex).toBeGreaterThan(generationIndex);
    expect(validationIndex).toBeGreaterThan(formattingIndex);
    expect(changeDetectionIndex).toBeGreaterThan(formattingIndex);
    expect(stagingIndex).toBeGreaterThan(changeDetectionIndex);
  });

  it('does not publish screenshots as Actions or GitHub Release assets', () => {
    expect(screenshotWorkflow).not.toContain('actions/upload-artifact');
    expect(screenshotWorkflow).not.toContain('gh release');
    expect(screenshotWorkflow).not.toContain('uploads.github.com');
    expect(screenshotWorkflow).not.toContain('SHA256SUMS.txt');
    expect(screenshotWorkflow).not.toContain('Forward-Email-screenshots');
    expect(releaseWorkflow).not.toContain('release_tag:');
    expect(existsSync(releaseAssetPublisher)).toBe(false);
  });
});

describe('publishing the screenshots to main', () => {
  const step = screenshotWorkflow.slice(
    screenshotWorkflow.indexOf('- name: Commit README.md and docs/screenshots to main'),
    screenshotWorkflow.indexOf('- name: Summarize README screenshot publication'),
  );
  const script = step
    .slice(step.indexOf('run: |\n') + 'run: |\n'.length)
    .replaceAll(/^ {10}/gm, '');

  // Runs the step in a checkout of `branch`, against a local stand-in for GitHub.
  const publishFrom = (branch) => {
    const dir = mkdtempSync(join(tmpdir(), 'screenshots-'));
    const work = join(dir, 'work');
    const bare = join(dir, 'origin.git');
    const env = {
      PATH: process.env.PATH,
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${bare}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://x-access-token:token@github.com/example/mail.git',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    const git = (...args) => execFileSync('git', args, { cwd: work, env, encoding: 'utf8' });
    try {
      mkdirSync(work);
      git('init', '-q', '--bare', '-b', 'main', bare);
      git('init', '-q', '-b', 'main');
      git('remote', 'add', 'origin', bare);
      writeFileSync(join(work, 'README.md'), 'old\n');
      git('add', '.');
      git('commit', '-qm', 'first');
      git('push', '-q', 'origin', 'main');
      if (branch !== 'main') {
        git('checkout', '-qb', branch);
        writeFileSync(join(work, 'unmerged.txt'), 'x\n');
        git('add', '.');
        git('commit', '-qm', 'unmerged work');
      }
      mkdirSync(join(work, 'docs/screenshots'), { recursive: true });
      writeFileSync(join(work, 'docs/screenshots/a.jpg'), 'a');
      const { status, stdout, stderr } = spawnSync('bash', ['-c', script], {
        cwd: work,
        encoding: 'utf8',
        env: {
          ...env,
          GITHUB_TOKEN: 'token',
          GITHUB_REPOSITORY: 'example/mail',
          SCREENSHOT_RUN_URL: 'https://example.com/run/1',
        },
      });
      const main = git('--git-dir', bare, 'log', '--format=%s', 'main').trim().split('\n');
      return { status, output: stdout + stderr, main };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('adds one commit on top of main', () => {
    const { status, output, main } = publishFrom('main');
    expect(status, output).toBe(0);
    expect(main).toEqual(['docs: refresh release screenshots [skip ci]', 'first']);
  });

  it('refuses a branch with commits main does not have', () => {
    const { status, output, main } = publishFrom('my-branch');
    expect(status).toBe(1);
    expect(output).toContain('is not on main');
    expect(main).toEqual(['first']);
  });
});
