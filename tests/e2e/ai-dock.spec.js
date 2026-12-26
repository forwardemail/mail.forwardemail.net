import http from 'node:http';
import { expect, test } from '@playwright/test';
import {
  setupAuthenticatedMailbox,
  navigateToMailbox,
  isMobileProject,
  selectMessageBySubject,
  waitForReaderToOpen,
} from '../fixtures/mailbox-helpers.js';

// The AI Assistant's button and panel: where they are, that they never get
// in the way of a message being written (or it in theirs), that the panel can
// float, dock and minimise without losing anything, that Stop closes the
// connection, and that whatever a model streams is drawn as clean text.
//
// The "model" is a small server on 127.0.0.1 that streams for real, so an
// answer can be held half way, cut anywhere, and seen to be cancelled.

const ACCOUNT = 'test@example.com';

const panel = (page) => page.getByTestId('ai-chat-panel');
const launcher = (page) => page.getByTestId('ai-chat-button');
const input = (page) => page.getByTestId('ai-chat-input');
const answers = (page) => page.getByTestId('ai-chat-assistant');
const streaming = (page) => page.getByTestId('ai-chat-streaming');
const compose = (page) => page.getByTestId('compose-modal');
const editorOf = (page) => compose(page).locator('[contenteditable="true"]').first();

