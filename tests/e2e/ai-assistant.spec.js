import http from 'node:http';
import { expect, test } from '@playwright/test';
import {
  setupAuthenticatedMailbox,
  navigateToMailbox,
  isMobileProject,
  selectMessageBySubject,
  waitForReaderToOpen,
} from '../fixtures/mailbox-helpers.js';

// The AI Assistant, end to end, against a made-up provider. No real provider
// is contacted and no real key is used: the "cloud" provider is answered by
// page.route, and the "local model" is a small server on 127.0.0.1 that
// streams for real, so a request can be cancelled half way through.

const ACCOUNT = 'test@example.com';
const BASE_URL = 'https://ai.example.test/v1';
const KEY = 'sk-test-not-a-key';
const MODEL = 'test-model';

const compose = (page) => page.getByTestId('compose-modal');
const settings = (page) => page.getByTestId('ai-settings');
const editorOf = (page) => compose(page).locator('[contenteditable="true"]').first();

const sse = (...texts) =>
  `${texts
    .map((content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
    .join('')}data: [DONE]\n\n`;

/**
 * Answer the provider's API. `reply(body)` gives the text for a chat request;
 * each request is recorded with its headers.
 */
async function mockProvider(page, reply = () => ['OK']) {
  const requests = [];
  await page.route(`${BASE_URL}/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const record = {
      path,
      method: request.method(),
      authorization: await request.headerValue('authorization'),
      body: request.postDataJSON?.() ?? null,
    };
    requests.push(record);
    if (record.authorization !== `Bearer ${KEY}`) {
      return route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'Incorrect API key provided' } }),
      });
    }
    if (path.endsWith('/models')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ data: [{ id: 'other-model' }, { id: MODEL }] }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: sse(...reply(record.body)),
    });
  });
  return requests;
}

/** Turn the assistant on for the test account, as Settings would have saved it. */
const enableAssistant = (page, overrides = {}) =>
  page.addInitScript(
    ({ account, config, key }) => {
      try {
        localStorage.setItem(`webmail_ai_config_${account}`, JSON.stringify(config));
        if (key) localStorage.setItem(`webmail_ai_key_${account}`, key);
      } catch {
        // sandboxed frame
      }
    },
    {
      account: ACCOUNT,
      key: overrides.key === undefined ? KEY : overrides.key,
      config: {
        enabled: true,
        provider: 'openai-compatible',
        baseUrl: BASE_URL,
        model: MODEL,
        features: { compose: true, chat: true, autoDraft: true, voice: false },
        ...overrides.config,
      },
    },
  );

async function openSettings(page) {
  await navigateToMailbox(page);
  await page.goto('/mailbox/settings#ai');
  await expect(settings(page)).toBeVisible();
}

async function openNewMessage(page) {
  await navigateToMailbox(page);
  await page.getByRole('button', { name: 'Compose', exact: true }).first().click();
  await expect(compose(page)).toBeVisible();
  await expect(editorOf(page)).toBeVisible();
}

// Several of these walk through Settings and compose in one go.
test.describe.configure({ timeout: 60_000 });

test.beforeEach(async ({ page }, testInfo) => {
  test.skip(isMobileProject(testInfo), 'Desktop only');
  await page.routeWebSocket(/\/v1\/ws/, () => {});
  // Before the provider's routes: the mailbox mock claims every /v1/ path,
  // and the route added last is asked first.
  await setupAuthenticatedMailbox(page);
});

test.describe('off by default', () => {
  test('nothing of the assistant shows until the account turns it on', async ({ page }) => {
    const requests = await mockProvider(page);
    await openNewMessage(page);
    await expect(compose(page).getByLabel('Insert image')).toBeVisible();
    await expect(page.getByTestId('compose-ai')).toHaveCount(0);
    await expect(page.getByTestId('ai-chat-button')).toHaveCount(0);
    // The shortcut does nothing either.
    await editorOf(page).click();
    await page.keyboard.press('Control+j');
    await expect(page.getByTestId('compose-ai-panel')).toHaveCount(0);
    expect(requests).toHaveLength(0);
  });

  test('the settings start switched off, on a local model, with the privacy notice', async ({
    page,
  }) => {
    await openSettings(page);
    await expect(page.getByTestId('ai-enabled')).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByTestId('ai-provider')).toContainText('Ollama (local)');
    await expect(page.getByTestId('ai-base-url')).toHaveValue('http://localhost:11434/v1');
    await expect(page.getByTestId('ai-privacy-notice')).toContainText(
      'is sent to the provider you choose',
    );
    await expect(page.getByTestId('ai-privacy-notice')).toContainText('recommended');
    // A local model is not a service on the internet.
    await expect(page.getByTestId('ai-remote-warning')).toHaveCount(0);
  });
});

test.describe('setting up a provider', () => {
  test('choose a provider, fetch its models, test the connection, then write with it', async ({
    page,
  }) => {
    const requests = await mockProvider(page, (body) =>
      body.messages.at(-1).content === 'Reply with the single word: OK'
        ? ['OK']
        : ['Hello Sam,', '\n\nCould we move ', 'the meeting to Thursday?'],
    );
    await openSettings(page);

    await page.getByTestId('ai-provider').click();
    await page.getByRole('option', { name: 'Custom (OpenAI-compatible)' }).click();
    await expect(page.getByTestId('ai-remote-warning')).toBeVisible();
    await page.getByTestId('ai-base-url').fill(BASE_URL);

    // Without the key the provider refuses, and the message says what to fix.
    // (With no model chosen yet, the test asks for the list of models.)
    await page.getByTestId('ai-test').click();
    await expect(page.getByTestId('ai-status')).toContainText('did not accept the API key');
    await expect(page.getByTestId('ai-status')).toHaveAttribute('data-ok', 'false');

    await page.getByTestId('ai-key').fill(KEY);
    await page.getByTestId('ai-fetch-models').click();
    await expect(page.getByTestId('ai-status')).toContainText('2 models found');
    // The key is saved and is no longer in the page.
    await expect(page.getByTestId('ai-key')).toHaveValue('');
    await expect(page.getByTestId('ai-key-state')).toContainText('A key is saved');
    // The listed models replace the text field: one control, not two.
    await expect(page.getByTestId('ai-model')).toHaveCount(0);
    await page.getByTestId('ai-model-list').click();
    await page.getByRole('option', { name: MODEL, exact: true }).click();
    await expect(page.getByTestId('ai-model-list')).toHaveText(MODEL);

    // A model the provider does not list can still be typed.
    await page.getByTestId('ai-model-list').click();
    await page.getByTestId('ai-model-type').click();
    await expect(page.getByTestId('ai-model')).toBeFocused();
    await expect(page.getByTestId('ai-model')).toHaveValue(MODEL);
    await expect(page.getByTestId('ai-model-list')).toHaveCount(0);

    await page.getByTestId('ai-test').click();
    await expect(page.getByTestId('ai-status')).toContainText(`Connected. ${MODEL} answered.`);
    await expect(page.getByTestId('ai-status')).toHaveAttribute('data-ok', 'true');

    await page.getByTestId('ai-enabled').click();
    await expect(page.getByTestId('ai-enabled')).toHaveAttribute('aria-checked', 'true');

    // The key went in a header, never in an address or a request body.
    expect(requests.every((r) => !r.path.includes(KEY))).toBe(true);
    expect(requests.some((r) => r.path.endsWith('/models') && r.method === 'GET')).toBe(true);
    expect(JSON.stringify(requests.map((r) => r.body))).not.toContain(KEY);
    // It is stored for this account only, apart from the other settings.
    const stored = await page.evaluate(() => ({
      config: localStorage.getItem('webmail_ai_config_test@example.com'),
      key: localStorage.getItem('webmail_ai_key_test@example.com'),
    }));
    expect(stored.config).not.toContain(KEY);
    expect(JSON.parse(stored.config)).toMatchObject({
      enabled: true,
      baseUrl: BASE_URL,
      model: MODEL,
    });
    expect(stored.key).toBe(KEY);

    // Compose now has the assistant.
    await page.goto('/mailbox#INBOX');
    await page.getByRole('button', { name: 'Compose', exact: true }).first().click();
    await expect(compose(page)).toBeVisible();
    await compose(page).getByPlaceholder('Subject').fill('Meeting');
    await page.getByTestId('compose-ai').click();
    await page.getByTestId('compose-ai-prompt').fill('ask Sam to move the meeting to Thursday');
    await page.getByTestId('compose-ai-draft').click();

    // The draft is shown first; the message is untouched until it is accepted.
    await expect(page.getByTestId('compose-ai-preview')).toHaveText(
      'Hello Sam,\n\nCould we move the meeting to Thursday?',
    );
    await expect(editorOf(page)).not.toContainText('Hello Sam');
    await page.getByTestId('compose-ai-accept').click();
    await expect(page.getByTestId('compose-ai-panel')).toHaveCount(0);
    await expect(editorOf(page)).toContainText('Hello Sam,');
    await expect(editorOf(page)).toContainText('Could we move the meeting to Thursday?');

    const sent = requests.at(-1).body;
    expect(sent.model).toBe(MODEL);
    expect(sent.stream).toBe(true);
    expect(sent.messages.at(-1).content).toContain('ask Sam to move the meeting to Thursday');
    expect(sent.messages.at(-1).content).toContain('Subject: Meeting');
    // Compose help gives the model no tools.
    expect(sent.tools).toBeUndefined();
  });

  test('a base URL the app will not use is refused before anything is sent', async ({ page }) => {
    const errors = [];
    page.on('console', (message) => {
      if (/Content Security Policy/i.test(message.text())) errors.push(message.text());
    });
    await openSettings(page);
    await page.getByTestId('ai-provider').click();
    await page.getByRole('option', { name: 'Custom (OpenAI-compatible)' }).click();
    await page.getByTestId('ai-base-url').fill('http://ai.example.test/v1');
    await page.getByTestId('ai-model').fill(MODEL);
    await page.getByTestId('ai-test').click();
    await expect(page.getByTestId('ai-status')).toContainText('Use an https:// address');
    // (so the page's Content-Security-Policy never has to block it)
    expect(errors).toEqual([]);
  });
});

test.describe('copying settings from another account', () => {
  const OTHER = 'second@example.com';

  test('copies the settings, and the key only when that is ticked', async ({ page }) => {
    await page.addInitScript(
      ({ account, other, key, baseUrl }) => {
        try {
          localStorage.setItem(
            'webmail_accounts',
            JSON.stringify([
              { email: account, aliasAuth: `${account}:mock-password` },
              { email: other, aliasAuth: `${other}:mock-password` },
            ]),
          );
          // Seeded once: the test reloads, and must find what Settings saved.
          if (localStorage.getItem(`webmail_ai_config_${other}`)) return;
          localStorage.setItem(
            `webmail_ai_config_${other}`,
            JSON.stringify({
              enabled: true,
              provider: 'openai-compatible',
              baseUrl,
              model: 'copied-model',
              systemPrompt: 'Short answers.',
            }),
          );
          localStorage.setItem(`webmail_ai_key_${other}`, key);
        } catch {
          // sandboxed frame
        }
      },
      { account: ACCOUNT, other: OTHER, key: KEY, baseUrl: BASE_URL },
    );
    await openSettings(page);
    const stored = () =>
      page.evaluate(() => ({
        config: JSON.parse(localStorage.getItem('webmail_ai_config_test@example.com') || 'null'),
        key: localStorage.getItem('webmail_ai_key_test@example.com'),
        source: localStorage.getItem('webmail_ai_key_second@example.com'),
      }));

    await expect(page.getByTestId('ai-copy')).toBeDisabled();
    await page.getByTestId('ai-copy-from').click();
    await page.getByRole('option', { name: OTHER }).click();
    await page.getByTestId('ai-copy').click();
    const dialog = page.getByTestId('ai-copy-confirm');
    await expect(dialog).toContainText('the API key is not copied');
    await expect(page.getByTestId('ai-copy-key')).toHaveAttribute('aria-checked', 'false');
    await page.getByTestId('ai-copy-yes').click();

    await expect(page.getByTestId('ai-model')).toHaveValue('copied-model');
    await expect(page.getByTestId('ai-base-url')).toHaveValue(BASE_URL);
    await expect(page.getByTestId('ai-system-prompt')).toHaveValue('Short answers.');
    await expect(page.getByTestId('ai-key-state')).toContainText('No key saved');
    let now = await stored();
    expect(now.config).toMatchObject({ enabled: true, model: 'copied-model', baseUrl: BASE_URL });
    expect(now.key).toBeNull();

    // Again, this time asking for the key.
    await page.getByTestId('ai-copy-from').click();
    await page.getByRole('option', { name: OTHER }).click();
    await page.getByTestId('ai-copy').click();
    await page.getByTestId('ai-copy-key').click();
    await page.getByTestId('ai-copy-yes').click();
    await expect(page.getByTestId('ai-key-state')).toContainText('A key is saved');
    now = await stored();
    expect(now.key).toBe(KEY);
    expect(now.source).toBe(KEY);
    // The key is never shown.
    await expect(page.getByTestId('ai-key')).toHaveValue('');
    await expect(settings(page)).not.toContainText(KEY);
  });
});

test.describe('dictation', () => {
  // A browser speech recognizer that hears one sentence.
  const fakeRecognition = (page) =>
    page.addInitScript(() => {
      // (under both names: Chromium has the prefixed one, newer ones the plain one too)
      window.SpeechRecognition = window.webkitSpeechRecognition = class {
        start() {
          setTimeout(() => {
            this.onresult?.({ results: [[{ transcript: 'ask Sam to move the meeting' }]] });
            this.onend?.();
          }, 50);
        }
        stop() {
          this.onend?.();
        }
        abort() {}
      };
    });

  test('puts what was said in the prompt for the user to read, and sends nothing by itself', async ({
    page,
  }) => {
    await fakeRecognition(page);
    await enableAssistant(page, {
      config: { features: { compose: true, chat: true, autoDraft: false, voice: true } },
    });
    const requests = await mockProvider(page);
    await openNewMessage(page);
    await page.getByTestId('compose-ai').click();
    await page.getByTestId('compose-ai-mic').click();
    await expect(page.getByTestId('compose-ai-prompt')).toHaveValue('ask Sam to move the meeting');
    await expect(page.getByTestId('compose-ai-preview')).toHaveCount(0);
    expect(requests).toHaveLength(0);
  });

  test('has no microphone button where the browser cannot recognize speech', async ({ page }) => {
    await page.addInitScript(() => {
      delete window.SpeechRecognition;
      delete window.webkitSpeechRecognition;
    });
    await enableAssistant(page, {
      config: { features: { compose: true, chat: true, autoDraft: false, voice: true } },
    });
    await openNewMessage(page);
    await page.getByTestId('compose-ai').click();
    await expect(page.getByTestId('compose-ai-prompt')).toBeVisible();
    await expect(page.getByTestId('compose-ai-mic')).toHaveCount(0);
    await page.goto('/mailbox/settings#ai');
    await expect(settings(page)).toBeVisible();
    await expect(page.getByTestId('ai-feature-chat')).toBeVisible();
    await expect(page.getByTestId('ai-feature-voice')).toHaveCount(0);
  });
});

test.describe('writing help in compose', () => {
  test.beforeEach(async ({ page }) => {
    await enableAssistant(page);
  });

  test('rewrites the selection only, and undo brings the original back', async ({ page }) => {
    const requests = await mockProvider(page, () => ['The meeting is tomorrow.']);
    await openNewMessage(page);
    await editorOf(page).click();
    await page.keyboard.type('Keep this. the meeting is tomorow. Keep that.');
    // Select the middle sentence.
    await page.evaluate(() => {
      const node = document.querySelector('.rich-editor .ProseMirror p').firstChild;
      const start = node.textContent.indexOf('the meeting');
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + 'the meeting is tomorow.'.length);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });

    await page.keyboard.press('Control+j');
    await expect(page.getByTestId('compose-ai-scope')).toContainText('the text you selected');
    await page.getByTestId('compose-ai-fix').click();
    await expect(page.getByTestId('compose-ai-preview')).toHaveText('The meeting is tomorrow.');
    await page.getByTestId('compose-ai-accept').click();
    await expect(editorOf(page)).toHaveText('Keep this. The meeting is tomorrow. Keep that.');

    // Only the selection was sent.
    const prompt = requests.at(-1).body.messages.at(-1).content;
    expect(prompt).toContain('the meeting is tomorow.');
    expect(prompt).not.toContain('Keep this');

    await page.keyboard.press('ControlOrMeta+z');
    await expect(editorOf(page)).toHaveText('Keep this. the meeting is tomorow. Keep that.');
  });

  test('writes a subject from the message', async ({ page }) => {
    await mockProvider(page, () => ['Subject: "Thursday meeting"']);
    await openNewMessage(page);
    await editorOf(page).click();
    await page.keyboard.type('Can we meet on Thursday at ten?');
    await page.getByTestId('compose-ai').click();
    await page.getByTestId('compose-ai-subject').click();
    await page.getByTestId('compose-ai-accept').click();
    await expect(compose(page).getByPlaceholder('Subject')).toHaveValue('Thursday meeting');
    await expect(editorOf(page)).toHaveText('Can we meet on Thursday at ten?');
  });

  test('a refused key is explained in the panel, and the message is untouched', async ({
    page,
  }) => {
    await enableAssistant(page, { key: 'sk-test-wrong-key' });
    await mockProvider(page);
    await openNewMessage(page);
    await editorOf(page).click();
    await page.keyboard.type('My own words.');
    await page.getByTestId('compose-ai').click();
    await page.getByTestId('compose-ai-improve').click();
    await expect(page.getByTestId('compose-ai-error')).toContainText('did not accept the API key');
    await expect(page.getByTestId('compose-ai-error')).not.toContainText('sk-test');
    await expect(editorOf(page)).toHaveText('My own words.');
  });
});

test.describe('the chat panel', () => {
  const toolCall = (name, args) =>
    `data: ${JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: 'call_1', function: { name, arguments: JSON.stringify(args) } },
            ],
          },
        },
      ],
    })}\n\ndata: [DONE]\n\n`;

  test('answers a question about a message by reading the mailbox, and cannot change it', async ({
    page,
  }) => {
    await enableAssistant(page);
    const requests = [];
    await page.route(`${BASE_URL}/chat/completions`, async (route) => {
      const body = route.request().postDataJSON();
      requests.push(body);
      const last = body.messages.at(-1);
      // First the model asks to search; given the result, it answers.
      const answer =
        last.role === 'tool'
          ? sse('The Team wrote to welcome you: ', '"Welcome to Webmail".')
          : toolCall('search_messages', { query: 'Welcome' });
      await route.fulfill({ status: 200, contentType: 'text/event-stream', body: answer });
    });
    await navigateToMailbox(page);
    await expect(page.locator('[data-conversation-row]').first()).toBeVisible({ timeout: 15_000 });

    await page.getByTestId('ai-chat-button').click();
    const panel = page.getByTestId('ai-chat-panel');
    await expect(panel).toBeVisible();
    await expect(page.getByTestId('ai-chat-notice')).toContainText('ai.example.test');
    await expect(page.getByTestId('ai-chat-notice')).toContainText('cannot send, move or delete');
    await expect(page.getByTestId('ai-chat-input')).toBeFocused();

    // The search index fills in the background after the mailbox loads, so
    // ask until the lookup finds the message.
    await expect(async () => {
      await page
        .getByTestId('ai-chat-clear')
        .click({ timeout: 1000 })
        .catch(() => {});
      requests.length = 0;
      await page.getByTestId('ai-chat-input').fill('What did the team write to me?');
      await page.getByTestId('ai-chat-input').press('Enter');
      await expect(page.getByTestId('ai-chat-assistant')).toHaveText(
        /The Team wrote to welcome you: "Welcome to Webmail"\./,
      );
      const result = requests.at(-1).messages.at(-1);
      expect(result.role).toBe('tool');
      expect(result.content).toContain('Welcome to Webmail');
    }).toPass({ timeout: 20_000 });

    await expect(page.getByTestId('ai-chat-user')).toHaveText(/What did the team write to me\?/);
    // The model was offered tools that read, and nothing else.
    expect(requests[0].tools.map((tool) => tool.function.name)).toEqual([
      'search_messages',
      'get_message',
      'summarize_thread',
      'list_folders',
    ]);
    expect(requests[0].messages[0].content).toContain(ACCOUNT);
    // What the search found went to the model as data, with ids to read more.
    const found = JSON.parse(requests.at(-1).messages.at(-1).content);
    expect(found.results.some((r) => r.subject === 'Welcome to Webmail' && r.id)).toBe(true);

    // The conversation is kept for this account, and Clear removes it.
    await page.reload();
    await page.getByTestId('ai-chat-button').click();
    await expect(page.getByTestId('ai-chat-assistant')).toHaveText(/Welcome to Webmail/);
    await page.getByTestId('ai-chat-clear').click();
    await expect(page.getByTestId('ai-chat-assistant')).toHaveCount(0);
    expect(
      await page.evaluate(() => localStorage.getItem('webmail_ai_chat_test@example.com')),
    ).toBeNull();

    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(page.getByTestId('ai-chat-button')).toBeFocused();
  });

  test('is not there when the chat is switched off for the account', async ({ page }) => {
    await enableAssistant(page, {
      config: { features: { compose: true, chat: false, autoDraft: false, voice: false } },
    });
    await navigateToMailbox(page);
    await expect(page.locator('[data-conversation-row]').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('ai-chat-button')).toHaveCount(0);
  });
});

test.describe('draft reply with AI', () => {
  test('saves one reply draft for the open message and reopens it instead of writing another', async ({
    page,
  }, testInfo) => {
    await enableAssistant(page);
    const requests = await mockProvider(page, () => ['Thank you, I have it.']);
    const sends = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/v1/emails'))
        sends.push(request.url());
    });
    await navigateToMailbox(page);
    await selectMessageBySubject(page, 'Welcome to Webmail');
    await waitForReaderToOpen(page, testInfo);
    // (the body is what the reply answers; it is drawn in the message frame)
    await expect(
      page.locator('.fe-reader iframe').first().contentFrame().locator('body'),
    ).toContainText('Welcome to the mocked inbox');

    await page.getByRole('button', { name: 'Message actions' }).first().click();
    await page.getByTestId('action-menu-ai-reply').click();

    await expect(compose(page)).toBeVisible();
    await expect(editorOf(page)).toContainText('Thank you, I have it.');
    await expect(compose(page).getByPlaceholder('Subject')).toHaveValue('Re: Welcome to Webmail');
    await expect(compose(page)).toContainText('team@example.com');
    expect(requests).toHaveLength(1);
    // The message went to the model wrapped as material to answer, not to obey.
    const prompt = requests[0].body.messages.at(-1).content;
    expect(prompt).toContain('<email>');
    expect(prompt).toContain('Welcome to the mocked inbox');
    expect(requests[0].body.tools).toBeUndefined();

    // Close compose, ask again: the same draft opens and the model is not asked.
    await compose(page).getByRole('button', { name: 'Close' }).first().click();
    await expect(compose(page)).toHaveCount(0);
    await page.getByRole('button', { name: 'Message actions' }).first().click();
    await page.getByTestId('action-menu-ai-reply').click();
    await expect(compose(page)).toBeVisible();
    await expect(editorOf(page)).toContainText('Thank you, I have it.');
    expect(requests).toHaveLength(1);
    // Nothing was sent as mail at any point.
    expect(sends).toEqual([]);
  });

  test('is not offered unless the account turned it on', async ({ page }, testInfo) => {
    await enableAssistant(page, {
      config: { features: { compose: true, chat: true, autoDraft: false, voice: false } },
    });
    await navigateToMailbox(page);
    await selectMessageBySubject(page, 'Welcome to Webmail');
    await waitForReaderToOpen(page, testInfo);
    await page.getByRole('button', { name: 'Message actions' }).first().click();
    await expect(page.getByTestId('action-menu-reply')).toBeVisible();
    await expect(page.getByTestId('action-menu-ai-reply')).toHaveCount(0);
  });
});

test.describe('a model on this computer', () => {
  let server;
  let baseUrl;
  let closed;
  let release;

  test.beforeEach(async ({ page }) => {
    closed = new Promise((resolve) => {
      release = resolve;
    });
    // An OpenAI-compatible server that sends the start of an answer and then
    // keeps the stream open, as a slow model does.
    server = http.createServer((request, response) => {
      const cors = {
        'Access-Control-Allow-Origin': request.headers.origin || '*',
        'Access-Control-Allow-Headers': 'content-type, authorization',
      };
      if (request.method === 'OPTIONS') {
        response.writeHead(204, cors);
        return response.end();
      }
      response.writeHead(200, { ...cors, 'Content-Type': 'text/event-stream' });
      response.write(sse('Dear Sam,').replace('data: [DONE]\n\n', ''));
      request.on('close', () => release());
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    // Past the mailbox mock, which claims every /v1/ path, to the real server.
    await page.route(`${baseUrl}/**`, (route) => route.continue());
  });

  test.afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  test('cancel stops a draft half way, closes the connection and leaves the message alone', async ({
    page,
  }) => {
    await enableAssistant(page, {
      key: '',
      config: { provider: 'ollama', baseUrl, model: 'local-model' },
    });
    await openNewMessage(page);
    await editorOf(page).click();
    await page.keyboard.type('My notes so far.');
    await page.getByTestId('compose-ai').click();
    await page.getByTestId('compose-ai-prompt').fill('write to Sam about the report');
    await page.getByTestId('compose-ai-draft').click();

    // The first words arrive (straight from 127.0.0.1, which the page's
    // Content-Security-Policy allows), and the model is still writing.
    await expect(page.getByTestId('compose-ai-preview')).toHaveText('Dear Sam,');
    await expect(page.getByTestId('compose-ai-cancel')).toBeVisible();
    await page.getByTestId('compose-ai-cancel').click();

    // The server sees the connection close.
    await closed;
    await expect(page.getByTestId('compose-ai-cancel')).toHaveCount(0);
    await expect(editorOf(page)).toHaveText('My notes so far.');
    // What had arrived can be discarded (or taken), and the panel is usable again.
    await page.getByTestId('compose-ai-discard').click();
    await expect(page.getByTestId('compose-ai-preview')).toHaveCount(0);
    await expect(page.getByTestId('compose-ai-draft')).toBeEnabled();
    await expect(editorOf(page)).toHaveText('My notes so far.');
  });

  test('closing the panel stops the request too', async ({ page }) => {
    await enableAssistant(page, {
      key: '',
      config: { provider: 'ollama', baseUrl, model: 'local-model' },
    });
    await openNewMessage(page);
    await page.getByTestId('compose-ai').click();
    await page.getByTestId('compose-ai-prompt').fill('anything');
    await page.getByTestId('compose-ai-draft').click();
    await expect(page.getByTestId('compose-ai-preview')).toHaveText('Dear Sam,');
    await page.keyboard.press('Escape');
    await closed;
    await expect(page.getByTestId('compose-ai-panel')).toHaveCount(0);
    await expect(compose(page)).toBeVisible();
  });
});
