import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';

import MailTransferCard from '../../src/svelte/components/MailTransferCard.svelte';
import { onlineStatus } from '../../src/utils/network-status.js';

// Browsers report being offline on some Linux and VPN setups that are not:
// a backup then held only what the device had saved, or nothing.
describe('Import & export', () => {
  afterEach(() => {
    cleanup();
    onlineStatus.set(true);
    vi.restoreAllMocks();
  });

  const deviceOnly = () => {
    render(MailTransferCard, { account: 'a@example.com', folders: ['INBOX'] });
    return screen.getByRole<HTMLInputElement>('checkbox', { name: /only mail saved/i });
  };

  it('backs up from the server when only the browser says it is offline', () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    expect(deviceOnly().checked).toBe(false);
  });

  it('offers what the device has when there is no connection', () => {
    onlineStatus.set(false);
    expect(deviceOnly().checked).toBe(true);
  });
});
