import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
import { tick } from 'svelte';
import MiniMonth from '../../src/svelte/components/MiniMonth.svelte';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 21, 23, 59));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('marks the new day as today after midnight', async () => {
  const { container } = render(MiniMonth, {
    selected: new Date(2026, 11, 21),
    previousLabel: 'Previous',
    nextLabel: 'Next',
    onSelect: () => {},
  });
  const today = () => container.querySelector('[aria-current="date"]')?.textContent?.trim();
  expect(today()).toBe('21');
  vi.advanceTimersByTime(120_000);
  await tick();
  expect(today()).toBe('22');
});
