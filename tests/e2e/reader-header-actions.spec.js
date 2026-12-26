import { expect, test } from '@playwright/test';
import {
  isMobileProject,
  setupAuthenticatedMailbox,
  turnOffLayoutPreview,
} from '../fixtures/mailbox-helpers.js';
import {
  buildMessage,
  installMailServer,
  installMockSocket,
  openMailbox,
  row,
} from '../fixtures/state-helpers.js';

// Settings > Appearance > Layout > Customize message view chooses the quick
// action buttons shown with a message: beside the folder badge in Classic, in
// the bar above the message in Full Screen. Whatever is left out stays in the
// "…" menu.

const DEFAULTS = ['reply', 'archive', 'delete', 'toggleRead', 'move', 'star'];

function seedMessages() {
  return [
    buildMessage(1),
    buildMessage(2, { subject: 'Quarterly report' }),
    buildMessage(3, { subject: 'Team lunch' }),
    // One conversation of two messages
    buildMessage(5, { subject: 'Re: Trip plans', thread_id: 'thread-trip' }),
    buildMessage(6, { subject: 'Trip plans', thread_id: 'thread-trip' }),
  ];
}

// Classic keeps the list beside the reader, and has no full-screen toolbar,
// so the header is the only row of buttons.
async function useClassicLayout(page) {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('webmail_layout_mode', 'classic');
    } catch {
      // sandboxed frame
    }
  });
}

async function useHeaderActions(page, actions) {
  await page.addInitScript((value) => {
    try {
      localStorage.setItem('webmail_reader_header_actions', value);
    } catch {
      // sandboxed frame
    }
  }, JSON.stringify(actions));
}

const reader = (page) => page.locator('.fe-reader');
const headerButton = (page, id) => page.getByTestId(`reader-header-${id}`);
const settingBox = (page, id) => page.getByTestId(`reader-header-action-${id}`);

async function openRow(page, subject) {
  await row(page, subject).click();
  await expect(reader(page).getByText(subject).first()).toBeVisible();
}

