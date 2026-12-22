import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
vi.mock('$lib/components/ui/popover', async () => {
  const Always = (await import('./stubs/Always.svelte')).default;
  return { Popover: Always, PopoverContent: Always, PopoverTrigger: Always };
});

import TimezoneCombobox from '../../src/svelte/components/TimezoneCombobox.svelte';

// (this device's own zone has a row of its own)
process.env.TZ = 'America/New_York';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it.each([
  ['kolkata', 'Asia/Kolkata'],
  ['kyiv', 'Europe/Kyiv'],
  ['calcutta', 'Asia/Calcutta'],
  ['utc', 'UTC'],
])('finds %s when the browser lists only old names', async (query, zone) => {
  // As Chromium answers
  vi.spyOn(Intl, 'supportedValuesOf').mockReturnValue(['Asia/Calcutta', 'Europe/Kiev']);
  render(TimezoneCombobox);
  const search = await screen.findByPlaceholderText(/search/i);
  await fireEvent.input(search, { target: { value: query } });
  expect(await screen.findByText(zone)).toBeTruthy();
});
