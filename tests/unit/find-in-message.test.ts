import { get } from 'svelte/store';
import { afterEach, describe, expect, it } from 'vitest';
import {
  canFindInMessage,
  closeFind,
  findState,
  openFind,
  registerFindFrame,
  reportFindCount,
  setFindQuery,
  stepFind,
  type FindFrame,
} from '../../src/utils/find-in-message';

// Stands in for an email frame: answers each request with how often the
// query occurs in its text, as the runtime in the frame does.
function frame(text: string) {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const sent: Array<{ query: string; current: number }> = [];
  const self: FindFrame = {
    element: () => element,
    send: (query, current) => {
      sent.push({ query, current });
      const count = query ? text.toLowerCase().split(query.toLowerCase()).length - 1 : 0;
      reportFindCount(self, query, count);
    },
  };
  const remove = registerFindFrame(self);
  return { sent, last: () => sent[sent.length - 1], remove: () => (remove(), element.remove()) };
}

const open: Array<{ remove: () => void }> = [];
const show = (text: string) => {
  const made = frame(text);
  open.push(made);
  return made;
};

afterEach(() => {
  closeFind();
  while (open.length) open.pop()!.remove();
});

describe('find in message across the messages on screen', () => {
  it('has nothing to search until a message is shown', () => {
    expect(canFindInMessage()).toBe(false);
    show('hello');
    expect(canFindInMessage()).toBe(true);
  });

  it('counts the matches of a conversation as one list and starts at the first', () => {
    const first = show('Budget draft. The budget is due.');
    const second = show('No mention here.');
    const third = show('Re: budget');
    openFind();
    setFindQuery('budget');
    expect(get(findState)).toMatchObject({ total: 3, current: 0 });
    expect(first.last()).toEqual({ query: 'budget', current: 0 });
    expect(second.last()).toEqual({ query: 'budget', current: -1 });
    expect(third.last()).toEqual({ query: 'budget', current: -1 });
  });

  it('steps from one message into the next, and round at the ends', () => {
    const first = show('Budget draft. The budget is due.');
    const second = show('Re: budget');
    openFind();
    setFindQuery('budget');
    stepFind(1);
    expect(first.last().current).toBe(1);
    stepFind(1);
    expect(get(findState).current).toBe(2);
    expect(first.last().current).toBe(-1);
    expect(second.last().current).toBe(0);
    stepFind(1);
    expect(get(findState).current).toBe(0);
    stepFind(-1);
    expect(get(findState).current).toBe(2);
    expect(second.last().current).toBe(0);
  });

  it('says there are none, and stepping then does nothing', () => {
    show('Budget draft');
    openFind();
    setFindQuery('holiday');
    expect(get(findState)).toMatchObject({ total: 0, current: -1 });
    stepFind(1);
    expect(get(findState).current).toBe(-1);
  });

  it('takes the marks out of every message when it is closed', () => {
    const first = show('Budget draft');
    openFind();
    setFindQuery('budget');
    closeFind();
    expect(first.last()).toEqual({ query: '', current: -1 });
    expect(get(findState)).toMatchObject({ open: false, query: '', total: 0 });
  });

  it('searches a message that appears while the bar is open', () => {
    show('Budget draft');
    openFind();
    setFindQuery('budget');
    const late = show('The budget again');
    expect(late.sent[0]).toEqual({ query: 'budget', current: -1 });
    expect(get(findState).total).toBe(2);
  });

  it('drops the matches of a message that goes away, and closes with the last one', () => {
    const first = show('budget budget');
    const second = show('budget');
    openFind();
    setFindQuery('budget');
    stepFind(-1);
    expect(get(findState)).toMatchObject({ total: 3, current: 2 });
    second.remove();
    open.pop();
    expect(get(findState)).toMatchObject({ total: 2, current: 1 });
    first.remove();
    open.pop();
    expect(get(findState).open).toBe(false);
  });

  it('ignores an answer for text no longer searched for', () => {
    const element = document.createElement('div');
    const silent: FindFrame = { element: () => element, send: () => {} };
    const remove = registerFindFrame(silent);
    openFind();
    setFindQuery('budget');
    setFindQuery('holiday');
    reportFindCount(silent, 'budget', 4);
    expect(get(findState).total).toBe(0);
    remove();
  });
});
