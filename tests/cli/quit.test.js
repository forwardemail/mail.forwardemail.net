/**
 * What the terminal client asks about before it quits: the outbox is in its
 * memory and goes with the process.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { hasUnsent } from '../../src/cli/app';

const outbox = (...rows) => {
  globalThis.__forwardemailUnsaved = { rows: async () => ({ drafts: [], outbox: rows }) };
};

afterEach(() => {
  delete globalThis.__forwardemailUnsaved;
});

describe('a message that is lost when the client quits', () => {
  it.each(['pending', 'sending', 'scheduled', 'failed'])('is one that is %s', async (status) => {
    outbox({ id: '1', status });
    expect(await hasUnsent()).toBe(true);
  });

  it('is not one that was sent, or that the server has', async () => {
    outbox(
      { id: '1', status: 'sent' },
      { id: '2', status: 'scheduled', serverScheduled: true },
      { id: '3', status: 'failed', serverId: 'email-1' },
    );
    expect(await hasUnsent()).toBe(false);
  });
});
