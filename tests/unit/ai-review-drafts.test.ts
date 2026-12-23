/**
 * "Draft for review with AI": several messages are drafted for one after
 * the other, one failure does not lose the rest, and the label that marks a
 * waiting draft comes off when the reply is sent.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  store: new Map<string, string>(),
  rows: new Map<string, Record<string, unknown>>(),
  queue: vi.fn(async () => ({})),
}));

vi.mock('../../src/utils/storage.js', () => ({
  Local: {
    get: (key: string) => h.store.get(key) ?? null,
    set: (key: string, value: string) => (h.store.set(key, value), true),
    remove: (key: string) => h.store.delete(key),
  },
}));
vi.mock('../../src/utils/crypto-store.js', () => ({ isVaultLocked: () => false }));
vi.mock('../../src/utils/mutation-queue', () => ({ queueMutation: h.queue }));
vi.mock('../../src/utils/db', () => ({
  db: {
    messages: {
      where: () => ({
        equals: ([account, id]: [string, string]) => {
          const key = `${account}|${id}`;
          return {
            toArray: async () => (h.rows.has(key) ? [h.rows.get(key)] : []),
            modify: async (changes: Record<string, unknown>) => {
              h.rows.set(key, { ...h.rows.get(key), ...changes });
            },
          };
        },
      }),
    },
  },
}));

import { AiError } from '../../src/utils/ai/client';
import { DEFAULT_AI_CONFIG, normalizeAiConfig, saveAiConfig } from '../../src/utils/ai/config';
import { draftAllForReview } from '../../src/utils/ai/review-drafts';
import {
  awaitsReview,
  clearReviewLabel,
  setReviewLabelRemover,
} from '../../src/utils/ai/review-label';

const ADA = 'ada@example.com';
const messages = ['m1', 'm2', 'm3'].map((id) => ({ id }));

beforeEach(() => {
  h.store.clear();
  h.rows.clear();
  h.queue.mockClear();
  setReviewLabelRemover(null);
});

describe('drafting for several messages', () => {
  it('writes one at a time and says which one it is on', async () => {
    let running = 0;
    let most = 0;
    const steps: string[] = [];
    const result = await draftAllForReview(
      messages,
      async () => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 2));
        running -= 1;
        return { existing: false };
      },
      { onProgress: (index, total) => steps.push(`${index}/${total}`) },
    );
    expect(most).toBe(1);
    expect(steps).toEqual(['1/3', '2/3', '3/3']);
    expect(result).toMatchObject({ drafted: 3, existing: 0, failed: [], cancelled: false });
  });

  it('goes on after one failure and names the message that failed', async () => {
    const timeout = new AiError('timeout', 'Too slow');
    const result = await draftAllForReview(messages, async ({ id }) => {
      if (id === 'm1') return { existing: true };
      if (id === 'm2') throw timeout;
      return { existing: false };
    });
    expect(result).toMatchObject({ drafted: 1, existing: 1, cancelled: false });
    expect(result.failed).toEqual([{ message: { id: 'm2' }, error: timeout }]);
  });

  it('sorts out what needs no reply first, and counts only the replies it writes', async () => {
    const steps: string[] = [];
    const draft = vi.fn(async () => ({ existing: false }));
    const reasons = { m1: 'existing', m2: 'encrypted' } as const;
    const result = await draftAllForReview(messages, draft, {
      check: async ({ id }) => reasons[id as keyof typeof reasons] ?? null,
      onProgress: (index, total) => steps.push(`${index}/${total}`),
    });
    expect(steps).toEqual(['1/1']);
    expect(draft).toHaveBeenCalledExactlyOnceWith({ id: 'm3' });
    expect(result).toMatchObject({ drafted: 1, existing: 1, encrypted: 1, failed: [] });
  });

  it('shows no progress when there is nothing to write', async () => {
    const onProgress = vi.fn();
    const result = await draftAllForReview(messages, vi.fn(), {
      check: async () => 'existing',
      onProgress,
    });
    expect(onProgress).not.toHaveBeenCalled();
    expect(result).toMatchObject({ drafted: 0, existing: 3 });
  });

  it('stops at a problem every message would meet, and keeps them all for a retry', async () => {
    const draft = vi.fn(async ({ id }) => {
      if (id === 'm1') return { existing: false };
      throw new AiError('auth', 'Wrong key');
    });
    const result = await draftAllForReview(messages, draft);
    expect(draft).toHaveBeenCalledTimes(2);
    expect(result.drafted).toBe(1);
    expect(result.failed.map(({ message }) => message.id)).toEqual(['m2', 'm3']);
  });

  it('passes over an encrypted message among others, but says so when it is the only one', async () => {
    const draft = async ({ id }: { id?: unknown }) => {
      if (id === 'm1') throw new AiError('encrypted', 'Still encrypted');
      return { existing: false };
    };
    expect(await draftAllForReview(messages, draft)).toMatchObject({
      drafted: 2,
      existing: 0,
      encrypted: 1,
    });
    const alone = await draftAllForReview([messages[0]], draft);
    expect(alone.failed).toHaveLength(1);
  });

  it('keeps what was drafted before it was cancelled, and starts no more', async () => {
    const request = new AbortController();
    const draft = vi.fn(async ({ id }) => {
      if (id === 'm2') {
        request.abort();
        throw new AiError('aborted', 'Cancelled');
      }
      return { existing: false };
    });
    const result = await draftAllForReview(messages, draft, { signal: request.signal });
    expect(result).toMatchObject({ drafted: 1, existing: 0, failed: [], cancelled: true });
    expect(draft).toHaveBeenCalledTimes(2);
  });
});

describe('the review label', () => {
  const put = (labels: string[]) =>
    h.rows.set(`${ADA}|m1`, { id: 'm1', account: ADA, subject: 'Refund', labels });

  it('is human-review until the account gives it another valid name', () => {
    expect(awaitsReview({ labels: ['human-review'] }, ADA)).toBe(true);
    saveAiConfig(ADA, { ...DEFAULT_AI_CONFIG, reviewLabel: 'Needs-Me' });
    // The server keeps labels in lower case.
    expect(awaitsReview({ labels: ['needs-me'] }, ADA)).toBe(true);
    expect(awaitsReview({ labels: ['human-review'] }, ADA)).toBe(false);
    expect(normalizeAiConfig({ reviewLabel: 'two words' }).reviewLabel).toBe('human-review');
    // Mail systems use these, and the app never shows them as labels.
    for (const reserved of ['Junk', '$Forwarded']) {
      expect(normalizeAiConfig({ reviewLabel: reserved }).reviewLabel).toBe('human-review');
    }
  });

  it('comes off alone, through the message list where there is one', async () => {
    put(['work', 'human-review']);
    const remover = vi.fn(async () => {});
    setReviewLabelRemover(remover);
    await clearReviewLabel('m1', { account: ADA });
    expect(remover).toHaveBeenCalledWith(expect.objectContaining({ id: 'm1' }), 'human-review');
    expect(h.queue).not.toHaveBeenCalled();
  });

  it('is left for the queue in a window without a list, other labels kept', async () => {
    put(['work', 'human-review']);
    await clearReviewLabel('m1', { account: ADA });
    expect(h.rows.get(`${ADA}|m1`)?.labels).toEqual(['work']);
    expect(h.queue).toHaveBeenCalledWith(
      'label',
      expect.objectContaining({
        messageId: 'm1',
        labels: ['work'],
        previousLabels: ['work', 'human-review'],
      }),
      { account: ADA },
    );
  });

  it('touches nothing on a message that does not have it', async () => {
    put(['work']);
    await clearReviewLabel('m1', { account: ADA });
    await clearReviewLabel('unknown', { account: ADA });
    await clearReviewLabel(null);
    expect(h.queue).not.toHaveBeenCalled();
  });
});