const frame = (content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

/**
 * An OpenAI-compatible server. `model.answer` is called for each chat
 * request with `{ body, say, raw, end }`; `model.aborted` counts the requests
 * whose connection the page closed before the answer ended; with
 * `model.broken` set it answers 500.
 */
async function startModel() {
  const model = { requests: [], aborted: 0, answer: ({ say, end }) => (say('OK'), end()) };
  const server = http.createServer((request, response) => {
    const cors = {
      'Access-Control-Allow-Origin': request.headers.origin || '*',
      'Access-Control-Allow-Headers': 'content-type, authorization',
    };
    if (request.method === 'OPTIONS') {
      response.writeHead(204, cors);
      return response.end();
    }
    let text = '';
    request.on('data', (piece) => (text += piece));
    request.on('end', () => {
      const body = text ? JSON.parse(text) : null;
      model.requests.push({ path: request.url, headers: request.headers, body });
      let ended = false;
      if (model.broken) {
        response.writeHead(500, { ...cors, 'Content-Type': 'application/json' });
        return response.end(JSON.stringify({ error: { message: 'the model crashed' } }));
      }
      response.on('close', () => {
        if (!ended) model.aborted += 1;
      });
      response.writeHead(200, { ...cors, 'Content-Type': 'text/event-stream' });
      model.answer({
        body,
        say: (...pieces) => response.write(pieces.map(frame).join('')),
        raw: (bytes) => response.write(bytes),
        end: () => {
          ended = true;
          response.end('data: [DONE]\n\n');
        },
      });
    });
    return undefined;
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  model.baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  model.host = `127.0.0.1:${server.address().port}`;
  model.close = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return model;
}

/** Turn the assistant on for the test account, as Settings would have saved it. */
const enableAssistant = (page, model, { preview = true, dock = null, features = {} } = {}) =>
  page.addInitScript(
    ({ account, config, previewOn, dockLayout }) => {
      try {
        localStorage.setItem(`webmail_ai_config_${account}`, JSON.stringify(config));
        localStorage.setItem('webmail_layout_preview', String(previewOn));
        // (only the first time: a reload keeps what the test itself changed)
        if (dockLayout && !sessionStorage.getItem('dock-seeded')) {
          sessionStorage.setItem('dock-seeded', '1');
          localStorage.setItem('webmail_ai_dock', JSON.stringify(dockLayout));
        }
      } catch {
        // sandboxed frame
      }
    },
    {
      account: ACCOUNT,
      previewOn: preview,
      dockLayout: dock,
      config: {
        enabled: true,
        provider: 'ollama',
        baseUrl: model.baseUrl,
        model: 'local-model',
        features: { compose: true, chat: true, autoDraft: true, voice: false, ...features },
      },
    },
  );

const boxOf = async (locator) => {
  const box = await locator.boundingBox();
  expect(box, 'the element is drawn').not.toBeNull();
  return box;
};

/** Whether the point is on the element with that test id, and not on something over it. */
const hits = (page, testId, x, y) =>
  page.evaluate(
    ([id, px, py]) => Boolean(document.elementFromPoint(px, py)?.closest(`[data-testid="${id}"]`)),
    [testId, x, y],
  );

const middle = (box) => [box.x + box.width / 2, box.y + box.height / 2];

const dragBy = async (page, locator, dx, dy) => {
  const box = await boxOf(locator);
  const [x, y] = middle(box);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx / 2, y + dy / 2, { steps: 4 });
  await page.mouse.move(x + dx, y + dy, { steps: 4 });
  await page.mouse.up();
};

const ask = async (page, question) => {
  await input(page).fill(question);
  await input(page).press('Enter');
};

const openNewMessage = async (page) => {
  await page.getByRole('button', { name: 'Compose', exact: true }).first().click();
  await expect(compose(page)).toBeVisible();
  await expect(editorOf(page)).toBeVisible();
};

let model;

test.describe.configure({ timeout: 60_000 });

test.beforeEach(async ({ page }) => {
  await page.routeWebSocket(/\/v1\/ws/, () => {});
  await setupAuthenticatedMailbox(page);
  model = await startModel();
  // Past the mailbox mock, which claims every /v1/ path, to the real server.
  await page.route(`${model.baseUrl}/**`, (route) => route.continue());
});

test.afterEach(async () => {
  await model.close();
});

test.describe('on a computer', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    test.skip(isMobileProject(testInfo), 'Desktop layout');
    await page.setViewportSize({ width: 1400, height: 850 });
  });

  test('the button is blue and round, right under the theme button, on every page', async ({
    page,
  }) => {
    await enableAssistant(page, model);
    await navigateToMailbox(page);

    const primary = await page.evaluate(() => {
      const probe = document.createElement('div');
      probe.className = 'bg-primary';
      document.body.append(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return color;
    });

    const check = async (where) => {
      const rail = page.getByTestId('app-rail');
      await expect(rail, where).toBeVisible();
      await expect(launcher(page), where).toBeVisible();
      const theme = await boxOf(rail.getByTestId('app-rail-theme'));
      const language = await boxOf(rail.getByTestId('app-rail-language'));
      const button = await boxOf(launcher(page));
      // Under it, in the same column, the same size, with the rail's spacing.
      expect(button.y, where).toBeGreaterThanOrEqual(theme.y + theme.height);
      expect(button.y - (theme.y + theme.height), where).toBeCloseTo(
        theme.y - (language.y + language.height),
        0,
      );
      expect(button.x, where).toBeCloseTo(theme.x, 0);
      expect(button.width, where).toBeCloseTo(theme.width, 0);
      expect(button.height, where).toBeCloseTo(theme.height, 0);
      // At the bottom right of the window, and nothing over it.
      expect(button.x + button.width, where).toBeGreaterThan(1400 - 56);
      expect(button.y, where).toBeGreaterThan(850 / 2);
      expect(await hits(page, 'ai-chat-button', ...middle(button)), where).toBe(true);
      const style = await launcher(page).evaluate((el) => {
        const computed = getComputedStyle(el);
        return { color: computed.backgroundColor, radius: parseFloat(computed.borderRadius) };
      });
      expect(style.color, where).toBe(primary);
      expect(style.radius, where).toBeGreaterThanOrEqual(button.width / 2);
    };

    await check('mailbox');
    for (const path of ['/calendar', '/contacts', '/mailbox/settings']) {
      await page.goto(path);
      await check(path);
    }
    // One button, not one per layer.
    await expect(launcher(page)).toHaveCount(1);
  });

  test('without a rail the button floats in the bottom right corner', async ({ page }) => {
    await enableAssistant(page, model, { preview: false });
    await navigateToMailbox(page);
    await expect(page.getByTestId('app-rail')).toHaveCount(0);
    const button = await boxOf(launcher(page));
    expect(1400 - (button.x + button.width)).toBeLessThanOrEqual(24);
    expect(850 - (button.y + button.height)).toBeLessThanOrEqual(24);
    expect(await hits(page, 'ai-chat-button', ...middle(button))).toBe(true);

    // The floating composer stands beside it: neither covers the other.
    await openNewMessage(page);
    const window = await boxOf(compose(page));
    expect(window.x + window.width).toBeLessThanOrEqual(button.x);
    expect(await hits(page, 'ai-chat-button', ...middle(button))).toBe(true);
  });

  test('in a window too low for the whole rail the button floats', async ({ page }) => {
    await enableAssistant(page, model);
    await navigateToMailbox(page);
    await expect(launcher(page)).toHaveAttribute('data-placement', 'rail');
    await page.setViewportSize({ width: 1000, height: 340 });
    await expect(launcher(page)).toHaveAttribute('data-placement', 'floating');
    await expect(launcher(page)).toHaveCount(1);
    const button = await boxOf(launcher(page));
    expect(button.y + button.height).toBeLessThanOrEqual(340);
    expect(await hits(page, 'ai-chat-button', ...middle(button))).toBe(true);
    await page.setViewportSize({ width: 1400, height: 850 });
    await expect(launcher(page)).toHaveAttribute('data-placement', 'rail');
    await expect(launcher(page)).toHaveCount(1);
  });

  test('turned on in one tab, the button shows in the others', async ({ page }) => {
    await navigateToMailbox(page);
    await expect(launcher(page)).toHaveCount(0);
    const other = await page.context().newPage();
    await other.route('**/*', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<title>x</title>' }),
    );
    await other.goto('/');
    await other.evaluate(
      ([account, baseUrl]) =>
        localStorage.setItem(
          `webmail_ai_config_${account}`,
          JSON.stringify({ enabled: true, provider: 'ollama', baseUrl, model: 'm' }),
        ),
      [ACCOUNT, model.baseUrl],
    );
    await expect(launcher(page)).toBeVisible();
    await other.close();
  });

  test('the panel and a message being written are both usable while an answer streams', async ({
    page,
  }) => {
    await enableAssistant(page, model);
    let finish;
    model.answer = ({ say, end }) => {
      say('The first part. ');
      finish = () => {
        say('And the rest.');
        end();
      };
    };
    await navigateToMailbox(page);
    await openNewMessage(page);
    await editorOf(page).click();
    await page.keyboard.type('Dear Sam, ');

    await launcher(page).click();
    await expect(panel(page)).toBeVisible();
    await ask(page, 'What is new?');
    await expect(streaming(page)).toContainText('The first part.');

    // Neither is on top of the other's controls.
    const panelBox = await boxOf(panel(page));
    const composeBox = await boxOf(compose(page));
    const overlap =
      Math.min(panelBox.x + panelBox.width, composeBox.x + composeBox.width) -
      Math.max(panelBox.x, composeBox.x);
    expect(overlap).toBeLessThanOrEqual(0);
    expect(await hits(page, 'ai-chat-panel', ...middle(panelBox))).toBe(true);
    expect(await hits(page, 'ai-chat-panel', ...middle(await boxOf(input(page))))).toBe(true);
    expect(
      await hits(page, 'ai-chat-panel', ...middle(await boxOf(page.getByTestId('ai-chat-stop')))),
    ).toBe(true);
    expect(await hits(page, 'compose-modal', ...middle(await boxOf(editorOf(page))))).toBe(true);
    const send = compose(page).getByRole('button', { name: 'Send', exact: true }).first();
    expect(await hits(page, 'compose-modal', ...middle(await boxOf(send)))).toBe(true);
    expect(await hits(page, 'ai-chat-button', ...middle(await boxOf(launcher(page))))).toBe(true);

    // The message goes on being written while the answer is.
    await editorOf(page).click();
    await page.keyboard.type('thanks for the report.');
    await expect(editorOf(page)).toHaveText('Dear Sam, thanks for the report.');
    await expect(streaming(page)).toContainText('The first part.');
    finish();
    await expect(answers(page).last()).toHaveText(/The first part\. And the rest\./);
    // The answer arriving did not take the keyboard away from the message.
    await page.keyboard.type(' Bye.');
    await expect(editorOf(page)).toHaveText('Dear Sam, thanks for the report. Bye.');

    // Even where they must share a place, the panel is the one on top.
    await page.setViewportSize({ width: 900, height: 850 });
    const narrow = await boxOf(panel(page));
    expect(narrow.x).toBeGreaterThanOrEqual(0);
    expect(await hits(page, 'ai-chat-panel', ...middle(narrow))).toBe(true);
    // Escape in the message is the message's: the panel stays.
    await editorOf(page).click();
    await page.keyboard.press('Escape');
    await expect(panel(page)).toBeVisible();
    // Escape in the panel minimises it, and the message is still there.
    await input(page).click();
    await page.keyboard.press('Escape');
    await expect(panel(page)).toHaveCount(0);
    await expect(compose(page)).toBeVisible();
  });

  test('docked at the right it pushes the page aside, and comes back so after a reload', async ({
    page,
  }) => {
    await enableAssistant(page, model);
    await navigateToMailbox(page);
    await launcher(page).click();
    await ask(page, 'Hello');
    await expect(answers(page)).toHaveText(/OK/);
    const before = await boxOf(page.locator('#mailbox-root'));

    await page.getByTestId('ai-dock-layout').click();
    await page.getByTestId('ai-dock-mode-docked').click();
    await expect(panel(page)).toHaveAttribute('data-mode', 'docked');

    const pushed = async () => {
      const column = await boxOf(panel(page));
      expect(column.x + column.width).toBeCloseTo(1400, 0);
      expect(column.y).toBe(0);
      expect(column.height).toBeCloseTo(850, 0);
      const root = await boxOf(page.locator('#mailbox-root'));
      expect(root.x + root.width).toBeLessThanOrEqual(column.x + 1);
      // The rail, with the button, moved over with the page.
      const rail = await boxOf(page.getByTestId('app-rail'));
      expect(rail.x + rail.width).toBeLessThanOrEqual(column.x + 1);
      expect(await hits(page, 'ai-chat-button', ...middle(await boxOf(launcher(page))))).toBe(true);
      // No sideways scroll.
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      return column;
    };
    const column = await pushed();
    expect(before.width - (await boxOf(page.locator('#mailbox-root'))).width).toBeCloseTo(
      column.width,
      0,
    );

    // The handle between the page and the column resizes it.
    await dragBy(page, page.getByTestId('ai-dock-resizer'), -50, 0);
    const wider = await pushed();
    expect(wider.width).toBeCloseTo(column.width + 50, -1);
    // Never so wide that the page is squeezed out.
    await dragBy(page, page.getByTestId('ai-dock-resizer'), -900, 0);
    expect((await pushed()).width).toBeLessThanOrEqual(1400 - 960);
    // (as far right as the window goes: a pointer outside it is not followed everywhere)
    await dragBy(page, page.getByTestId('ai-dock-resizer'), 420, 0);
    expect((await pushed()).width).toBe(320);
    await page.getByTestId('ai-dock-resizer').dblclick();
    await dragBy(page, page.getByTestId('ai-dock-resizer'), -50, 0);

    // A message is written beside the column, not under it.
    await openNewMessage(page);
    const window = await boxOf(compose(page));
    expect(window.x + window.width).toBeLessThanOrEqual(wider.x);
    await compose(page).getByRole('button', { name: 'Close', exact: true }).first().click();

    await page.reload();
    await expect(panel(page)).toHaveAttribute('data-mode', 'docked');
    const again = await pushed();
    expect(again.width).toBeCloseTo(wider.width, 0);
    await expect(answers(page)).toHaveText(/OK/);
    // Brought back by the reload, it did not take the focus.
    await expect(input(page)).not.toBeFocused();

    // On the other pages too.
    await page.goto('/calendar');
    await expect(panel(page)).toHaveAttribute('data-mode', 'docked');
    const calendar = await boxOf(page.locator('#calendar-root'));
    const there = await boxOf(panel(page));
    expect(calendar.x + calendar.width).toBeLessThanOrEqual(there.x + 1);
    const rail = await boxOf(page.getByTestId('app-rail'));
    expect(rail.x + rail.width).toBeLessThanOrEqual(there.x + 1);

    // Minimised, the page takes the room back; floating again, it stays so.
    await page.getByTestId('ai-chat-close').click();
    await expect(panel(page)).toHaveCount(0);
    expect((await boxOf(page.locator('#calendar-root'))).width).toBeGreaterThan(calendar.width);
    await launcher(page).click();
    await page.getByTestId('ai-dock-layout').click();
    await page.getByTestId('ai-dock-mode-floating').click();
    await expect(panel(page)).toHaveAttribute('data-mode', 'floating');
    await page.reload();
    await expect(launcher(page)).toBeVisible();
    await expect(panel(page)).toHaveCount(0);
  });

  test('the floating window is dragged and resized, and always stays inside the window', async ({
    page,
  }) => {
    await enableAssistant(page, model);
    await navigateToMailbox(page);
    await launcher(page).click();
    const header = page.getByTestId('ai-chat-header');
    const inside = async () => {
      const box = await boxOf(panel(page));
      const view = page.viewportSize();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(view.width);
      expect(box.y + box.height).toBeLessThanOrEqual(view.height);
      return box;
    };
    const start = await inside();

    // Dragged far past the top left corner: it stops at the edge.
    await header.hover({ position: { x: 120, y: 12 } });
    await page.mouse.down();
    await page.mouse.move(300, 200, { steps: 5 });
    await page.mouse.move(-600, -600, { steps: 5 });
    await page.mouse.up();
    const corner = await inside();
    expect(corner.x).toBeLessThan(20);
    expect(corner.y).toBeLessThan(20);
    expect(corner.width).toBeCloseTo(start.width, 0);

    // Somewhere in the middle, then made bigger and smaller by its corners.
    await header.hover({ position: { x: 120, y: 12 } });
    await page.mouse.down();
    await page.mouse.move(400, 150, { steps: 5 });
    await page.mouse.up();
    const placed = await inside();
    expect(placed.x).toBeGreaterThan(200);
    await dragBy(page, page.getByTestId('ai-dock-grip-se'), 90, 60);
    const grown = await inside();
    expect(grown.width).toBeCloseTo(placed.width + 90, -1);
    expect(grown.height).toBeCloseTo(placed.height + 60, -1);
    expect(grown.x).toBeCloseTo(placed.x, 0);
    await dragBy(page, page.getByTestId('ai-dock-grip-nw'), 50, 40);
    const shrunk = await inside();
    expect(shrunk.width).toBeCloseTo(grown.width - 50, -1);
    expect(shrunk.x + shrunk.width).toBeCloseTo(grown.x + grown.width, 0);
    // Never smaller than can be used, never bigger than the window.
    await dragBy(page, page.getByTestId('ai-dock-grip-se'), -2000, -2000);
    const smallest = await inside();
    expect(smallest.width).toBeGreaterThanOrEqual(320);
    expect(smallest.height).toBeGreaterThanOrEqual(320);
    await dragBy(page, page.getByTestId('ai-dock-grip-se'), 3000, 3000);
    await inside();
    await dragBy(page, page.getByTestId('ai-dock-grip-se'), -300, -200);
    const kept = await inside();

    // Where it was put is remembered.
    await page.reload();
    await launcher(page).click();
    const back = await inside();
    expect(back.x).toBeCloseTo(kept.x, 0);
    expect(back.width).toBeCloseTo(kept.width, 0);

    // The window of the app shrinks: the panel comes along.
    await page.setViewportSize({ width: 820, height: 520 });
    await inside();
    await expect(input(page)).toBeVisible();
    await page.setViewportSize({ width: 1400, height: 850 });

    // A double click on the header puts it back where the app first had it.
    await header.dblclick({ position: { x: 120, y: 12 } });
    const reset = await inside();
    expect(reset.width).toBeCloseTo(start.width, 0);
    expect(reset.x).toBeCloseTo(start.x, 0);
    expect(reset.y).toBeCloseTo(start.y, 0);
  });

  test('minimising, changing layout and changing page lose nothing, not even an answer on its way', async ({
    page,
  }) => {
    await enableAssistant(page, model);
    let finish;
    model.answer = ({ body, say, end }) => {
      if (body.messages.at(-1).content.includes('long')) {
        say(Array.from({ length: 60 }, (_, line) => `Line ${line + 1}.`).join('\n\n'));
        return end();
      }
      say('Working on ');
      finish = () => {
        say('it. Done.');
        end();
      };
      return undefined;
    };
    await navigateToMailbox(page);
    await launcher(page).click();
    await ask(page, 'A long answer please');
    await expect(answers(page)).toContainText('Line 60.');
    // Scrolled up to read: the place is kept, and a button offers the way down.
    const log = page.getByTestId('ai-chat-log');
    await log.evaluate((el) => el.scrollTo({ top: 200 }));
    await expect(page.getByTestId('ai-chat-latest')).toBeVisible();

    await ask(page, 'And now?');
    await expect(streaming(page)).toContainText('Working on');
    await input(page).fill('a thought not sent yet');

    // Minimise while the model is still writing, and come back.
    await page.getByTestId('ai-chat-close').click();
    await expect(panel(page)).toHaveCount(0);
    await expect(launcher(page)).toBeFocused();
    expect(model.aborted).toBe(0);
    await launcher(page).click();
    await expect(streaming(page)).toContainText('Working on');
    await expect(input(page)).toHaveValue('a thought not sent yet');
    await expect(answers(page).first()).toContainText('Line 60.');

    // Another page (through the app, not a reload), another layout, a message opened and closed.
    await page.getByTestId('app-rail').getByRole('button', { name: 'Calendar' }).click();
    await expect(page).toHaveURL(/calendar/);
    await expect(streaming(page)).toContainText('Working on');
    await page.getByTestId('ai-dock-layout').click();
    await page.getByTestId('ai-dock-mode-docked').click();
    await expect(streaming(page)).toContainText('Working on');
    await page.getByTestId('app-rail').getByRole('button', { name: 'Mail' }).click();
    await expect(page).toHaveURL(/mailbox/);
    await openNewMessage(page);
    await compose(page).getByRole('button', { name: 'Close', exact: true }).first().click();
    await expect(compose(page)).toHaveCount(0);
    await expect(streaming(page)).toContainText('Working on');
    await expect(input(page)).toHaveValue('a thought not sent yet');
    expect(model.aborted).toBe(0);

    finish();
    await expect(answers(page).last()).toHaveText(/Working on it\. Done\./);
    await expect(page.getByTestId('ai-chat-user')).toHaveCount(2);
  });

  test('the box sends on Enter, and an answer can be stopped, retried, regenerated, copied and cleared', async ({
    page,
    context,
    browserName,
  }) => {
    // (only Chromium lets a test read the clipboard back)
    const readsClipboard = browserName === 'chromium';
    if (readsClipboard) await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await enableAssistant(page, model);
    let count = 0;
    model.answer = ({ say, end }) => {
      count += 1;
      say(`Answer **number** ${count}.\n\n\`\`\`sh\nnpm test\n\`\`\``);
      end();
    };
    await navigateToMailbox(page);
    await launcher(page).click();

    // Nothing to send yet; Shift+Enter is a new line, Enter sends.
    await expect(page.getByTestId('ai-chat-send')).toBeDisabled();
    await input(page).fill('   ');
    await expect(page.getByTestId('ai-chat-send')).toBeDisabled();
    await input(page).fill('First line');
    await input(page).press('Shift+Enter');
    await page.keyboard.type('second line');
    await expect(input(page)).toHaveValue('First line\nsecond line');
    expect(model.requests).toHaveLength(0);
    // Enter while an input method is composing a word is not a send.
    await input(page).dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
    expect(model.requests).toHaveLength(0);
    await input(page).press('Enter');
    await expect(answers(page)).toHaveText(/Answer number 1\./);
    await expect(input(page)).toHaveValue('');
    await expect(page.getByTestId('ai-chat-user')).toHaveText(/First line\nsecond line/);

    // Copy the answer, and the code in it.
    await page.getByTestId('ai-chat-copy').click();
    await expect(page.getByTestId('ai-chat-copy')).toHaveText(/Copied/);
    const copied = () => page.evaluate(() => navigator.clipboard.readText());
    if (readsClipboard) expect(await copied()).toContain('Answer **number** 1.');
    await answers(page).getByRole('button', { name: 'Copy code' }).click();
    await expect(answers(page).getByRole('button', { name: 'Copied' })).toBeVisible();
    if (readsClipboard) expect(await copied()).toBe('npm test');

    // Regenerate asks the same question again and replaces the answer.
    await page.getByTestId('ai-chat-regenerate').click();
    await expect(answers(page)).toHaveText(/Answer number 2\./);
    await expect(answers(page)).toHaveCount(1);
    await expect(page.getByTestId('ai-chat-user')).toHaveCount(1);
    expect(model.requests.at(-1).body.messages.filter((m) => m.role === 'user')).toHaveLength(1);

    // A failure says so, with a way to try again that does not repeat the question.
    model.broken = true;
    await ask(page, 'Will this work?');
    await expect(page.getByTestId('ai-chat-error')).toContainText('the model crashed');
    await expect(page.getByTestId('ai-chat-send')).toBeVisible();
    model.broken = false;
    model.answer = ({ say, end }) => (say('It works now.'), end());
    await page.getByTestId('ai-chat-retry').click();
    await expect(answers(page).last()).toHaveText(/It works now\./);
    await expect(page.getByTestId('ai-chat-error')).toHaveCount(0);
    await expect(page.getByTestId('ai-chat-user')).toHaveCount(2);

    // Clear asks first.
    await page.getByTestId('ai-chat-clear').click();
    await expect(page.getByTestId('ai-chat-clear-confirm')).toBeVisible();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(answers(page)).toHaveCount(2);
    await page.getByTestId('ai-chat-clear').click();
    await page.getByTestId('ai-chat-clear-yes').click();
    await expect(answers(page)).toHaveCount(0);
    await expect(page.getByTestId('ai-chat-suggestions')).toBeVisible();
  });

  test('the newest text is followed until the user scrolls up to read', async ({ page }) => {
    await enableAssistant(page, model);
    let more;
    model.answer = ({ say, end }) => {
      say(Array.from({ length: 50 }, (_, line) => `Paragraph ${line + 1}.`).join('\n\n'));
      more = (last) => {
        say(`\n\n${Array.from({ length: 30 }, (_, line) => `More ${line + 1}.`).join('\n\n')}`);
        if (last) end();
      };
    };
    await navigateToMailbox(page);
    await launcher(page).click();
    await ask(page, 'Write a lot');
    const log = page.getByTestId('ai-chat-log');
    const atBottom = () =>
      log.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 4);
    await expect(streaming(page)).toContainText('Paragraph 50.');
    await expect.poll(atBottom).toBe(true);
    await expect(page.getByTestId('ai-chat-latest')).toHaveCount(0);

    // Scrolled up: more text arrives and the place does not move.
    await log.evaluate((el) => el.scrollTo({ top: 100 }));
    await expect(page.getByTestId('ai-chat-latest')).toBeVisible();
    more(false);
    await expect(streaming(page)).toContainText('More 30.');
    expect(await log.evaluate((el) => el.scrollTop)).toBe(100);
    // Stop is still in reach, wherever the conversation is scrolled to.
    await expect(page.getByTestId('ai-chat-stop')).toBeInViewport();

    await page.getByTestId('ai-chat-latest').click();
    await expect.poll(atBottom).toBe(true);
    await expect(page.getByTestId('ai-chat-latest')).toHaveCount(0);
    more(true);
    await expect(answers(page)).toContainText('More 30.');
    await expect.poll(atBottom).toBe(true);
  });

  test('Stop closes the connection: in the chat, a summary, catch-up, a rewrite and a subject', async ({
    page,
  }, testInfo) => {
    await enableAssistant(page, model);
    // A model that starts and never finishes.
    model.answer = ({ say }) => say('Dear Sam, ');
    await navigateToMailbox(page);
    const stopped = async (n) => {
      await expect.poll(() => model.aborted, { message: `request ${n} closed` }).toBe(n);
      expect(model.requests).toHaveLength(n);
    };

    // The chat.
    await launcher(page).click();
    await ask(page, 'Write to Sam');
    await expect(streaming(page)).toContainText('Dear Sam,');
    const stop = page.getByTestId('ai-chat-stop');
    await expect(stop).toHaveText(/Stop/);
    await expect(page.getByTestId('ai-chat-send')).toHaveCount(0);
    await stop.click();
    await stopped(1);
    await expect(page.getByTestId('ai-chat-send')).toBeVisible();
    await expect(answers(page)).toHaveText(/Dear Sam,/);
    await page.getByTestId('ai-chat-close').click();

    // Catch me up.
    await page.getByRole('button', { name: 'Catch me up' }).click();
    await expect.poll(() => model.requests.length).toBe(2);
    await page.getByTestId('ai-catch-up-stop').click();
    await stopped(2);
    await expect(page.getByTestId('ai-catch-up-stopped')).toBeVisible();
    await page.getByTestId('ai-catch-up-close').click();

    // A summary of the open message.
    await selectMessageBySubject(page, 'Welcome to Webmail');
    await waitForReaderToOpen(page, testInfo);
    await page.getByTestId('reader-ai-summarize').first().click();
    await expect.poll(() => model.requests.length).toBe(3);
    await page.getByTestId('ai-summary-stop').click();
    await stopped(3);
    await expect(page.getByTestId('ai-summary-stopped')).toBeVisible();
    await page.getByTestId('ai-summary-close').click();

    // A rewrite in a message, and a subject for it.
    await openNewMessage(page);
    await editorOf(page).click();
    await page.keyboard.type('pls send the report asap');
    await page.getByTestId('compose-ai').click();
    await page.getByTestId('compose-ai-improve').click();
    await expect.poll(() => model.requests.length).toBe(4);
    await expect(page.getByTestId('compose-ai-cancel')).toHaveText(/Stop/);
    await page.getByTestId('compose-ai-cancel').click();
    await stopped(4);
    await page.getByTestId('compose-ai-discard').click();
    await expect(editorOf(page)).toHaveText('pls send the report asap');

    await page.getByTestId('compose-ai-suggest-subject').click();
    await expect.poll(() => model.requests.length).toBe(5);
    await page.getByTestId('compose-ai-subject-stop').click();
    await stopped(5);
    await expect(page.getByTestId('compose-ai-subject-suggestion')).toHaveCount(0);
  });

  test('whatever way the text is cut up, it is drawn as the text it is', async ({ page }) => {
    await enableAssistant(page, model);
    const pause = () => new Promise((resolve) => setTimeout(resolve, 15));
    const scripts = {
      // One word to a line with a blank line after each, as some servers send.
      words: async ({ say, end }) => {
        for (const word of 'The meeting moved to Friday at ten , bring the report .'.split(' ')) {
          say(`${word}\n\n`);
          await pause();
        }
        end();
      },
      // Windows line endings, and bold cut in the middle of its marks.
      crlf: async ({ say, end }) => {
        for (const piece of ['Hi Sam,\r', '\n\r\nSee you *', '*Fri', 'day*', '*.\r\n']) {
          say(piece);
          await pause();
        }
        end();
      },
      // A list, a code block and a table, each cut mid-mark; and the events
      // themselves cut mid-JSON, three bytes to a packet for the first few.
      marks: async ({ say, raw, end }) => {
        const first = Buffer.from(frame('- on') + frame('e\n- **tw'));
        for (let at = 0; at < first.length; at += 3) {
          raw(first.subarray(at, at + 3));
          await pause();
        }
        for (const piece of [
          'o**\n\n``',
          '`js\nconst a = "<b>";\n``',
          '`\n\n| a | b |\n|--',
          '-|---|\n| 1 | 2 |\n\nDone [her',
          'e](https://example.com/x).',
        ]) {
          say(piece);
          await pause();
        }
        end();
      },
      // A model that thinks first, in tags cut across pieces.
      think: async ({ say, end }) => {
        say('<thi', 'nk>my secret plan: step one');
        await new Promise((resolve) => (scripts.goOn = resolve));
        say(' step two</th', 'ink>\n\nThe visible answer.');
        end();
      },
    };
    model.answer = (request) => scripts[request.body.messages.at(-1).content](request);
    await navigateToMailbox(page);
    await launcher(page).click();

    await ask(page, 'words');
    await expect(answers(page).last()).toContainText('report.');
    await expect(answers(page).last().locator('p')).toHaveText([
      'The meeting moved to Friday at ten, bring the report.',
    ]);

    await ask(page, 'crlf');
    await expect(answers(page).last()).toContainText('Friday');
    await expect(answers(page).last().locator('p')).toHaveText(['Hi Sam,', 'See you Friday.']);
    await expect(answers(page).last().locator('strong')).toHaveText('Friday');
    await expect(answers(page).last()).not.toContainText('*');

    await ask(page, 'marks');
    const marks = answers(page).last();
    await expect(marks).toContainText('Done here.');
    await expect(marks.locator('ul > li')).toHaveText(['one', 'two']);
    await expect(marks.locator('li strong')).toHaveText('two');
    await expect(marks.locator('pre code')).toHaveText('const a = "<b>";\n');
    await expect(marks.locator('td')).toHaveText(['1', '2']);
    const link = marks.getByRole('link', { name: 'here' });
    await expect(link).toHaveAttribute('href', 'https://example.com/x');
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');
    await expect(marks).not.toContainText('```');
    await expect(marks).not.toContainText('**');

    // While it thinks: "Thinking…", and none of the thought. After: the answer only.
    await ask(page, 'think');
    await expect(page.getByTestId('ai-chat-thinking')).toBeVisible();
    await expect(streaming(page)).not.toContainText('secret');
    await expect(page.getByTestId('ai-chat-stop')).toBeVisible();
    // (once the server has sent the first half of the thought)
    await expect.poll(() => typeof scripts.goOn).toBe('function');
    scripts.goOn();
    await expect(answers(page).last()).toHaveText(/The visible answer\./);
    await expect(panel(page)).not.toContainText('secret');
    await expect(panel(page)).not.toContainText('think>');
  });

  test('markup in an answer is text: nothing runs, nothing loads, and no request goes anywhere else', async ({
    page,
  }) => {
    await enableAssistant(page, model);
    const hosts = new Set();
    const posted = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
      hosts.add(url.host);
      if (url.host !== model.host) posted.push(request.postData() || '');
    });
    const dialogs = [];
    page.on('dialog', (dialog) => {
      dialogs.push(dialog.message());
      void dialog.dismiss();
    });
    const nasty = [
      '<script>window.__xss = 1</script>',
      '<img src=x onerror="window.__xss = 2">',
      '<img src="https://tracker.example.test/pixel.gif">',
      '![pixel](https://tracker.example.test/markdown.gif)',
      '<svg onload="window.__xss = 3"><script>window.__xss = 4</script></svg>',
      '<iframe src="https://tracker.example.test/frame"></iframe>',
      '<style>@import url(https://tracker.example.test/style.css);</style>',
      '<link rel="stylesheet" href="https://tracker.example.test/link.css">',
      '<a href="javascript:window.__xss = 5" onclick="window.__xss = 6">click me</a>',
      '[run me](javascript:alert(7)) and [data](data:text/html,<script>alert(8)</script>)',
      '<form action="https://tracker.example.test/form"><input name="q"><button>Go</button></form>',
      '<math><mtext><table><mglyph><style><img src=x onerror="window.__xss = 9"></style></mglyph></table></mtext></math>',
      '<video src="https://tracker.example.test/v.mp4" autoplay></video>',
      '<meta http-equiv="refresh" content="0;url=https://tracker.example.test/meta">',
      'A real link: [the site](https://example.com/page).',
    ].join('\n\n');
    model.answer = async ({ say, end }) => {
      // (cut small, so every half-written tag is drawn on the way)
      for (let at = 0; at < nasty.length; at += 7) {
        say(nasty.slice(at, at + 7));
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      end();
    };
    await navigateToMailbox(page);
    // The mailbox has settled; from here on only the assistant is at work.
    await page.waitForLoadState('networkidle');
    hosts.clear();
    await launcher(page).click();
    await ask(page, 'Show me');
    const answer = answers(page).last();
    await expect(answer).toContainText('A real link:');

    // Read, not run: the markup is there as text.
    await expect(answer).toContainText('<script>window.__xss = 1</script>');
    await expect(answer).toContainText('<img src=x onerror=');
    expect(await page.evaluate(() => window.__xss)).toBeUndefined();
    await expect(
      answer.locator(
        'script, img, svg, math, iframe, style, link, form, input, video, audio, object, embed, meta, base',
      ),
    ).toHaveCount(0);
    // The only links are ones to the web, opening apart from the app.
    const links = await answer
      .locator('a[href]')
      .evaluateAll((list) => list.map((a) => [a.getAttribute('href'), a.target, a.rel]));
    expect(links).toEqual([['https://example.com/page', '_blank', 'noopener noreferrer nofollow']]);
    await answer.getByText('run me').click();
    await answer.getByText('click me').click();
    expect(await page.evaluate(() => window.__xss)).toBeUndefined();
    expect(dialogs).toEqual([]);
    // No attribute a model wrote survives: no handlers, styles, ids or classes.
    expect(
      await answer.evaluate((el) =>
        [...el.querySelectorAll('*')].flatMap((node) =>
          [...node.attributes]
            .map((attr) => attr.name)
            .filter(
              (name) =>
                !['href', 'target', 'rel', 'start'].includes(name) &&
                // (the app's own wrappers, not the model's)
                !node.matches('.fe-ai-code, .fe-ai-copy, .sr-only, div[dir="auto"]'),
            ),
        ),
      ),
    ).toEqual([]);

    // The request went to the model the user chose, and nowhere else: not
    // to the addresses in the answer, and not to anyone's telemetry.
    await page.waitForLoadState('networkidle');
    // (the mailbox goes on talking to its own mail API and checking for an
    // update, assistant or not; none of that carries the question)
    const own = [new URL(page.url()).host, 'api.forwardemail.net', 'api.github.com'];
    expect([...hosts].filter((host) => !own.includes(host))).toEqual([model.host]);
    expect(posted.filter((body) => /Show me|__xss/.test(body))).toEqual([]);
    // And it carried nothing that names the software or the user.
    const { headers, path } = model.requests.at(-1);
    expect(path).toBe('/v1/chat/completions');
    expect(headers.cookie).toBeUndefined();
    expect(headers.referer).toBeUndefined();
    expect(headers.authorization).toBeUndefined();
    expect(headers['user-agent']).not.toMatch(/ai-sdk/i);
    expect(Object.keys(headers).filter((name) => /^x-|vercel|sdk|stainless/i.test(name))).toEqual(
      [],
    );
  });

  test('a question can be about the open message, text selected in it, or the draft being written', async ({
    page,
  }, testInfo) => {
    await enableAssistant(page, model);
    await navigateToMailbox(page);
    await selectMessageBySubject(page, 'Welcome to Webmail');
    await waitForReaderToOpen(page, testInfo);
    await launcher(page).click();
    const chip = page.getByTestId('ai-chat-focus');
    /** What the model was told with the last question, apart from the question. */
    const told = () => model.requests.at(-1).body.messages[0].content;
    const asked = async (question) => {
      const before = model.requests.length;
      await ask(page, question);
      await expect.poll(() => model.requests.length).toBeGreaterThan(before);
      await expect(page.getByTestId('ai-chat-send')).toBeVisible();
    };

    // The open message, by default.
    await expect(chip).toHaveAttribute('data-kind', 'message');
    await expect(chip).toContainText('Welcome to Webmail');
    await asked('Who wrote this?');
    expect(told()).toContain('The user has this message open');
    expect(told()).not.toContain('<draft>');
    expect(told()).not.toContain('selected this text');

    // Text selected in it takes over, and goes with the question.
    const email = page.frameLocator('iframe[title="Email content"]').first();
    await email.getByText('Welcome to the mocked inbox').click({ clickCount: 3 });
    await expect(chip).toHaveAttribute('data-kind', 'selection');
    await expect(chip).toContainText('the selected text');
    await asked('What does this mean?');
    expect(told()).toContain('The user selected this text');
    expect(told()).toMatch(/<email>\s*Welcome to the mocked inbox/);
    expect(told()).toContain('The user has this message open');

    // The user picks the message instead, or nothing at all.
    await page.getByTestId('ai-chat-about-message').click();
    await expect(chip).toHaveAttribute('data-kind', 'message');
    await expect(page.getByTestId('ai-chat-about-selection')).toBeVisible();
    await asked('And the message?');
    expect(told()).not.toContain('selected this text');
    await page.getByTestId('ai-chat-about-drop').click();
    await expect(chip).toHaveCount(0);
    await asked('And in general?');
    expect(told()).not.toContain('The user has this message open');
    expect(told()).not.toContain('selected this text');

    // A message being written: the draft is what a question is about.
    await openNewMessage(page);
    await compose(page).getByPlaceholder('Subject').fill('Quarterly report');
    await editorOf(page).click();
    await page.keyboard.type('Dear Sam, the report is late.');
    await expect(chip).toHaveAttribute('data-kind', 'draft');
    await expect(chip).toHaveText(/About:\s*your draft/);
    await expect(input(page)).toHaveAttribute('placeholder', 'Ask about your draft');
    await asked('Is my draft polite?');
    expect(told()).toMatch(/<draft>\s*Dear Sam, the report is late\.\s*<\/draft>/);
    expect(told()).toContain('"Quarterly report"');
    expect(told()).not.toContain('The user has this message open');
    // The draft as it is when the question is asked, not as it was.
    await editorOf(page).click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type(' Sorry about that.');
    await asked('And now?');
    expect(told()).toContain('the report is late. Sorry about that.');
    // The open message is still on offer, and the draft can be dropped.
    await page.getByTestId('ai-chat-about-message').click();
    await asked('Back to the message');
    expect(told()).toContain('The user has this message open');
    expect(told()).not.toContain('<draft>');
    await page.getByTestId('ai-chat-about-draft').click();
    await page.getByTestId('ai-chat-about-drop').click();
    await asked('Nothing in particular');
    expect(told()).not.toContain('<draft>');

    // The message closed: back to the open message.
    await compose(page).getByRole('button', { name: 'Close', exact: true }).first().click();
    await expect(compose(page)).toHaveCount(0);
    await expect(chip).not.toHaveAttribute('data-kind', 'draft');
    await expect(page.getByTestId('ai-chat-about-draft')).toHaveCount(0);
  });

  test('an answer is inserted into the message being written, as text, and Undo takes it back', async ({
    page,
  }) => {
    await enableAssistant(page, model);
    model.answer = ({ say, end }) => {
      say('Thanks **a lot** for the report [1].\n\n- first point\n- second point\n\n');
      say('<img src=x onerror="window.pwned = 1"> <script>window.pwned = 2</script>');
      end();
    };
    await navigateToMailbox(page);
    await launcher(page).click();
    await ask(page, 'Write a thank you');
    await expect(answers(page)).toContainText('second point');
    // Offered only while there is a message to put it in.
    const insert = page.getByTestId('ai-chat-insert');
    await expect(insert).toHaveCount(0);

    await openNewMessage(page);
    await editorOf(page).click();
    await page.keyboard.type('Hello Sam.');
    await page.keyboard.press('Enter');
    await expect(insert).toBeVisible();
    await insert.click();
    await expect(insert).toHaveText(/Inserted/);

    // Formatted as the composer formats what its own assistant writes; the
    // markup a model wrote is text, and the number that cites mail is left out.
    await expect(editorOf(page)).toContainText('Hello Sam.');
    await expect(editorOf(page)).toContainText('Thanks a lot for the report.');
    await expect(editorOf(page).locator('strong')).toHaveText('a lot');
    await expect(editorOf(page).locator('li')).toHaveText(['first point', 'second point']);
    await expect(editorOf(page)).toContainText('<img src=x onerror=');
    await expect(editorOf(page).locator('img, script')).toHaveCount(0);
    expect(await page.evaluate(() => window.pwned)).toBeUndefined();
    await expect(editorOf(page)).not.toContainText('[1]');

    // One step back takes all of it out again.
    await editorOf(page).click();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(editorOf(page)).not.toContainText('Thanks a lot');
    await expect(editorOf(page)).toContainText('Hello Sam.');

    // Minimised to its chip, the message is opened again first.
    await compose(page).getByLabel('Minimize to dock').last().click();
    await expect(compose(page)).toHaveCount(0);
    await expect(page.locator('.fe-minimized-drafts')).toBeVisible();
    await expect(insert).toBeVisible();
    await insert.click();
    await expect(compose(page)).toBeVisible();
    await expect(editorOf(page)).toContainText('Hello Sam.');
    await expect(editorOf(page)).toContainText('Thanks a lot for the report.');
    await expect(page.locator('.fe-minimized-drafts')).toHaveCount(0);
  });

  test('in a narrow list Catch me up gives the folder name its room, in German too', async ({
    page,
  }, testInfo) => {
    await enableAssistant(page, model);
    await page.addInitScript(() => {
      localStorage.setItem('webmail_language', 'de');
      // (the reading pane beside the list)
      localStorage.setItem('webmail_layout_mode', 'classic');
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await navigateToMailbox(page);
    // The list beside an open message.
    await selectMessageBySubject(page, 'Welcome to Webmail');
    await waitForReaderToOpen(page, testInfo);
    const button = page.getByTestId('ai-catch-up-button');
    await expect(button).toBeVisible();
    await expect(button).toHaveAccessibleName('Auf den Stand bringen');
    // The whole folder name shows: "Posteingang", not "Postei…".
    const title = page.getByTestId('list-title');
    await expect(title).toContainText('Posteingang');
    const cut = await title.evaluate((el) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let text = walker.nextNode();
      while (text && !text.textContent.trim()) text = walker.nextNode();
      const name = document.createRange();
      name.selectNodeContents(text);
      return name.getBoundingClientRect().right - el.getBoundingClientRect().right;
    });
    expect(cut).toBeLessThanOrEqual(0);
  });

  test("with Summarize in the reader's band, its buttons and folder stay on one row at 1280 px", async ({
    page,
  }, testInfo) => {
    await enableAssistant(page, model);
    // (the reading pane beside the list)
    await page.addInitScript(() => localStorage.setItem('webmail_layout_mode', 'classic'));
    await page.setViewportSize({ width: 1280, height: 720 });
    await navigateToMailbox(page);
    await selectMessageBySubject(page, 'Welcome to Webmail');
    await waitForReaderToOpen(page, testInfo);
    await expect(page.getByTestId('reader-ai-summarize')).toBeVisible();
    const reply = await boxOf(page.getByTestId('reader-header-reply'));
    const folder = await boxOf(page.locator('.fe-reader .fe-reader-folder').first());
    // Level with Reply, not wrapped under the buttons.
    expect(Math.abs(folder.y + folder.height / 2 - (reply.y + reply.height / 2))).toBeLessThan(4);
  });

  test('docked in a narrow window it lies over the right of the page; in a wider one the list header still fits', async ({
    page,
  }, testInfo) => {
    await enableAssistant(page, model);
    await page.setViewportSize({ width: 1000, height: 800 });
    await navigateToMailbox(page);
    await launcher(page).click();
    const rootWidth = async () => (await boxOf(page.locator('#mailbox-root'))).width;
    const before = await rootWidth();

    // Docking is offered at this width too.
    await page.getByTestId('ai-dock-layout').click();
    await expect(page.getByTestId('ai-dock-mode-docked')).toBeEnabled();
    await page.getByTestId('ai-dock-mode-docked').click();
    await expect(panel(page)).toHaveAttribute('data-mode', 'docked');
    let column = await boxOf(panel(page));
    expect(column.x + column.width).toBeCloseTo(1000, 0);
    expect(column.y).toBe(0);
    expect(column.height).toBeCloseTo(800, 0);
    // Over the page, which keeps its width, and usable there.
    expect(await rootWidth()).toBe(before);
    expect(await hits(page, 'ai-chat-panel', ...middle(column))).toBe(true);
    expect(await hits(page, 'ai-chat-panel', ...middle(await boxOf(input(page))))).toBe(true);
    // The page it leaves showing is wide enough to use.
    expect(column.x).toBeGreaterThanOrEqual(320);
    await dragBy(page, page.getByTestId('ai-dock-resizer'), -900, 0);
    expect((await boxOf(panel(page))).x).toBeGreaterThanOrEqual(320);
    await page.getByTestId('ai-dock-resizer').dblclick();
    // A message is written beside it, not under it.
    await openNewMessage(page);
    column = await boxOf(panel(page));
    const send = compose(page).getByRole('button', { name: 'Send', exact: true }).first();
    expect(await hits(page, 'compose-modal', ...middle(await boxOf(send)))).toBe(true);
    expect(await hits(page, 'compose-modal', ...middle(await boxOf(editorOf(page))))).toBe(true);
    await compose(page).getByRole('button', { name: 'Close', exact: true }).first().click();

    await page.reload();
    await expect(panel(page)).toHaveAttribute('data-mode', 'docked');
    expect(await rootWidth()).toBe(before);

    // From 1280 px the page is pushed aside, and the list's title row holds
    // all of its buttons: none is cut off or pushed under the column.
    for (const width of [1280, 1366, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(panel(page)).toHaveAttribute('data-mode', 'docked');
      column = await boxOf(panel(page));
      const root = await boxOf(page.locator('#mailbox-root'));
      expect(root.x + root.width, `${width}: pushed`).toBeLessThanOrEqual(column.x + 1);
      const toolbar = page.locator('.fe-list-toolbar').first();
      const bar = await boxOf(toolbar);
      const buttons = await toolbar.locator('button:visible').all();
      expect(buttons.length, `${width}`).toBeGreaterThan(5);
      for (const button of buttons) {
        const box = await boxOf(button);
        expect(box.x, `${width}: inside the row`).toBeGreaterThanOrEqual(bar.x - 1);
        expect(box.x + box.width, `${width}: inside the row`).toBeLessThanOrEqual(
          bar.x + bar.width + 1,
        );
        expect(
          await button.evaluate(
            (el, [x, y]) => el.contains(document.elementFromPoint(x, y)),
            middle(box),
          ),
          `${width}: not covered`,
        ).toBe(true);
      }
      await expect(toolbar.getByPlaceholder(/Search/)).toBeVisible();
      expect((await boxOf(toolbar.getByPlaceholder(/Search/))).width, `${width}`).toBeGreaterThan(
        60,
      );
      await expect(page.getByTestId('ai-catch-up-button')).toHaveAccessibleName('Catch me up');
    }
    // With a message open beside the column, its actions are all in reach too.
    await selectMessageBySubject(page, 'Welcome to Webmail');
    await waitForReaderToOpen(page, testInfo);
    column = await boxOf(panel(page));
    const more = page.getByRole('button', { name: 'Message actions' }).first();
    const moreBox = await boxOf(more);
    expect(moreBox.x + moreBox.width).toBeLessThanOrEqual(column.x);
  });
});

