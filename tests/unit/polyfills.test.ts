import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('AbortSignal.any where the browser has none', () => {
  const native = AbortSignal.any;

  beforeEach(async () => {
    delete (AbortSignal as unknown as { any?: unknown }).any;
    vi.resetModules();
    await import('../../src/polyfills');
  });
  afterEach(() => {
    AbortSignal.any = native;
  });

  it('aborts with the reason of the first signal that does, once', () => {
    const [a, b] = [new AbortController(), new AbortController()];
    const joined = AbortSignal.any([a.signal, b.signal]);
    const onAbort = vi.fn();
    joined.addEventListener('abort', onAbort);
    expect(joined.aborted).toBe(false);
    b.abort('cancelled');
    a.abort('later');
    expect(joined.aborted).toBe(true);
    expect(joined.reason).toBe('cancelled');
    expect(onAbort).toHaveBeenCalledTimes(1);
  });

  it('is aborted from the start when one of them is', () => {
    const joined = AbortSignal.any([new AbortController().signal, AbortSignal.abort('gone')]);
    expect(joined.aborted).toBe(true);
    expect(joined.reason).toBe('gone');
  });
});
