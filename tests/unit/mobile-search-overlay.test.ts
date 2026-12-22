/**
 * The phone's search screen, mounted for real.
 *
 * It used to render only suggestions: the messages found went to the list
 * behind it, which the screen covers, so typing a search showed a blank page
 * until the keyboard's Search key closed the screen. These tests pin what it
 * shows now for each stage of a search.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import MobileSearchOverlay from '../../src/svelte/components/MobileSearchOverlay.svelte';

let screen: ReturnType<typeof mount> | null = null;

const settle = async () => {
  for (let i = 0; i < 4; i += 1) await tick();
  flushSync();
};

const show = async (props: Record<string, unknown>) => {
  screen = mount(MobileSearchOverlay, { target: document.body, props });
  await settle();
};

const $ = (testid: string) => document.querySelector(`[data-testid="${testid}"]`);
const $$ = (testid: string) => [...document.querySelectorAll(`[data-testid="${testid}"]`)];

afterEach(() => {
  if (screen) unmount(screen);
  screen = null;
  document.body.innerHTML = '';
});

const invoice = {
  id: 'm-1',
  from: 'Billing Department',
  subject: 'Invoice #2024-0892',
  snippet: 'Please find attached your invoice',
  date: 'Dec 18',
  unread: true,
};

describe('mobile search screen', () => {
  it('lists the messages found for the typed text, and opens the one tapped', async () => {
    const onSelectResult = vi.fn();
    await show({ query: 'invoice', results: [invoice], onSelectResult });

    const rows = $$('mobile-search-result');
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain('Billing Department');
    expect(rows[0].textContent).toContain('Invoice #2024-0892');
    expect(rows[0].getAttribute('data-message-id')).toBe('m-1');

    (rows[0] as HTMLElement).click();
    expect(onSelectResult).toHaveBeenCalledWith(invoice);
  });

  it('says nothing was found once a search has come back empty', async () => {
    await show({ query: 'zzzqqq', results: [], searching: false });
    expect($('mobile-search-empty')?.textContent).toMatch(/no results/i);
    expect($$('mobile-search-result')).toHaveLength(0);
  });

  it('does not say nothing was found before it has looked, or while it is looking', async () => {
    await show({ query: 'inv', results: null, searching: false });
    expect($('mobile-search-empty')).toBeNull();
    if (screen) unmount(screen);
    document.body.innerHTML = '';

    await show({ query: 'invoice', results: [], searching: true });
    expect($('mobile-search-empty')).toBeNull();
  });

  it('searches as the text is typed, and shows the operators while the field is empty', async () => {
    const onSearch = vi.fn();
    await show({
      query: '',
      results: null,
      suggestions: [{ label: 'from:', value: 'from:', type: 'operator' }],
      onSearch,
    });
    expect(document.body.textContent).toContain('from:');

    const input = $('mobile-search-input') as HTMLInputElement;
    input.value = 'invoice';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(onSearch).toHaveBeenLastCalledWith('invoice');
  });

  it('asks the keyboard for a Search key and no autocorrection', async () => {
    await show({ query: '' });
    const input = $('mobile-search-input') as HTMLInputElement;
    expect(input.getAttribute('enterkeyhint')).toBe('search');
    expect(input.getAttribute('autocorrect')).toBe('off');
    expect(input.getAttribute('autocapitalize')).toBe('off');
    expect(input.getAttribute('spellcheck')).toBe('false');
  });

  it('leaves Enter on a result to that result, and searches with Enter in the field', async () => {
    const onSearch = vi.fn();
    const onClose = vi.fn();
    await show({ query: 'invoice', results: [invoice], onSearch, onClose });
    const enter = () =>
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });

    onSearch.mockClear();
    const onResult = enter();
    $('mobile-search-result')!.dispatchEvent(onResult);
    expect(onResult.defaultPrevented).toBe(false);
    expect(onSearch).not.toHaveBeenCalled();

    document.querySelector('input')!.dispatchEvent(enter());
    expect(onSearch).toHaveBeenCalledWith('invoice');
  });
});
