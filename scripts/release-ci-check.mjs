#!/usr/bin/env node
/**
 * Before a release: is every check GitHub ran on this commit green?
 *
 *   node scripts/release-ci-check.mjs [commit]      (default: HEAD)
 *
 * `pnpm release` runs lint and the unit tests on this computer, but CI runs
 * more (browsers, the desktop app, the mail engine, the secret scan, phones),
 * and a release was cut while CI on the same commit was red. This asks GitHub
 * for the commit's check runs, waits while some are still running, and stops
 * the release when one failed or none ran.
 *
 * RELEASE_CI_WAIT_MINUTES  how long to wait for running checks (default 75)
 * RELEASE_SKIP_CI_CHECK=1  release anyway (say why in the release notes)
 * GITHUB_TOKEN / GH_TOKEN  optional; a public repository needs none
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const PASSED = new Set(['success', 'skipped', 'neutral']);

/**
 * What a commit's check runs add up to. A check that ran more than once (a
 * re-run) counts by its latest run.
 */
export function verdict(checkRuns) {
  const latest = new Map();
  for (const run of checkRuns) {
    const key = `${run.app?.slug || ''}/${run.name}`;
    const seen = latest.get(key);
    if (!seen || run.id > seen.id) latest.set(key, run);
  }
  const runs = [...latest.values()];
  const failed = runs.filter((run) => run.status === 'completed' && !PASSED.has(run.conclusion));
  const pending = runs.filter((run) => run.status !== 'completed');
  const state = failed.length
    ? 'failed'
    : pending.length
      ? 'pending'
      : runs.length
        ? 'green'
        : 'none';
  return { state, failed, pending, total: runs.length };
}

/** owner/name from a repository URL as package.json has it. */
export function repositorySlug(url) {
  const found = /github\.com[/:]([^/]+)\/([^/#]+?)(?:\.git)?(?:[/#].*)?$/.exec(String(url || ''));
  return found ? `${found[1]}/${found[2]}` : null;
}

/** Every check run of a commit, a page at a time. */
export async function checkRuns({ api, repo, commit, token, fetcher = fetch }) {
  const all = [];
  for (let page = 1; page <= 20; page += 1) {
    const response = await fetcher(
      `${api}/repos/${repo}/commits/${commit}/check-runs?per_page=100&page=${page}`,
      {
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': 'release-ci-check',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      },
    );
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for the check runs`);
    const body = await response.json();
    all.push(...(body.check_runs || []));
    if (all.length >= (body.total_count || 0) || !(body.check_runs || []).length) break;
  }
  return all;
}

const names = (runs) =>
  runs.map((run) => `  - ${run.name}${run.html_url ? `  ${run.html_url}` : ''}`);

/** Waits for the commit's checks; resolves to 0 (release) or 1 (stop). */
export async function main({
  commit,
  repo,
  api = 'https://api.github.com',
  token,
  // (the real phones take the longest, after a build each for Android and iOS)
  waitMinutes = 75,
  everySeconds = 30,
  log = console.log,
  fetcher = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const until = Date.now() + waitMinutes * 60_000;
  for (;;) {
    let result;
    try {
      result = verdict(await checkRuns({ api, repo, commit, token, fetcher }));
    } catch (err) {
      log(`❌ Could not read CI for ${commit.slice(0, 8)}: ${err.message}`);
      log('   Check the run page by hand, then RELEASE_SKIP_CI_CHECK=1 pnpm release.');
      return 1;
    }
    if (result.state === 'green') {
      log(`✅ CI is green on ${commit.slice(0, 8)} (${result.total} checks)`);
      return 0;
    }
    if (result.state === 'failed') {
      log(`❌ CI failed on ${commit.slice(0, 8)}. Fix these before releasing:`);
      for (const line of names(result.failed)) log(line);
      return 1;
    }
    if (Date.now() >= until) {
      log(
        result.state === 'none'
          ? `❌ No CI has run on ${commit.slice(0, 8)}. Is it pushed?`
          : `❌ CI is still running on ${commit.slice(0, 8)} after ${waitMinutes} minutes:`,
      );
      for (const line of names(result.pending)) log(line);
      return 1;
    }
    log(
      result.state === 'none'
        ? `⏳ CI has not started on ${commit.slice(0, 8)} yet…`
        : `⏳ Waiting for ${result.pending.length} of ${result.total} checks on ${commit.slice(0, 8)}…`,
    );
    await sleep(everySeconds * 1000);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.env.RELEASE_SKIP_CI_CHECK === '1') {
    console.log('⚠️  RELEASE_SKIP_CI_CHECK=1: releasing without looking at CI');
    process.exit(0);
  }
  const root = new URL('..', import.meta.url);
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  const commit =
    process.argv[2] || execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const code = await main({
    commit,
    repo: process.env.GITHUB_REPOSITORY || repositorySlug(pkg.repository?.url),
    api: process.env.GITHUB_API_URL || 'https://api.github.com',
    token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
    waitMinutes: Number(process.env.RELEASE_CI_WAIT_MINUTES ?? 75),
    everySeconds: Number(process.env.RELEASE_CI_POLL_SECONDS ?? 30),
  });
  process.exit(code);
}
