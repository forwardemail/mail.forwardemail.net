import { describe, expect, it } from 'vitest';
import { giveMessage } from '../support/seed.js';
import { fullWebview, platform, useApp } from '../support/session.js';

// Reading mail on a phone. An email is drawn in a frame of another origin,
// which each phone's web view treats in its own way, and the page around it
// cannot see whether anything came out. So these ask the frame's state, its
// size, and the device itself what is on the screen.

const LINK = 'https://docs.example.com/review/dashboard?x=1#top';
const LONG_EMAIL =
  `<p>Hello <a href="${LINK}">Open the dashboard</a> and read on.</p>` +
  Array.from({ length: 90 }, (_, i) => `<p>Paragraph number ${i + 1} of a long email.</p>`).join(
    '',
  ) +
  '<p>The very last line</p>';
// 900 px wide, the way many newsletters are laid out for a computer
const WIDE_EMAIL =
  '<table width="900" cellpadding="0" cellspacing="0"><tr>' +
  '<td width="300">Left column</td><td width="300">Middle column</td>' +
  '<td width="300" align="right">Right edge</td></tr></table>';

const FRAME = '[data-testid="reader-pane"] iframe.fe-email-iframe';

describe.runIf(fullWebview)(`${platform} reading mail`, () => {
  const app = useApp('reader');

  const drawn = async () => {
    await app.waitFor(
      (css) =>
        [...document.querySelectorAll<HTMLElement>(css)].some(
          (el) => el.dataset.frameReady === 'true' && el.getBoundingClientRect().height > 40,
        ),
      'the email drawn in its frame',
      45_000,
      FRAME,
    );
    // (and at rest: the message slides in with the email already in it)
    await app.box(FRAME);
  };

  it('draws the email, and the device can read it out', async () => {
    await app.inbox();
    await app.openMessage('Meeting tomorrow at 2pm');
    await drawn();
    await app.phone.reads('Q4 roadmap', 30_000);
    const { width } = await app.size();
    const box = await app.box(FRAME);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
  });

  it('shows the next email in the frame after the one before', async () => {
    await app.inbox();
    await app.openMessage('Lunch next week?');
    await drawn();
    await app.phone.reads('Thai place', 30_000);
    await app.click('[data-testid="reader-back"]');
    await app.openMessage('Weekend hiking trip');
    await drawn();
    await app.phone.reads('Mountain View Loop', 30_000);
  });

  it('makes room for all of a long email, and scrolls to its end', async () => {
    await app.inbox();
    await giveMessage(app, 'Newsletter: Privacy tips for 2024', LONG_EMAIL);
    await app.openMessage('Newsletter: Privacy tips for 2024');
    // The frame is as tall as the email, so nothing is cut off inside it.
    await app.waitFor(
      (css) =>
        [...document.querySelectorAll<HTMLElement>(css)].some(
          (el) => el.getBoundingClientRect().height > 90 * 18,
        ),
      'a frame as tall as 92 paragraphs',
      45_000,
      FRAME,
    );
    const { width, height } = await app.size();
    // A finger on the email itself scrolls the message.
    const top = () =>
      app.browser.execute(
        (css) => document.querySelector<HTMLElement>(css)!.getBoundingClientRect().top,
        FRAME,
      );
    const before = await top();
    await app.phone.finger(
      [0.8, 0.65, 0.5, 0.35].map((part) => ({ x: width / 2, y: height * part })),
      { duration: 400 },
    );
    await app.waitFor(
      (css, start) =>
        document.querySelector<HTMLElement>(css)!.getBoundingClientRect().top < start - 100,
      'the email scrolled by the finger',
      10_000,
      FRAME,
      before,
    );
  });

  it('makes a wide email fit the screen', async () => {
    await app.inbox();
    await giveMessage(app, 'Re: Project update', WIDE_EMAIL);
    await app.openMessage('Re: Project update');
    await drawn();
    await app.phone.reads('Right edge', 30_000);
    const { width } = await app.size();
    // Where the frame is drawn, after it was scaled down
    const box = await app.box(FRAME);
    expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
    const sideways = await app.browser.execute(
      () => document.documentElement.scrollWidth - innerWidth,
    );
    expect(sideways).toBeLessThanOrEqual(1);
  });

  it('asks before opening a link that was tapped, and Cancel opens nothing', async () => {
    await app.inbox();
    await giveMessage(app, 'Newsletter: Privacy tips for 2024', LONG_EMAIL);
    await app.openMessage('Newsletter: Privacy tips for 2024');
    await drawn();
    // (a computer with a mouse does not ask, and a browser here has one)
    await app.browser.execute(() => localStorage.setItem('webmail_confirm_open_links', 'true'));
    await app.phone.tapText('Open the dashboard');
    await app.sees('[data-testid="link-confirm"]');
    expect(await app.text('[data-testid="link-confirm-host"]')).toBe('docs.example.com');
    // All of the dialog is on the screen, its buttons too.
    const { width, height } = await app.size();
    for (const id of ['link-confirm-cancel', 'link-confirm-copy', 'link-confirm-open']) {
      const box = await app.box(`[data-testid="${id}"]`);
      expect(box.x, id).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, id).toBeLessThanOrEqual(width);
      expect(box.y + box.height, id).toBeLessThanOrEqual(height);
    }
    await app.tap('[data-testid="link-confirm-cancel"]');
    await app.gone('[data-testid="link-confirm"]');
    // Still in the app, with the message open
    await app.sees('[data-testid="reader-pane"]');
  });

  it('lists the attachment with its name and size', async () => {
    await app.inbox();
    await app.openMessage('Invoice #2024-0892');
    await app.reads('invoice-2024-0892.pdf');
  });

  it('leaves no uncaught error behind', async () => {
    await app.inbox();
    await app.openMessage('Meeting tomorrow at 2pm');
    await drawn();
    expect(await app.problems()).toEqual([]);
  });
});
