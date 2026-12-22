import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

const demo = vi.hoisted(() => ({ on: false }));
vi.mock('../../src/utils/demo-mode.js', async (original) => ({
  ...(await original<object>()),
  isDemoMode: () => demo.on,
}));

import { endSetup, endTour, firstRunStage, noteBoot, noteSignIn } from '../../src/stores/firstRun';
import { Accounts, Local } from '../../src/utils/storage.js';

const signIn = (email: string) => {
  Accounts.add(email, { aliasAuth: `${email}:pw` }, true);
  noteSignIn();
};

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  demo.on = false;
  endTour();
});

describe('the first run', () => {
  it('starts with the first sign-in, comes back when cut short, and ends for good', () => {
    noteBoot();
    expect(get(firstRunStage)).toBe('off');
    signIn('ann@example.com');
    expect(get(firstRunStage)).toBe('setup');

    endTour(); // (a reload forgets the stage)
    noteBoot();
    expect(get(firstRunStage)).toBe('setup');

    endSetup('off');
    noteBoot();
    expect(get(firstRunStage)).toBe('off');
    // Signed out everywhere, and in again: seen is seen.
    Local.clear();
    signIn('ann@example.com');
    expect(get(firstRunStage)).toBe('off');
  });

  it('is offered again at the next sign-in when it was cut short', () => {
    signIn('ann@example.com');
    // Closed before the end, with the account kept for the window only.
    endTour();
    localStorage.removeItem('webmail_accounts');
    sessionStorage.clear();
    noteBoot();
    expect(get(firstRunStage)).toBe('off');
    signIn('ann@example.com');
    expect(get(firstRunStage)).toBe('setup');
  });

  it('never bothers someone who was signed in before it existed', () => {
    Accounts.add('ann@example.com', { aliasAuth: 'ann@example.com:pw' }, true);
    noteBoot();
    signIn('bob@example.net');
    expect(get(firstRunStage)).toBe('off');
  });

  it('does not start in the demo, nor remember it', () => {
    demo.on = true;
    signIn('demo@example.com');
    expect(get(firstRunStage)).toBe('off');
    expect(Local.get('first_run')).toBeNull();
  });
});
