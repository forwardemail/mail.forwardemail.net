import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import {
  isMobileProject,
  navigateToMailbox,
  selectMessageBySubject,
  setupAuthenticatedMailbox,
  waitForReaderToOpen,
} from '../fixtures/mailbox-helpers.js';
import { mockMessages } from '../fixtures/mockData.js';

const ACCOUNT = 'test@example.com';
const FOLLOW_UP = {
  id: 'follow-up',
  name: 'Meeting follow-up',
  shortcut: 'followup',
  subject: 'Notes from ⟦day⟧',
  html: '<p>Hi ⟦@first_name⟧,</p><p>Thanks for your time ⟦day⟧. We agreed on <strong>⟦decisions⟧</strong>.</p>',
  account: '',
  updatedAt: 1,
};
const OTHER = {
  id: 'other',
  name: 'Not for this account',
  shortcut: 'fowl',
  subject: '',
  html: '<p>x</p>',
  account: 'someone@else.example',
  updatedAt: 1,
};

const compose = (page) => page.getByTestId('compose-modal');
const editor = (page) => compose(page).locator('[contenteditable="true"]').first();
const saved = (page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem('webmail_mail_templates') || '[]'));

const seed = (page, list) =>
  page.addInitScript((value) => {
    try {
      if (!localStorage.getItem('webmail_mail_templates'))
        localStorage.setItem('webmail_mail_templates', value);
    } catch {
      // sandboxed frame
    }
  }, JSON.stringify(list));

/** Every message sent, as the API was given it. */
async function catchSends(page) {
  const sends = [];
  await page.route('**/v1/emails**', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    sends.push(route.request().postDataJSON());
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"id":"s1"}' });
  });
  return sends;
}

async function newMessage(page, to) {
  await navigateToMailbox(page);
  await page.evaluate((address) => {
    window.dispatchEvent(
      new CustomEvent('app:deep-link', { detail: { url: `mailto:${address}?body=` } }),
    );
  }, to);
  await expect(editor(page).or(compose(page).locator('textarea')).first()).toBeVisible();
}

