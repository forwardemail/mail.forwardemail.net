import { describe, expect, it } from 'vitest';
import { storeRow } from '../support/seed.js';
import { DEMO_ACCOUNT, fullWebview, platform, useApp } from '../support/session.js';

// The AI Assistant on a phone, with a model that answers from inside the
// page: no request leaves the device. It has to stay out of the way of the
// tabs and the keyboard, and ask the model for nothing nobody asked for.

const MODEL = 'https://ai.example.test/v1';

describe.runIf(fullWebview)(`${platform} assistant`, () => {
  const app = useApp('assistant');

  /** Answer requests to the model in the page, and keep what was asked. */
  const standIn = () =>
    app.browser.execute((base) => {
      const page = window as unknown as { __asked: string[]; __real?: typeof fetch };
      page.__asked = [];
      page.__real ??= window.fetch;
      const real = page.__real;
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : 'url' in input ? input.url : String(input);
        if (!url.startsWith(base)) return real(input, init);
        if (!url.endsWith('/chat/completions')) {
          return new Response('{"data":[{"id":"phone-model"}]}', {
            headers: { 'content-type': 'application/json' },
          });
        }
        page.__asked.push(String(init?.body ?? ''));
        const words = ['Alice ', 'wants ', 'your ', 'notes ', 'by ', 'tomorrow.'];
        const text = new TextEncoder();
        return new Response(
          new ReadableStream({
            async start(out) {
              for (const content of words) {
                out.enqueue(
                  text.encode(
                    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`,
                  ),
                );
                await new Promise((next) => setTimeout(next, 60));
              }
              out.enqueue(text.encode('data: [DONE]\n\n'));
              out.close();
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      };
    }, MODEL);
  const asked = () =>
    app.browser.execute(() => (window as unknown as { __asked: string[] }).__asked);

  it('is not on any screen until it is turned on', async () => {
    await app.inbox();
    expect(
      await app.browser.execute(
        () => document.querySelectorAll('[data-testid="ai-chat-button"]').length,
      ),
    ).toBe(0);
  });

  it('turned on, its button is above the tabs and big enough for a finger', async () => {
    await app.browser.execute(
      (account, baseUrl) => {
        localStorage.setItem(
          `webmail_ai_config_${account}`,
          JSON.stringify({
            enabled: true,
            provider: 'openai-compatible',
            baseUrl,
            model: 'phone-model',
            features: { compose: true, chat: true, summary: true, autoDraft: false, voice: false },
          }),
        );
        localStorage.setItem(`webmail_ai_key_${account}`, 'not-a-key');
      },
      DEMO_ACCOUNT,
      MODEL,
    );
    await app.reload();
    await standIn();
    const tabs = await app.hasTabs();
    await app.inbox();
    const button = await app.box('[data-testid="ai-chat-button"]');
    const { height } = await app.size();
    const floor = tabs ? (await app.box('.fe-mobile-tabbar')).y : height;
    expect(button.y + button.height).toBeLessThanOrEqual(floor);
    if (tabs) expect(Math.min(button.width, button.height)).toBeGreaterThanOrEqual(44);
    // Looking around asked the model for nothing.
    expect(await asked()).toEqual([]);
  });

  it('stays clear of the Add field of the tasks list', async () => {
    await app.go('/calendar#tasks');
    await app.sees('.fe-tasks-add');
    const field = await app.browser.execute(() =>
      document
        .querySelector('.fe-tasks-add [data-testid="tasks-quick-add"]')!
        .parentElement!.getBoundingClientRect()
        .toJSON(),
    );
    const button = await app.box('[data-testid="ai-chat-button"]');
    expect(button.y + button.height).toBeLessThanOrEqual(field.top);
  });

  it('opens on the screen, takes a question and shows the answer', async () => {
    const tabs = await app.hasTabs();
    await app.inbox();
    await app.tap('[data-testid="ai-chat-button"]');
    await app.sees('[data-testid="ai-chat-panel"]');
    const { width } = await app.size();
    const sheet = await app.box('[data-testid="ai-chat-panel"]');
    // As wide as a phone; a panel at the side of a tablet
    if (tabs) expect([sheet.x, Math.round(sheet.width)]).toEqual([0, width]);
    expect(sheet.x).toBeGreaterThanOrEqual(0);
    expect(sheet.x + sheet.width).toBeLessThanOrEqual(width + 1);

    await app.phone.type('[data-testid="ai-chat-input"]', 'What does Alice want?');
    const send = await app.browser.execute(() => ({
      box: document.querySelector('[data-testid="ai-chat-send"]')!.getBoundingClientRect().toJSON(),
      bottom: (visualViewport?.offsetTop ?? 0) + (visualViewport?.height ?? innerHeight),
    }));
    expect(send.box.bottom, 'Send is above the keyboard').toBeLessThanOrEqual(send.bottom + 1);
    await app.tap('[data-testid="ai-chat-send"]');
    await app.waitFor(
      () =>
        [...document.querySelectorAll('[data-testid="ai-chat-assistant"]')].some((answer) =>
          answer.textContent?.includes('Alice wants your notes by tomorrow.'),
        ),
      'the answer',
      45_000,
    );
    const requests = await asked();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain('What does Alice want?');
    await app.tap('[data-testid="ai-chat-close"]');
    await app.gone('[data-testid="ai-chat-panel"]');
  });

  it('sums up a message only when asked to', async () => {
    await app.inbox();
    await standIn();
    await storeRow(app, 'Meeting tomorrow at 2pm', 'Alice Johnson <alice@example.com>');
    await app.openMessage('Meeting tomorrow at 2pm');
    await app.sees('[data-testid="reader-ai-summarize"]');
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(await asked()).toEqual([]);
    await app.tap('[data-testid="reader-ai-summarize"]');
    await app.sees('[data-testid="ai-summary"]');
    await app.waitFor(
      () => (window as unknown as { __asked: string[] }).__asked.length === 1,
      'one request to the model',
    );
    expect((await asked())[0]).toContain('Q4 roadmap');
  });

  it('leaves no uncaught error behind', async () => {
    expect(await app.problems()).toEqual([]);
  });
});
