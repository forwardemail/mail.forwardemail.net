/**
 * The setup and tour a first-time user is walked through, once per device.
 *
 * What the device remembers is `first_run`:
 *   (nothing)   nobody has signed in here with this version yet
 *   'pending'   signed in for the first time; setup not finished or skipped
 *   'done'      finished or skipped
 *   'existing'  was signed in before there was a setup: never shown one
 *
 * It survives the last sign-out (storage.js), so signing in again later does
 * not start it over.
 */
import { writable, type Readable } from 'svelte/store';
import { Accounts, Local } from '../utils/storage.js';
import { isDemoMode } from '../utils/demo-mode.js';
import { isTerminalClient, setSettingValue } from './settingsStore';

export type FirstRunStage = 'off' | 'setup' | 'tour';

const stage = writable<FirstRunStage>('off');
export const firstRunStage: Readable<FirstRunStage> = { subscribe: stage.subscribe };

const remembered = () => Local.get('first_run') || '';
const remember = (value: 'pending' | 'done' | 'existing') =>
  void setSettingValue('first_run', value);

// Read past Local: under App Lock the accounts are there but cannot be read yet.
const wasSignedIn = (): boolean => {
  try {
    const list = localStorage.getItem('webmail_accounts');
    return Boolean((list && list !== '[]') || localStorage.getItem('webmail_email'));
  } catch {
    return false;
  }
};

const accountCount = () => (Accounts.getAll() as unknown[]).length;

/** At startup, before anyone can sign in. */
export function noteBoot(): void {
  if (isDemoMode() || isTerminalClient()) return;
  if (!remembered() && (wasSignedIn() || accountCount())) remember('existing');
  // Closed or reloaded halfway through.
  if (remembered() === 'pending' && accountCount()) stage.set('setup');
}

/**
 * After a sign-in. Only the first on a device that had none starts the setup,
 * or one that was cut short before the account was signed out.
 */
export function noteSignIn(): void {
  const seen = remembered();
  if (isDemoMode() || isTerminalClient() || (seen && seen !== 'pending')) return;
  if (accountCount() > 1) {
    if (!seen) remember('existing');
    return;
  }
  remember('pending');
  stage.set('setup');
}

export function startTour(): void {
  stage.set('tour');
}

/** Finished or skipped; the tour may still follow. */
export function endSetup(next: 'tour' | 'off'): void {
  remember('done');
  stage.set(next);
}

export const endTour = (): void => stage.set('off');

/** Whether this device was set up with the walkthrough, or could not have been. */
export const isExistingDevice = (): boolean => ['', 'existing'].includes(remembered());