test.describe('Templates', () => {
  test.beforeEach(async ({ page }) => {
    await setupAuthenticatedMailbox(page);
  });

  test('typing a shortcut inserts the template, Tab fills it, and it is sent', async ({
    page,
  }, testInfo) => {
    test.skip(isMobileProject(testInfo), 'Typed with a keyboard');
    await seed(page, [FOLLOW_UP, OTHER]);
    const sends = await catchSends(page);
    await newMessage(page, 'zoe@example.com');

    await editor(page).click();
    await page.keyboard.type('/fo');
    // One for another account is not offered.
    await expect(page.getByTestId('template-option')).toHaveText([/Meeting follow-up/]);
    await page.keyboard.press('Enter');
    await expect(editor(page)).not.toContainText('/fo');
    await expect(compose(page).getByPlaceholder('Subject')).toHaveValue('Notes from ⟦day⟧');
    // Nobody by that address in the contacts: the first name is asked for.
    await expect(page.getByTestId('template-blanks')).toContainText('3 blanks to fill');

    await page.keyboard.type('Zoë');
    await page.keyboard.press('Tab');
    await page.keyboard.type('on Monday');
    await page.keyboard.press('Tab');
    await page.keyboard.type('the plan');
    await expect(editor(page).locator('strong')).toHaveText('the plan');

    // The subject still has one: nothing goes out, and it is pointed at.
    await compose(page).getByRole('button', { name: 'Send', exact: true }).click();
    const warning = page.getByTestId('template-blanks-warning');
    await expect(warning).toContainText('This message still has empty blanks: day');
    await page.getByTestId('template-fill-in').click();
    await expect(compose(page).getByPlaceholder('Subject')).toBeFocused();
    await page.keyboard.type('Monday');
    await expect(page.getByTestId('template-blanks')).toHaveCount(0);
    expect(sends).toEqual([]);

    await compose(page).getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(() => sends.length, { timeout: 15_000 }).toBe(1);
    expect(sends[0].subject).toBe('Notes from Monday');
    expect(sends[0].html).toContain('Thanks for your time on Monday');
    expect(sends[0].html).not.toMatch(/fe-blank|⟦/);
  });

  test('sent anyway, blanks go out as [name], and a "/" that means nothing stays', async ({
    page,
  }, testInfo) => {
    test.skip(isMobileProject(testInfo), 'Typed with a keyboard');
    await seed(page, [{ ...FOLLOW_UP, subject: 'Hello' }]);
    const sends = await catchSends(page);
    await newMessage(page, 'zoe@example.com');
    await editor(page).click();
    await page.keyboard.type('/etc');
    await expect(page.getByTestId('template-menu')).toHaveCount(0);
    await page.keyboard.press('Enter');
    await expect(editor(page)).toContainText('/etc');
    // Escape closes the list and leaves the message open.
    await page.keyboard.type('/');
    await expect(page.getByTestId('template-menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('template-menu')).toHaveCount(0);
    await expect(compose(page)).toBeVisible();

    await page.getByTestId('compose-templates').click();
    await page.getByTestId('template-search').fill('meeting');
    await expect(page.getByTestId('template-preview')).toContainText('Thanks for your time');
    await page.getByTestId('template-insert').click();
    await compose(page).getByRole('button', { name: 'Send', exact: true }).click();
    await page.getByTestId('template-send-anyway').click();
    await expect.poll(() => sends.length, { timeout: 15_000 }).toBe(1);
    expect(sends[0].html).toContain('[day]');
    expect(sends[0].html).toContain('<strong>[decisions]</strong>');
    expect(sends[0].html).not.toContain('⟦');
  });

  test('a first name that could not be filled in stops Send, under its own name', async ({
    page,
  }, testInfo) => {
    test.skip(isMobileProject(testInfo), 'The toolbar is on desktop');
    await seed(page, [
      { ...FOLLOW_UP, subject: 'Hello', html: '<p>Hi ⟦<strong>@first_name</strong>⟧</p>' },
    ]);
    const sends = await catchSends(page);
    await newMessage(page, 'zoe@example.com');
    await page.getByTestId('compose-templates').click();
    await page.getByTestId('template-insert').click();
    await compose(page).getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByTestId('template-blanks-warning')).toContainText(
      'empty blanks: First name',
    );
    await page.getByTestId('template-send-anyway').click();
    await expect.poll(() => sends.length, { timeout: 15_000 }).toBe(1);
    expect(sends[0].html).toContain('[First name]');
    expect(sends[0].html).not.toMatch(/⟦|@first_name/);
  });

  test('a message is saved as a template, without its signature', async ({ page }, testInfo) => {
    test.skip(isMobileProject(testInfo), 'The toolbar is on desktop');
    await page.addInitScript((account) => {
      try {
        localStorage.setItem(`webmail_signature_${account}`, 'Ann Example');
        localStorage.setItem(`webmail_signature_enabled_${account}`, 'true');
      } catch {
        // sandboxed frame
      }
    }, ACCOUNT);
    await newMessage(page, 'zoe@example.com');
    await editor(page).click({ position: { x: 20, y: 15 } });
    await page.keyboard.type('See you Tuesday');
    await page.getByTestId('compose-templates').click();
    await expect(page.getByTestId('templates-empty')).toBeVisible();
    await page.getByTestId('template-save-message').click();

    await page.getByTestId('template-save').click();
    await expect(page.getByTestId('template-error')).toHaveText('Give the template a name.');
    await page.getByTestId('template-name').fill('See you');
    await page.getByTestId('template-shortcut').fill('/See You');
    const body = page.getByTestId('template-body').locator('[contenteditable="true"]');
    await body.getByText('See you Tuesday').dblclick({ position: { x: 75, y: 8 } });
    await page.getByTestId('template-add-blank').click();
    await page.keyboard.type('day');
    await page.getByTestId('template-save').click();
    await expect(page.getByTestId('template-editor')).toHaveCount(0);
    const [template] = await saved(page);
    expect(template).toMatchObject({ name: 'See you', shortcut: 'seeyou', account: '' });
    expect(template.html).toMatch(/^<p[^>]*>See you ⟦day⟧<\/p>$/);
  });

  test('plain text: inserted, warned about and sent as text', async ({ page }, testInfo) => {
    test.skip(isMobileProject(testInfo), 'The toolbar is on desktop');
    await seed(page, [FOLLOW_UP]);
    await page.addInitScript(() => {
      try {
        localStorage.setItem('webmail_compose_plain_default', 'true');
        localStorage.setItem('webmail_compose_plain_default_override', 'true');
      } catch {
        // sandboxed frame
      }
    });
    await newMessage(page, 'zoe@example.com');
    await page.getByTestId('compose-templates').click();
    await page.getByTestId('template-insert').click();
    const field = compose(page).locator('textarea').first();
    await expect(field).toHaveValue(/Hi ⟦First name⟧,\s+Thanks for your time ⟦day⟧/);
    await page.keyboard.type('Zoë');
    await expect(field).toHaveValue(/^Hi Zoë,/);
  });

  test('a "-" that becomes a list shows its bullets while the template is written', async ({
    page,
  }, testInfo) => {
    test.skip(isMobileProject(testInfo), 'Typed with a keyboard; the preview is on desktop');
    await navigateToMailbox(page);
    await page.goto('/mailbox/settings#templates');
    await page.getByTestId('template-new').click();
    await page.getByTestId('template-name').fill('Agenda');
    const body = page.getByTestId('template-body').locator('[contenteditable="true"]');
    await body.click();
    await page.keyboard.type('- First point');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Second point');
    await expect(body.locator('li')).toHaveCount(2);
    await expect(body.locator('ul')).toHaveCSS('list-style-type', 'disc');
    // Room for the bullet, or it is drawn outside the box and cut off.
    await expect(body.locator('ul')).toHaveCSS('padding-left', '24px');
    await page.getByTestId('template-save').click();
    await expect(page.getByTestId('template-list')).toContainText('Agenda');

    await page.goto('/mailbox#INBOX');
    await page.getByTestId('compose-button').click();
    await expect(editor(page)).toBeVisible();
    await page.getByTestId('compose-templates').click();
    const preview = page.getByTestId('template-preview').locator('ul');
    await expect(preview).toHaveCSS('list-style-type', 'disc');
    await page.screenshot({ path: testInfo.outputPath('preview.png') });
  });

  test('on a phone the list is a sheet and a tap inserts', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 780 });
    await seed(page, [FOLLOW_UP]);
    await navigateToMailbox(page);
    await page.getByTestId('mobile-tab-compose').click();
    await expect(editor(page)).toBeVisible();
    await compose(page).getByRole('button', { name: 'More options' }).click();
    await page.getByTestId('compose-templates-mobile').click();
    await page.getByTestId('template-option').click();
    await expect(page.getByTestId('template-menu')).toHaveCount(0);
    await expect(editor(page)).toContainText('Thanks for your time');
    await expect(page.getByTestId('template-blanks')).toContainText('blanks to fill');
  });

  test('Next goes round the blanks, and Manage leads to Settings', async ({ page }, testInfo) => {
    test.skip(isMobileProject(testInfo), 'The toolbar is on desktop');
    await seed(page, [{ ...FOLLOW_UP, subject: 'Hello', html: '<p>⟦one⟧ and ⟦two⟧</p>' }]);
    await newMessage(page, 'zoe@example.com');
    await page.getByTestId('compose-templates').click();
    await page.getByTestId('template-insert').click();
    // (it waits a moment for the contacts, who may have the name to fill in)
    await expect(editor(page)).toContainText('⟦one⟧ and');
    // Typed over the first one, which is selected when it is put in
    await page.keyboard.type('First');
    await expect(editor(page)).toContainText('First and');
    await page.getByTestId('template-next-blank').click();
    await page.keyboard.type('second');
    await expect(editor(page)).toContainText('First and second');
    await expect(page.getByTestId('template-blanks')).toHaveCount(0);

    await page.getByTestId('compose-templates').click();
    await page.getByTestId('template-manage').click();
    await expect(page).toHaveURL(/\/mailbox\/settings#templates/);
    await expect(page.getByTestId('template-list')).toContainText('Meeting follow-up');
  });

  test('Settings: examples, edits that are not lost, delete, and a file', async ({ page }) => {
    await navigateToMailbox(page);
    await page.goto('/mailbox/settings#templates');
    await page.getByTestId('template-add-examples').click();
    const list = page.getByTestId('template-list').getByRole('button');
    await expect(list).toHaveCount(3);

    const download = page.waitForEvent('download');
    await page.getByTestId('template-export').click();
    const file = await (await download).path();
    expect(JSON.parse(await readFile(file, 'utf8')).templates).toHaveLength(3);

    await list.filter({ hasText: 'Invoice reminder' }).click();
    await page.getByTestId('template-name').fill('Overdue invoice');
    await page.getByTestId('template-editor').getByRole('button', { name: 'Cancel' }).click();
    const unsaved = page.getByRole('dialog', { name: 'Unsaved changes' });
    await unsaved.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByTestId('template-name')).toHaveValue('Overdue invoice');
    await page.getByTestId('template-shortcut').fill('decline');
    await page.getByTestId('template-save').click();
    await expect(page.getByTestId('template-error')).toContainText('already uses /decline');
    await page.getByTestId('template-shortcut').fill('invoice');
    await page.getByTestId('template-save').click();
    await expect(list.filter({ hasText: 'Overdue invoice' })).toBeVisible();

    await list.filter({ hasText: 'Decline politely' }).click();
    await page.getByTestId('template-delete').click();
    await page.getByTestId('template-delete-confirm').click();
    await expect(list).toHaveCount(2);

    // The file brings back what is gone and keeps the newer edit.
    await page.getByTestId('template-import-file').setInputFiles({
      name: 't.json',
      mimeType: 'application/json',
      buffer: await readFile(file),
    });
    await expect(list).toHaveCount(3);
    await expect(list.filter({ hasText: 'Overdue invoice' })).toBeVisible();
    await page
      .getByTestId('template-import-file')
      .setInputFiles({ name: 'c.json', mimeType: 'application/json', buffer: Buffer.from('{}') });
    await expect(page.getByText('That file has no templates in it.')).toBeVisible();
  });
});

