import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const STORAGE_KEY = 'keyboard_shortcuts';

// A fresh manager, as a page load makes one, with what localStorage holds.
async function loadManager() {
  vi.resetModules();
  const mod = await import('../../src/utils/keyboard-shortcuts.js');
  return mod.keyboardShortcuts;
}

const press = (key, init = {}) =>
  new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });

describe('keyboard shortcuts', () => {
  let manager;

  beforeEach(async () => {
    localStorage.clear();
    manager = await loadManager();
  });

  afterEach(() => {
    manager.destroy();
  });

  it('knows the key press that sends a message, with Ctrl or Command', () => {
    expect(manager.matches(press('Enter', { ctrlKey: true }), 'send-message')).toBe(true);
    expect(manager.matches(press('Enter', { metaKey: true }), 'send-message')).toBe(true);
    // (Enter alone, with Shift or Alt too, or another action's key)
    expect(manager.matches(press('Enter'), 'send-message')).toBe(false);
    expect(manager.matches(press('Enter', { ctrlKey: true, shiftKey: true }), 'send-message')).toBe(
      false,
    );
    expect(manager.matches(press('Enter', { ctrlKey: true, altKey: true }), 'send-message')).toBe(
      false,
    );
    expect(manager.matches(press('s', { ctrlKey: true }), 'send-message')).toBe(false);
    // (a modifier on its own, and text an input method is still composing)
    expect(manager.matches(press('Control', { ctrlKey: true }), 'send-message')).toBe(false);
    expect(
      manager.matches(press('Enter', { ctrlKey: true, isComposing: true }), 'send-message'),
    ).toBe(false);
  });

  it('takes the next key pressed as a new shortcut, not a key being released', () => {
    const captured = vi.fn();
    const send = (type, key, keyCode) => {
      const event = new KeyboardEvent(type, { key, bubbles: true, cancelable: true });
      Object.defineProperty(event, 'keyCode', { value: keyCode });
      document.body.dispatchEvent(event);
    };
    // Enter on the Edit button starts the capture while the key is still down.
    manager.startCapture(captured);
    send('keyup', 'Enter', 13);
    expect(captured).not.toHaveBeenCalled();
    send('keydown', 'j', 74);
    expect(captured).toHaveBeenCalledWith('j');
  });

  it('follows the send key when it is rebound in Settings', () => {
    manager.updateShortcut('ctrl+enter', 'ctrl+shift+enter');
    expect(manager.matches(press('Enter', { ctrlKey: true }), 'send-message')).toBe(false);
    expect(manager.matches(press('Enter', { ctrlKey: true, shiftKey: true }), 'send-message')).toBe(
      true,
    );
  });

  it('lists an action with two keys once in the help, with both keys', async () => {
    const { showKeyboardShortcutsHelp } = await import('../../src/utils/keyboard-shortcuts.js');
    const rows = Object.values(showKeyboardShortcutsHelp()).flat();
    const newMessage = rows.filter((shortcut) => shortcut.action === 'new-message');
    expect(newMessage).toHaveLength(1);
    expect(newMessage[0].keys).toHaveLength(2);
    const labels = rows.map((shortcut) => `${shortcut.action} ${shortcut.label}`);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('lists the send key with the message shortcuts in the help', async () => {
    const { showKeyboardShortcutsHelp } = await import('../../src/utils/keyboard-shortcuts.js');
    const group = showKeyboardShortcutsHelp()['Common & Message'];
    expect(group.map((shortcut) => shortcut.action)).toContain('send-message');
  });

  it('lists the key presses it handles as a document without it spells them', () => {
    // (none while nothing listens: a press then prevents nothing here either)
    expect(manager.getEventCombos()).toEqual([]);
    for (const action of ['help', 'print', 'delete', 'reply-list', 'refresh', 'next-message']) {
      manager.on(action, () => {});
    }

    const combos = manager.getEventCombos();
    expect(combos).toEqual(
      expect.arrayContaining([
        'shift+?',
        'ctrl+p',
        'delete',
        'backspace',
        'ctrl+shift+l',
        'f5',
        'ctrl+shift+u',
        'arrowdown',
      ]),
    );
    expect(combos).not.toContain('r');
    expect(combos).not.toContain('ctrl+enter');
  });

  it('lists apart the key presses a text field keeps for itself', () => {
    // An email frame leaves these to a field of the email: Ctrl+Z there undoes
    // the typing, not the last move.
    manager.on('undo-move', () => {});
    manager.on('print', () => {});
    expect(manager.getEventCombos()).toEqual(expect.arrayContaining(['ctrl+z', 'ctrl+p']));
    expect(manager.getEventCombos({ notInFieldsOnly: true })).toEqual(['ctrl+z']);
  });

  it('runs a shortcut for a key press dispatched from an element, as the email frame relays one', () => {
    const help = vi.fn();
    manager.on('help', help);
    const frame = document.createElement('iframe');
    document.body.append(frame);
    frame.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: '?',
        code: 'Slash',
        keyCode: 191,
        which: 191,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(help).toHaveBeenCalledTimes(1);
    frame.remove();
  });

  // A press of Delete moved two messages to the Trash: hotkeys-js calls the key
  // both "delete" and "del", and each binding ran the action.
  it('deletes once for a press of Delete, and once for a held one, where a held arrow repeats', () => {
    const remove = vi.fn();
    const expand = vi.fn();
    manager.on('delete', remove);
    manager.on('expand-thread', expand);
    const send = (type, key, keyCode, repeat = false) =>
      document.body.dispatchEvent(
        new KeyboardEvent(type, { key, keyCode, which: keyCode, repeat, bubbles: true }),
      );
    // (held: the key repeats until it is let go)
    const hold = (key, keyCode) => {
      for (const repeat of [false, true, true]) send('keydown', key, keyCode, repeat);
      send('keyup', key, keyCode);
    };
    send('keydown', 'Delete', 46);
    send('keyup', 'Delete', 46);
    expect(remove).toHaveBeenCalledTimes(1);
    hold('Delete', 46);
    hold('ArrowRight', 39);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(expand).toHaveBeenCalledTimes(3);
  });

  it('keeps a rebound shortcut rebound after a reload, without its old key', async () => {
    manager.updateShortcut('r', 'q');
    manager.destroy();
    manager = await loadManager();
    const replyKeys = manager
      .getShortcutsList()
      .filter((shortcut) => shortcut.action === 'reply')
      .map((shortcut) => shortcut.originalKey);
    expect(replyKeys).toEqual(['q', 'ctrl+r']);
    // (and a shortcut added since the keys were saved is still there)
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    delete saved['ctrl+enter'];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
    manager.destroy();
    manager = await loadManager();
    expect(manager.matches(press('Enter', { ctrlKey: true }), 'send-message')).toBe(true);
  });

  it('names the spam shortcuts as the menus do, "spam" and not "junk"', () => {
    const labels = Object.fromEntries(
      manager.getShortcutsList().map((shortcut) => [shortcut.action, shortcut.label]),
    );
    expect(labels['mark-junk']).toBe('Report spam');
    expect(labels['mark-not-junk']).toBe('Not spam');
    expect(Object.values(labels).filter((label) => /junk/i.test(label))).toEqual([]);
  });
});

// Ctrl+Z puts a deleted message back, but in a text field it has to stay the
// field's own undo: the shortcut must not swallow the press there.
describe('undo shortcut and text fields', () => {
  let manager;
  beforeEach(async () => {
    localStorage.clear();
    manager = await loadManager();
  });
  afterEach(() => manager.destroy());

  const ctrlZ = (target) => {
    const event = new KeyboardEvent('keydown', {
      key: 'z',
      keyCode: 90,
      which: 90,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    target.dispatchEvent(event);
    return event;
  };

  it('undoes the last move from the message list', () => {
    const undo = vi.fn();
    manager.on('undo-move', undo);
    const event = ctrlZ(document.body);
    expect(undo).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('leaves the press to an input, a textarea and the message editor', () => {
    const undo = vi.fn();
    manager.on('undo-move', undo);
    const input = document.createElement('input');
    const area = document.createElement('textarea');
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    document.body.append(input, area, editor);
    for (const field of [input, area, editor]) {
      expect(ctrlZ(field).defaultPrevented).toBe(false);
    }
    expect(undo).not.toHaveBeenCalled();
    input.remove();
    area.remove();
    editor.remove();
  });
});

describe('message text size shortcuts', () => {
  let manager;
  let desktop = true;
  beforeEach(() => {
    localStorage.clear();
    vi.doMock('../../src/utils/platform.js', () => ({ isTauriDesktop: desktop }));
  });
  afterEach(() => {
    manager.destroy();
    vi.doUnmock('../../src/utils/platform.js');
  });

  // (pressed and let go, as a person does) Returns whether the browser's
  // own handling of the key, its page zoom, was cancelled.
  const send = (key, keyCode) => {
    let cancelled = false;
    for (const type of ['keydown', 'keyup']) {
      const event = new KeyboardEvent(type, {
        key,
        keyCode,
        which: keyCode,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      document.body.dispatchEvent(event);
      if (type === 'keydown') cancelled = event.defaultPrevented;
    }
    return cancelled;
  };

  const listen = () => {
    const calls = [];
    for (const action of ['zoom-in', 'zoom-out', 'zoom-reset']) {
      manager.on(action, () => calls.push(action));
    }
    return calls;
  };

  it('runs larger, smaller and normal size from Ctrl with =, - and 0 in the desktop app', async () => {
    desktop = true;
    manager = await loadManager();
    const calls = listen();
    expect(send('=', 187)).toBe(true);
    send('-', 189);
    send('0', 48);
    expect(calls).toEqual(['zoom-in', 'zoom-out', 'zoom-reset']);
  });

  it('leaves the keys to the browser, which zooms the page, everywhere else', async () => {
    desktop = false;
    manager = await loadManager();
    const calls = listen();
    expect(send('=', 187)).toBe(false);
    expect(send('-', 189)).toBe(false);
    expect(send('0', 48)).toBe(false);
    expect(calls).toEqual([]);
    expect(manager.getShortcutsList().map((s) => s.action)).not.toContain('zoom-in');
  });
});

describe('account shortcuts', () => {
  let manager;
  // Press and release, with Ctrl and Alt held.
  const send = (key, keyCode, target = document.body) => {
    for (const type of ['keydown', 'keyup'])
      target.dispatchEvent(
        new KeyboardEvent(type, {
          key,
          keyCode,
          which: keyCode,
          ctrlKey: true,
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
  };

  beforeEach(async () => {
    localStorage.clear();
    manager = await loadManager();
  });

  afterEach(() => {
    manager.destroy();
    document.body.replaceChildren();
  });

  it('switch to an account by its place, and to the next and previous one', () => {
    const calls = [];
    for (const action of [
      'account-1',
      'account-2',
      'account-9',
      'next-account',
      'previous-account',
    ])
      manager.on(action, () => calls.push(action));
    send('1', 49);
    send('2', 50);
    send('9', 57);
    send('ArrowDown', 40);
    send('ArrowUp', 38);
    expect(calls).toEqual([
      'account-1',
      'account-2',
      'account-9',
      'next-account',
      'previous-account',
    ]);
  });

  // The other shortcuts are off outside the mailbox; the account keys are not.
  it('still work where the other shortcuts are off, unless they are off too', () => {
    const switched = vi.fn();
    const archived = vi.fn();
    manager.on('account-2', switched);
    manager.on('archive', archived);
    manager.setEnabled(false);
    send('2', 50);
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'e', keyCode: 69, which: 69, bubbles: true }),
    );
    document.body.dispatchEvent(
      new KeyboardEvent('keyup', { key: 'e', keyCode: 69, which: 69, bubbles: true }),
    );
    expect(switched).toHaveBeenCalledTimes(1);
    expect(archived).not.toHaveBeenCalled();

    manager.setEveryPageEnabled(false);
    send('2', 50);
    expect(switched).toHaveBeenCalledTimes(1);
  });

  // Ctrl+Alt is AltGr on some keyboards, where it types a character.
  it('leave a text field to the character it types', () => {
    const switched = vi.fn();
    manager.on('account-2', switched);
    const field = document.createElement('input');
    document.body.append(field);
    send('2', 50, field);
    expect(switched).not.toHaveBeenCalled();
  });

  // It types & é " ( è _ ç without Shift, some of which are Shift+digit on a
  // US keyboard.
  it('go by the digit key on a French keyboard', () => {
    const calls = [];
    for (let n = 1; n <= 9; n += 1) manager.on(`account-${n}`, () => calls.push(n));
    const typed = { 1: '&', 2: 'é', 3: '"', 5: '(', 7: 'è', 8: '_', 9: 'ç' };
    for (const [digit, key] of Object.entries(typed)) send(key, 48 + Number(digit));
    expect(calls).toEqual([1, 2, 3, 5, 7, 8, 9]);
  });

  it('are listed together in the help', async () => {
    const { showKeyboardShortcutsHelp } = await import('../../src/utils/keyboard-shortcuts.js');
    const accounts = showKeyboardShortcutsHelp().Accounts.map((shortcut) => shortcut.action);
    expect(accounts).toContain('account-1');
    expect(accounts).toContain('next-account');
    expect(accounts).toContain('previous-account');
  });
});

// In the desktop app the accounts are Ctrl/Cmd+1-9, as workspaces are in
// Slack, and the app's message tabs take the keys with Alt. A browser keeps
// Ctrl/Cmd+1-9 for its own tabs.
describe('account and tab shortcuts in the desktop app', () => {
  let manager;
  let mod;
  const start = async () => {
    vi.resetModules();
    mod = await import('../../src/utils/keyboard-shortcuts.js');
    manager = mod.keyboardShortcuts;
    // (as main.ts does at start)
    manager.addShortcuts(mod.TAB_SHORTCUTS);
  };
  const send = (key, keyCode, init = {}, target = document.body) => {
    for (const type of ['keydown', 'keyup'])
      target.dispatchEvent(
        new KeyboardEvent(type, {
          key,
          keyCode,
          which: keyCode,
          bubbles: true,
          cancelable: true,
          ...init,
        }),
      );
  };
  const keysOf = (action) =>
    manager
      .getShortcutsList()
      .filter((shortcut) => shortcut.action === action)
      .map((shortcut) => shortcut.originalKey);
  const record = () => {
    const calls = [];
    for (const action of ['account-1', 'account-9', 'tab-1', 'tab-9'])
      manager.on(action, () => calls.push(action));
    return calls;
  };

  beforeEach(() => {
    localStorage.clear();
    vi.doMock('../../src/utils/platform.js', () => ({ isTauriDesktop: true }));
  });
  afterEach(() => {
    manager.destroy();
    document.body.replaceChildren();
    vi.doUnmock('../../src/utils/platform.js');
  });

  it('switch accounts with Ctrl (Command on a Mac) and a number, tabs with Alt added', async () => {
    await start();
    const calls = record();
    send('1', 49, { ctrlKey: true });
    send('9', 57, { ctrlKey: true });
    send('1', 49, { ctrlKey: true, altKey: true });
    send('9', 57, { ctrlKey: true, altKey: true });
    expect(calls).toEqual(['account-1', 'account-9', 'tab-1', 'tab-9']);
    expect(keysOf('account-3')).toEqual(['ctrl+3']);
    expect(keysOf('tab-3')).toEqual(['ctrl+alt+3']);
    // every key has one action
    const keys = manager.getShortcutsList().map((shortcut) => shortcut.originalKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('switch accounts from a text field too, and leave the tab keys to what they type', async () => {
    await start();
    const calls = record();
    const field = document.createElement('input');
    document.body.append(field);
    send('1', 49, { ctrlKey: true }, field);
    send('1', 49, { ctrlKey: true, altKey: true }, field);
    expect(calls).toEqual(['account-1']);
  });

  it('moves keys saved before the change, when they were the ones the app gave', async () => {
    const saved = { r: { action: 'reply', label: 'Reply' } };
    for (let n = 1; n <= 9; n += 1) {
      saved[`ctrl+${n}`] = { action: `tab-${n}`, label: `Switch to tab ${n}` };
      saved[`ctrl+alt+${n}`] = { action: `account-${n}`, label: `Switch to account ${n}` };
    }
    // (the user gave account 2 a key of their own, and tab 3 too)
    delete saved['ctrl+alt+2'];
    saved.f9 = { action: 'account-2', label: 'Switch to account 2' };
    delete saved['ctrl+3'];
    saved.f8 = { action: 'tab-3', label: 'Switch to tab 3' };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));

    await start();
    expect(keysOf('account-1')).toEqual(['ctrl+1']);
    expect(keysOf('tab-1')).toEqual(['ctrl+alt+1']);
    expect(keysOf('account-9')).toEqual(['ctrl+9']);
    // what the user chose stays, and nothing is taken from it
    expect(keysOf('account-2')).toEqual(['f9']);
    expect(keysOf('tab-2')).toEqual(['ctrl+2']);
    expect(keysOf('tab-3')).toEqual(['f8']);
    expect(keysOf('account-3')).toEqual(['ctrl+3']);
    const calls = record();
    send('1', 49, { ctrlKey: true });
    expect(calls).toEqual(['account-1']);
  });

  it('keeps the tab keys when the shortcuts are reset', async () => {
    await start();
    manager.updateShortcut('ctrl+1', 'f9');
    manager.resetToDefaults();
    expect(keysOf('account-1')).toEqual(['ctrl+1']);
    expect(keysOf('tab-1')).toEqual(['ctrl+alt+1']);
    expect(keysOf('new-tab')).toEqual(['ctrl+t']);
  });
});

describe('account shortcuts in a browser', () => {
  it('leave Ctrl (Command on a Mac) with a number to the browser', async () => {
    localStorage.clear();
    vi.doMock('../../src/utils/platform.js', () => ({ isTauriDesktop: false }));
    vi.resetModules();
    const { keyboardShortcuts: manager } = await import('../../src/utils/keyboard-shortcuts.js');
    const calls = [];
    manager.on('account-1', () => calls.push('account-1'));
    const event = new KeyboardEvent('keydown', {
      key: '1',
      keyCode: 49,
      which: 49,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(event);
    expect(calls).toEqual([]);
    expect(event.defaultPrevented).toBe(false);
    expect(manager.getShortcutsList().map((s) => s.originalKey)).not.toContain('ctrl+1');
    manager.destroy();
    vi.doUnmock('../../src/utils/platform.js');
  });
});

// G then a letter goes to a folder, with the keys Gmail uses, and U leaves
// the open message for the list.
describe('go to a folder from the keyboard', () => {
  let manager;
  beforeEach(async () => {
    localStorage.clear();
    manager = await loadManager();
  });
  afterEach(() => manager.destroy());

  const type = (key, target = document.body) => {
    const code = key.toUpperCase().charCodeAt(0);
    const event = new KeyboardEvent('keydown', {
      key,
      keyCode: code,
      which: code,
      bubbles: true,
      cancelable: true,
    });
    target.dispatchEvent(event);
    return event;
  };

  it('G then I goes to the inbox, T to Sent and D to Drafts', () => {
    const went = [];
    for (const action of ['go-inbox', 'go-sent', 'go-drafts']) {
      manager.on(action, () => went.push(action));
    }
    type('g');
    expect(went).toEqual([]);
    type('i');
    type('g');
    type('t');
    type('g');
    type('d');
    expect(went).toEqual(['go-inbox', 'go-sent', 'go-drafts']);
  });

  it('runs no other shortcut on the way', () => {
    const others = vi.fn();
    for (const action of ['reply', 'reply-all', 'forward', 'star', 'archive', 'toggle-read']) {
      manager.on(action, others);
    }
    manager.on('go-inbox', () => {});
    manager.on('go-sent', () => {});
    manager.on('go-drafts', () => {});
    for (const key of ['g', 'i', 'g', 't', 'g', 'd']) type(key);
    expect(others).not.toHaveBeenCalled();
  });

  it('leaves the letters to a text field', () => {
    const go = vi.fn();
    manager.on('go-inbox', go);
    const input = document.createElement('input');
    document.body.append(input);
    type('g', input);
    type('i', input);
    expect(go).not.toHaveBeenCalled();
    input.remove();
  });

  it('U goes back to the message list, and the help lists all four', () => {
    const back = vi.fn();
    manager.on('back-to-list', back);
    type('u');
    expect(back).toHaveBeenCalledTimes(1);
    expect(manager.keyFor('back-to-list')).toBe('U');

    const listed = Object.fromEntries(
      manager.getShortcutsList().map((entry) => [entry.action, entry.key]),
    );
    expect(listed['go-inbox']).toMatch(/^g\s+i$/i);
    expect(listed['go-sent']).toMatch(/^g\s+t$/i);
    expect(listed['go-drafts']).toMatch(/^g\s+d$/i);
  });

  it('leaves plain keys to a drop-down list that has the focus', () => {
    const next = vi.fn();
    manager.on('next-message', next);
    manager.setContext('list');
    const select = document.createElement('select');
    document.body.append(select);
    const down = press('ArrowDown', { keyCode: 40 });
    select.dispatchEvent(down);
    expect(next).not.toHaveBeenCalled();
    expect(down.defaultPrevented).toBe(false);
    select.remove();

    document.body.dispatchEvent(press('ArrowDown', { keyCode: 40 }));
    expect(next).toHaveBeenCalledOnce();
  });

  it('runs G then I right after another key', () => {
    const inbox = vi.fn();
    manager.on('go-inbox', inbox);
    for (const key of ['x', 'g', 'i']) document.body.dispatchEvent(press(key));
    expect(inbox).toHaveBeenCalledOnce();
  });
});

describe('the ? key', () => {
  let keyboardShortcuts;
  let help;

  const load = async (stored) => {
    localStorage.clear();
    if (stored) localStorage.setItem('keyboard_shortcuts', JSON.stringify(stored));
    vi.resetModules();
    ({ keyboardShortcuts } = await import('../../src/utils/keyboard-shortcuts.js'));
    help = vi.fn();
    keyboardShortcuts.on('help', help);
  };
  const press = (init) =>
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }),
    );
  const US = { key: '?', code: 'Slash', keyCode: 191, shiftKey: true };
  const GERMAN = { key: '?', code: 'Minus', keyCode: 219, shiftKey: true };

  afterEach(() => {
    keyboardShortcuts.destroy();
    localStorage.clear();
  });

  it.each([
    ['a US keyboard', US],
    ['a German keyboard, where it is on another key', GERMAN],
  ])('opens the help once on %s', async (_name, event) => {
    await load();
    press(event);
    expect(help).toHaveBeenCalledTimes(1);
  });

  it('works on the pages beside the mailbox, and not while a message is written', async () => {
    await load();
    keyboardShortcuts.setEnabled(false);
    press(US);
    expect(help).toHaveBeenCalledTimes(1);
    keyboardShortcuts.setEveryPageEnabled(false);
    press(US);
    press(GERMAN);
    expect(help).toHaveBeenCalledTimes(1);
  });

  it('works with shortcuts an older version saved, on every page, and keeps the rebound ones', async () => {
    await load({
      '?': { action: 'help', label: 'Show help' },
      'ctrl+y': { action: 'archive', label: 'Archive message' },
    });
    const archive = vi.fn();
    keyboardShortcuts.on('archive', archive);
    press({ key: 'y', code: 'KeyY', keyCode: 89, ctrlKey: true });
    expect(archive).toHaveBeenCalledTimes(1);
    keyboardShortcuts.setEnabled(false);
    press(US);
    expect(help).toHaveBeenCalledTimes(1);
  });

  it('leaves the character to a text field', async () => {
    await load();
    const field = document.body.appendChild(document.createElement('input'));
    for (const event of [US, GERMAN])
      field.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...event }),
      );
    field.remove();
    expect(help).not.toHaveBeenCalled();
  });
});

// The core message keys are Thunderbird's, with R for reply and E for archive
// kept beside them.
describe('message keys', () => {
  const ACTIONS = ['reply', 'reply-all', 'reply-list', 'forward', 'archive', 'mark-thread-read'];
  let manager;
  let calls;

  const load = async (stored) => {
    if (stored) localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
    manager?.destroy();
    manager = await loadManager();
    calls = [];
    for (const action of ACTIONS) manager.on(action, () => calls.push(action));
  };
  const type = (combo, target = document.body) => {
    const parts = combo.split('+');
    const letter = parts.pop();
    const shiftKey = parts.includes('shift');
    const event = (name) =>
      new KeyboardEvent(name, {
        key: shiftKey ? letter.toUpperCase() : letter,
        keyCode: letter.toUpperCase().charCodeAt(0),
        ctrlKey: parts.includes('ctrl'),
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
    const down = event('keydown');
    target.dispatchEvent(down);
    target.dispatchEvent(event('keyup'));
    return down;
  };
  const run = (combo) => {
    calls.length = 0;
    type(combo);
    return calls.join();
  };
  const keysOf = (action) =>
    manager
      .getShortcutsList()
      .filter((shortcut) => shortcut.action === action)
      .map((shortcut) => shortcut.originalKey);

  // What a version before the change saved once any shortcut was rebound.
  const OLD = {
    r: { action: 'reply', label: 'Reply to sender' },
    a: { action: 'reply-all', label: 'Reply All' },
    'shift+r': { action: 'reply-list', label: 'Reply to list' },
    f: { action: 'forward', label: 'Forward message' },
    'shift+i': { action: 'mark-thread-read', label: 'Mark thread as read' },
    e: { action: 'archive', label: 'Archive message' },
  };
  const NEW_KEYS = [
    ['r', 'reply'],
    ['ctrl+r', 'reply'],
    ['ctrl+shift+r', 'reply-all'],
    ['ctrl+shift+l', 'reply-list'],
    ['ctrl+l', 'forward'],
    ['a', 'archive'],
    ['e', 'archive'],
    ['shift+i', 'mark-thread-read'],
    ['f', ''],
    ['shift+r', ''],
  ];

  beforeEach(() => localStorage.clear());
  afterEach(() => {
    manager.destroy();
    manager = undefined;
    delete globalThis.__FORWARDEMAIL_TERMINAL__;
  });

  it.each([
    ['for someone new', undefined],
    ['for someone whose saved keys are the old ones', OLD],
  ])('run their action %s', async (_name, stored) => {
    await load(stored);
    expect(NEW_KEYS.map(([combo]) => [combo, run(combo)])).toEqual(NEW_KEYS);
    expect(manager.keyFor('archive')).toBe('A');
    expect(manager.keyFor('reply')).toBe('R');
  });

  it('leave alone the keys someone chose', async () => {
    const others = { ...OLD };
    delete others.r;
    delete others.f;
    await load({
      ...others,
      q: OLD.r,
      w: OLD.f,
      'ctrl+shift+r': { action: 'mark-folder-read', label: 'Mark all messages read in folder' },
    });
    expect(keysOf('reply')).toEqual(['q', 'ctrl+r']);
    expect(keysOf('forward')).toEqual(['w']);
    // (Reply all's new key is taken, so it keeps A, and archive keeps E)
    expect(keysOf('reply-all')).toEqual(['a']);
    expect(keysOf('archive')).toEqual(['e']);
  });

  it('can be put back by hand, and stay so after a reload', async () => {
    await load(OLD);
    manager.updateShortcut('a', 'y');
    manager.updateShortcut('ctrl+shift+r', 'a');
    manager.updateShortcut('ctrl+l', 'f');
    await load();
    expect(keysOf('reply-all')).toEqual(['a']);
    expect(keysOf('forward')).toEqual(['f']);
    expect(keysOf('archive')).toEqual(['y', 'e']);
    expect(manager.keyFor('archive')).toBe('Y');
  });

  it('leave Ctrl+Shift+R and the others to a text field, which aligns text with them', async () => {
    await load();
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    document.body.append(editor);
    for (const combo of ['ctrl+r', 'ctrl+l', 'ctrl+shift+r', 'ctrl+shift+l'])
      expect(type(combo, editor).defaultPrevented).toBe(false);
    editor.remove();
    expect(calls).toEqual([]);
  });

  it('have a reply all a terminal can send', async () => {
    globalThis.__FORWARDEMAIL_TERMINAL__ = true;
    await load(OLD);
    expect(run('shift+r')).toBe('reply-all');
    expect(run('ctrl+r')).toBe('reply');
  });
});
