import { get } from 'svelte/store';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const stored = vi.hoisted(() => new Map<string, string>());
vi.mock('../../src/utils/storage', () => ({
  Local: {
    get: (key: string) => stored.get(key) ?? null,
    set: (key: string, value: string) => stored.set(key, value),
  },
}));

const load = async () => {
  vi.resetModules();
  return import('../../src/utils/reader-zoom');
};

beforeEach(() => stored.clear());

describe('message text size', () => {
  it('starts at normal size', async () => {
    const zoom = await load();
    expect(get(zoom.readerZoom)).toBe(1);
    expect(zoom.zoomLabel(get(zoom.readerZoom))).toBe('100%');
  });

  it('goes up and down a step at a time and stops at the ends', async () => {
    const zoom = await load();
    expect(zoom.stepReaderZoom(1)).toBe(1.1);
    expect(zoom.stepReaderZoom(1)).toBe(1.25);
    for (let i = 0; i < 10; i++) zoom.stepReaderZoom(1);
    expect(get(zoom.readerZoom)).toBe(2);
    for (let i = 0; i < 20; i++) zoom.stepReaderZoom(-1);
    expect(get(zoom.readerZoom)).toBe(0.8);
    expect(zoom.resetReaderZoom()).toBe(1);
  });

  it('is remembered for the next launch', async () => {
    const first = await load();
    first.stepReaderZoom(1);
    first.stepReaderZoom(1);
    const next = await load();
    expect(get(next.readerZoom)).toBe(1.25);
    expect(next.zoomLabel(1.25)).toBe('125%');
  });

  it('takes a stored value that is not a step to the nearest one, and nonsense to normal', async () => {
    stored.set('reader_zoom', '1.3');
    expect(get((await load()).readerZoom)).toBe(1.25);
    stored.set('reader_zoom', 'huge');
    expect(get((await load()).readerZoom)).toBe(1);
    stored.set('reader_zoom', '-4');
    expect(get((await load()).readerZoom)).toBe(1);
  });
});
