/**
 * The desktop compose window: a link in the quoted message must open in the
 * browser, not replace the message being written.
 */
import { expect, it, vi } from 'vitest';

vi.mock('../../src/svelte/Compose.svelte', () => ({ default: () => ({}) }));

it('opens a link in the quoted message in the browser', async () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  await import('../../src/compose-main');
  document.body.insertAdjacentHTML(
    'beforeend',
    '<div contenteditable="false"><a href="https://news.example.com/"><b>Read</b></a></div>',
  );
  const event = new MouseEvent('click', { bubbles: true, cancelable: true });
  document.querySelector('a b')!.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  await vi.waitFor(() =>
    expect(open).toHaveBeenCalledWith('https://news.example.com/', '_blank', 'noopener,noreferrer'),
  );
}, 60_000);
