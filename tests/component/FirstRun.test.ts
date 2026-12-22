import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { readable } from 'svelte/store';
import FirstRun from '../../src/svelte/FirstRun.svelte';
import GetStartedCard from '../../src/svelte/components/GetStartedCard.svelte';
import { endTour, noteSignIn } from '../../src/stores/firstRun';
import { i18n } from '../../src/utils/i18n';
import { refreshPushStatus } from '../../src/utils/push-notifications.js';
import { Accounts } from '../../src/utils/storage.js';

beforeAll(() => i18n.setLocale('en'));
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  endTour();
  vi.unstubAllGlobals();
});

describe('notifications in the setup', () => {
  const openStep = async () => {
    Accounts.add('ann@example.com', { aliasAuth: 'ann@example.com:pw' }, true);
    noteSignIn();
    render(FirstRun, { route: readable('mailbox'), navigate: vi.fn() });
    await fireEvent.click(await screen.findByTestId('first-run-continue'));
  };

  it('says why there is nothing to turn on where they are not supported', async () => {
    vi.stubGlobal('Notification', undefined);
    await openStep();
    await waitFor(() =>
      expect(screen.getByTestId('first-run')).toHaveTextContent(
        'add Forward Email to the Home Screen',
      ),
    );
    expect(screen.getByTestId('first-run')).not.toHaveTextContent('press Turn on');
    expect(screen.queryByTestId('first-run-notify')).toBeNull();
  });

  it('offers to turn them on where they are', async () => {
    vi.stubGlobal('Notification', { permission: 'default' });
    await openStep();
    expect(await screen.findByTestId('first-run-notify')).toBeInTheDocument();
    expect(screen.getByTestId('first-run')).toHaveTextContent('press Turn on');
  });
});

it('ticks notifications off the list when they are turned on while it shows', async () => {
  const notification = { permission: 'default' };
  vi.stubGlobal('Notification', notification);
  render(GetStartedCard, { onNavigate: vi.fn() });
  const before = screen.getAllByRole('button', { name: 'Open settings' }).length;
  notification.permission = 'granted';
  refreshPushStatus();
  await waitFor(() =>
    expect(screen.getAllByRole('button', { name: 'Open settings' })).toHaveLength(before - 1),
  );
});
