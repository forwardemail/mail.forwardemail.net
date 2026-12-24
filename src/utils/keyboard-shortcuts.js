/**
 * Keyboard Shortcuts Manager
 * Based on Thunderbird's keyboard shortcuts design
 * Context-aware, customizable, with Mac/Windows support
 * Now powered by hotkeys-js for binding and capture support.
 */

import hotkeys from 'hotkeys-js';
import { i18n } from './i18n';
import { isTauriDesktop } from './platform.js';

const STORAGE_KEY = 'keyboard_shortcuts';

// Saved with the shortcuts. 2: the message keys became Thunderbird's.
const STORAGE_VERSION = 2;

// The keys before the number that switch to an account, and in the desktop
// app the ones that switch to one of its message tabs.
const ACCOUNT_KEYS = isTauriDesktop ? 'ctrl' : 'ctrl+alt';
const TAB_KEYS = 'ctrl+alt';

// A terminal sends Ctrl+Shift+R as Ctrl+R, so reply all has a key of its own
// in the terminal client (src/cli).
const REPLY_ALL_KEY = globalThis.__FORWARDEMAIL_TERMINAL__ === true ? 'shift+r' : 'ctrl+shift+r';

// Default keyboard shortcuts: Thunderbird's for the core actions, with R for
// reply and E for archive kept beside them. An action's first key is the one
// tooltips show.
const DEFAULT_SHORTCUTS = {
  // Common / Message-level
  'ctrl+n': { action: 'new-message', label: 'New message' },
  'ctrl+m': { action: 'new-message', label: 'New message' },
  r: { action: 'reply', label: 'Reply to sender' },
  // The keys with Ctrl stay out of text fields: Ctrl+Shift+L and Ctrl+Shift+R
  // align text in the composer.
  'ctrl+r': { action: 'reply', label: 'Reply to sender', notInFields: true },
  [REPLY_ALL_KEY]: { action: 'reply-all', label: 'Reply All', notInFields: true },
  'ctrl+shift+l': { action: 'reply-list', label: 'Reply to list', notInFields: true },
  'ctrl+l': { action: 'forward', label: 'Forward message', notInFields: true },
  'ctrl+s': { action: 'save-draft', label: 'Save draft' },
  // Handled by the composer itself (Compose.svelte), which asks matches():
  // the other shortcuts are off while a message is being written.
  'ctrl+enter': { action: 'send-message', label: 'Send message', context: 'compose' },
  'ctrl+p': { action: 'print', label: 'Print message or draft' },

  // Receiving / Reading / Navigation
  f5: { action: 'refresh', label: 'Get new messages (current account)' },
  // F5-only is awkward on Mac keyboards (needs a dedicated key or Fn+F5),
  // and unlike refresh-all, refresh has no ctrl-based alternate that would
  // auto-gain a cmd+ variant on Mac, so give it one explicitly.
  'ctrl+shift+u': { action: 'refresh', label: 'Get new messages (current account)' },
  'shift+f5': { action: 'refresh-all', label: 'Get new messages (all accounts)' },
  'ctrl+shift+y': { action: 'refresh-all', label: 'Get new messages (all accounts)' },
  arrowright: { action: 'expand-thread', label: 'Expand collapsed thread' },
  arrowleft: { action: 'collapse-thread', label: 'Collapse thread' },
  arrowdown: { action: 'next-message', label: 'Select next message', context: 'list' },
  arrowup: { action: 'previous-message', label: 'Select previous message', context: 'list' },
  x: { action: 'toggle-select', label: 'Check / uncheck message', context: 'list' },
  'ctrl+a': {
    action: 'select-all',
    label: 'Check all messages',
    context: 'list',
    notInFields: true,
  },
  'shift+arrowdown': {
    action: 'extend-selection-down',
    label: 'Check messages below',
    context: 'list',
  },
  'shift+arrowup': {
    action: 'extend-selection-up',
    label: 'Check messages above',
    context: 'list',
  },

  // Managing / Marking / Deleting / Tagging
  m: { action: 'toggle-read', label: 'Mark message read/unread' },
  'shift+i': { action: 'mark-thread-read', label: 'Mark thread as read' },
  'shift+c': { action: 'mark-folder-read', label: 'Mark all messages read in folder' },
  // The same as the Report spam button: report, then move to Spam
  j: { action: 'mark-junk', label: 'Report spam' },
  'shift+j': { action: 'mark-not-junk', label: 'Not spam' },
  s: { action: 'star', label: 'Add / remove star' },
  a: { action: 'archive', label: 'Archive message' },
  e: { action: 'archive', label: 'Archive message' },
  delete: { action: 'delete', label: 'Delete message' },
  'shift+delete': { action: 'delete-permanent', label: 'Delete bypassing Trash' },
  // Ctrl+Z in a text field undoes typing, so this one stays out of them.
  'ctrl+z': {
    action: 'undo-move',
    label: 'Undo the last delete, archive or move',
    notInFields: true,
  },

  // Search & Filter
  'ctrl+k': { action: 'quick-filter', label: 'Quick Filter / folder search' },
  // Desktop app only: in a browser these keys zoom the page, which people
  // rely on and the app must not take from them.
  'ctrl+=': { action: 'zoom-in', label: 'Larger message text', desktopOnly: true },
  'ctrl+-': { action: 'zoom-out', label: 'Smaller message text', desktopOnly: true },
  'ctrl+0': { action: 'zoom-reset', label: 'Message text at normal size', desktopOnly: true },
  'ctrl+f': {
    action: 'find-in-message',
    label: 'Find text in the open message (searches the mailbox when none is open)',
  },
  'ctrl+shift+k': { action: 'quick-filter-advanced', label: 'Quick-filter messages in folder' },

  // Accounts, top to bottom as the account list (and the account rail) shows
  // them. In the desktop app they are Ctrl/Cmd+1-9, as workspaces are in
  // Slack. In a browser those keys switch the browser's own tabs, and
  // Cmd+Shift+3/4/5 are macOS screenshot keys, so there they add Alt
  // (Option). Ctrl+Alt is AltGr on some keyboards, which types a character,
  // so the keys with Alt leave text fields alone.
  ...Object.fromEntries(
    Array.from({ length: 9 }, (_, i) => [
      `${ACCOUNT_KEYS}+${i + 1}`,
      {
        action: `account-${i + 1}`,
        label: `Switch to account ${i + 1}`,
        ...(isTauriDesktop ? {} : { notInFields: true }),
        everyPage: true,
      },
    ]),
  ),
  'ctrl+alt+arrowdown': {
    action: 'next-account',
    label: 'Switch to the next account',
    notInFields: true,
    everyPage: true,
  },
  'ctrl+alt+arrowup': {
    action: 'previous-account',
    label: 'Switch to the previous account',
    notInFields: true,
    everyPage: true,
  },

  // Go to a folder, with the keys Gmail uses: G, then a letter. (No letter
  // that is a shortcut of its own, or that shortcut would run as well.)
  'g i': { action: 'go-inbox', label: 'Go to Inbox', sequence: true },
  'g t': { action: 'go-sent', label: 'Go to Sent', sequence: true },
  'g d': { action: 'go-drafts', label: 'Go to Drafts', sequence: true },
  // Out of the open message, as the reader's Back button does.
  u: { action: 'back-to-list', label: 'Back to the message list' },

  // Other useful
  // Bound as shift+/ rather than the literal '?' character: hotkeys-js
  // resolves a bare '?' binding to a fallback char code that never matches
  // what an actual Shift+/ keypress dispatches, so it would never fire.
  // formatKey() below displays this back as "?".
  'shift+/': { action: 'help', label: 'Show keyboard shortcuts', everyPage: true },
};

