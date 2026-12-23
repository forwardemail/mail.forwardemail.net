import { describe, expect, it } from 'vitest';
import { fullWebview, onPhone, platform, useApp } from '../support/session.js';

// Writing mail on a phone: the keyboard takes half the screen, and what is
// being written and the Send button have to stay in the other half.

const COMPOSE = '[data-testid="compose-modal"]';
const EDITOR = `${COMPOSE} [contenteditable="true"]`;

describe.runIf(fullWebview)(`${platform} writing mail`, () => {
  const app = useApp('writing');

  const compose = async () => {
    await app.inbox();
    // (the tab on a phone, the button in the header on a tablet)
    await app.click(
      '[data-testid="mobile-tab-compose"], [data-testid="header-compose-button"], [data-testid="compose-button"]',
    );
    await app.sees(EDITOR);
  };
  const close = async () => {
    await app.click(`${COMPOSE} button[aria-label="Close"], ${COMPOSE} button[aria-label="Back"]`);
    await app.waitFor(
      (css) => {
        const open = document.querySelector(css);
        // Asked whether to keep the draft: no
        [...document.querySelectorAll<HTMLElement>('[role="dialog"] button')]
          .find((b) => /^(discard|don.t save)/i.test(b.innerText.trim()))
          ?.click();
        return !open;
      },
      'the message closed',
      20_000,
      COMPOSE,
    );
  };
  /** The part of the page the keyboard leaves free. */
  const visible = () =>
    app.browser.execute(() => ({
      top: visualViewport?.offsetTop ?? 0,
      bottom: (visualViewport?.offsetTop ?? 0) + (visualViewport?.height ?? innerHeight),
    }));

  it('takes what is typed, with the text and Send above the keyboard', async () => {
    await compose();
    await app.phone.type(`${COMPOSE} input[placeholder="Subject"]`, 'Typed on a phone');
    await app.phone.type(EDITOR, 'Hello from the keyboard');
    await app.waitFor(
      (css) => Boolean(document.querySelector(css)?.textContent?.includes('from the keyboard')),
      'the text in the message',
      20_000,
      EDITOR,
    );
    expect(
      await app.browser.execute(
        (css) => document.querySelector<HTMLInputElement>(css)?.value,
        `${COMPOSE} input[placeholder="Subject"]`,
      ),
    ).toBe('Typed on a phone');

    // (the page is laid out again as the keyboard comes up)
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const free = await visible();
    const caret = await app.browser.execute(() => {
      const range = getSelection()?.rangeCount ? getSelection()!.getRangeAt(0) : null;
      const box = range?.getClientRects()[0] || document.activeElement?.getBoundingClientRect();
      return box ? { top: box.top, bottom: box.bottom } : null;
    });
    expect(caret, 'a place being typed at').not.toBeNull();
    expect(caret!.top).toBeGreaterThanOrEqual(free.top - 1);
    expect(caret!.top).toBeLessThan(free.bottom);
    const send = await app.browser.execute((css) => {
      const button = [...document.querySelectorAll<HTMLElement>(`${css} button`)].find(
        (b) =>
          b.getBoundingClientRect().height > 0 &&
          (b.getAttribute('aria-label') || b.innerText).trim() === 'Send',
      );
      return button ? button.getBoundingClientRect().toJSON() : null;
    }, COMPOSE);
    expect(send, 'a Send button').not.toBeNull();
    expect(send.top).toBeGreaterThanOrEqual(free.top - 1);
    expect(send.bottom).toBeLessThanOrEqual(free.bottom + 1);
    await close();
  });

  it('puts in a template, and Next goes to its blanks', async () => {
    await app.go('/mailbox/settings#templates');
    await app.click('[data-testid="template-add-examples"]');
    await app.waitFor(
      () => document.querySelectorAll('[data-testid="template-list"] button').length >= 3,
      'the example templates',
    );
    await compose();
    const onToolbar = await app.browser.execute(
      () =>
        (document.querySelector('[data-testid="compose-templates"]')?.getBoundingClientRect()
          .height ?? 0) > 0,
    );
    if (onToolbar) await app.click('[data-testid="compose-templates"]');
    else {
      await app.click(`${COMPOSE} button[aria-label="More options"]`);
      await app.click('[data-testid="compose-templates-mobile"]');
    }
    await app.sees('[data-testid="template-option"]');
    // The list is a sheet that fits the screen.
    const { width, height } = await app.size();
    const menu = await app.box('[data-testid="template-menu"]');
    expect(menu.x).toBeGreaterThanOrEqual(0);
    expect(menu.x + menu.width).toBeLessThanOrEqual(width + 1);
    expect(menu.y + menu.height).toBeLessThanOrEqual(height + 1);
    await app.tap('[data-testid="template-option"]', 'Meeting follow-up');
    // (a tablet shows the template first, with a button to put it in)
    if (onToolbar) await app.tap('[data-testid="template-menu"] button', 'Insert');
    await app.gone('[data-testid="template-menu"]');
    await app.sees('[data-testid="template-blanks"]');
    await app.click('[data-testid="template-next-blank"]');
    await app.waitFor(
      (css) => document.activeElement?.closest(css) !== null && Boolean(getSelection()?.toString()),
      'a blank selected in the message',
      15_000,
      EDITOR,
    );
    await close();
  });

  it('says that the demo sends nothing, and keeps what was written', async () => {
    await compose();
    await app.phone.type(`${COMPOSE} input[placeholder="To"]`, 'someone@example.com ');
    await app.phone.type(`${COMPOSE} input[placeholder="Subject"]`, 'Kept');
    await app.phone.type(EDITOR, 'Not lost');
    await app.waitFor(
      (css) => {
        // (an icon with a label on a phone, the word itself on a tablet)
        const send = [...document.querySelectorAll<HTMLElement>(`${css} button`)].find(
          (b) =>
            b.getBoundingClientRect().height > 0 &&
            (b.getAttribute('aria-label') || b.innerText).trim() === 'Send',
        );
        send?.click();
        return Boolean(send);
      },
      'a Send button to press',
      30_000,
      COMPOSE,
    );
    await app.reads('available in the demo');
    expect(
      await app.browser.execute(
        (css) => ({
          subject: document.querySelector<HTMLInputElement>(`${css} input[placeholder="Subject"]`)
            ?.value,
          text: document.querySelector<HTMLElement>(`${css} [contenteditable="true"]`)?.innerText,
        }),
        COMPOSE,
      ),
    ).toEqual({ subject: 'Kept', text: expect.stringContaining('Not lost') });
  });

  it.runIf(onPhone && platform === 'android')('back closes the keyboard first', async () => {
    await compose();
    await app.phone.type(EDITOR, 'x');
    await app.phone.back();
    await app.sees(EDITOR);
    await close();
  });

  it('leaves no uncaught error behind', async () => {
    await compose();
    await app.phone.type(EDITOR, 'one more');
    await close();
    expect(await app.problems()).toEqual([]);
  });
});
