import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';

vi.mock('../../src/utils/ai/config', async (original) => ({
  ...(await original<object>()),
  aiFeatureOn: () => true,
  aiEndpoint: () => ({}),
}));
vi.mock('../../src/utils/ai/template-ai', async (original) => ({
  ...(await original<object>()),
  suggestBlanks: async () => [{ text: 'day', name: 'weekday' }],
}));

import TemplateEditor from '../../src/svelte/components/TemplateEditor.svelte';
import { i18n } from '../../src/utils/i18n';

beforeAll(() => i18n.setLocale('en'));
afterEach(cleanup);

it('puts no suggested blank inside one that is there', async () => {
  render(TemplateEditor, {
    template: {
      id: 'a',
      name: 'Visit',
      shortcut: '',
      subject: '',
      html: '<p>A nice day, see you ⟦day⟧</p>',
      account: '',
      updatedAt: 1,
    },
    accounts: [],
    aiAccount: 'ann@example.com',
    onSaved: vi.fn(),
    onCancel: vi.fn(),
  });
  await fireEvent.click(screen.getByTestId('template-ai-suggest'));
  await fireEvent.click(await screen.findByTestId('template-ai-apply'));
  await waitFor(() =>
    expect(screen.getByTestId('template-body')).toHaveTextContent(
      'A nice ⟦weekday⟧, see you ⟦day⟧',
    ),
  );
});