test.describe('Message view quick actions', () => {
  let server;

  test.beforeEach(async ({ page }, testInfo) => {
    test.skip(isMobileProject(testInfo), 'Desktop reader and settings layout');
    await setupAuthenticatedMailbox(page);
    await installMockSocket(page);
    await useClassicLayout(page);
    server = await installMailServer(page, { messages: seedMessages() });
  });

  test('by default Classic shows Reply, Archive, Delete, Mark read, Move and Star', async ({
    page,
  }) => {
    await turnOffLayoutPreview(page);
    await openMailbox(page, 'Message 0001');
    await openRow(page, 'Quarterly report');
    for (const id of DEFAULTS) await expect(headerButton(page, id)).toBeVisible();
  });

  for (const layout of ['classic', 'full', 'split']) {
    test(`the row takes up what is in the menu as far as there is room (${layout})`, async ({
      page,
    }) => {
      // (split: the message under the list, as wide as the window)
      if (layout !== 'split') await turnOffLayoutPreview(page);
      if (layout !== 'classic')
        await page.addInitScript((mode) => {
          try {
            localStorage.setItem('webmail_layout_mode', mode === 'full' ? 'full' : 'horizontal');
          } catch {
            // sandboxed frame
          }
        }, layout);
      await page.setViewportSize({ width: 1700, height: 900 });
      await openMailbox(page, 'Message 0001');
      await openRow(page, 'Quarterly report');

      const measure = () =>
        page.evaluate(() => {
          const shown = [...document.querySelectorAll('[data-testid^="reader-header-"]')].filter(
            (el) => el.tagName === 'BUTTON' && el.getBoundingClientRect().width > 0,
          );
          const boxes = shown.map((el) => el.getBoundingClientRect());
          const pane = document.querySelector('.fe-reader').getBoundingClientRect();
          return {
            ids: shown.map((el) => el.dataset.testid.replace('reader-header-', '')),
            // One line, inside the pane, none over another
            oneLine: new Set(boxes.map((b) => Math.round(b.top + b.height / 2))).size === 1,
            inside: boxes.every((b) => b.left >= pane.left - 1 && b.right <= pane.right + 1),
            apart: boxes.every((b, i) => !i || b.left >= boxes[i - 1].right - 1),
          };
        });
      const counts = [];
      for (const width of [1700, 1440, 1280, 1100, 960]) {
        await page.setViewportSize({ width, height: 900 });
        await page.waitForTimeout(250);
        const { ids, ...rest } = await measure();
        expect(rest, `${width}: ${ids}`).toEqual({ oneLine: true, inside: true, apart: true });
        counts.push(ids.length);
      }
      // More room, more buttons.
      expect(counts).toEqual([...counts].sort((a, b) => b - a));
      if (layout !== 'classic') expect(counts[0]).toBeGreaterThanOrEqual(13);

      // They do what the menu does.
      await page.setViewportSize({ width: 1700, height: 900 });
      if (layout !== 'classic') {
        await headerButton(page, 'label').click();
        await expect(page.getByRole('menu')).toContainText('New label');
        await page.keyboard.press('Escape');
        await headerButton(page, 'blockSender').click();
        await expect(page.getByRole('dialog')).toContainText(/block/i);
      }
    });
  }

  test('chosen in Settings, Archive and Report spam appear and Archive archives the message', async ({
    page,
  }) => {
    await turnOffLayoutPreview(page);
    await page.goto('/');
    await page.goto('/mailbox/settings#appearance');
    // Collapsed under Layout until opened
    await expect(settingBox(page, 'reply')).toHaveCount(0);
    await page.getByTestId('customize-message-view-toggle').click();
    await expect(settingBox(page, 'reply')).toHaveAttribute('data-state', 'checked');
    await settingBox(page, 'reportSpam').click();
    await settingBox(page, 'delete').click();
    await expect(settingBox(page, 'reportSpam')).toHaveAttribute('data-state', 'checked');
    await expect(settingBox(page, 'delete')).toHaveAttribute('data-state', 'unchecked');

    // Kept across a reload.
    await page.reload();
    await page.getByTestId('customize-message-view-toggle').click();
    for (const id of ['reply', 'archive', 'reportSpam', 'move']) {
      await expect(settingBox(page, id)).toHaveAttribute('data-state', 'checked');
    }
    await expect(settingBox(page, 'delete')).toHaveAttribute('data-state', 'unchecked');

    await openMailbox(page, 'Message 0001');
    await openRow(page, 'Quarterly report');
    for (const [id, name] of [
      ['reply', /^Reply/],
      ['archive', 'Archive'],
      ['reportSpam', 'Report spam'],
      ['move', 'Move to'],
    ]) {
      await expect(headerButton(page, id)).toBeVisible();
      await expect(headerButton(page, id)).toHaveAccessibleName(name);
    }
    await expect(headerButton(page, 'delete')).toHaveCount(0);

    await headerButton(page, 'archive').click();
    await expect.poll(() => server.get('msg-2').folder_path).toBe('Archive');
  });

  test('Move to in the header moves the open message to the folder picked', async ({ page }) => {
    await turnOffLayoutPreview(page);
    await useHeaderActions(page, ['move']);
    await openMailbox(page, 'Message 0001');
    await openRow(page, 'Team lunch');
    await headerButton(page, 'move').click();
    await page.getByRole('menuitem', { name: 'Trash' }).click();
    await expect.poll(() => server.get('msg-3').folder_path).toBe('Trash');
  });

  test('Archive in the header archives a whole conversation', async ({ page }) => {
    await useHeaderActions(page, ['archive']);
    await openMailbox(page, 'Message 0001');
    await row(page, 'Trip plans').click();
    await expect(reader(page).getByText('Trip plans').first()).toBeVisible();
    await headerButton(page, 'archive').click();
    await expect.poll(() => server.get('msg-5').folder_path).toBe('Archive');
    await expect.poll(() => server.get('msg-6').folder_path).toBe('Archive');
  });

  test('Archive works again on the message the reader moves to after an archive', async ({
    page,
  }) => {
    await useHeaderActions(page, ['archive']);
    await openMailbox(page, 'Message 0001');
    await openRow(page, 'Quarterly report');
    await headerButton(page, 'archive').click();
    await expect.poll(() => server.get('msg-2').folder_path).toBe('Archive');

    // The reader moves on to the next message; its Archive must act on it.
    await expect(reader(page).getByText('Team lunch').first()).toBeVisible();
    await headerButton(page, 'archive').click();
    await expect.poll(() => server.get('msg-3').folder_path).toBe('Archive');
  });

  test('Archive acts on the message the list opened by itself, not the last one clicked', async ({
    page,
  }) => {
    await useHeaderActions(page, ['archive']);
    await openMailbox(page, 'Message 0001');
    await openRow(page, 'Quarterly report');

    // Leave and come back: Classic opens the first message by itself, without
    // a click, so the last conversation clicked can stay selected behind it.
    await page.locator('[data-testid="folder-item"][data-folder-path="Archive"] > button').click();
    await page.locator('[data-testid="folder-item"][data-folder-path="INBOX"] > button').click();
    await expect(reader(page).getByText('Message 0001').first()).toBeVisible();

    await headerButton(page, 'archive').click();
    await expect.poll(() => server.get('msg-1').folder_path).toBe('Archive');
    expect(server.get('msg-2').folder_path).toBe('INBOX');
  });

  test('Archive acts on the message Classic opens by itself on load', async ({ page }) => {
    await useHeaderActions(page, ['archive']);
    await openMailbox(page, 'Message 0001');
    // No click: Classic opens the newest message, and no row is selected.
    await expect(reader(page).getByText('Message 0001').first()).toBeVisible();

    await headerButton(page, 'archive').click();
    await expect.poll(() => server.get('msg-1').folder_path).toBe('Archive');
    await expect(row(page, 'Message 0001')).toHaveCount(0);
  });

  test('in Full Screen the chosen buttons make up the one bar above the message', async ({
    page,
  }) => {
    // Runs after beforeEach's Classic script, so Full Screen wins
    await page.addInitScript(() => {
      try {
        localStorage.setItem('webmail_layout_mode', 'full');
      } catch {
        // sandboxed frame
      }
    });
    await useHeaderActions(page, ['reply', 'archive', 'reportSpam']);
    await openMailbox(page, 'Message 0001');
    await openRow(page, 'Quarterly report');
    const bar = page.locator('.fe-reader-toolbar');
    await expect(bar).toBeVisible();
    await expect(bar.getByRole('button', { name: 'Back to list' })).toBeVisible();
    for (const id of ['reply', 'archive', 'reportSpam']) {
      // Once, in the bar; not again beside the folder badge
      await expect(headerButton(page, id)).toHaveCount(1);
      await expect(bar.getByTestId(`reader-header-${id}`)).toBeVisible();
    }
    // Left out: not in the bar
    await expect(bar.getByRole('button', { name: /^Delete/ })).toHaveCount(0);
    await expect(bar.getByRole('button', { name: /^Mark (read|unread)$/ })).toHaveCount(0);

    await headerButton(page, 'archive').click();
    await expect.poll(() => server.get('msg-2').folder_path).toBe('Archive');
  });

  test('an action left out of the header is still in the … menu', async ({ page }) => {
    // Reply turned off, Archive on
    await useHeaderActions(page, ['archive']);
    await openMailbox(page, 'Message 0001');
    await openRow(page, 'Quarterly report');
    await expect(headerButton(page, 'archive')).toBeVisible();
    await expect(headerButton(page, 'reply')).toHaveCount(0);
    await expect(headerButton(page, 'reportSpam')).toHaveCount(0);

    await reader(page).getByRole('button', { name: 'Message actions' }).click();
    await expect(page.getByTestId('action-menu-reply')).toBeVisible();
    await expect(page.getByTestId('action-menu-report-spam')).toBeVisible();
  });

  // With every button chosen, a narrow Classic reader left the subject a
  // column one word wide beside them, the folder badge over its first word.
  test('in a narrow Classic reader the buttons take a row above the subject', async ({ page }) => {
    await turnOffLayoutPreview(page);
    await page.setViewportSize({ width: 1000, height: 800 });
    await useHeaderActions(page, [
      'reply',
      'replyAll',
      'forward',
      'archive',
      'reportSpam',
      'delete',
      'toggleRead',
      'move',
      'star',
    ]);
    await openMailbox(page, 'Message 0001');
    await openRow(page, 'Quarterly report');
    const subject = await reader(page).locator('.fe-reader-subject').boundingBox();
    const head = await reader(page).locator('.fe-reader-head').boundingBox();
    const folder = await reader(page).locator('.fe-reader-folder').boundingBox();
    for (const id of ['reply', 'star']) {
      const button = await headerButton(page, id).boundingBox();
      expect(button.y + button.height).toBeLessThanOrEqual(subject.y);
    }
    expect(folder.y + folder.height).toBeLessThanOrEqual(subject.y);
    // (the subject's column has the header's width and the subject one line;
    // the text's own width depends on the platform's font)
    const column = await reader(page).locator('.fe-reader-subject').locator('..').boundingBox();
    expect(column.width).toBeGreaterThan(head.width / 2);
    expect(subject.height).toBeLessThan(40);
  });

  // Tailwind's base styles leave buttons with the arrow; a button reads as
  // one by the hand over it, a disabled one keeps the arrow.
  test('buttons show the pointing hand, a disabled one the arrow', async ({ page }) => {
    await openMailbox(page, 'Message 0001');
    await openRow(page, 'Quarterly report');
    const cursor = (locator) => locator.evaluate((el) => getComputedStyle(el).cursor);
    expect(await cursor(headerButton(page, 'delete'))).toBe('pointer');
    expect(await cursor(reader(page).getByRole('button', { name: 'Message actions' }))).toBe(
      'pointer',
    );
    const disabled = await page.evaluate(() => {
      const button = document.createElement('button');
      button.disabled = true;
      document.body.append(button);
      const value = getComputedStyle(button).cursor;
      button.remove();
      return value;
    });
    // (Firefox computes the arrow of a plain button as "auto")
    expect(['default', 'auto']).toContain(disabled);
  });
});
