import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import type {
  BackgroundMode,
  BackgroundOptions,
  BackgroundStatus,
} from '../../src/backends/mail-background';

const DEFAULTS: BackgroundOptions = { interval: 15, battery: true, threshold: 20, low: 'slower' };

const phone = vi.hoisted(() => ({
  asked: 0,
  status: null as unknown,
  options: null as unknown,
  setMode: vi.fn(),
  setOptions: vi.fn(),
  engine: vi.fn(),
}));

vi.mock('../../src/backends/mail-background', () => ({
  BACKGROUND_INTERVALS: [15, 30, 60, 120, 240],
  BACKGROUND_THRESHOLDS: [10, 20, 30, 50],
  backgroundStatus: async () => {
    phone.asked += 1;
    return phone.status ? { ...(phone.status as object) } : null;
  },
  loadBackgroundOptions: () => ({ ...(phone.options as object) }),
  setBackgroundMode: (mode: string) => phone.setMode(mode),
  setBackgroundOptions: (options: unknown) => phone.setOptions(options),
}));
vi.mock('../../src/backends/engine-bridge', () => ({
  invokeEngine: (cmd: string) => phone.engine(cmd),
}));

import BackgroundMailSettings from '../../src/svelte/components/BackgroundMailSettings.svelte';

const android = (
  mode: BackgroundMode,
  extra: Partial<BackgroundStatus> = {},
): BackgroundStatus => ({
  mode,
  modes: ['periodic', 'watch'],
  notifications: true,
  unrestricted: true,
  lastCheck: 0,
  ...extra,
});

const ios = (mode: BackgroundMode, extra: Partial<BackgroundStatus> = {}): BackgroundStatus => ({
  mode,
  modes: ['periodic'],
  notifications: true,
  refresh: 'available',
  lastCheck: 0,
  ...extra,
});

const theSwitch = () =>
  screen.findByRole('checkbox', { name: 'Look for new mail in the background' });

// A control once the change before it is done: all are disabled meanwhile.
const ready = async (find: () => Promise<HTMLElement>) => {
  await vi.waitFor(async () => expect(await find()).toBeEnabled());
  return find();
};

