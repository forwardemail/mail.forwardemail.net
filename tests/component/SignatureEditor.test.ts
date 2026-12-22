import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import SignatureEditor from '../../src/svelte/components/SignatureEditor.svelte';
import { i18n } from '../../src/utils/i18n';

beforeAll(() => i18n.setLocale('en'));
afterEach(cleanup);

it('keeps one blank line as one when formatting is turned on', async () => {
  const onChange = vi.fn();
  render(SignatureEditor, { text: 'Jane\n\nA & B', onChange });
  await fireEvent.click(screen.getByTestId('signature-toggle-format'));
  await waitFor(() => expect(onChange).toHaveBeenCalled());
  expect(onChange.mock.calls.at(-1)?.[0].html).toBe('Jane<br><br>A &amp; B');
});