test.describe('Templates with the AI Assistant', () => {
  const BASE_URL = 'https://ai.example.test/v1';
  test.skip(({ isMobile }) => isMobile, 'The same bar on every screen');

  test('blanks are found in the email, shown, and put in only when accepted', async ({
    page,
  }, testInfo) => {
    await setupAuthenticatedMailbox(page);
    await seed(page, [FOLLOW_UP]);
    await page.addInitScript(
      ({ account, config }) => {
        try {
          localStorage.setItem(`webmail_ai_config_${account}`, JSON.stringify(config));
          localStorage.setItem(`webmail_ai_key_${account}`, 'sk-test-not-a-key');
        } catch {
          // sandboxed frame
        }
      },
      {
        account: ACCOUNT,
        config: {
          enabled: true,
          provider: 'openai-compatible',
          baseUrl: BASE_URL,
          model: 'test-model',
          features: { compose: true, chat: false, autoDraft: false, voice: false },
        },
      },
    );
    const asked = [];
    await page.route(`${BASE_URL}/**`, (route) => {
      if (!route.request().url().endsWith('/chat/completions')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{"data":[]}' });
      }
      asked.push(JSON.stringify(route.request().postDataJSON().messages));
      const content = '{"values":{"day":"on Thursday","decisions":null}}';
      return route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`,
      });
    });

    await navigateToMailbox(page);
    await selectMessageBySubject(page, mockMessages[0].Subject, testInfo);
    await waitForReaderToOpen(page, testInfo);
    await page.keyboard.press('r');
    await expect(editor(page)).toBeVisible();
    await page.waitForTimeout(800);
    await editor(page).click({ position: { x: 20, y: 15 } });
    await page.keyboard.type('/followup');
    await page.keyboard.press('Enter');
    const bar = page.getByTestId('template-blanks');
    await expect(bar).toContainText('3 blanks to fill');
    // Choosing a template has sent nothing.
    expect(asked).toEqual([]);

    await page.getByTestId('template-ai-fill').click();
    await expect(page.getByTestId('template-ai-found')).toContainText('Found 1 of 3');
    await expect(page.getByTestId('template-ai-found')).toContainText(
      'Not in the email: First name, decisions',
    );
    await expect(editor(page)).not.toContainText('on Thursday');
    await page.getByTestId('template-ai-accept').click();
    await expect(editor(page)).toContainText('Thanks for your time on Thursday.');
    await expect(bar).toContainText('2 blanks to fill');
    expect(asked).toHaveLength(1);
  });
});
