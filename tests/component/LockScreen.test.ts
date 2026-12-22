import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';

const lock = vi.hoisted(() => ({
  unlockWithPin: vi.fn(),
  hasPasskey: false,
}));

vi.mock('../../src/utils/crypto-store.js', () => ({
  isVaultConfigured: () => true,
  isUnlocked: () => false,
  unlockWithPin: (...args: unknown[]) => lock.unlockWithPin(...args),
  unlockWithPasskey: vi.fn(),
  getLockPrefs: () => ({ enabled: true, pinLength: 4, hasPasskey: lock.hasPasskey }),
}));
vi.mock('../../src/utils/passkey-auth.js', () => ({
  isWebAuthnAvailable: () => lock.hasPasskey,
  hasPasskeyCredential: () => lock.hasPasskey,
  authenticatePasskey: vi.fn(),
}));

import LockScreen from '../../src/svelte/LockScreen.svelte';

let appRoot: HTMLElement;
let overlay: HTMLElement;

beforeEach(() => {
  vi.clearAllMocks();
  lock.hasPasskey = false;
  sessionStorage.clear();
  localStorage.removeItem('webmail_lockout');
  appRoot = document.createElement('div');
  appRoot.id = 'mailbox-root';
  appRoot.innerHTML = '<button id="behind">Behind</button>';
  overlay = document.createElement('div');
  overlay.id = 'app-lock-overlay';
  document.body.append(appRoot, overlay);
});

afterEach(() => {
  cleanup();
  appRoot.remove();
  overlay.remove();
});

const digit = (value: string) => screen.getByRole('button', { name: value });

async function tap(button: HTMLElement) {
  await fireEvent.pointerDown(button, { pointerType: 'touch', button: 0 });
  // The click iOS sends after the finger lifts must not count twice.
  await fireEvent.click(button);
}

describe('<LockScreen />', () => {
  it('registers each tap exactly once, including repeated digits', async () => {
    lock.unlockWithPin.mockResolvedValue(true);
    render(LockScreen, { target: overlay });

    for (const value of ['1', '1', '2', '2']) {
      await tap(digit(value));
    }

    await waitFor(() => expect(lock.unlockWithPin).toHaveBeenCalledTimes(1));
    expect(lock.unlockWithPin).toHaveBeenCalledWith('1122');
  });

  it('still accepts plain clicks (assistive technology, mouse)', async () => {
    lock.unlockWithPin.mockResolvedValue(true);
    render(LockScreen, { target: overlay });

    for (const value of ['4', '3', '2', '1']) {
      await fireEvent.click(digit(value));
    }

    await waitFor(() => expect(lock.unlockWithPin).toHaveBeenCalledWith('4321'));
  });

  it('ignores taps while a PIN is being checked', async () => {
    let finish: (value: boolean) => void = () => {};
    lock.unlockWithPin.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    render(LockScreen, { target: overlay });

    for (const value of ['1', '2', '3', '4']) {
      await tap(digit(value));
    }
    await tap(digit('9'));
    finish(false);

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Incorrect PIN'));
    expect(lock.unlockWithPin).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText(/PIN entry, 0 of 4/)).toBeInTheDocument();
  });

  it('makes the app behind it inert while shown and restores it afterwards', async () => {
    const { unmount } = render(LockScreen, { target: overlay });

    expect(appRoot.hasAttribute('inert')).toBe(true);
    expect(overlay.hasAttribute('inert')).toBe(false);

    unmount();
    expect(appRoot.hasAttribute('inert')).toBe(false);
  });

  it('keeps the lockout after the app is relaunched', async () => {
    lock.unlockWithPin.mockResolvedValue(false);
    const first = render(LockScreen, { target: overlay });

    // Three wrong PINs trigger the first 30 s lockout.
    for (let attempt = 0; attempt < 3; attempt++) {
      for (const value of ['0', '0', '0', '0']) {
        await tap(digit(value));
      }
      await waitFor(() => expect(lock.unlockWithPin).toHaveBeenCalledTimes(attempt + 1));
    }
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Too many attempts'));

    // A relaunch starts with a fresh sessionStorage.
    first.unmount();
    sessionStorage.clear();
    render(LockScreen, { target: overlay });

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Too many attempts'));
    expect(digit('1')).toBeDisabled();
  });

  it('takes a PIN from the keypad again once the lockout is over', async () => {
    lock.unlockWithPin.mockResolvedValue(true);
    localStorage.setItem(
      'webmail_lockout',
      JSON.stringify({ attempts: 3, lockoutUntil: Date.now() + 1200 }),
    );
    render(LockScreen, { target: overlay });
    await waitFor(() => expect(digit('1')).toBeDisabled());

    await waitFor(() => expect(digit('1')).toBeEnabled(), { timeout: 4000 });
    for (const value of ['1', '2', '3', '4']) {
      await tap(digit(value));
    }
    await waitFor(() => expect(lock.unlockWithPin).toHaveBeenCalledWith('1234'));
  });

  it('lets the keyboard reach and press its own buttons, and nothing else', async () => {
    lock.hasPasskey = true;
    render(LockScreen, { target: overlay });
    const passkey = await screen.findByRole('button', { name: /passkey/i });

    // fireEvent answers false when the default action was prevented.
    expect(await fireEvent.keyDown(document.body, { key: 'Tab' })).toBe(true);
    passkey.focus();
    expect(document.activeElement).toBe(passkey);
    expect(await fireEvent.keyDown(passkey, { key: 'Enter' })).toBe(true);
    expect(await fireEvent.keyDown(passkey, { key: ' ' })).toBe(true);

    // Everything else is still kept from the app behind, and digits still count.
    expect(await fireEvent.keyDown(document.body, { key: 'Enter' })).toBe(false);
    expect(await fireEvent.keyDown(passkey, { key: '7' })).toBe(false);
    expect(screen.getByLabelText(/PIN entry, 1 of 4/)).toBeInTheDocument();
  });
});
