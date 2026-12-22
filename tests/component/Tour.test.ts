import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { readable } from 'svelte/store';

const lock = vi.hoisted(() => ({ on: false }));
vi.mock('../../src/utils/crypto-store.js', async (original) => ({
  ...(await original<object>()),
  isVaultLocked: () => lock.on,
}));
vi.mock('../../src/utils/tour', async (original) => ({
  ...(await original<object>()),
  findTarget: () => document.body,
}));

import Tour from '../../src/svelte/components/Tour.svelte';
import { i18n } from '../../src/utils/i18n';

beforeAll(async () => {
  window.matchMedia ??= (() => ({ matches: false })) as unknown as typeof window.matchMedia;
  await i18n.setLocale('en');
});
afterEach(cleanup);

it('holds back the keys of the app, but not those of the lock screen', async () => {
  const under = vi.fn();
  window.addEventListener('keydown', under);
  try {
    render(Tour, { route: readable('mailbox'), navigate: vi.fn(), onEnd: vi.fn() });
    const card = await screen.findByTestId('tour');
    await fireEvent.keyDown(card, { key: '1' });
    expect(under).not.toHaveBeenCalled();
    lock.on = true;
    await fireEvent.keyDown(card, { key: '1' });
    expect(under).toHaveBeenCalledOnce();
  } finally {
    window.removeEventListener('keydown', under);
  }
});
