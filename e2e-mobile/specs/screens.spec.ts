import { describe, expect, it } from 'vitest';
import { fullWebview, platform, useApp } from '../support/session.js';

// Every screen, on this phone's width and with its fonts: each one draws,
// fits, and does so without an uncaught error. Longer languages and a
// right-to-left one are where a layout breaks first.

const SETTINGS = [
  'general',
  'appearance',
  'privacy',
  'folders',
  'templates',
  'search',
  'ai',
  'backup',
  'advanced',
  'help',
];
const LANGUAGES = ['de', 'fr', 'ja', 'ar'];

describe.runIf(fullWebview)(`${platform} screens`, () => {
  const app = useApp('screens');

  /** What sticks out of the side of the screen, named so it can be found. */
  const tooWide = () =>
    app.browser.execute(() => {
      const out: string[] = [];
      if (document.documentElement.scrollWidth > innerWidth + 1) {
        out.push(`the page is ${document.documentElement.scrollWidth} of ${innerWidth}`);
      }
      const scrollsSideways = (el: Element | null): boolean => {
        for (let up = el; up && up !== document.body; up = up.parentElement) {
          const style = getComputedStyle(up);
          if (/auto|scroll|hidden|clip/.test(style.overflowX)) return true;
        }
        return false;
      };
      for (const el of document.querySelectorAll<HTMLElement>(
        'button, input, select, h1, h2, h3, label, p',
      )) {
        const box = el.getBoundingClientRect();
        const shown =
          box.width > 0 && box.height > 0 && box.bottom > 0 && box.top < innerHeight * 3;
        if (!shown || el.closest('[aria-hidden="true"], .sr-only')) continue;
        const beyond = box.right > innerWidth + 1 || box.left < -1;
        if (beyond && !scrollsSideways(el.parentElement)) {
          out.push(
            `${el.tagName.toLowerCase()} "${(el.getAttribute('aria-label') || el.innerText || '').slice(0, 40)}" ` +
              `from ${Math.round(box.left)} to ${Math.round(box.right)} of ${innerWidth}`,
          );
        }
      }
      return out.slice(0, 5);
    });

  const openSettings = async (section: string) => {
    await app.go(`/mailbox/settings#${section}`);
    await app.waitFor(
      () => {
        // (pages opened before stay in the document, out of sight)
        const page = [...document.querySelectorAll<HTMLElement>('.fe-mobile-page-scroll')].find(
          (el) => el.getBoundingClientRect().height > 0,
        );
        return Boolean(page && page.innerText.trim().length > 40);
      },
      `Settings > ${section}`,
      30_000,
    );
  };

  const shownText = () =>
    app.browser.execute(
      () =>
        [...document.querySelectorAll<HTMLElement>('.fe-mobile-page-scroll')]
          .find((el) => el.getBoundingClientRect().height > 0)
          ?.innerText.trim() ?? '',
    );

  it('draws every settings section within the screen', async () => {
    const seen = new Set<string>();
    for (const section of SETTINGS) {
      await openSettings(section);
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(await tooWide(), section).toEqual([]);
      seen.add(await shownText());
    }
    // Each its own content, not the same section over and over
    expect(seen.size).toBe(SETTINGS.length);
    expect(await app.problems()).toEqual([]);
  });

  for (const language of LANGUAGES) {
    it(`fits in ${language}`, async () => {
      await app.browser.execute((code) => {
        localStorage.setItem('webmail_language', code);
      }, language);
      await app.reload();
      await app.waitFor(
        (code) => document.documentElement.lang.startsWith(code),
        `lang="${language}"`,
        30_000,
        language,
      );
      expect(await app.browser.execute(() => document.documentElement.dir || 'ltr')).toBe(
        language === 'ar' ? 'rtl' : 'ltr',
      );
      await app.inbox();
      expect(await tooWide(), 'the inbox').toEqual([]);
      for (const section of ['general', 'appearance', 'privacy']) {
        await openSettings(section);
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(await tooWide(), section).toEqual([]);
      }
      await app.go('/calendar');
      await app.sees('[data-testid="calendar-header"]');
      expect(await tooWide(), 'the calendar').toEqual([]);
    });
  }

  it('is in English again for the rest', async () => {
    await app.browser.execute(() => localStorage.setItem('webmail_language', 'en'));
    await app.reload();
    await app.waitFor(() => document.documentElement.lang.startsWith('en'), 'lang="en"');
  });

  it('shows the calendar with its events, and a swipe goes to the next month', async () => {
    await app.go('/calendar');
    await app.sees('[data-testid="calendar-ready"], .sx__calendar', 60_000);
    await app.sees('.sx__range-heading');
    const month = await app.text('.sx__range-heading');
    expect(month).not.toBe('');
    const { width, height } = await app.size();
    await app.phone.finger(
      [0.8, 0.6, 0.4, 0.2].map((part) => ({ x: width * part, y: height * 0.45 })),
      { duration: 300 },
    );
    await app.waitFor(
      (before) => {
        const now = document.querySelector<HTMLElement>('.sx__range-heading')?.innerText.trim();
        return Boolean(now && now !== before);
      },
      `another month than ${month}`,
      15_000,
      month,
    );
    expect(await tooWide()).toEqual([]);
  });

  it('lists the contacts and opens one', async () => {
    await app.go('/contacts');
    await app.sees('[data-testid="contact-item"]', 60_000);
    expect(await tooWide()).toEqual([]);
    await app.tap('[data-testid="contact-item"]', 'Alice Johnson');
    await app.reads('alice@example.com');
    expect(await tooWide()).toEqual([]);
  });

  it('walks through the tour with every card on the screen', async () => {
    const tabs = await app.hasTabs();
    await openSettings('help');
    await app.click('[data-testid="replay-tour"]');
    await app.sees('[data-testid="tour"]');
    const { width, height } = await app.size();
    const stops: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const stop = await app.browser.execute(() => {
        const card = document.querySelector<HTMLElement>('[data-testid="tour"]');
        return card
          ? { name: card.dataset.stop || '', box: card.getBoundingClientRect().toJSON() }
          : null;
      });
      if (!stop) break;
      if (!stops.includes(stop.name)) stops.push(stop.name);
      expect(stop.box.left, stop.name).toBeGreaterThanOrEqual(0);
      expect(stop.box.top, stop.name).toBeGreaterThanOrEqual(0);
      expect(stop.box.right, stop.name).toBeLessThanOrEqual(width + 1);
      expect(stop.box.bottom, stop.name).toBeLessThanOrEqual(height + 1);
      await app.tap('[data-testid="tour-next"]');
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
    await app.gone('[data-testid="tour"]');
    // A tablet as wide as a desktop window has the desktop tour, which ends the same
    if (width > 820) {
      expect(stops[0]).toBe('compose');
      expect(stops.at(-1)).toBe('ai');
      return;
    }
    // The stops on a touch screen (Tour.svelte): the tabs, which only a phone
    // has, the menu, a message, and the assistant, which is off until asked for
    expect(stops).toEqual([...(tabs ? ['tabs'] : []), 'menu', 'openTouch', 'ai']);
  });

  it('turns dark, and is still dark when the app loads again', async () => {
    const dark = () =>
      app.browser.execute(() => {
        const [r, g, b] = (
          getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g) || []
        ).map(Number);
        return {
          on: document.documentElement.classList.contains('dark'),
          light: (r + g + b) / 3,
        };
      });
    await app.browser.execute(() => localStorage.setItem('webmail_theme', 'dark'));
    await app.reload();
    await app.inbox();
    expect((await dark()).on).toBe(true);
    await app.browser.execute(() => localStorage.setItem('webmail_theme', 'light'));
    await app.reload();
    await app.inbox();
    expect((await dark()).on).toBe(false);
  });
});
