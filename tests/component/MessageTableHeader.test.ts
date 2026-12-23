import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import MessageTableHeader from '../../src/svelte/components/MessageTableHeader.svelte';
import { DEFAULT_COLUMNS } from '../../src/utils/message-columns';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const openHeader = () => {
  const { container } = render(MessageTableHeader, {
    columns: DEFAULT_COLUMNS.map((column) => ({ ...column })),
    sortOrder: 'date-desc',
    onSort: () => {},
    onColumnsChange: () => {},
  });
  return (id: string) =>
    fireEvent.contextMenu(container.querySelector(`[data-column="${id}"]`) as Element);
};

// A press is a pointerdown and then a click, as a mouse sends them.
const press = async (testId: string) => {
  await fireEvent.pointerDown(screen.getByTestId(testId));
  const target = screen.queryByTestId(testId);
  if (target) await fireEvent.click(target);
};

it('a column menu closed at once does not close the next one when it is pressed', async () => {
  const rightClick = openHeader();
  await rightClick('subject');
  // Escape before the page had a turn to run its timers, as when it is busy.
  await fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByTestId('column-menu')).toBeNull();
  vi.runAllTimers();

  await rightClick('date');
  vi.runAllTimers();
  await press('column-menu-choose');
  expect(screen.queryByTestId('column-picker-menu')).not.toBeNull();
});

it('a press outside closes the column menu', async () => {
  const rightClick = openHeader();
  await rightClick('subject');
  vi.runAllTimers();
  await fireEvent.pointerDown(document.body);
  expect(screen.queryByTestId('column-menu')).toBeNull();
});
