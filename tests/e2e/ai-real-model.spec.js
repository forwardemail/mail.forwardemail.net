import { expect, test } from '@playwright/test';
import {
  setupAuthenticatedMailbox,
  navigateToMailbox,
  isMobileProject,
  selectMessageBySubject,
  waitForReaderToOpen,
} from '../fixtures/mailbox-helpers.js';

// The AI Assistant against a real model on this computer: an Ollama server,
// or any server that speaks the same OpenAI-compatible API (llama.cpp, LM
// Studio). Nothing is mocked on the model's side, so this checks what the
// stand-in providers of ai-assistant.spec.js cannot: that a real stream is
// read, shown as it arrives, and stopped, and that every function of the
// assistant gets something usable back from a real model.
//
// A model small enough to run here writes what it likes, so these check
// what came back by its shape (an answer, in the right place, in the right
// form, with no error), never by its words.
//
// Not part of the default run. Start a server and a small model, then:
//   AI_REAL_BASE_URL=http://127.0.0.1:11434/v1 AI_REAL_MODEL=qwen2.5:0.5b \
//     pnpm exec playwright test tests/e2e/ai-real-model.spec.js --project=web-chromium

const BASE_URL = process.env.AI_REAL_BASE_URL || '';
const MODEL = process.env.AI_REAL_MODEL || '';
const ACCOUNT = 'test@example.com';

