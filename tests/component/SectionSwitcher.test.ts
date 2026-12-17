/**
 * The sections the rail offers follow what the account's provider offers mail
 * apps: Outlook has no calendar or contacts servers, Gmail's calendar takes
 * only its own sign-in. A section is back once a server is set up by hand.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import { writable } from 'svelte/store';

const h = vi.hoisted(() => ({
  imap: null as null | { host: string },
  has: { calendar: false, contacts: false },
}));

vi.mock('../../src/stores/layoutPreview', () => ({ layoutPreviewEnabled: writable(true) }));
vi.mock('../../src/stores/mailboxActions', () => ({
  currentAccount: writable('kim@smallshop.example'),
}));
vi.mock('../../src/backends/imap-account', () => ({ imapSettingsFor: () => h.imap }));
vi.mock('../../src/backends/capabilities', () => ({
  capabilitiesFor: () => h.has,
  capabilitiesVersion: writable(0),
}));

import SectionSwitcher from '../../src/svelte/components/SectionSwitcher.svelte';

const shown = () =>
  screen.getAllByRole('button').map((b) => b.getAttribute('aria-label') || b.textContent?.trim());

afterEach(() => {
  cleanup();
  h.imap = null;
  h.has = { calendar: false, contacts: false };
});

describe('the sections offered', () => {
  it('are all there for a Forward Email account', () => {
    render(SectionSwitcher, { current: 'mail' });
    expect(shown()).toEqual(['Mail', 'Calendar', 'Tasks', 'Contacts', 'Settings']);
  });

  it('leave out calendar, tasks and contacts for Outlook', () => {
    h.imap = { host: 'outlook.office365.com' };
    render(SectionSwitcher, { current: 'mail' });
    expect(shown()).toEqual(['Mail', 'Settings']);
  });

  it('leave out the calendar and tasks for Gmail, and keep contacts', () => {
    h.imap = { host: 'imap.gmail.com' };
    render(SectionSwitcher, { current: 'mail' });
    expect(shown()).toEqual(['Mail', 'Contacts', 'Settings']);
  });

  it('bring a section back once a server for it is set up by hand', () => {
    h.imap = { host: 'outlook.office365.com' };
    h.has = { calendar: true, contacts: false };
    render(SectionSwitcher, { current: 'mail' });
    expect(shown()).toEqual(['Mail', 'Calendar', 'Tasks', 'Settings']);
  });

  it('are all there for a provider the app does not know', () => {
    h.imap = { host: 'imap.smallshop.example' };
    render(SectionSwitcher, { current: 'mail' });
    expect(shown()).toEqual(['Mail', 'Calendar', 'Tasks', 'Contacts', 'Settings']);
  });
});