const camelCase = (action) => action.replace(/-(\w)/g, (_, letter) => letter.toUpperCase());

/**
 * A shortcut's name in the interface language (ui.utils.keyboardShortcuts).
 * A component passes `$t` so the name follows a change of language. An
 * action the app does not name keeps the label it has.
 */
export function shortcutLabel(shortcut, translate = (key, params) => i18n.t(key, params)) {
  const action = shortcut?.action || '';
  const numbered = action.match(/^(account|tab)-(\d+)$/);
  const known = Object.values({ ...DEFAULT_SHORTCUTS, ...TAB_SHORTCUTS }).some(
    (definition) => definition.action === action,
  );
  if (!known) return shortcut?.label || action;
  return numbered
    ? translate(`ui.utils.keyboardShortcuts.actions.${numbered[1]}N`, { n: numbered[2] })
    : translate(`ui.utils.keyboardShortcuts.actions.${camelCase(action)}`);
}

const category = (key) => i18n.t(`ui.utils.keyboardShortcuts.categories.${key}`);

// Key presses a shortcut has run for (see bindShortcuts).
const handledPresses = new WeakSet();

// Actions that take the message away (and the reader on to the next one),
// run once per key press however long the key is held.
const ONE_PRESS_ACTIONS = new Set([
  'archive',
  'delete',
  'delete-permanent',
  'mark-junk',
  'mark-not-junk',
  'send-message',
]);

// US-layout shifted symbol -> the physical/base key that produces it.
// hotkeys-js resolves bindings by physical key + modifier flags, not by the
// shifted character itself, so a captured combo must use the base key here
// (with "shift" added as a modifier) or the binding silently never fires —
// the same bug that affected the default '?' (shift+/) shortcut above.
const SHIFTED_SYMBOL_TO_BASE = {
  '~': '`',
  '!': '1',
  '@': '2',
  '#': '3',
  $: '4',
  '%': '5',
  '^': '6',
  '&': '7',
  '*': '8',
  '(': '9',
  ')': '0',
  _: '-',
  '+': '=',
  '{': '[',
  '}': ']',
  '|': '\\',
  ':': ';',
  '"': "'",
  '<': ',',
  '>': '.',
  '?': '/',
};

