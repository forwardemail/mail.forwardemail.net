import http from 'node:http';
import { expect, test } from '@playwright/test';
import * as openpgp from 'openpgp';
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
const proposal = (page) => page.getByTestId('compose-ai-proposal');

/**
 * The message's own text. The assistant's proposal is drawn inside the
 * editor but is not part of the message until it is kept, so it is left out.
 */
const messageText = (page) =>
  editorOf(page).evaluate((element) => {
    const copy = element.cloneNode(true);
    copy.querySelectorAll('.fe-ai-new').forEach((node) => node.remove());
    return copy.textContent;
  });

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

/** Empty the chat, if it holds anything: Clear, then its confirmation. */
async function clearChat(page) {
  await page
    .getByTestId('ai-chat-clear')
    .click({ timeout: 1000 })
    .catch(() => {});
  await page
    .getByTestId('ai-chat-clear-yes')
    .click({ timeout: 1000 })
    .catch(() => {});
}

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

    // A provider that never answers is not waited out: the button that
    // started the test stops it.
    const never = () => new Promise(() => {});
    await page.route(`${BASE_URL}/chat/completions`, never);
    await page.getByTestId('ai-test').click();
    await expect(page.getByTestId('ai-test')).toHaveText(/Cancel/);
    await expect(page.getByTestId('ai-fetch-models')).toBeDisabled();
    await page.getByTestId('ai-test').click();
    await expect(page.getByTestId('ai-test')).toHaveText(/Test connection/);
    await expect(page.getByTestId('ai-status')).toHaveText('');
    await expect(page.getByTestId('ai-fetch-models')).toBeEnabled();
    await page.unroute(`${BASE_URL}/chat/completions`, never);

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

    // The draft is shown in the message as a proposal; the message itself is
    // untouched until it is kept.
    await expect(page.getByTestId('compose-ai-panel')).toHaveCount(0);
    await expect(proposal(page)).toContainText('Hello Sam,');
    await expect(proposal(page)).toContainText('Could we move the meeting to Thursday?');
    expect(await messageText(page)).not.toContain('Hello Sam');
    await expect(page.getByTestId('compose-ai-accept')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(proposal(page)).toHaveCount(0);
    await expect(page.getByTestId('compose-ai-review')).toHaveCount(0);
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

  /** Type `text` and select `part` of it, as a person would with the mouse. */
  async function typeAndSelect(page, text, part) {
    await editorOf(page).click();
    await page.keyboard.type(text);
    await page.evaluate((wanted) => {
      const node = document.querySelector('.rich-editor .ProseMirror p').firstChild;
      const start = node.textContent.indexOf(wanted);
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + wanted.length);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }, part);
  }

  test('rewrites the selection from the menu over it, and undo brings the original back', async ({
    page,
  }) => {
    const requests = await mockProvider(page, () => ['The meeting is tomorrow.']);
    await openNewMessage(page);
    await typeAndSelect(
      page,
      'Keep this. the meeting is tomorow. Keep that.',
      'the meeting is tomorow.',
    );

    await page.getByTestId('compose-ai-sel-fix').click();
    // The change is shown where it would go: the old words struck through,
    // the new ones beside them. The message itself has not changed.
    await expect(proposal(page)).toHaveText(/The meeting is tomorrow\./);
    await expect(editorOf(page).locator('.fe-ai-old')).toHaveText('the meeting is tomorow.');
    expect(await messageText(page)).toBe('Keep this. the meeting is tomorow. Keep that.');
    await expect(page.getByTestId('compose-ai-label')).toHaveText('Corrected');
    await expect(page.getByTestId('compose-ai-selection')).toHaveCount(0);

    await page.getByTestId('compose-ai-accept').click();
    await expect(editorOf(page)).toHaveText('Keep this. The meeting is tomorrow. Keep that.');

    // Only the selection was sent.
    const prompt = requests.at(-1).body.messages.at(-1).content;
    expect(prompt).toContain('the meeting is tomorow.');
    expect(prompt).not.toContain('Keep this');

    await page.keyboard.press('ControlOrMeta+z');
    await expect(editorOf(page)).toHaveText('Keep this. the meeting is tomorow. Keep that.');
  });

  test('a result can be asked for again, changed in words, or discarded with Esc', async ({
    page,
  }) => {
    let answer = 0;
    const requests = await mockProvider(page, () => [
      ['Ciao a tutti.', 'Salve a tutti.', 'Buongiorno a tutti.'][answer++] || 'x',
    ]);
    await openNewMessage(page);
    await typeAndSelect(page, 'Hello everyone. Keep.', 'Hello everyone.');
    await page.getByTestId('compose-ai-sel-translate').click();
    await page.getByRole('button', { name: 'Italiano' }).click();
    await expect(proposal(page)).toHaveText(/Ciao a tutti\./);
    await expect(page.getByTestId('compose-ai-label')).toHaveText('Translated to Italiano');
    expect(requests.at(-1).body.messages.at(-1).content).toContain('into Italiano');

    await page.getByTestId('compose-ai-retry').click();
    await expect(proposal(page)).toHaveText(/Salve a tutti\./);
    expect(requests.at(-1).body.messages).toEqual(requests.at(-2).body.messages);

    await page.getByTestId('compose-ai-adjust').fill('more formal');
    await page.getByTestId('compose-ai-adjust').press('Enter');
    await expect(proposal(page)).toHaveText(/Buongiorno a tutti\./);
    const revised = requests.at(-1).body.messages;
    expect(revised.at(-2)).toMatchObject({ role: 'assistant', content: 'Salve a tutti.' });
    expect(revised.at(-1).content).toContain('Change it: more formal.');

    await page.keyboard.press('Escape');
    await expect(proposal(page)).toHaveCount(0);
    await expect(compose(page)).toBeVisible();
    await expect(editorOf(page)).toHaveText('Hello everyone. Keep.');
  });

  test('writes lists from the model as lists', async ({ page }) => {
    await mockProvider(page, () => ['Agenda:\n\n- **Budget**\n- Travel']);
    await openNewMessage(page);
    await page.getByTestId('compose-ai').click();
    await page.getByTestId('compose-ai-prompt').fill('an agenda');
    await page.getByTestId('compose-ai-draft').click();
    await page.getByTestId('compose-ai-accept').click();
    await expect(editorOf(page).locator('ul > li')).toHaveText(['Budget', 'Travel']);
    await expect(editorOf(page).locator('li strong')).toHaveText('Budget');
  });

  test('suggests a subject from the message, set only when used', async ({ page }) => {
    await mockProvider(page, () => ['Subject: "Thursday meeting"']);
    await openNewMessage(page);
    await editorOf(page).click();
    await page.keyboard.type('Can we meet on Thursday at ten?');
    await page.getByTestId('compose-ai-suggest-subject').click();
    await expect(page.getByTestId('compose-ai-subject-text')).toHaveText('Thursday meeting');
    await expect(compose(page).getByPlaceholder('Subject')).toHaveValue('');
    await page.getByTestId('compose-ai-subject-use').click();
    await expect(compose(page).getByPlaceholder('Subject')).toHaveValue('Thursday meeting');
    await expect(editorOf(page)).toHaveText('Can we meet on Thursday at ten?');
  });

  test('a reply can be started in one click, and nothing is sent before it', async ({
    page,
  }, testInfo) => {
    const requests = await mockProvider(page, () => ['Thanks, but I can not make it.']);
    await navigateToMailbox(page);
    await selectMessageBySubject(page, 'Welcome to Webmail');
    await waitForReaderToOpen(page, testInfo);
    await page.getByRole('button', { name: 'Message actions' }).first().click();
    await page.getByTestId('action-menu-reply').click();
    await expect(compose(page)).toBeVisible();

    await expect(page.getByTestId('compose-ai-reply-chips')).toBeVisible();
    expect(requests).toHaveLength(0);
    await page.getByTestId('compose-ai-reply-decline').click();
    await expect(proposal(page)).toHaveText(/Thanks, but I can not make it\./);
    await expect(page.getByTestId('compose-ai-reply-chips')).toHaveCount(0);
    const prompt = requests[0].body.messages.at(-1).content;
    expect(prompt).toContain('Decline politely');
    expect(prompt).toContain('<email>');

    await page.getByTestId('compose-ai-accept').click();
    // Above the quoted message, which is still there.
    const text = await messageText(page);
    expect(text.indexOf('Thanks, but I can not make it.')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('Thanks, but')).toBeLessThan(text.indexOf('wrote:'));
    await expect(page.getByTestId('compose-ai-reply-chips')).toHaveCount(0);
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

test.describe('in the mailbox and the reader', () => {
  /** A provider that answers with `reply(body)`, recording each request body. */
  async function provider(page, reply) {
    const bodies = [];
    await page.route(`${BASE_URL}/chat/completions`, async (route) => {
      const body = route.request().postDataJSON();
      bodies.push(body);
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: sse(reply(body)),
      });
    });
    return bodies;
  }

  test('summarizes the open message, links it, and hands a deadline to Calendar', async ({
    page,
  }, testInfo) => {
    await enableAssistant(page);
    await page.route('**/v1/calendars**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ Result: [{ id: 'default', name: 'My Calendar' }] }),
      }),
    );
    await page.route('**/v1/calendar-events**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '{"Result":[]}' }),
    );
    const bodies = await provider(page, () =>
      JSON.stringify({
        points: [{ text: 'The team welcomes you to the mocked inbox.', refs: [1] }],
        needs: [{ text: 'Try the keyboard shortcuts', due: '2027-01-15T10:00' }],
      }),
    );
    await navigateToMailbox(page);
    await selectMessageBySubject(page, 'Welcome to Webmail');
    await waitForReaderToOpen(page, testInfo);
    // Nothing is sent until Summarize is pressed.
    expect(bodies).toHaveLength(0);

    await page.getByTestId('reader-ai-summarize').first().click();
    const card = page.getByTestId('ai-summary');
    await expect(card.getByTestId('ai-summary-points')).toContainText(
      'The team welcomes you to the mocked inbox.',
    );
    await expect(card.locator('button.fe-cite')).toHaveText('1');
    await expect(card.getByTestId('ai-summary-needs')).toContainText('Try the keyboard shortcuts');
    expect(bodies).toHaveLength(1);
    expect(bodies[0].messages[1].content).toContain('Welcome to Webmail');

    // Shown again without asking again.
    await page.getByTestId('ai-summary-close').click();
    await expect(card).toHaveCount(0);
    await page.getByTestId('reader-ai-summarize').first().click();
    await expect(card.getByTestId('ai-summary-points')).toBeVisible();
    expect(bodies).toHaveLength(1);

    await card.getByTestId('ai-summary-calendar').click();
    await expect(page).toHaveURL(/\/calendar/);
    await expect(page.locator('#event-title')).toHaveValue('Try the keyboard shortcuts');
    // The text of the mail stays out of the address bar.
    expect(page.url()).not.toContain('keyboard');
  });

  test('turns a question into a search the user can see and undo', async ({ page }) => {
    await enableAssistant(page);
    const bodies = await provider(page, () => 'from:team');
    await navigateToMailbox(page);
    await expect(page.locator('[data-conversation-row]').first()).toBeVisible({ timeout: 15_000 });

    const box = page.locator('.fe-search-field input[type="search"]').first();
    await box.fill('mail from the team');
    expect(bodies).toHaveLength(0);
    await page.getByTestId('search-ai').first().click();
    await expect(box).toHaveValue('from:team');
    await expect(page.getByTestId('search-ai-hint').first()).toContainText('mail from the team');
    // Only the words typed went to the provider.
    expect(bodies[0].messages.at(-1).content).toMatch(/Question: mail from the team$/);
    await expect(
      page.locator('[data-conversation-row]', { hasText: 'Welcome to Webmail' }),
    ).toBeVisible();
    await expect(
      page.locator('[data-conversation-row]', { hasText: 'Starred important message' }),
    ).toHaveCount(0);

    await page.getByTestId('search-ai-as-typed').first().click();
    await expect(box).toHaveValue('mail from the team');
    await expect(page.getByTestId('search-ai-hint')).toHaveCount(0);
  });

  test('sorts unread mail, and marks a group read only when asked', async ({ page }) => {
    await enableAssistant(page);
    const bodies = await provider(page, (body) => {
      const list = body.messages.at(-1).content;
      const n = (subject) =>
        Number(
          list.match(new RegExp(`(\\d+)\\. <email>\\s*From: [^\\n]*\\nSubject: ${subject}`))[1],
        );
      return JSON.stringify({
        items: [
          { n: n('Starred important message'), group: 'reply', line: 'Boss wants a review' },
          { n: n('Welcome to Webmail'), group: 'bulk', line: 'Welcome note' },
        ],
      });
    });
    await navigateToMailbox(page);
    await expect(page.locator('[data-conversation-row]').first()).toBeVisible({ timeout: 15_000 });

    await page.getByTestId('ai-catch-up-button').first().click();
    const panel = page.getByTestId('ai-catch-up');
    await expect(panel.getByTestId('ai-catch-up-reply')).toContainText('Boss wants a review');
    await expect(panel.getByTestId('ai-catch-up-bulk')).toContainText('Welcome note');
    // Only unread mail, and no message bodies.
    const sentList = bodies[0].messages.at(-1).content;
    expect(sentList).not.toContain('Your calendar invite');
    expect(sentList).not.toContain('Use keyboard shortcuts');

    await panel.getByTestId('ai-catch-up-bulk').getByTestId('ai-catch-up-read').click();
    await expect(
      panel.getByTestId('ai-catch-up-bulk').getByTestId('ai-catch-up-result'),
    ).toHaveText('Marked as read: 1 message.');
    expect(bodies).toHaveLength(1);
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
    await expect(page.getByTestId('ai-chat-notice')).toContainText('only when you confirm');
    await expect(page.getByTestId('ai-chat-notice')).toContainText('cannot send or delete');
    await expect(page.getByTestId('ai-chat-input')).toBeFocused();

    // The search index fills in the background after the mailbox loads, so
    // ask until the lookup finds the message.
    await expect(async () => {
      await clearChat(page);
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
    // The model was offered tools that read, and one that only shows the
    // user a change to confirm.
    expect(requests[0].tools.map((tool) => tool.function.name)).toEqual([
      'search_messages',
      'get_message',
      'summarize_thread',
      'list_folders',
      'propose_action',
    ]);
    expect(requests[0].messages[0].content).toContain(ACCOUNT);
    // What the search found went to the model as data, with ids to read more.
    const found = JSON.parse(requests.at(-1).messages.at(-1).content);
    expect(found.results.some((r) => r.subject === 'Welcome to Webmail' && r.id)).toBe(true);

    // The conversation is kept for this account, and Clear removes it.
    await page.reload();
    await page.getByTestId('ai-chat-button').click();
    await expect(page.getByTestId('ai-chat-assistant')).toHaveText(/Welcome to Webmail/);
    // (Clear asks first: a conversation cannot be brought back)
    await page.getByTestId('ai-chat-clear').click();
    await page.getByTestId('ai-chat-clear-yes').click();
    await expect(page.getByTestId('ai-chat-assistant')).toHaveCount(0);
    expect(
      await page.evaluate(() => localStorage.getItem('webmail_ai_chat_test@example.com')),
    ).toBeNull();

    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(page.getByTestId('ai-chat-button')).toBeFocused();
  });

  /**
   * A provider that searches first, then answers with what `answer(found)`
   * returns: an SSE body, given the results of the search.
   */
  async function searchThen(page, answer) {
    await page.route(`${BASE_URL}/chat/completions`, async (route) => {
      const body = route.request().postDataJSON();
      const last = body.messages.at(-1);
      // (a tool result is told apart by what it holds: it carries no name)
      const result = last.role === 'tool' ? JSON.parse(last.content) : null;
      const reply = result?.results
        ? answer(result.results)
        : result
          ? sse('Done.')
          : toolCall('search_messages', { query: 'Welcome' });
      await route.fulfill({ status: 200, contentType: 'text/event-stream', body: reply });
    });
  }

  async function askUntilFound(page, question, expectation) {
    await expect(async () => {
      await clearChat(page);
      await page.getByTestId('ai-chat-input').fill(question);
      await page.getByTestId('ai-chat-input').press('Enter');
      await expectation();
    }).toPass({ timeout: 20_000 });
  }

  test('links an answer to the message it came from, and opens it', async ({ page }) => {
    await enableAssistant(page);
    await searchThen(page, (found) => {
      const welcome = found.find((r) => r.subject === 'Welcome to Webmail');
      return welcome ? sse(`The team **welcomed** you [${welcome.ref}].`) : sse('Nothing found.');
    });
    await navigateToMailbox(page);
    await expect(page.locator('[data-conversation-row]').first()).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('ai-chat-button').click();
    await expect(page.getByTestId('ai-chat-suggestions')).toBeVisible();

    await askUntilFound(page, 'What did the team send?', () =>
      expect(page.getByTestId('ai-chat-source')).toHaveCount(1, { timeout: 2000 }),
    );
    const answer = page.getByTestId('ai-chat-assistant').last();
    await expect(answer.locator('strong')).toHaveText('welcomed');
    await expect(page.getByTestId('ai-chat-source')).toContainText('Welcome to Webmail');

    await answer.locator('button.fe-cite').click();
    await expect(page.locator('.fe-reader').getByText('Welcome to Webmail').first()).toBeVisible();
    // With the message open, the chat offers to ask about it.
    await expect(page.getByTestId('ai-chat-focus')).toContainText('Welcome to Webmail');
  });

  test('archives what it suggested only after Confirm', async ({ page }) => {
    await enableAssistant(page);
    let proposed = 0;
    await page.route(`${BASE_URL}/chat/completions`, async (route) => {
      const body = route.request().postDataJSON();
      const last = body.messages.at(-1);
      const result = last.role === 'tool' ? JSON.parse(last.content) : null;
      let reply;
      if (!result) reply = toolCall('search_messages', { query: 'Welcome' });
      else if (result.results) {
        const welcome = result.results.find((r) => r.subject === 'Welcome to Webmail');
        reply = welcome
          ? toolCall('propose_action', { action: 'archive', ids: [welcome.id], reason: 'read' })
          : sse('Nothing found.');
      } else {
        proposed += 1;
        reply = sse('I suggest archiving the welcome message.');
      }
      await route.fulfill({ status: 200, contentType: 'text/event-stream', body: reply });
    });
    await navigateToMailbox(page);
    const welcomeRow = page.locator('[data-conversation-row]', { hasText: 'Welcome to Webmail' });
    await expect(welcomeRow).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('ai-chat-button').click();

    await askUntilFound(page, 'Archive the welcome message', () =>
      expect(page.getByTestId('ai-chat-action')).toBeVisible({ timeout: 2000 }),
    );
    expect(proposed).toBeGreaterThan(0);
    await expect(page.getByTestId('ai-chat-action')).toContainText('Archive 1 message');
    // Suggested, not done.
    await expect(welcomeRow).toBeVisible();

    await page.getByTestId('ai-chat-action-confirm').click();
    await expect(page.getByTestId('ai-chat-action-result')).toHaveText('Archived: 1 message.');
    await expect(welcomeRow).toHaveCount(0);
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

test.describe('an answer that keeps coming', () => {
  // A local model that pads its answer with runs of spaces and blank lines
  // and never finishes, as a small or badly set up one can.
  let server;
  let baseUrl;

  test.beforeEach(async ({ page }) => {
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
      const pad = ' '.repeat(300);
      response.write(
        sse('The', pad, 'report', pad, 'is', '\n\n\n\n\n', 'ready', pad, 'today.').replace(
          'data: [DONE]\n\n',
          '',
        ),
      );
      return undefined;
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    await page.route(`${baseUrl}/**`, (route) => route.continue());
  });

  test.afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  test('reads as sentences while it is written, and Stop is a button that says so', async ({
    page,
  }) => {
    await enableAssistant(page, {
      key: '',
      config: { provider: 'ollama', baseUrl, model: 'local-model' },
    });
    await navigateToMailbox(page);
    await page.getByTestId('ai-chat-button').click();
    await page.getByTestId('ai-chat-input').fill('Is the report ready?');
    await page.getByTestId('ai-chat-send').click();

    const streaming = page.getByTestId('ai-chat-streaming');
    await expect(streaming).toContainText('today.');
    // Two paragraphs, not a word to a line with blank lines between.
    expect((await streaming.innerText()).split('\n').filter((line) => line.trim())).toEqual([
      'The report is',
      'ready today.',
    ]);
    const box = await streaming.boundingBox();
    expect(box.height).toBeLessThan(120);

    const stop = page.getByTestId('ai-chat-stop');
    await expect(stop).toHaveText(/Stop/);
    await stop.click();
    await expect(page.getByTestId('ai-chat-send')).toBeVisible();
    await expect(streaming).toHaveCount(0);
    await expect(page.getByTestId('ai-chat-assistant').last()).toContainText('ready today.');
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

test.describe('draft for review with AI', () => {
  const rowOf = (page, subject) =>
    page.locator('[data-conversation-row]').filter({ hasText: subject }).first();

  /** The mail server's side: what was saved, labelled and sent. */
  const watchMail = (page) => {
    const seen = { drafts: [], labels: [], sends: [] };
    page.on('request', (request) => {
      const { pathname } = new URL(request.url());
      const body = () => request.postDataJSON() || {};
      if (request.method() === 'POST' && pathname.endsWith('/v1/emails')) seen.sends.push(body());
      if (request.method() === 'POST' && pathname.endsWith('/v1/messages'))
        seen.drafts.push(body());
      if (request.method() === 'PUT' && pathname.includes('/v1/messages/') && body().labels)
        seen.labels.push({ id: pathname.split('/').pop(), labels: body().labels });
    });
    return seen;
  };

  test('from the right-click menu: saves the draft, labels the message, opens nothing', async ({
    page,
  }, testInfo) => {
    await enableAssistant(page);
    const requests = await mockProvider(page, () => ['Thanks. [check: the start date]']);
    const mail = watchMail(page);
    await navigateToMailbox(page);
    const row = rowOf(page, 'Welcome to Webmail');
    await expect(row).toBeVisible({ timeout: 15_000 });
    // Never opened here, so its text has to be fetched first.
    await row.click({ button: 'right' });
    await page.getByTestId('context-ai-review').click();

    await expect(page.getByText('Drafts ready to review: 1')).toBeVisible();
    await expect(compose(page)).toHaveCount(0);
    expect(requests).toHaveLength(1);
    expect(requests[0].body.messages.at(-1).content).toContain('Welcome to the mocked inbox');
    expect(mail.drafts).toHaveLength(1);
    expect(mail.drafts[0].subject).toBe('Re: Welcome to Webmail');
    expect(mail.drafts[0].html).toContain('Thanks.');
    await expect.poll(() => mail.labels.length).toBe(1);
    expect(mail.labels[0].labels).toContain('human-review');

    // The message says a draft is waiting, and opens it.
    await selectMessageBySubject(page, 'Welcome to Webmail');
    await waitForReaderToOpen(page, testInfo);
    await page.getByTestId('review-draft-open').click();
    await expect(editorOf(page)).toContainText('Thanks. [check: the start date]');
    expect(requests).toHaveLength(1);

    // Sending with an open note asks first, and nothing has left yet.
    await compose(page).getByRole('button', { name: 'Send', exact: true }).first().click();
    const warning = page.getByTestId('template-blanks-warning');
    await expect(warning).toContainText('check: the start date');
    expect(mail.sends).toEqual([]);

    // Sent as it is: the message no longer waits for review.
    await page.getByTestId('template-send-anyway').click();
    await expect.poll(() => mail.labels.length, { timeout: 30_000 }).toBe(2);
    expect(mail.labels[1].labels).not.toContain('human-review');
    await expect(page.getByTestId('review-draft-bar')).toHaveCount(0);
  });

  test('discarding the draft takes the label off', async ({ page }, testInfo) => {
    await enableAssistant(page);
    await mockProvider(page, () => ['Thank you.']);
    const mail = watchMail(page);
    await navigateToMailbox(page);
    await selectMessageBySubject(page, 'Welcome to Webmail');
    await waitForReaderToOpen(page, testInfo);
    await page.getByRole('button', { name: 'Message actions' }).first().click();
    await page.getByTestId('action-menu-ai-review').click();
    await page.getByTestId('review-draft-open').click();
    await expect(editorOf(page)).toContainText('Thank you.');
    await compose(page).getByRole('button', { name: 'Discard draft' }).first().click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: /^Discard/ })
      .last()
      .click();
    await expect(page.getByTestId('review-draft-bar')).toHaveCount(0);
    await expect.poll(() => mail.labels.length).toBe(2);
    expect(mail.labels[1].labels).not.toContain('human-review');
    expect(mail.sends).toEqual([]);
  });

  test('discarding the draft while it is minimized takes the label off', async ({
    page,
  }, testInfo) => {
    await enableAssistant(page);
    await mockProvider(page, () => ['Thank you.']);
    const mail = watchMail(page);
    await navigateToMailbox(page);
    await selectMessageBySubject(page, 'Welcome to Webmail');
    await waitForReaderToOpen(page, testInfo);
    await page.getByRole('button', { name: 'Message actions' }).first().click();
    await page.getByTestId('action-menu-ai-review').click();
    await page.getByTestId('review-draft-open').click();
    await expect(editorOf(page)).toContainText('Thank you.');
    await compose(page).getByLabel('Minimize to dock').last().click();
    const dock = page.locator('.fe-minimized-drafts');
    await dock.getByLabel('Discard draft').click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: /^Discard/ })
      .last()
      .click();
    await expect(dock).toHaveCount(0);
    await expect(page.getByTestId('review-draft-bar')).toHaveCount(0);
    await expect.poll(() => mail.labels.length).toBe(2);
    expect(mail.labels[1].labels).not.toContain('human-review');
    expect(mail.sends).toEqual([]);
  });

  test('for several selected messages: one draft each, and a failure can be tried again', async ({
    page,
  }) => {
    await enableAssistant(page);
    let broken = true;
    const requests = await mockProvider(page, (body) => {
      const about = body.messages.at(-1).content;
      return broken && !about.includes('Welcome') ? [''] : ['On it.'];
    });
    const mail = watchMail(page);
    await navigateToMailbox(page);
    const rows = page.locator('[data-conversation-row]');
    await expect(rows.first()).toBeVisible({ timeout: 15_000 });
    // Select the first two without opening them.
    await rows.nth(0).click({ modifiers: ['ControlOrMeta'] });
    await rows.nth(1).click({ modifiers: ['ControlOrMeta'] });
    await page.getByTestId('bulk-ai-review').click();
    await expect(page.getByText(/Drafts ready to review: 1 .* Not drafted: 1/)).toBeVisible();
    expect(mail.drafts).toHaveLength(1);

    broken = false;
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByText('Drafts ready to review: 1', { exact: true })).toBeVisible();
    expect(mail.drafts).toHaveLength(2);
    expect(requests).toHaveLength(3);
    expect(mail.sends).toEqual([]);

    // Asked again: the AI is left alone, no progress flashes by, and the
    // message says why and leads to the drafts.
    await page.evaluate(() => {
      window.__toasts = [];
      new MutationObserver(() => {
        const text = document.querySelector('[data-testid="toast-message"]')?.textContent;
        if (text && text !== window.__toasts.at(-1)) window.__toasts.push(text);
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
    });
    await rows.nth(0).click({ modifiers: ['ControlOrMeta'] });
    await rows.nth(1).click({ modifiers: ['ControlOrMeta'] });
    await page.getByTestId('bulk-ai-review').click();
    await expect(page.getByText('Already drafted: 2', { exact: true })).toBeVisible();
    expect((await page.evaluate(() => window.__toasts)).join()).not.toContain('Drafting reply');
    expect(requests).toHaveLength(3);
    await page
      .getByTestId('toast')
      .filter({ hasText: 'Already drafted: 2' })
      .getByRole('button', { name: 'Show drafts' })
      .click();
    await expect(page).toHaveURL(/drafts/i);
  });

  test('reads encrypted mail its key opens, and leaves out the rest', async ({
    page,
  }, testInfo) => {
    const passphrase = 'correct horse battery staple';
    const { privateKey, publicKey } = await openpgp.generateKey({
      userIDs: [{ email: ACCOUNT }],
      passphrase,
    });
    const other = await openpgp.generateKey({ userIDs: [{ email: 'old@example.com' }] });
    // PGP/MIME, as a mail app sends it.
    const encrypt = async (text, key) => {
      const armored = await openpgp.encrypt({
        message: await openpgp.createMessage({
          text: `Content-Type: text/plain; charset=utf-8\r\n\r\n${text}\r\n`,
        }),
        encryptionKeys: await openpgp.readKey({ armoredKey: key }),
      });
      return [
        'From: ana@example.com',
        `To: ${ACCOUNT}`,
        'Subject: ...',
        'MIME-Version: 1.0',
        'Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="b1"',
        '',
        '--b1',
        'Content-Type: application/pgp-encrypted',
        '',
        'Version: 1',
        '',
        '--b1',
        'Content-Type: application/octet-stream; name="encrypted.asc"',
        '',
        armored.trim(),
        '--b1--',
        '',
      ].join('\r\n');
    };
    const sources = {
      'msg-1': await encrypt('Can we move the closing to Friday?', publicKey),
      'msg-2': await encrypt('For another key.', other.publicKey),
    };

    await enableAssistant(page);
    await page.addInitScript(
      ({ account, value, secret }) => {
        try {
          localStorage.setItem(
            `webmail_pgp_keys_${account}`,
            JSON.stringify([{ name: 'mine', value }]),
          );
          localStorage.setItem(
            `webmail_pgp_passphrases_${account}`,
            JSON.stringify({ mine: secret }),
          );
        } catch {
          // sandboxed frame
        }
      },
      { account: ACCOUNT, value: privateKey, secret: passphrase },
    );
    const requests = await mockProvider(page, () => ['Friday works.']);
    const mail = watchMail(page);
    await page.route(/\/v1\/messages\/msg-[12](\?|$)/, async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const { pathname, searchParams } = new URL(route.request().url());
      const id = pathname.split('/').pop();
      const attachments = [
        { filename: 'version.txt', contentType: 'application/pgp-encrypted' },
        { filename: 'encrypted.asc', contentType: 'application/octet-stream' },
      ];
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id,
          folder_path: 'INBOX',
          ...(searchParams.get('raw') === 'false' ? {} : { raw: sources[id] }),
          nodemailer: { text: '', attachments },
        }),
      });
    });
    await navigateToMailbox(page);

    await selectMessageBySubject(page, 'Welcome to Webmail');
    await waitForReaderToOpen(page, testInfo);
    await expect(
      page.frameLocator('iframe').first().getByText('Can we move the closing to Friday?'),
    ).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Back to list' }).click();
    const rows = page.locator('[data-conversation-row]');
    await rows.filter({ hasText: 'Welcome to Webmail' }).click({ modifiers: ['ControlOrMeta'] });
    await rows.filter({ hasText: 'Your calendar invite' }).click({ modifiers: ['ControlOrMeta'] });
    await page.getByTestId('bulk-ai-review').click();

    await expect(page.getByText(/Drafts ready to review: 1 .* Encrypted: 1/)).toBeVisible({
      timeout: 20_000,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0].body.messages.at(-1).content).toContain('move the closing to Friday');
    expect(JSON.stringify(requests)).not.toContain('BEGIN PGP');
    expect(mail.drafts).toHaveLength(1);
    expect(mail.drafts[0].html).toContain('Friday works.');
  });

  test('answers the Reply-To in the headers when the list does not carry it', async ({
    page,
  }, testInfo) => {
    await enableAssistant(page);
    await mockProvider(page, () => ['On it.']);
    const mail = watchMail(page);
    await page.route(/\/v1\/messages\/msg-1(\?|$)/, async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: 'msg-1',
          folder_path: 'INBOX',
          nodemailer: {
            text: 'My domain stopped working.',
            html: '<p>My domain stopped working.</p>',
            headers: { 'reply-to': 'ana@customer.test' },
            attachments: [],
          },
        }),
      });
    });
    await navigateToMailbox(page);
    await selectMessageBySubject(page, 'Welcome to Webmail');
    await waitForReaderToOpen(page, testInfo);
    await expect(
      page.frameLocator('iframe').first().getByText('My domain stopped working.'),
    ).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Back to list' }).click();
    await rowOf(page, 'Welcome to Webmail').click({ button: 'right' });
    await page.getByTestId('context-ai-review').click();
    await expect(page.getByText('Drafts ready to review: 1')).toBeVisible();
    expect([mail.drafts[0].to].flat().join()).toContain('ana@customer.test');
  });

  test('is in no menu unless the account turned drafting on', async ({ page }) => {
    await enableAssistant(page, {
      config: { features: { compose: true, chat: true, autoDraft: false, voice: false } },
    });
    await navigateToMailbox(page);
    const row = rowOf(page, 'Welcome to Webmail');
    await row.click({ button: 'right' });
    await expect(page.locator('[data-context-menu]')).toBeVisible();
    await expect(page.getByTestId('context-ai-review')).toHaveCount(0);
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
    // Content-Security-Policy allows) and show in the message, while the
    // model is still writing.
    await expect(proposal(page)).toHaveText(/Dear Sam,/);
    await expect(page.getByTestId('compose-ai-cancel')).toBeVisible();
    await page.getByTestId('compose-ai-cancel').click();

    // The server sees the connection close.
    await closed;
    await expect(page.getByTestId('compose-ai-cancel')).toHaveCount(0);
    expect(await messageText(page)).toBe('My notes so far.');
    // What had arrived can be discarded (or kept), and the assistant is usable again.
    await page.getByTestId('compose-ai-discard').click();
    await expect(proposal(page)).toHaveCount(0);
    await expect(editorOf(page)).toHaveText('My notes so far.');
    await page.getByTestId('compose-ai').click();
    await expect(page.getByTestId('compose-ai-draft')).toBeEnabled();
  });

  test('Esc stops the request, and Esc again drops what came, leaving compose open', async ({
    page,
  }) => {
    await enableAssistant(page, {
      key: '',
      config: { provider: 'ollama', baseUrl, model: 'local-model' },
    });
    await openNewMessage(page);
    await page.getByTestId('compose-ai').click();
    await page.getByTestId('compose-ai-prompt').fill('anything');
    await page.getByTestId('compose-ai-draft').click();
    await expect(proposal(page)).toHaveText(/Dear Sam,/);
    await page.keyboard.press('Escape');
    await closed;
    await expect(page.getByTestId('compose-ai-discard')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(proposal(page)).toHaveCount(0);
    await expect(compose(page)).toBeVisible();
  });
});