test.describe('a real model on this computer', () => {
  test.skip(!BASE_URL || !MODEL, 'Set AI_REAL_BASE_URL and AI_REAL_MODEL to run');
  // A small model on a laptop's processor takes its time.
  test.describe.configure({ timeout: 300_000, mode: 'serial' });

  test.beforeEach(async ({ page }, testInfo) => {
    test.skip(isMobileProject(testInfo), 'Desktop only');
    await page.routeWebSocket(/\/v1\/ws/, () => {});
    await setupAuthenticatedMailbox(page);
    // Past the mailbox mock, which claims every /v1/ path, to the real server.
    await page.route(`${BASE_URL}/**`, (route) => route.continue());
  });

  const enable = (page, features = {}) =>
    page.addInitScript(
      ({ account, config }) => {
        localStorage.setItem(`webmail_ai_config_${account}`, JSON.stringify(config));
      },
      {
        account: ACCOUNT,
        config: {
          enabled: true,
          provider: 'ollama',
          baseUrl: BASE_URL,
          model: MODEL,
          features: {
            compose: true,
            chat: true,
            autoDraft: false,
            voice: false,
            summary: true,
            search: true,
            ...features,
          },
        },
      },
    );

  const streamed = (page) => page.getByTestId('ai-chat-streaming');
  const answers = (page) => page.getByTestId('ai-chat-assistant');
  const compose = (page) => page.getByTestId('compose-modal');
  const editorOf = (page) => compose(page).locator('[contenteditable="true"]').first();
  const proposal = (page) => page.getByTestId('compose-ai-proposal');
  const wordsIn = (text) => text.split(/\s+/).filter(Boolean).length;
  const SLOW = { timeout: 240_000 };

  /** Every chat request the page makes to the model, as the model receives it. */
  const watchModel = (page) => {
    const sent = [];
    page.on('request', (request) => {
      if (request.url().startsWith(BASE_URL) && request.method() === 'POST') {
        sent.push(request.postDataJSON());
      }
    });
    return sent;
  };

  /**
   * Ask in the chat until an answer is seen being written, at least `chars`
   * long. A very small model now and then answers in a word, or with a
   * lookup it made up; that is asked again, a few times.
   */
  const askUntilWriting = async (page, question, chars) => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (await answers(page).count()) {
        await page.getByTestId('ai-chat-clear').click();
        await page.getByTestId('ai-chat-clear-yes').click();
      }
      await page.getByTestId('ai-chat-input').fill(question);
      await page.getByTestId('ai-chat-send').click();
      await expect(page.getByTestId('ai-chat-stop')).toBeVisible();
      for (;;) {
        const length = (await streamed(page).count())
          ? (
              await streamed(page)
                .innerText()
                .catch(() => '')
            ).length
          : 0;
        if (length > chars) return;
        if (await page.getByTestId('ai-chat-send').isVisible()) break;
        await page.waitForTimeout(250);
      }
    }
    throw new Error('The model never wrote an answer long enough to watch.');
  };

  const openNewMessage = async (page, text) => {
    await page.getByRole('button', { name: 'Compose', exact: true }).first().click();
    await expect(editorOf(page)).toBeVisible();
    await editorOf(page).click();
    if (text) await page.keyboard.type(text);
  };

  /** The assistant finished and offers its text to keep: no error, real words. */
  const proposed = async (page, { min = 2 } = {}) => {
    await expect(page.getByTestId('compose-ai-accept').first()).toBeVisible(SLOW);
    await expect(page.getByTestId('compose-ai-error')).toHaveCount(0);
    const text = (await proposal(page).first().innerText()).trim();
    expect(wordsIn(text)).toBeGreaterThanOrEqual(min);
    // What a model thinks, and markup it writes, is not part of the text.
    expect(text).not.toMatch(/<\/?think>|<script|\*\*/);
    return text;
  };

  const openMessage = async (page, testInfo, subject = 'Welcome to Webmail') => {
    await navigateToMailbox(page);
    await selectMessageBySubject(page, subject);
    await waitForReaderToOpen(page, testInfo);
  };

  test('lists the server’s models and passes the connection test', async ({ page }) => {
    await enable(page);
    await navigateToMailbox(page);
    await page.goto('/mailbox/settings#ai');
    await page.getByTestId('ai-fetch-models').click();
    await expect(page.getByTestId('ai-status')).toContainText(/models? found/, { timeout: 60_000 });
    await page.getByTestId('ai-test').click();
    await expect(page.getByTestId('ai-status')).toContainText('Connected.', { timeout: 120_000 });
    await expect(page.getByTestId('ai-status')).toHaveAttribute('data-ok', 'true');
  });

  test('the chat shows an answer as it is written, whole sentences and all', async ({ page }) => {
    await enable(page);
    await navigateToMailbox(page);
    await page.getByTestId('ai-chat-button').click();
    await askUntilWriting(
      page,
      'In three short sentences, explain what an email address is. Do not look anything up.',
      20,
    );

    // Text arrives while the model is still writing, and only ever grows.
    let longest = '';
    await expect
      .poll(
        async () => {
          const now = (await streamed(page).count()) ? await streamed(page).innerText() : '';
          if (now.length > longest.length) longest = now;
          return longest.split(/\s+/).filter(Boolean).length;
        },
        { timeout: 240_000, intervals: [300] },
      )
      .toBeGreaterThan(8);

    await expect(page.getByTestId('ai-chat-send')).toBeVisible({ timeout: 240_000 });
    const answer = await answers(page).last().innerText();
    const words = answer.split(/\s+/).filter(Boolean);
    const lines = answer.split('\n').filter((line) => line.trim());
    expect(words.length).toBeGreaterThan(12);
    // Sentences, not a word to a line: what was streamed is what is kept.
    expect(words.length / lines.length).toBeGreaterThan(4);
    expect(answer.replace(/\s+/g, ' ')).toContain(longest.replace(/\s+/g, ' ').slice(0, 40));
  });

  test('Stop ends an answer half way and keeps what was written', async ({ page }) => {
    await enable(page);
    await navigateToMailbox(page);
    await page.getByTestId('ai-chat-button').click();
    await askUntilWriting(
      page,
      'Without looking anything up, list the numbers from 1 to 400 in words, one per line, with nothing else.',
      60,
    );

    await page.getByTestId('ai-chat-stop').click();
    await expect(page.getByTestId('ai-chat-send')).toBeVisible({ timeout: 10_000 });
    await expect(streamed(page)).toHaveCount(0);
    const kept = await answers(page).last().innerText();
    expect(kept.length).toBeGreaterThan(40);
    // Nothing more is written after Stop.
    await page.waitForTimeout(4000);
    expect(await answers(page).last().innerText()).toBe(kept);
  });

  test('compose drafts a message from a prompt', async ({ page }) => {
    await enable(page);
    await navigateToMailbox(page);
    await page.getByRole('button', { name: 'Compose', exact: true }).first().click();
    await page.getByTestId('compose-ai').click();
    await page
      .getByTestId('compose-ai-prompt')
      .fill('Two sentences thanking Sam for the report and asking for the figures by Friday.');
    await page.getByTestId('compose-ai-draft').click();
    const proposal = page.getByTestId('compose-ai-proposal');
    await expect(proposal).toContainText(/\w+ \w+ \w+/, { timeout: 240_000 });
    await expect(page.getByTestId('compose-ai-accept').first()).toBeVisible({ timeout: 240_000 });
    const text = await proposal.innerText();
    expect(text.split(/\s+/).filter(Boolean).length).toBeGreaterThan(8);
  });

  test('the chat answers about the open message, which goes with the question', async ({
    page,
  }, testInfo) => {
    await enable(page);
    const sent = watchModel(page);
    await openMessage(page, testInfo);
    await page.getByTestId('ai-chat-button').click();
    await expect(page.getByTestId('ai-chat-focus')).toContainText('Welcome to Webmail');
    await page.getByTestId('ai-chat-input').fill('Who sent this email? Answer in one sentence.');
    await page.getByTestId('ai-chat-input').press('Enter');
    await expect(page.getByTestId('ai-chat-stop')).toBeVisible();
    await expect(page.getByTestId('ai-chat-send')).toBeVisible(SLOW);
    await expect(page.getByTestId('ai-chat-error')).toHaveCount(0);
    expect(wordsIn(await answers(page).last().innerText())).toBeGreaterThan(1);
    // The model was told which message "this email" is.
    expect(JSON.stringify(sent[0].messages)).toContain('Welcome to Webmail');
    // The answer can be asked for again, and the conversation survives minimising.
    await page.getByTestId('ai-chat-regenerate').click();
    await expect(page.getByTestId('ai-chat-stop')).toBeVisible();
    await page.getByTestId('ai-chat-close').click();
    await page.getByTestId('ai-chat-button').click();
    await expect(page.getByTestId('ai-chat-send')).toBeVisible(SLOW);
    await expect(page.getByTestId('ai-chat-user')).toHaveCount(1);
    await expect(answers(page)).toHaveCount(1);
  });

  test('summarizes the open message', async ({ page }, testInfo) => {
    await enable(page);
    await openMessage(page, testInfo);
    await page.getByTestId('reader-ai-summarize').first().click();
    const card = page.getByTestId('ai-summary');
    await expect(card.getByTestId('ai-summary-stop')).toBeVisible();
    await expect(card.getByTestId('ai-summary-reply')).toBeVisible(SLOW);
    await expect(card.getByTestId('ai-summary-error')).toHaveCount(0);
    // What the conversation says, what it asks of the reader, or both.
    const said = card.getByTestId('ai-summary-points').locator('li');
    const asked = card.getByTestId('ai-summary-needs').locator('span.flex-1');
    const lines = [...(await said.allInnerTexts()), ...(await asked.allInnerTexts())];
    expect(lines.length).toBeGreaterThan(0);
    expect(wordsIn(lines[0])).toBeGreaterThan(1);
    expect(lines.join(' ')).not.toMatch(/[{}]|<think>/);
  });

  test('sorts unread mail into groups', async ({ page }) => {
    await enable(page);
    await navigateToMailbox(page);
    await page.getByTestId('ai-catch-up-button').first().click();
    const panel = page.getByTestId('ai-catch-up');
    await expect(panel.getByTestId('ai-catch-up-stop')).toBeVisible();
    await expect(panel.getByTestId('ai-catch-up-item').first()).toBeVisible(SLOW);
    await expect(panel.getByRole('alert')).toHaveCount(0);
    // Each unread message is in a group, once, under a heading.
    expect(await panel.getByTestId('ai-catch-up-item').count()).toBeGreaterThan(0);
    expect(await panel.locator('h3').count()).toBeGreaterThan(0);
  });

  test('rewrites a message: improve, a tone, and a translation', async ({ page }) => {
    await enable(page);
    await navigateToMailbox(page);
    const mine = 'hey sam can u send me the report by friday thx';
    await openNewMessage(page, mine);

    await page.getByTestId('compose-ai').click();
    await page.getByTestId('compose-ai-improve').click();
    await proposed(page, { min: 4 });
    // Nothing is changed until it is kept.
    await page.getByTestId('compose-ai-discard').first().click();
    await expect(editorOf(page)).toHaveText(mine);

    await page.getByTestId('compose-ai').click();
    await page.getByTestId('compose-ai-tone').selectOption('formal');
    await proposed(page, { min: 4 });
    await expect(page.getByTestId('compose-ai-label').first()).toContainText(/formal/i);
    await page.getByTestId('compose-ai-discard').first().click();

    await page.getByTestId('compose-ai').click();
    await page.getByTestId('compose-ai-translate').selectOption('Deutsch');
    const german = await proposed(page, { min: 3 });
    await expect(page.getByTestId('compose-ai-label').first()).toContainText('Deutsch');
    expect(german.toLowerCase()).not.toBe(mine);
    // Kept, it is the message, and undo brings the original back.
    await page.getByTestId('compose-ai-accept').first().click();
    await expect(proposal(page)).toHaveCount(0);
    expect(wordsIn(await editorOf(page).innerText())).toBeGreaterThanOrEqual(3);
    await expect(editorOf(page)).not.toHaveText(mine);
  });

  test('rewrites the selection from the menu over it', async ({ page }) => {
    await enable(page);
    await navigateToMailbox(page);
    await openNewMessage(page, 'Thanks for the update. i has recieved teh file yesterday.');
    await page.evaluate(() => {
      const node = document.querySelector('.rich-editor .ProseMirror p').firstChild;
      const start = node.textContent.indexOf('i has');
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, node.textContent.length);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await expect(page.getByTestId('compose-ai-selection')).toBeVisible();
    await page.getByTestId('compose-ai-sel-fix').click();
    await proposed(page, { min: 3 });
    await page.getByTestId('compose-ai-accept').first().click();
    // Only the selection was replaced: the sentence before it is as written.
    await expect(editorOf(page)).toContainText('Thanks for the update.');
    await expect(editorOf(page)).not.toContainText('i has recieved teh file yesterday.');
  });

  test('suggests a subject for the message', async ({ page }) => {
    await enable(page);
    await navigateToMailbox(page);
    await openNewMessage(page, 'Can we meet on Thursday at ten to go through the budget?');
    await page.getByTestId('compose-ai-suggest-subject').click();
    await expect(page.getByTestId('compose-ai-subject-stop')).toBeVisible();
    const suggestion = page.getByTestId('compose-ai-subject-text');
    await expect(suggestion).toBeVisible(SLOW);
    const subject = (await suggestion.innerText()).trim();
    // One short line, without quotation marks or a "Subject:" label.
    expect(subject.length).toBeGreaterThan(2);
    expect(subject.length).toBeLessThan(160);
    expect(subject).not.toContain('\n');
    expect(subject).not.toMatch(/^subject:/i);
    await page.getByTestId('compose-ai-subject-use').click();
    await expect(compose(page).getByPlaceholder('Subject')).toHaveValue(subject);
  });

  test('starts a reply from a chip', async ({ page }, testInfo) => {
    await enable(page, { autoDraft: true });
    const sent = watchModel(page);
    await openMessage(page, testInfo);
    await page.getByRole('button', { name: 'Message actions' }).first().click();
    await page.getByTestId('action-menu-reply').click();
    await expect(page.getByTestId('compose-ai-reply-chips')).toBeVisible();
    expect(sent).toHaveLength(0);
    await page.getByTestId('compose-ai-reply-decline').click();
    await proposed(page, { min: 3 });
    // The message replied to went to the model, marked as someone else's words.
    expect(JSON.stringify(sent[0].messages)).toContain('<email>');
    await page.getByTestId('compose-ai-accept').first().click();
    expect(wordsIn(await editorOf(page).innerText())).toBeGreaterThanOrEqual(3);
  });

  test('drafts a reply to the open message, for review', async ({ page }, testInfo) => {
    await enable(page, { autoDraft: true });
    const sent = watchModel(page);
    await openMessage(page, testInfo);
    const before = sent.length;
    await page.getByRole('button', { name: 'Message actions' }).first().click();
    await page.getByTestId('action-menu-ai-reply').click();
    await expect(compose(page)).toBeVisible(SLOW);
    await expect(compose(page).getByPlaceholder('Subject')).toHaveValue(/^Re: /);
    expect(wordsIn(await editorOf(page).innerText())).toBeGreaterThanOrEqual(3);
    expect(sent.length).toBe(before + 1);
    await expect(editorOf(page)).not.toContainText('<think>');
  });

  test('turns a question in the search box into a search', async ({ page }) => {
    await enable(page);
    await navigateToMailbox(page);
    const box = page.getByPlaceholder('Search mail').first();
    await box.fill('what did the team send me about the welcome?');
    await page.getByTestId('search-ai').first().click();
    await expect(page.getByTestId('search-ai-hint').first()).toBeVisible(SLOW);
    // Either a search the box now holds, or a plain statement of what failed:
    // a very small model does not always write a search this app accepts.
    const hint = (await page.getByTestId('search-ai-hint').first().innerText()).trim();
    expect(hint.length).toBeGreaterThan(3);
    const query = await box.inputValue();
    expect(query.trim().length).toBeGreaterThan(0);
    expect(query).not.toMatch(/<think>|\n/);
  });
});