class KeyboardShortcutManager {
  constructor() {
    this.shortcuts = { ...DEFAULT_SHORTCUTS };
    this.handlers = new Map();
    this.context = 'default'; // default, list, compose, reader
    this.enabled = true;
    this.everyPageEnabled = true;
    this.sequenceBuffer = [];
    this.sequenceTimeout = null;
    this.isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
    this.boundHandlers = new Map();
    this.captureHandler = null;
    this.captureInProgress = false;
    this.sequenceListener = null;
    // Told whenever the set of shortcuts changes (rebound, reset or added),
    // so tooltips that name a key can follow.
    this.changeListeners = new Set();

    this.configureFilter();
    this.loadCustomShortcuts();
    this.bindShortcuts();
    this.bindSequenceListener();
  }

  /**
   * Load custom shortcuts from localStorage
   */
  loadCustomShortcuts() {
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored) {
        const custom = JSON.parse(stored);
        const shortcuts = {};
        // A stored shortcut keeps its key, but takes its name and where it
        // runs from the app, so a change to either reaches everyone.
        const defaults = new Map(
          Object.values(DEFAULT_SHORTCUTS).map((definition) => [definition.action, definition]),
        );
        Object.entries(custom || {}).forEach(([combo, definition]) => {
          if (typeof definition?.action !== 'string') return;
          const key = this.normalizeShortcut(combo);
          // Older versions stored the help key as "?", which never fires (see
          // 'shift+/' above) and kept the working one from being added.
          const stored = key === '?' ? 'shift+/' : key;
          shortcuts[stored] = defaults.get(definition.action) ?? definition;
        });
        if (custom?._version !== STORAGE_VERSION) this.adoptThunderbirdKeys(shortcuts);
        // What is stored is every shortcut as it was when one was last
        // changed, so a default missing from it was either rebound or added
        // to the app since. It is added only while its action has fewer keys
        // than the defaults give it: merging every default back in gave each
        // rebound shortcut its old key again on the next load.
        const keysFor = (map, action) =>
          Object.values(map).filter((definition) => definition.action === action).length;
        Object.entries(DEFAULT_SHORTCUTS).forEach(([combo, definition]) => {
          if (shortcuts[combo]) return;
          if (keysFor(shortcuts, definition.action) < keysFor(DEFAULT_SHORTCUTS, definition.action))
            shortcuts[combo] = definition;
        });
        // The desktop app's account and tab keys changed places (accounts
        // are now Ctrl/Cmd+1-9). Where the stored keys are still the ones
        // the app gave, they follow; a key the user chose is left alone.
        if (isTauriDesktop) {
          for (let n = 1; n <= 9; n += 1) {
            const tab = shortcuts[`ctrl+${n}`];
            const account = shortcuts[`ctrl+alt+${n}`];
            if (account?.action !== `account-${n}` || (tab && tab.action !== `tab-${n}`)) continue;
            shortcuts[`ctrl+${n}`] = DEFAULT_SHORTCUTS[`ctrl+${n}`];
            // (the tab takes the other key unless the user gave it one)
            if (tab || !keysFor(shortcuts, `tab-${n}`))
              shortcuts[`ctrl+alt+${n}`] = TAB_SHORTCUTS[`ctrl+alt+${n}`];
            else delete shortcuts[`ctrl+alt+${n}`];
          }
        }
        this.shortcuts = shortcuts;
      }
    } catch (error) {
      console.error('Failed to load custom shortcuts:', error);
    }
  }

  /**
   * Shortcuts saved before the message keys became Thunderbird's: the keys the
   * app gave move to the new ones. A key the user chose stays, and so does an
   * old key whose new one the user has given to something else.
   */
  adoptThunderbirdKeys(shortcuts) {
    const move = (from, action, to) => {
      if (shortcuts[from]?.action !== action || shortcuts[to]) return;
      delete shortcuts[from];
      shortcuts[to] = DEFAULT_SHORTCUTS[to];
    };
    move('shift+r', 'reply-list', 'ctrl+shift+l');
    move('a', 'reply-all', REPLY_ALL_KEY);
    move('f', 'forward', 'ctrl+l');
    shortcuts['ctrl+r'] ??= DEFAULT_SHORTCUTS['ctrl+r'];
    if (!shortcuts.a) {
      const keptE = shortcuts.e?.action === 'archive';
      if (keptE) delete shortcuts.e;
      shortcuts.a = DEFAULT_SHORTCUTS.a;
      if (keptE) shortcuts.e = DEFAULT_SHORTCUTS.e;
    }
  }

  /**
   * Save custom shortcuts to localStorage
   */
  saveCustomShortcuts() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ ...this.shortcuts, _version: STORAGE_VERSION }),
      );
    } catch (error) {
      console.error('Failed to save custom shortcuts:', error);
    }
  }

  /**
   * Register a handler for a specific action
   */
  on(action, handler) {
    this.handlers.set(action, handler);
  }

  /**
   * Unregister a handler
   */
  off(action) {
    this.handlers.delete(action);
  }

  /**
   * Set the current context (list, compose, reader, etc.)
   */
  setContext(context) {
    this.context = context;
  }

  /**
   * Enable or disable shortcuts globally
   */
  setEnabled(enabled) {
    this.enabled = enabled;
  }

  /**
   * Whether shortcuts marked everyPage (the account keys) run while the rest
   * are off: on Settings, Calendar and Contacts, but not at sign-in or while
   * a message is being written.
   */
  setEveryPageEnabled(enabled) {
    this.everyPageEnabled = enabled;
  }

  /**
   * Configure global filter so hotkeys-js ignores normal inputs but still
   * allows capture fields and modifier-based shortcuts.
   */
  configureFilter() {
    hotkeys.filter = (event) => {
      const target = event.target;
      if (!target) return true;

      // Allow capture fields to see every key
      if (target.closest?.('[data-shortcut-capture="true"]')) {
        return true;
      }

      if (this.isTextField(target)) {
        // Permit modifier combos (e.g., ctrl/cmd+enter) but ignore plain typing
        return Boolean(event.ctrlKey || event.metaKey || event.altKey);
      }

      return true;
    };
  }

  /**
   * Normalize a shortcut string (used for storage, comparison, and capture)
   */
  normalizeShortcut(shortcut) {
    if (!shortcut) return '';
    const trimmed = shortcut.toLowerCase().trim();
    const parts = trimmed
      .split(' ')
      .filter(Boolean)
      .map((part) => part.replace(/\s*\+\s*/g, '+').replace(/\b(meta|cmd|command)\b/g, 'ctrl'));
    return parts.join(' ');
  }

  /** Whether the element takes typed keys itself: a text field or a drop-down list. */
  isTextField(target) {
    const tagName = (target?.tagName || '').toLowerCase();
    return (
      tagName === 'input' ||
      tagName === 'textarea' ||
      tagName === 'select' ||
      Boolean(target?.isContentEditable) ||
      target?.getAttribute?.('contenteditable') === 'true'
    );
  }

  /**
   * Check if an element should ignore keyboard shortcuts
   */
  shouldIgnoreEvent(event) {
    const target = event.target;
    if (!target) return false;
    if (target.closest?.('[data-shortcut-capture="true"]')) return false;

    if (this.isTextField(target)) {
      // Let ctrl/cmd/alt based shortcuts through for compose/send, block plain typing
      return !(event.ctrlKey || event.metaKey || event.altKey);
    }

    return false;
  }

  /**
   * Bind all non-sequence shortcuts through hotkeys-js
   */
  bindShortcuts() {
    this.unbindShortcuts();
    this.changeListeners?.forEach((listener) => listener());

    Object.entries(this.shortcuts).forEach(([combo, shortcut]) => {
      if (shortcut.sequence) return; // handled by sequence listener
      if (!this.offeredHere(shortcut)) return;
      const normalizedCombo = this.normalizeShortcut(combo);
      const handler = (event) => {
        if (this.captureInProgress) return;
        if (!(shortcut.everyPage ? this.everyPageEnabled : this.enabled)) return;
        if (this.shouldIgnoreEvent(event)) return;
        if (shortcut.context && shortcut.context !== this.context) return;
        // Left to the text field, which has its own meaning for the key.
        if (shortcut.notInFields && this.isTextField(event.target)) return;
        // One key press, one action: two names hotkeys-js gives the same key
        // (Delete is "delete" and "del") each ran it, so a press of Delete
        // moved two messages to the Trash.
        if (handledPresses.has(event)) return;
        handledPresses.add(event);

        const actionHandler = this.handlers.get(shortcut.action);
        if (actionHandler) {
          event.preventDefault();
          event.stopPropagation();
          // A key held down repeats: moving through messages that way is
          // meant, removing one message after another is not.
          if (event.repeat && ONE_PRESS_ACTIONS.has(shortcut.action)) return;
          try {
            actionHandler(event);
          } catch (error) {
            console.error('Keyboard shortcut handler error:', error);
          }
        }
      };

      const combosToBind = new Set([normalizedCombo]);
      if (this.isMac && normalizedCombo.includes('ctrl')) {
        combosToBind.add(normalizedCombo.replace(/ctrl/g, 'command'));
      }

      // Delete and Backspace both delete, whichever key the keyboard has
      // ("del" is the same key as "delete" to hotkeys-js)
      const parts = normalizedCombo.split('+');
      const last = parts[parts.length - 1];
      if (['delete', 'del', 'backspace'].includes(last)) {
        ['delete', 'backspace'].forEach((alias) => {
          const nextParts = [...parts];
          nextParts[nextParts.length - 1] = alias;
          combosToBind.add(nextParts.join('+'));
        });
      }

      combosToBind.forEach((comboKey) => {
        hotkeys(comboKey, { keyup: false }, handler);
        this.boundHandlers.set(comboKey, handler);
      });
    });
  }

  /**
   * Hotkeys-js doesn't have native sequence buffering, so we keep a lightweight
   * listener for space-delimited sequences (e.g., "g i").
   */
  bindSequenceListener() {
    if (this.sequenceListener) {
      hotkeys.unbind('*', this.sequenceListener);
    }

    this.sequenceListener = (event) => {
      // hotkeys-js goes by the key's place on a US keyboard. Where a symbol is
      // on another key ("?" on a German one) the character decides. (A French
      // keyboard types & é " ( without Shift on its digit keys: those are digits.)
      if (event.shiftKey && SHIFTED_SYMBOL_TO_BASE[event.key] && !this.captureInProgress) {
        this.boundHandlers.get(this.comboFromEvent(event))?.(event);
        if (handledPresses.has(event)) return;
      }
      if (!this.enabled || this.captureInProgress) return;
      if (this.shouldIgnoreEvent(event)) return;

      const matched = this.handleSequence(event);
      if (matched) {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    hotkeys('*', { keyup: false }, this.sequenceListener);
  }

  /**
   * Remove all non-sequence bindings
   */
  unbindShortcuts() {
    this.boundHandlers.forEach((handler, combo) => {
      hotkeys.unbind(combo, handler);
    });
    this.boundHandlers.clear();
  }

  /**
   * Handle sequence shortcuts (e.g., 'g i' for goto inbox)
   */
  handleSequence(event) {
    // Clear timeout if exists
    if (this.sequenceTimeout) {
      clearTimeout(this.sequenceTimeout);
    }

    // Sequences are two keys long: keys pressed before those do not count
    this.sequenceBuffer = [...this.sequenceBuffer, event.key.toLowerCase()].slice(-2);

    // Set timeout to clear buffer (1 second)
    this.sequenceTimeout = setTimeout(() => {
      this.sequenceBuffer = [];
    }, 1000);

    // Check if buffer matches any sequence
    const sequence = this.normalizeShortcut(this.sequenceBuffer.join(' '));

    for (const [key, shortcut] of Object.entries(this.shortcuts)) {
      if (shortcut.sequence && key === sequence) {
        this.sequenceBuffer = [];
        const handler = this.handlers.get(shortcut.action);
        if (handler) {
          handler(event);
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Bare function-key combos (f1-f19) require a dedicated key or holding Fn
   * on most Mac keyboards, so they're hidden from the Mac shortcuts list —
   * the binding itself still works (Fn+key, or with standard F-keys
   * enabled in System Settings), this only affects what's displayed.
   */
  isFunctionKeyCombo(key) {
    const parts = String(key).split('+');
    return /^f\d{1,2}$/.test(parts[parts.length - 1]);
  }

  /** False for a desktop-only shortcut outside the desktop app. */
  offeredHere(shortcut) {
    return !shortcut?.desktopOnly || Boolean(isTauriDesktop);
  }

  /**
   * Get all shortcuts as a list (for help dialog)
   */
  getShortcutsList() {
    const list = [];

    for (const [key, shortcut] of Object.entries(this.shortcuts)) {
      if (this.isMac && this.isFunctionKeyCombo(key)) continue;
      if (!this.offeredHere(shortcut)) continue;
      list.push({
        key: this.formatKey(key),
        originalKey: key,
        action: shortcut.action,
        label: shortcutLabel(shortcut),
        context: shortcut.context || 'all',
        sequence: shortcut.sequence || false,
      });
    }

    // Keep list stable for display
    return list.sort((a, b) => a.label.localeCompare(b.label));
  }

  /**
   * Format key combination for display
   */
  formatKey(key) {
    if (!key) return '';
    let formatted = String(key).toLowerCase();

    if (formatted === 'shift+/') return '?';

    if (this.isMac) {
      formatted = formatted
        .replace(/ctrl\+/g, 'cmd + ')
        .replace(/shift\+/g, 'shift + ')
        .replace(/alt\+/g, 'option + ');
    } else {
      formatted = formatted
        .replace(/ctrl\+/g, 'ctrl + ')
        .replace(/shift\+/g, 'shift + ')
        .replace(/alt\+/g, 'alt + ');
    }

    // Format special keys
    formatted = formatted
      .replace(/\bdelete\b/g, 'delete')
      .replace(/\bescape\b/g, 'esc')
      .replace(/\benter\b/g, 'enter')
      .replace(/\bf5\b/g, 'f5')
      .replace(/\barrowleft\b/g, '←')
      .replace(/\barrowright\b/g, '→')
      .replace(/\barrowup\b/g, '↑')
      .replace(/\barrowdown\b/g, '↓');

    return formatted;
  }

  /**
   * Run `listener` whenever shortcuts are rebound, reset or added. Returns a
   * function that stops it.
   */
  onChange(listener) {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /**
   * The key that runs `action` here, for a tooltip, or '' when it has none.
   * The first one bound wins, so an action with several keys shows its main
   * one. Sequences, keys this platform does not offer and, on a Mac,
   * function keys (see isFunctionKeyCombo) are passed over.
   */
  keyFor(action) {
    for (const [combo, shortcut] of Object.entries(this.shortcuts)) {
      if (shortcut.action !== action || shortcut.sequence) continue;
      if (!this.offeredHere(shortcut)) continue;
      if (this.isMac && this.isFunctionKeyCombo(combo)) continue;
      return this.formatKeyCompact(combo);
    }
    return '';
  }

  /**
   * A key combination as menus write it: "Ctrl+Shift+U" and "R" elsewhere,
   * "⌘⇧U" on a Mac. Shorter than formatKey, which the shortcuts list uses.
   */
  formatKeyCompact(combo) {
    if (!combo) return '';
    const normalized = String(combo).toLowerCase();
    if (normalized === 'shift+/') return '?';
    const parts = normalized.split('+');
    // "ctrl++" style combos never occur, but a trailing "+" means the plus key.
    const key = parts.pop() || '+';
    const mac = this.isMac;
    const modifierNames = mac
      ? { ctrl: '⌘', command: '⌘', cmd: '⌘', meta: '⌘', shift: '⇧', alt: '⌥', option: '⌥' }
      : { ctrl: 'Ctrl', command: 'Ctrl', cmd: 'Ctrl', meta: 'Win', shift: 'Shift', alt: 'Alt' };
    const keyNames = {
      arrowleft: '←',
      arrowright: '→',
      arrowup: '↑',
      arrowdown: '↓',
      enter: mac ? '↩' : 'Enter',
      escape: 'Esc',
      esc: 'Esc',
      delete: mac ? '⌫' : 'Delete',
      del: mac ? '⌫' : 'Delete',
      backspace: mac ? '⌫' : 'Backspace',
      space: 'Space',
      tab: 'Tab',
    };
    const keyName = keyNames[key] || key.toUpperCase();
    const modifiers = parts.map((part) => modifierNames[part] || part);
    if (!mac) return [...modifiers, keyName].join('+');
    // Mac menus write modifiers in the order ⌥⇧⌘ whatever order they were typed.
    const macOrder = ['⌥', '⇧', '⌘'];
    modifiers.sort((a, b) => macOrder.indexOf(a) - macOrder.indexOf(b));
    return [...modifiers, keyName].join('');
  }

  /**
   * Update a keyboard shortcut
   */
  updateShortcut(oldKey, newKey) {
    const normalizedOld = this.normalizeShortcut(oldKey);
    const normalizedNew = this.normalizeShortcut(newKey);

    // Check if the new key already exists
    if (normalizedNew !== normalizedOld && this.shortcuts[normalizedNew]) {
      throw new Error(
        i18n.t('ui.utils.keyboardShortcuts.alreadyInUse', {
          shortcut: normalizedNew,
          action: shortcutLabel(this.shortcuts[normalizedNew]),
        }),
      );
    }

    // Get the old shortcut definition
    const shortcutDef = this.shortcuts[normalizedOld];
    if (!shortcutDef) {
      throw new Error(`Shortcut "${normalizedOld}" not found`);
    }

    // In the old key's place, so that an action's main key stays its first
    this.shortcuts = Object.fromEntries(
      Object.entries(this.shortcuts).map(([combo, definition]) => [
        combo === normalizedOld ? normalizedNew : combo,
        definition,
      ]),
    );

    // Save to localStorage
    this.saveCustomShortcuts();
    this.bindShortcuts();
  }

  /**
   * Reset shortcuts to defaults
   */
  resetToDefaults() {
    // (with the desktop app's tab keys, which main.ts adds once at start)
    this.shortcuts = { ...DEFAULT_SHORTCUTS, ...(isTauriDesktop ? TAB_SHORTCUTS : {}) };
    this.saveCustomShortcuts();
    this.bindShortcuts();
    this.sequenceBuffer = [];
  }

  /**
   * Register additional shortcuts at runtime (e.g., platform-specific shortcuts).
   * Accepts an object in the same format as DEFAULT_SHORTCUTS.
   */
  addShortcuts(shortcuts) {
    // Never over a key that is in use, or for an action that has one: what
    // was stored (see loadCustomShortcuts) already holds these, as the user
    // left them.
    const bound = new Set(Object.values(this.shortcuts).map((definition) => definition.action));
    Object.entries(shortcuts).forEach(([combo, definition]) => {
      if (!this.shortcuts[combo] && !bound.has(definition.action))
        this.shortcuts[combo] = definition;
    });
    this.bindShortcuts();
  }

  /**
   * Map a raw KeyboardEvent.key to the token used in DEFAULT_SHORTCUTS
   * (e.g. "ArrowRight" -> "arrowright", " " -> "space", "?" -> "/").
   * Shifted symbols resolve to their base key here; the caller is
   * responsible for adding "shift" to the modifier list (event.shiftKey
   * is already true whenever a shifted symbol was produced).
   */
  eventKeyToComboToken(rawKey) {
    if (!rawKey) return '';
    if (SHIFTED_SYMBOL_TO_BASE[rawKey]) return SHIFTED_SYMBOL_TO_BASE[rawKey];
    const key = rawKey.toLowerCase();
    const named = {
      ' ': 'space',
      spacebar: 'space',
      escape: 'esc',
      del: 'delete',
    };
    return named[key] || key;
  }

  /**
   * A key press as a shortcut is stored: "ctrl+enter", "shift+/". Command
   * counts as Ctrl, as in normalizeShortcut. Empty for a bare modifier.
   */
  comboFromEvent(event) {
    const rawKey = event?.key || '';
    if (['control', 'shift', 'alt', 'meta', 'os'].includes(rawKey.toLowerCase())) return '';
    const mainKey = this.eventKeyToComboToken(rawKey);
    if (!mainKey) return '';

    const modifiers = [];
    if (event.ctrlKey || event.metaKey) modifiers.push('ctrl');
    if (event.altKey) modifiers.push('alt');
    if (event.shiftKey) modifiers.push('shift');
    return this.normalizeShortcut([...modifiers, mainKey].join('+'));
  }

  /**
   * The key presses bound now, as a document without this module spells one:
   * the modifiers, then KeyboardEvent.key in lower case ("ctrl+p", "shift+?",
   * "f5", "escape"). The email frame's runtime (public/email-iframe.js)
   * prevents the browser's own action for these while it relays them here, as
   * the handlers do for a press in this document.
   */
  getEventCombos({ notInFieldsOnly = false } = {}) {
    const eventKeys = { esc: 'escape', space: ' ', del: 'delete', return: 'enter' };
    const combos = new Set();
    for (const [combo, shortcut] of Object.entries(this.shortcuts)) {
      // (a shortcut nothing listens for prevents nothing here either)
      if (shortcut.sequence || !this.handlers.has(shortcut.action)) continue;
      if (notInFieldsOnly && !shortcut.notInFields) continue;
      if (!this.offeredHere(shortcut)) continue;
      const parts = this.normalizeShortcut(combo).split('+');
      const key = parts.pop();
      const shift = parts.includes('shift');
      const shifted = shift
        ? Object.keys(SHIFTED_SYMBOL_TO_BASE).find(
            (symbol) => SHIFTED_SYMBOL_TO_BASE[symbol] === key,
          )
        : undefined;
      const mods = `${parts.includes('ctrl') ? 'ctrl+' : ''}${parts.includes('alt') ? 'alt+' : ''}${
        shift ? 'shift+' : ''
      }`;
      // (Delete and Backspace are bound together, see bindShortcuts)
      const keys = ['delete', 'del', 'backspace'].includes(key)
        ? ['delete', 'backspace']
        : [shifted ?? eventKeys[key] ?? key];
      for (const name of keys) combos.add(mods + name);
    }

    return [...combos];
  }

  /**
   * Whether a key press is the shortcut for an action, as the user has it
   * bound now. For a view that handles its own key (the composer's send).
   */
  matches(event, action) {
    // (text still being composed by an input method is not a key press)
    if (!event || event.isComposing || this.captureInProgress) return false;
    const combo = this.comboFromEvent(event);
    return Boolean(combo) && this.shortcuts[combo]?.action === action;
  }

  /**
   * Capture the next shortcut entered by the user via hotkeys-js.
   * Waits for a non-modifier key so a bare Ctrl/Shift/Alt/Meta press
   * (held before the real key lands) doesn't get captured on its own.
   * Builds the combo directly from the raw event's modifier flags and
   * `event.key` rather than the wildcard handler's own `key` (which is
   * always the literal bound string "*", not the key(s) actually pressed)
   * or hotkeys-js's internal modifier names (which resolve to ambiguous
   * glyphs like "⌃"/"⇧" that wouldn't match the "ctrl+"/"shift+" tokens
   * already used throughout DEFAULT_SHORTCUTS).
   */
  startCapture(onCapture) {
    if (typeof onCapture !== 'function') return;
    this.stopCapture();
    this.captureInProgress = true;

    this.captureHandler = (event) => {
      event.preventDefault();
      event.stopPropagation();

      // (empty while only a modifier is held: wait for the real key)
      const captured = this.comboFromEvent(event);
      if (!captured) return;

      onCapture(captured);
    };

    // Key presses only: the release of the Enter that pressed the Edit button
    // would otherwise be taken as the new shortcut.
    hotkeys('*', { keyup: false }, this.captureHandler);
  }

  stopCapture() {
    if (this.captureHandler) {
      hotkeys.unbind('*', this.captureHandler);
      this.captureHandler = null;
    }
    this.captureInProgress = false;
  }

  /**
   * Destroy the manager and remove event listeners
   */
  destroy() {
    this.unbindShortcuts();
    if (this.sequenceListener) {
      hotkeys.unbind('*', this.sequenceListener);
    }
    this.stopCapture();
    if (this.sequenceTimeout) {
      clearTimeout(this.sequenceTimeout);
    }
  }
}

// Tab shortcuts — registered dynamically on Tauri desktop only (not web or mobile)
export const TAB_SHORTCUTS = {
  'ctrl+t': { action: 'new-tab', label: 'New tab' },
  'ctrl+w': { action: 'close-tab', label: 'Close tab' },
  // (Ctrl/Cmd+1-9 are the accounts; these leave text fields alone, as
  // Ctrl+Alt is AltGr on some keyboards and sets a heading in the editor)
  ...Object.fromEntries(
    Array.from({ length: 9 }, (_, i) => [
      `${TAB_KEYS}+${i + 1}`,
      { action: `tab-${i + 1}`, label: `Switch to tab ${i + 1}`, notInFields: true },
    ]),
  ),
  'ctrl+tab': { action: 'next-tab', label: 'Next tab' },
  'ctrl+shift+tab': { action: 'prev-tab', label: 'Previous tab' },
};

// Create singleton instance
export const keyboardShortcuts = new KeyboardShortcutManager();

// Helper to show keyboard shortcuts help
export function showKeyboardShortcutsHelp() {
  // One row per action: Ctrl+N and Ctrl+M both start a message, and two rows
  // both called "New message" read as a mistake. The row lists every key.
  const shortcuts = [];
  const byAction = new Map();
  for (const shortcut of keyboardShortcuts.getShortcutsList()) {
    const id = `${shortcut.action}\u0000${shortcut.label}`;
    const row = byAction.get(id);
    if (row) {
      row.keys.push(shortcut.key);
      continue;
    }
    const first = { ...shortcut, keys: [shortcut.key] };
    byAction.set(id, first);
    shortcuts.push(first);
  }

  // Group by category, under its name in the interface language
  const names = {
    common: category('common'),
    receiving: category('receiving'),
    managing: category('managing'),
    search: category('search'),
    accounts: category('accounts'),
    tabs: category('tabs'),
    other: category('other'),
  };
  const grouped = Object.fromEntries(Object.values(names).map((name) => [name, []]));

  shortcuts.forEach((shortcut) => {
    if (
      [
        'new-message',
        'reply',
        'reply-all',
        'reply-list',
        'forward',
        'save-draft',
        'send-message',
        'print',
      ].includes(shortcut.action)
    ) {
      grouped[names.common].push(shortcut);
      return;
    }

    if (
      [
        'refresh',
        'refresh-all',
        'zoom-in',
        'zoom-out',
        'zoom-reset',
        'expand-thread',
        'collapse-thread',
        'toggle-pane',
        'switch-pane',
      ].includes(shortcut.action)
    ) {
      grouped[names.receiving].push(shortcut);
      return;
    }

    if (
      shortcut.action.includes('mark') ||
      ['toggle-read', 'archive', 'delete', 'delete-permanent', 'star'].includes(shortcut.action) ||
      shortcut.action.startsWith('tag-') ||
      shortcut.action === 'clear-tags'
    ) {
      grouped[names.managing].push(shortcut);
      return;
    }

    if (
      shortcut.action.includes('search') ||
      shortcut.action.includes('filter') ||
      shortcut.action.includes('find')
    ) {
      grouped[names.search].push(shortcut);
      return;
    }

    if (shortcut.action.startsWith('account-') || shortcut.action.endsWith('-account')) {
      grouped[names.accounts].push(shortcut);
      return;
    }

    if (shortcut.action.includes('tab') || shortcut.action === 'close-tab') {
      grouped[names.tabs].push(shortcut);
      return;
    }

    grouped[names.other].push(shortcut);
  });

  // Remove empty groups (e.g., "Tabs" on web/mobile where tab shortcuts aren't registered)
  Object.keys(grouped).forEach((key) => {
    if (grouped[key].length === 0) delete grouped[key];
  });

  return grouped;
}
