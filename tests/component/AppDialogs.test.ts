import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { get } from 'svelte/store';

const mocks = vi.hoisted(() => ({
  isTauri: false,
  readRecentLogs: vi.fn(),
  request: vi.fn(),
}));
vi.mock('../../src/utils/platform.js', async (original) => ({
  ...((await original()) as object),
  get isTauri() {
    return mocks.isTauri;
  },
}));
vi.mock('../../src/utils/tauri-bridge', async (original) => ({
  ...((await original()) as object),
  readRecentLogs: mocks.readRecentLogs,
}));
vi.mock('../../src/utils/remote', () => ({ Remote: { request: mocks.request } }));
// No IndexedDB in jsdom: every table reads as empty.
vi.mock('../../src/utils/db', async (original) => {
  const table = new Proxy(
    {},
    {
      get: (_, method) =>
        ['where', 'equals', 'anyOf', 'startsWith', 'orderBy', 'filter', 'limit'].includes(
          String(method),
        )
          ? () => table
          : async () => (['toArray', 'bulkGet', 'keys'].includes(String(method)) ? [] : undefined),
    },
  ) as Record<string, unknown>;
  return { ...((await original()) as object), db: new Proxy({}, { get: () => table }) };
});

// (first: the stores import each other)
import '../../src/stores/mailboxActions';
import AboutDialog from '../../src/svelte/AboutDialog.svelte';
import FeedbackModal from '../../src/svelte/FeedbackModal.svelte';
import AccountRail from '../../src/svelte/components/AccountRail.svelte';
import FiltersSettings from '../../src/svelte/components/FiltersSettings.svelte';
import SignatureEditor from '../../src/svelte/components/SignatureEditor.svelte';
import { filterRules, filtersSaving, resetFilters } from '../../src/stores/filtersStore';
import { createRule, MANAGED_SCRIPT_NAME, rulesToSieve } from '../../src/utils/sieve-rules';
import { i18n } from '../../src/utils/i18n';
import { Local } from '../../src/utils/storage';

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  mocks.isTauri = false;
  mocks.request.mockReset().mockResolvedValue([]);
});
afterEach(cleanup);

describe('<AboutDialog />', () => {
  it('takes the focus and closes on Escape', async () => {
    const onClose = vi.fn();
    render(AboutDialog, { props: { open: true, onClose } });
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    await fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('<FeedbackModal />', () => {
  it('asks for a log that cannot be read once each time the box is ticked', async () => {
    mocks.isTauri = true;
    mocks.readRecentLogs.mockRejectedValue(new Error('no log'));
    render(FeedbackModal, { props: { onClose: () => {} } });
    const box = await waitFor(() => {
      const label = [...document.querySelectorAll('label')].find((el) =>
        el.textContent?.includes(i18n.t('ui.mail.feedback.nativeLogs')),
      );
      const found =
        label?.querySelector('[role="checkbox"], input') ||
        (label?.htmlFor && document.getElementById(label.htmlFor));
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    await fireEvent.click(box);
    await screen.findByText('no log');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.readRecentLogs).toHaveBeenCalledTimes(1);
    await fireEvent.click(box);
    await fireEvent.click(box);
    await waitFor(() => expect(mocks.readRecentLogs).toHaveBeenCalledTimes(2));
  });
});

describe('<AccountRail />', () => {
  it('shows its menu in the chosen language', async () => {
    await i18n.setLocale('de');
    try {
      render(AccountRail, {
        props: {
          accounts: [{ email: 'a@example.com' }, { email: 'b@example.com' }],
          current: 'a@example.com',
          unread: {},
          storage: { used: '1 GB', total: '10 GB', percent: 10 },
          onCurrent: () => {},
        } as never,
      });
      const account = [...document.querySelectorAll('button')].find((el) =>
        /a@example\.com/.test(el.getAttribute('aria-label') || el.title || ''),
      )!;
      await fireEvent.contextMenu(account);
      expect(await screen.findByTestId('account-rail-storage')).toHaveTextContent('1 GB von 10 GB');
      expect(screen.getByTestId('account-rail-inbox')).toHaveTextContent(i18n.t('nav.inbox'));
      expect(screen.getByTestId('account-rail-inbox')).not.toHaveTextContent('Inbox');
    } finally {
      await i18n.setLocale('en');
    }
  });
});

describe('<SignatureEditor />', () => {
  it('asks for a link in the app, not with window.prompt()', async () => {
    // What the macOS and iOS webviews answer, without showing anything.
    window.prompt = vi.fn(() => null);
    const onChange = vi.fn();
    render(SignatureEditor, {
      props: { html: '<p><a href="https://old.example">Us</a></p>', onChange },
    });
    await tick();
    await fireEvent.click(screen.getByRole('button', { name: i18n.t('compose.insertLink') }));
    const field = await screen.findByLabelText(i18n.t('ui.account.signature.linkUrl'));
    await fireEvent.input(field, { target: { value: 'example.com' } });
    await fireEvent.keyDown(field, { key: 'Enter' });
    expect(window.prompt).not.toHaveBeenCalled();
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(onChange.mock.calls.at(-1)![0].html).toContain('href="https://example.com"');
  });
});

describe('<FiltersSettings />', () => {
  const rule = createRule({
    name: 'News',
    conditions: [{ field: 'from', op: 'contains', value: 'news@' }],
    actions: { fileinto: 'News' },
  });
  const serve = (detail: () => unknown) =>
    mocks.request.mockImplementation(async (action: string) =>
      action === 'SieveScripts'
        ? [{ id: 's1', name: MANAGED_SCRIPT_NAME, is_active: true }]
        : action === 'SieveScript'
          ? detail()
          : { id: 's1' },
    );

  it('keeps a change made while the list is read again, and allows none while saving', async () => {
    resetFilters();
    Local.set('email', 'a@example.com');
    const content = rulesToSieve([rule]);
    serve(() => ({ content }));
    render(FiltersSettings, { props: { account: 'a@example.com' } });
    const toggle = await screen.findByRole('checkbox');

    let answer: (value: unknown) => void = () => {};
    serve(() => new Promise((resolve) => (answer = resolve)));
    mocks.request.mockClear();
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(2));
    await fireEvent.click(toggle);
    answer({ content });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(get(filterRules)[0].enabled).toBe(false);

    filtersSaving.set(true);
    await tick();
    expect(screen.getByRole('checkbox')).toBeDisabled();
    expect(
      screen.getByRole('button', { name: i18n.t('ui.cards.filters.addFilter') }),
    ).toBeDisabled();
    filtersSaving.set(false);
  });
});
