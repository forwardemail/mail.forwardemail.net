/** The worker that serves the web app from the CDN (worker/src/index.js). */
import { describe, expect, it } from 'vitest';
import worker from '../../worker/src/index.js';

const env = {
  BUCKET: {
    get: async (key) =>
      ['index.html', 'assets/app-1a2b3c.js'].includes(key)
        ? { body: key, httpMetadata: {}, httpEtag: '"1"' }
        : null,
  },
};
const get = (path) =>
  worker.fetch(
    new Request(`https://mail.example.com${path}`, { headers: { Accept: 'text/html' } }),
    env,
  );

describe('the CDN worker', () => {
  it.each([
    '/',
    '/index.html',
    '/mailbox',
    '/mailbox/settings',
    '/calendar',
    '/contacts',
    '/login',
  ])('never lets a browser keep the app page at %s', async (path) => {
    const response = await get(path);
    expect(await response.text()).toBe('index.html');
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(response.headers.get('ETag')).toBeNull();
  });

  it('lets it keep a fingerprinted asset', async () => {
    const response = await get('/assets/app-1a2b3c.js');
    expect(response.headers.get('Cache-Control')).toContain('immutable');
  });
});