test.describe('on a phone', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    // The phone projects run only the specs their list names; a narrow
    // window on the desktop project draws the same layout.
    if (!isMobileProject(testInfo)) await page.setViewportSize({ width: 390, height: 800 });
  });

  test("the button stays clear of the tasks list's Add field", async ({ page }) => {
    await enableAssistant(page, model);
    await navigateToMailbox(page);
    await page.goto('/tasks');
    const field = page.locator('.fe-tasks-add').getByTestId('tasks-quick-add');
    await expect(field).toBeVisible({ timeout: 15_000 });
    const add = await boxOf(field.locator('..'));
    const button = await boxOf(launcher(page));
    // Above the field, so its Add button is not under it.
    expect(button.y + button.height).toBeLessThanOrEqual(add.y);

    // Back in the mailbox it is down in its corner again: the Tasks page is
    // only hidden, and its field must not hold the button up there.
    await page.locator('#tasks-root').getByRole('button', { name: 'Back' }).click();
    const bar = await boxOf(page.locator('.fe-mobile-tabbar'));
    await expect
      .poll(async () => {
        const { y, height } = await boxOf(launcher(page));
        return bar.y - (y + height);
      })
      .toBeLessThanOrEqual(24);
  });

  test('the button floats above the tab bar, and the panel is a sheet that minimises and comes back', async ({
    page,
  }) => {
    await enableAssistant(page, model);
    let finish;
    model.answer = ({ say, end }) => {
      say('On its way');
      finish = () => {
        say(', and here.');
        end();
      };
    };
    await navigateToMailbox(page);
    const view = page.viewportSize();
    const bar = await boxOf(page.locator('.fe-mobile-tabbar'));
    const button = await boxOf(launcher(page));
    // In the bottom right corner, above the tab bar, covering none of it.
    expect(button.y + button.height).toBeLessThanOrEqual(bar.y);
    expect(view.width - (button.x + button.width)).toBeLessThanOrEqual(24);
    expect(await hits(page, 'ai-chat-button', ...middle(button))).toBe(true);
    expect(button.width).toBeGreaterThanOrEqual(44);

    await launcher(page).click();
    await expect(panel(page)).toHaveAttribute('data-mode', 'sheet');
    const sheet = await boxOf(panel(page));
    expect(sheet.x).toBe(0);
    expect(sheet.width).toBe(view.width);
    expect(sheet.y + sheet.height).toBeCloseTo(view.height, 0);
    // No window controls on a phone: just a clear way to close.
    await expect(page.getByTestId('ai-dock-layout')).toHaveCount(0);
    await expect(page.getByTestId('ai-dock-grip-se')).toHaveCount(0);
    expect(
      await hits(page, 'ai-chat-close', ...middle(await boxOf(page.getByTestId('ai-chat-close')))),
    ).toBe(true);
    // (a disabled Send takes no pointer at all)
    await input(page).fill('x');
    expect(
      await hits(page, 'ai-chat-send', ...middle(await boxOf(page.getByTestId('ai-chat-send')))),
    ).toBe(true);

    await ask(page, 'Anything new?');
    await expect(streaming(page)).toContainText('On its way');
    await input(page).fill('next question');
    await page.getByTestId('ai-chat-close').click();
    await expect(panel(page)).toHaveCount(0);
    await expect(launcher(page)).toBeVisible();

    // A message is written while the assistant works; the button waits above
    // the bottom corner of its text, on none of its buttons.
    await page.locator('.fe-mobile-tabbar').getByRole('button', { name: 'Compose' }).click();
    await expect(compose(page)).toBeVisible();
    await editorOf(page).click();
    await page.keyboard.type('Written on a phone.');
    await expect(editorOf(page)).toHaveText('Written on a phone.');
    const over = await boxOf(launcher(page));
    expect(await hits(page, 'ai-chat-button', ...middle(over))).toBe(true);
    const controls = await compose(page).locator('button:visible').all();
    expect(controls.length).toBeGreaterThan(3);
    for (const control of controls) {
      const box = await boxOf(control);
      if (!(await control.isEnabled())) continue;
      expect(await hits(page, 'compose-modal', ...middle(box)), 'not under the button').toBe(true);
    }

    // Back to the assistant, over the message: everything is as it was left.
    await launcher(page).click();
    await expect(panel(page)).toBeVisible();
    expect(await hits(page, 'ai-chat-panel', ...middle(await boxOf(panel(page))))).toBe(true);
    await expect(streaming(page)).toContainText('On its way');
    await expect(input(page)).toHaveValue('next question');
    finish();
    await expect(answers(page).last()).toHaveText(/On its way, and here\./);
    await page.getByTestId('ai-chat-close').click();
    await expect(editorOf(page)).toHaveText('Written on a phone.');
    expect(model.aborted).toBe(0);
  });
});