describe('BackgroundMailSettings', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    phone.status = null;
    phone.options = { ...DEFAULTS };
  });
  phone.options = { ...DEFAULTS };

  it('is off until switched on, then checks on a timer and goes easier on a low battery', async () => {
    phone.status = android('off');
    phone.setMode.mockImplementation(async (mode: BackgroundMode) => {
      phone.status = android(mode);
    });
    render(BackgroundMailSettings);

    expect(await theSwitch()).not.toBeChecked();
    // Nothing to set while it is off.
    expect(screen.queryByLabelText('Check every')).toBeNull();

    await fireEvent.click(await theSwitch());
    expect(phone.setMode).toHaveBeenCalledWith('periodic');

    // On: the timer, every fifteen minutes, with the battery rule on.
    expect(await screen.findByRole('radio', { name: /Check on a timer/ })).toBeChecked();
    expect(screen.getByLabelText('Check every')).toHaveValue('15');
    expect(screen.getByRole('checkbox', { name: /Go easier on a low battery/ })).toBeChecked();
    expect(screen.getByLabelText('The battery is low below')).toHaveValue('20');
    expect(screen.getByLabelText('While it is low')).toHaveValue('slower');

    // And off again.
    await fireEvent.click(await ready(theSwitch));
    expect(phone.setMode).toHaveBeenLastCalledWith('off');
    await vi.waitFor(() => expect(screen.queryByLabelText('Check every')).toBeNull());
  });

  it('lets every option be changed, and hands each change to the phone', async () => {
    phone.status = android('periodic');
    phone.setOptions.mockImplementation(async (next: BackgroundOptions) => {
      phone.options = { ...next };
      return next;
    });
    render(BackgroundMailSettings);

    await fireEvent.change(await screen.findByLabelText('Check every'), {
      target: { value: '60' },
    });
    expect(phone.setOptions).toHaveBeenLastCalledWith({ ...DEFAULTS, interval: 60 });

    await fireEvent.change(await ready(() => screen.findByLabelText('The battery is low below')), {
      target: { value: '50' },
    });
    expect(phone.setOptions).toHaveBeenLastCalledWith({ ...DEFAULTS, interval: 60, threshold: 50 });

    await fireEvent.change(await ready(() => screen.findByLabelText('While it is low')), {
      target: { value: 'pause' },
    });
    expect(phone.setOptions).toHaveBeenLastCalledWith({
      interval: 60,
      battery: true,
      threshold: 50,
      low: 'pause',
    });

    // Leaving the battery out of it hides what it would have used.
    await fireEvent.click(
      await ready(() => screen.findByRole('checkbox', { name: /Go easier on a low battery/ })),
    );
    expect(phone.setOptions).toHaveBeenLastCalledWith({
      interval: 60,
      battery: false,
      threshold: 50,
      low: 'pause',
    });
    await vi.waitFor(() => expect(screen.queryByLabelText('While it is low')).toBeNull());
  });

  it('offers the open connection on Android, and says what the battery makes of it', async () => {
    phone.status = android('periodic');
    phone.setMode.mockImplementation(async (mode: BackgroundMode) => {
      phone.status = android(mode, {
        unrestricted: false,
        batteryLevel: 12,
        low: true,
        minutes: 60,
        connected: false,
      });
    });
    phone.engine.mockResolvedValue(undefined);
    render(BackgroundMailSettings);

    await fireEvent.click(await screen.findByRole('radio', { name: /Keep a connection open/ }));
    expect(phone.setMode).toHaveBeenCalledWith('watch');

    expect(await screen.findByTestId('background-mail-now')).toHaveTextContent(
      'Battery at 12% is low: checking every hour, with the connection closed.',
    );
    expect(screen.getByLabelText('With the connection closed, check every')).toBeTruthy();
    // The phone limits the app's battery use: say so, with the way out.
    expect(screen.getByTestId('background-mail-battery')).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: 'Battery settings' }));
    expect(phone.engine).toHaveBeenCalledWith('mail_background_battery');
  });

  it('has the same switch and options on iOS, without the open connection', async () => {
    phone.status = ios('periodic', {
      notifications: false,
      refresh: 'denied',
      lastCheck: Date.now() - 5 * 60000,
      batteryLevel: 8,
      low: true,
      paused: true,
      minutes: 15,
    });
    phone.options = { ...DEFAULTS, low: 'pause' };
    render(BackgroundMailSettings);

    expect(await theSwitch()).toBeChecked();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.getByLabelText('Check every')).toHaveValue('15');
    expect(screen.getByLabelText('While it is low')).toHaveValue('pause');
    expect(screen.getByText(/Low Power Mode counts as low/)).toBeTruthy();
    expect(screen.getByTestId('background-mail-now')).toHaveTextContent(
      'Battery at 8% is low: not checking until it is charging or higher.',
    );
    expect(screen.getByTestId('background-mail-refresh')).toHaveTextContent(
      'Background App Refresh is off',
    );
    expect(screen.getByTestId('background-mail-notifications')).toBeTruthy();
    expect(screen.getByText('Last checked 5 minutes ago.')).toBeTruthy();
    // Nothing failed, so nothing is said about failing.
    expect(screen.queryByTestId('background-mail-failed')).toBeNull();
  });

  it('says when the last check could not read an account', async () => {
    phone.status = android('periodic', { lastCheck: Date.now(), lastFailed: 1 });
    render(BackgroundMailSettings);
    expect(await screen.findByTestId('background-mail-failed')).toHaveTextContent(
      'could not read one account',
    );
  });

  it('tells the user when the phone refuses, and shows what is really on', async () => {
    phone.status = android('off');
    phone.setMode.mockRejectedValue(new Error('The accounts could not be stored on this device'));
    const shown: string[] = [];
    render(BackgroundMailSettings, {
      props: { toasts: { show: (message: string) => shown.push(message) } },
    });

    await fireEvent.click(await theSwitch());
    await vi.waitFor(() =>
      expect(shown).toEqual(['The accounts could not be stored on this device']),
    );
    await vi.waitFor(async () => expect(await theSwitch()).not.toBeChecked());
  });

  it('shows nothing where the phone has no way to check', async () => {
    phone.status = { mode: 'off', modes: [], notifications: true, lastCheck: 0 };
    const before = phone.asked;
    render(BackgroundMailSettings);
    // Once the phone has answered, and the answer has been drawn.
    await vi.waitFor(() => expect(phone.asked).toBeGreaterThan(before));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId('background-mail')).toBeNull();

    // The same card does show once the phone has a way.
    cleanup();
    phone.status = ios('off');
    render(BackgroundMailSettings);
    expect(await screen.findByTestId('background-mail')).toBeTruthy();
  });
});
