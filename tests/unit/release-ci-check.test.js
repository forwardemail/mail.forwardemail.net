/**
 * `pnpm release` stops unless GitHub's checks on the commit are green
 * (scripts/release-ci-check.mjs). The script is run as it is run by the
 * prerelease hook, against a local server that answers as GitHub's
 * check-runs API does.
 */
import { execFile } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { repositorySlug, verdict } from '../../scripts/release-ci-check.mjs';

const script = path.join(process.cwd(), 'scripts', 'release-ci-check.mjs');
const COMMIT = '0123456789abcdef0123456789abcdef01234567';

const run = (id, name, status, conclusion = null) => ({
  id,
  name,
  status,
  conclusion,
  html_url: `https://github.example/runs/${id}`,
  app: { slug: 'github-actions' },
});

let server;
let api;
let answers; // one per request; the last one repeats
let asked;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    asked.push(req.url);
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    res.writeHead(answer.status || 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ total_count: answer.runs?.length || 0, check_runs: answer.runs }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  api = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => {
  asked = [];
});

const check = (env = {}) =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      [script, COMMIT],
      {
        env: {
          PATH: process.env.PATH,
          GITHUB_API_URL: api,
          GITHUB_REPOSITORY: 'example/app',
          RELEASE_CI_POLL_SECONDS: '0.05',
          RELEASE_CI_WAIT_MINUTES: '0.02',
          ...env,
        },
      },
      (error, stdout) => resolve({ code: error ? error.code : 0, out: stdout }),
    );
  });

describe('release CI check', () => {
  it('lets the release go when every check passed or was skipped', async () => {
    answers = [
      {
        runs: [
          run(1, 'build-test', 'completed', 'success'),
          run(2, 'secret-scan', 'completed', 'success'),
          run(3, 'ios-devices', 'completed', 'skipped'),
        ],
      },
    ];
    const { code, out } = await check();
    expect(code).toBe(0);
    expect(out).toContain('CI is green on 01234567 (3 checks)');
    expect(asked[0]).toBe(`/repos/example/app/commits/${COMMIT}/check-runs?per_page=100&page=1`);
  });

  it('stops the release and names the failed checks with their links', async () => {
    answers = [
      {
        runs: [
          run(1, 'build-test', 'completed', 'success'),
          run(2, 'secret-scan', 'completed', 'failure'),
          run(3, 'cli (ubuntu-latest)', 'completed', 'timed_out'),
          run(4, 'mail-engine', 'in_progress'),
        ],
      },
    ];
    const { code, out } = await check();
    expect(code).toBe(1);
    expect(out).toContain('CI failed on 01234567');
    expect(out).toContain('- secret-scan  https://github.example/runs/2');
    expect(out).toContain('- cli (ubuntu-latest)  https://github.example/runs/3');
    expect(out).not.toContain('- build-test');
  });

  it('waits for checks that are still running, then goes by how they end', async () => {
    const running = { runs: [run(1, 'build-test', 'in_progress')] };
    answers = [running, running, { runs: [run(1, 'build-test', 'completed', 'success')] }];
    const { code, out } = await check({ RELEASE_CI_WAIT_MINUTES: '1' });
    expect(code).toBe(0);
    expect(out).toContain('Waiting for 1 of 1 checks');
    expect(asked.length).toBe(3);
  });

  it('stops when the checks do not finish in the time allowed', async () => {
    answers = [{ runs: [run(1, 'build-test', 'queued')] }];
    const { code, out } = await check();
    expect(code).toBe(1);
    expect(out).toContain('still running');
    expect(out).toContain('- build-test');
  });

  it('stops when no check ran on the commit at all', async () => {
    answers = [{ runs: [] }];
    const { code, out } = await check();
    expect(code).toBe(1);
    expect(out).toContain('No CI has run on 01234567');
  });

  it('stops when GitHub cannot be asked, and says how to go on by hand', async () => {
    answers = [{ status: 403, runs: [] }];
    const { code, out } = await check();
    expect(code).toBe(1);
    expect(out).toContain('GitHub answered 403');
    expect(out).toContain('RELEASE_SKIP_CI_CHECK=1');
  });

  it('can be told to release anyway, and asks GitHub nothing then', async () => {
    answers = [{ runs: [run(1, 'build-test', 'completed', 'failure')] }];
    const { code, out } = await check({ RELEASE_SKIP_CI_CHECK: '1' });
    expect(code).toBe(0);
    expect(out).toContain('releasing without looking at CI');
    expect(asked).toEqual([]);
  });

  it('goes by the latest run of a check that was run again', () => {
    expect(
      verdict([
        run(1, 'build-test', 'completed', 'failure'),
        run(9, 'build-test', 'completed', 'success'),
      ]).state,
    ).toBe('green');
    expect(
      verdict([
        run(9, 'build-test', 'completed', 'cancelled'),
        run(1, 'build-test', 'completed', 'success'),
      ]).state,
    ).toBe('failed');
  });

  it('reads the repository from the URL in package.json', () => {
    expect(repositorySlug('https://github.com/forwardemail/mail.forwardemail.net.git')).toBe(
      'forwardemail/mail.forwardemail.net',
    );
    expect(repositorySlug('git@github.com:example/app.git')).toBe('example/app');
    expect(repositorySlug('')).toBe(null);
  });
});
