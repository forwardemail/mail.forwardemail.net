/**
 * An account on a custom IMAP server, end to end in the real app: sign in
 * with only the incoming server, read the inbox, then set up sending and the
 * calendar from Settings → Servers. Everything runs against local servers
 * (setup/test-servers.ts), so nothing here talks to Forward Email.
 *
 * The compose warning for an account with no outgoing server is not covered:
 * compose opens in its own window on desktop, which these tests cannot drive
 * reliably (see native-compose-window.spec.ts).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, inject } from 'vitest';
import { newBrowser, closeBrowser } from '../support/browser.js';
import { offersCustomServers, resolveAppBinary } from '../support/platform.js';
import { openApp, relaunchApp } from '../support/app.js';
import { clearStorage, currentPath, turnOffLayoutPreview } from '../support/state.js';
import { nativeClick } from '../support/interact.js';
import { signInForm } from '../support/sign-in.js';

const servers = inject('testServers');
// A domain that does not exist, so the lookups after sign-in find nothing
// and the servers are entered by hand, as for a small provider.
const ADDRESS = `${servers.user}@custom-server.e2e.test`;
// The servers listen on IPv4 only, and localhost can resolve to ::1 first.
const HOST = '127.0.0.1';

async function resetServers(): Promise<void> {
  const post = (port: number, route: string) =>
    fetch(`http://127.0.0.1:${port}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).then((r) => {
      if (!r.ok) throw new Error(`${route}: ${r.status}`);
    });
  await Promise.all([
    post(servers.mailControlPort, '/v1/reset'),
    post(servers.davControlPort, '/__test/reset'),
  ]);
}

/**
 * Put a value in an input or select the way typing does for Svelte's
 * bind:value: through the element's own value setter, then an input and a
 * change event.
 */
async function fill(browser: WebdriverIO.Browser, selector: string, value: string) {
  await browser.$(selector).waitForExist({ timeout: 15_000 });
  await browser.execute(
    (sel: string, next: string) => {
      const el = document.querySelector(sel) as HTMLInputElement | HTMLSelectElement;
      const proto = Object.getPrototypeOf(el) as object;
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, next);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    },
    selector,
    value,
  );
}

async function click(browser: WebdriverIO.Browser, selector: string) {
  const el = await browser.$(selector);
  await el.waitForExist({ timeout: 15_000 });
  await nativeClick(browser, el);
}

/** A button by its text, inside the element `within` selects. */
async function clickButton(browser: WebdriverIO.Browser, within: string, label: string) {
  await browser.waitUntil(
    () =>
      browser.execute(
        (sel: string, text: string) => {
          const button = Array.from(document.querySelectorAll(`${sel} button`)).find(
            (b) => b.textContent?.trim() === text,
          ) as HTMLButtonElement | undefined;
          if (!button || button.disabled) return false;
          button.click();
          return true;
        },
        within,
        label,
      ),
    { timeout: 15_000, timeoutMsg: `no "${label}" button in ${within}` },
  );
}

async function textOf(browser: WebdriverIO.Browser, selector: string): Promise<string> {
  return browser.execute(
    (sel: string) => document.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim() ?? '',
    selector,
  );
}

async function waitForText(
  browser: WebdriverIO.Browser,
  selector: string,
  pattern: RegExp,
  timeout = 20_000,
) {
  await browser.waitUntil(async () => pattern.test(await textOf(browser, selector)), {
    timeout,
    timeoutMsg: `${selector} never matched ${pattern}; it read "${await textOf(browser, selector)}"`,
  });
}

/** The Servers list, or what Settings showed instead. */
async function waitForServers(browser: WebdriverIO.Browser) {
  const shown = await browser
    .$('[data-testid="servers"]')
    .waitForExist({ timeout: 15_000 })
    .catch(() => false);
  if (!shown) {
    const where = await browser.execute(() => `${location.pathname}${location.hash}`);
    const page = await browser.execute(() => document.body.innerText.replace(/\s+/g, ' '));
    throw new Error(`Servers is not shown at ${where}: "${page.slice(0, 400)}"`);
  }
}

/** Fill in the sign-in form with the incoming server only, entered by hand. */
async function enterServer(
  browser: WebdriverIO.Browser,
  { password = servers.password, port = servers.imapPort } = {},
) {
  expect(await signInForm(browser)).toBe('two-step');
  // Step one: the address. Its .test domain has no mail exchanger. Where
  // the API can be asked it says the domain is somewhere else, and the server
  // fields open by themselves. Where it cannot (no network, or an API from
  // before it could be asked), the app cannot tell: it asks for no password
  // and offers the server fields, to be entered by hand.
  await fill(browser, 'input[autocomplete="username"]', ADDRESS);
  await submit(browser);
  const byHand = '[data-testid="custom-imap-toggle"]';
  await browser.waitUntil(
    async () =>
      (await browser.$('#imap-host').isExisting()) || (await browser.$(byHand).isExisting()),
    { timeout: 30_000, timeoutMsg: 'neither the server fields nor the way to them showed' },
  );
  if (!(await browser.$('#imap-host').isExisting())) await click(browser, byHand);
  // The settings lookup finds nothing for it; wait for it to finish so it
  // cannot land on top of what is typed below.
  await waitForText(browser, '[data-testid="imap-lookup-note"]', /No settings were found/, 60_000);
  await fill(browser, 'input[autocomplete="current-password"]', password);
  await fill(browser, '#imap-host', HOST);
  await fill(browser, '#imap-port', String(port));
  await fill(browser, '#imap-username', servers.user);
  // The test servers are on this machine. The app allows them because the
  // harness started it with FE_E2E_LOCAL_MAIL_HOSTS (setup/global.ts).
}

async function submit(browser: WebdriverIO.Browser) {
  await browser.execute(() => document.querySelector('form')?.requestSubmit());
}

/** The error the sign-in form shows, once it shows one. */
async function signInError(browser: WebdriverIO.Browser): Promise<string> {
  const selector = 'form [role="alert"]';
  await browser.waitUntil(async () => (await textOf(browser, selector)) !== '', {
    timeout: 30_000,
    timeoutMsg: `no sign-in error was shown; the form read "${await textOf(browser, 'form')}"`,
  });
  return textOf(browser, selector);
}

async function signIn(browser: WebdriverIO.Browser) {
  await enterServer(browser);
  await waitForMailbox(browser);
}

async function waitForMailbox(browser: WebdriverIO.Browser) {
  await submit(browser);
  const opened = await browser
    .waitUntil(async () => (await currentPath(browser)).startsWith('/mailbox'), {
      timeout: 30_000,
    })
    .catch(() => false);
  if (!opened) {
    // What the form says is what went wrong.
    throw new Error(`sign-in did not open the mailbox: "${await textOf(browser, 'form')}"`);
  }
}

async function openServers(browser: WebdriverIO.Browser) {
  await click(browser, '[aria-label="Settings"]');
  await browser.waitUntil(async () => (await currentPath(browser)) === '/mailbox/settings', {
    timeout: 15_000,
  });
  // The section follows the address, as the in-app links to it do.
  await browser.execute(() => {
    location.hash = '#server';
  });
  await waitForServers(browser);
}

/** Set up the calendar server from Servers, then go back to the mailbox. */
async function setUpCalendar(browser: WebdriverIO.Browser) {
  await openServers(browser);
  await clickButton(browser, '[data-testid="servers-calendar"]', 'Set up');
  await browser.$('[data-testid="dav-server-calendar-form"]').waitForExist({ timeout: 15_000 });
  await fill(browser, '#dav-calendar-url', `https://${HOST}:${servers.davPort}/`);
  await browser.execute(() =>
    document
      .querySelector<HTMLFormElement>('[data-testid="servers-calendar"] form')
      ?.requestSubmit(),
  );
  await waitForText(browser, '[data-testid="servers-calendar-status"]', /^Set up$/, 30_000);
  await click(browser, '[data-testid="settings-header"] [aria-label="Back"]');
}

/** What the calendar server holds in one calendar, as iCalendar text. */
async function calendarOnServer(calendarId: string): Promise<string[]> {
  const res = await fetch(`http://127.0.0.1:${servers.davControlPort}/__test/events/${calendarId}`);
  if (!res.ok) throw new Error(`__test/events/${calendarId}: ${res.status}`);
  return ((await res.json()) as Array<{ ical: string }>).map((e) => e.ical);
}

/** Wait until the server holds a task in `calendarId` that `match` accepts. */
async function waitForTaskOnServer(
  browser: WebdriverIO.Browser,
  calendarId: string,
  match: (ical: string) => boolean,
  what: string,
): Promise<string> {
  let found = '';
  await browser.waitUntil(
    async () => {
      found =
        (await calendarOnServer(calendarId)).find(
          (ical) => /BEGIN:VTODO/.test(ical) && match(ical),
        ) || '';
      return found !== '';
    },
    {
      timeout: 30_000,
      timeoutMsg: `the calendar server never had ${what}; it holds:\n${(await calendarOnServer(calendarId)).join('\n---\n').slice(0, 2000)}`,
    },
  );
  return found;
}

/** Click the button inside the task row whose title is `title`. */
async function clickInTaskRow(browser: WebdriverIO.Browser, title: string, testId: string) {
  await browser.waitUntil(
    () =>
      browser.execute(
        (name: string, id: string) => {
          const row = Array.from(document.querySelectorAll('[data-testid="task-row"]')).find(
            (r) => r.querySelector('[data-testid="task-title"]')?.textContent?.trim() === name,
          );
          const button = row?.querySelector<HTMLElement>(`[data-testid="${id}"]`);
          if (!button) return false;
          button.click();
          return true;
        },
        title,
        testId,
      ),
    { timeout: 20_000, timeoutMsg: `no task row "${title}" with ${testId}` },
  );
}

describe.skipIf(!offersCustomServers())('an account on a custom IMAP server', () => {
  let browser: WebdriverIO.Browser;

  beforeAll(async () => {
    browser = await newBrowser({
      hostname: '127.0.0.1',
      port: 4444,
      logLevel: 'warn',
      capabilities: {
        'tauri:options': { application: resolveAppBinary() },
      } as WebdriverIO.Capabilities,
    });
  }, 60_000);

  afterAll(closeBrowser);

  // Each test signs in afresh in a new app instance. Reloading the page
  // instead left the last test's engine handles behind and, now and then, an
  // IndexedDB the new page could not open, so the inbox never loaded.
  beforeEach(async () => {
    await resetServers();
    await openApp(browser);
    await clearStorage(browser);
    await turnOffLayoutPreview(browser);
    await relaunchApp(browser);
    await openApp(browser);
  });

  it('opens the inbox from the incoming server alone, and says sending is not set up', async () => {
    await signIn(browser);

    // The server's messages, read over IMAP.
    await waitForText(browser, 'body', /Lunch on Thursday\?/, 30_000);
    expect(await textOf(browser, 'body')).toMatch(/Quarterly report with the full ledger/);

    // Nothing was found for sending, so the card above the list says so and
    // takes the user to Servers.
    await waitForText(browser, '[data-testid="account-setup-smtp"]', /not set up/);
    await click(browser, '[data-testid="account-setup-smtp"] button');
    await browser.waitUntil(async () => (await currentPath(browser)) === '/mailbox/settings', {
      timeout: 15_000,
      timeoutMsg: 'the set-up card did not open Settings',
    });
    await waitForServers(browser);
    expect(await textOf(browser, '[data-testid="servers-incoming"]')).toContain(
      `${HOST}:${servers.imapPort}`,
    );
  });

  it('lets a short window scroll down the server fields to Sign In', async () => {
    // The form with the server fields is taller than a small window, and
    // the page itself never scrolls.
    await browser.setWindowSize(1000, 560);
    try {
      await enterServer(browser);
      const reach = await browser.execute(() => {
        const shell = document.querySelector('.fe-login-shell') as HTMLElement;
        const button = document.querySelector('form button[type="submit"]') as HTMLElement;
        const before = button.getBoundingClientRect().bottom;
        shell.scrollTop = shell.scrollHeight;
        return {
          before: Math.round(before),
          after: Math.round(button.getBoundingClientRect().bottom),
          window: window.innerHeight,
          scrolls: getComputedStyle(shell).overflowY,
        };
      });
      expect(reach.before, 'the form is taller than this window').toBeGreaterThan(reach.window);
      expect(reach.scrolls).toBe('auto');
      expect(reach.after).toBeLessThanOrEqual(reach.window);
    } finally {
      await browser.setWindowSize(1280, 800);
    }
  });

  it('says a wrong password was refused, and signs in once it is corrected', async () => {
    await enterServer(browser, { password: 'not-the-password' });
    await submit(browser);
    expect(await signInError(browser)).toMatch(/did not accept that username and password/);
    expect(await currentPath(browser)).not.toMatch(/^\/mailbox/);

    // The server settings stay as entered, so only the password needs fixing.
    expect(await browser.$('#imap-host').getValue()).toBe(HOST);
    await fill(browser, 'input[autocomplete="current-password"]', servers.password);
    await waitForMailbox(browser);
    await waitForText(browser, 'body', /Lunch on Thursday\?/, 30_000);
  });

  it('refuses a server whose certificate is not trusted', async () => {
    await enterServer(browser, { port: servers.untrustedPort });
    await submit(browser);
    // The certificate is the reason, not the protocol or the port, and it is
    // shown with its fingerprint so the user can compare it before trusting it.
    await browser.$('[data-testid="cert-problem"]').waitForExist({ timeout: 30_000 });
    expect(await textOf(browser, '[data-testid="cert-problem"]')).toMatch(
      /certificate is not from an authority this computer trusts/,
    );
    expect(await textOf(browser, '[data-testid="cert-fingerprint"]')).toMatch(
      /SHA-256 ([0-9A-F]{2}:){31}[0-9A-F]{2}/,
    );
    expect(await currentPath(browser)).not.toMatch(/^\/mailbox/);
  });

  it('keeps other addresses to send from, once sending is set up', async () => {
    await signIn(browser);
    await browser.$('[data-testid="account-setup"]').waitForExist({ timeout: 30_000 });
    await openServers(browser);
    // An account that cannot send yet has no From line to choose.
    expect(await browser.$('[data-testid="identities-card"]').isExisting()).toBe(false);

    await clickButton(browser, '[data-testid="servers-smtp"]', 'Set up');
    await browser.$('[data-testid="outgoing-server-form"]').waitForExist({ timeout: 15_000 });
    await fill(browser, '#smtp-host', HOST);
    await fill(browser, '#smtp-security', 'starttls');
    await fill(browser, '#smtp-port', String(servers.smtpPort));
    await browser.execute(() =>
      document.querySelector<HTMLFormElement>('[data-testid="servers-smtp"] form')?.requestSubmit(),
    );
    await waitForText(browser, '[data-testid="servers-smtp-status"]', /^Set up$/, 30_000);

    await browser.$('[data-testid="identities-card"]').waitForExist({ timeout: 15_000 });
    const add = async (address: string) => {
      await fill(browser, '[data-testid="identity-email"]', address);
      await browser.execute(() =>
        document
          .querySelector<HTMLFormElement>('[data-testid="identities-card"] form')
          ?.requestSubmit(),
      );
    };
    await add('sales@custom-server.e2e.test');
    await waitForText(browser, '[data-testid="identities-list"]', /sales@custom-server\.e2e\.test/);
    // The account itself is already in the From menu, and is not added twice.
    await add(ADDRESS);
    await waitForText(browser, '[data-testid="identities-card"] [role="alert"]', /account itself/);
    expect(await textOf(browser, '[data-testid="identities-list"]')).not.toContain(ADDRESS);
  });

  it('says so when the mail server has no filter service', async () => {
    await signIn(browser);
    await click(browser, '[aria-label="Settings"]');
    await browser.waitUntil(async () => (await currentPath(browser)) === '/mailbox/settings', {
      timeout: 15_000,
    });
    await browser.execute(() => {
      location.hash = '#filters';
    });
    // The test mail server has IMAP and SMTP and nothing on the filter port.
    await waitForText(browser, '[data-testid="filters-no-sieve"]', /no filter service/, 30_000);
  });

  it('sends over SMTP, and shows the new message in the open inbox by itself (IDLE)', async () => {
    await signIn(browser);
    await waitForText(browser, 'body', /Lunch on Thursday\?/, 30_000);

    // Sent by the app's own engine through the outgoing server, which
    // delivers to this account's inbox. Nothing asks the list to refresh:
    // the engine is parked on the inbox and hears of it from the server.
    const subject = `Arrives while open ${Date.now().toString(36)}`;
    const raw = [
      `From: Test User <${ADDRESS}>`,
      `To: ${ADDRESS}`,
      `Subject: ${subject}`,
      `Message-ID: <open.${Date.now()}@custom-server.e2e.test>`,
      `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
      '',
      'Sent and received by the desktop app.',
      '',
    ].join('\r\n');
    const sent = await browser.executeAsync(
      (
        smtp: Record<string, unknown>,
        from: string,
        message: string,
        // (`failure`, not `error`: WebDriver takes a result with an `error`
        // key for its own command failing, and the reason is lost)
        done: (answer: { ok: boolean; failure?: unknown }) => void,
      ) => {
        const { invoke } = (
          window as unknown as {
            __TAURI_INTERNALS__: {
              invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown>;
            };
          }
        ).__TAURI_INTERNALS__;
        invoke('smtp_open', { smtp })
          .then((handle) => invoke('smtp_send', { handle, from, recipients: [from], message }))
          .then(
            () => done({ ok: true }),
            (failure) => done({ ok: false, failure }),
          );
      },
      {
        host: HOST,
        port: servers.smtpPort,
        security: 'starttls',
        username: servers.user,
        password: servers.password,
      },
      ADDRESS,
      Buffer.from(raw, 'utf8').toString('base64'),
    );
    expect(sent).toEqual({ ok: true });

    await waitForText(browser, 'body', new RegExp(subject), 30_000);
  });

  it('sets up sending and the calendar from Servers', async () => {
    await signIn(browser);
    await browser.$('[data-testid="account-setup"]').waitForExist({ timeout: 30_000 });
    await openServers(browser);
    expect(await textOf(browser, '[data-testid="servers-smtp-status"]')).toBe('Not set up');
    expect(await textOf(browser, '[data-testid="servers-calendar-status"]')).toBe('Not set up');

    // Sending: the form starts from the incoming server's sign-in and
    // password, so only the server needs typing.
    await clickButton(browser, '[data-testid="servers-smtp"]', 'Set up');
    await browser.$('[data-testid="outgoing-server-form"]').waitForExist({ timeout: 15_000 });
    await fill(browser, '#smtp-host', HOST);
    await fill(browser, '#smtp-security', 'starttls');
    await fill(browser, '#smtp-port', String(servers.smtpPort));
    await browser.execute(() =>
      document.querySelector<HTMLFormElement>('[data-testid="servers-smtp"] form')?.requestSubmit(),
    );
    await waitForText(browser, '[data-testid="servers-smtp-status"]', /^Set up$/, 30_000);
    expect(await textOf(browser, '[data-testid="servers-smtp"]')).toContain(HOST);

    // Calendar: the server's address, the rest from the incoming server.
    await clickButton(browser, '[data-testid="servers-calendar"]', 'Set up');
    await browser.$('[data-testid="dav-server-calendar-form"]').waitForExist({ timeout: 15_000 });
    await fill(browser, '#dav-calendar-url', `https://${HOST}:${servers.davPort}/`);
    await browser.execute(() =>
      document
        .querySelector<HTMLFormElement>('[data-testid="servers-calendar"] form')
        ?.requestSubmit(),
    );
    await waitForText(browser, '[data-testid="servers-calendar-status"]', /^Set up$/, 30_000);
    expect(await textOf(browser, '[data-testid="servers-contacts-status"]')).toBe('Not set up');

    // With a calendar server the account has Calendar, and it shows the
    // server's calendars.
    await click(browser, '[data-testid="settings-header"] [aria-label="Back"]');
    await click(browser, 'button[aria-label="Calendar"]');
    await browser.$('[data-testid="calendar-ready"]').waitForExist({ timeout: 30_000 });
    // Wide windows list the calendars in the sidebar; narrower ones in the
    // header's dropdown.
    const calendarList = /Personal.*Work|Work.*Personal/;
    if (await browser.$('[data-testid="calendar-sidebar-calendars"]').isExisting()) {
      await waitForText(browser, '[data-testid="calendar-sidebar-calendars"]', calendarList);
    } else {
      await browser.$('.calendar-filter').click();
      await waitForText(browser, '[role="menu"]', calendarList);
    }
  });

  it('keeps tasks on the calendar server: adds one, ticks it off, and makes one from an email', async () => {
    await signIn(browser);
    await waitForText(browser, 'body', /Lunch on Thursday\?/, 30_000);
    await setUpCalendar(browser);

    // The Tasks page lists the server's calendars as lists. A task added in
    // plain words goes to the first one (there is no "Tasks" calendar).
    await click(browser, 'button[aria-label="Tasks"]');
    await browser.$('[data-testid="tasks-header"]').waitForExist({ timeout: 30_000 });
    // The lists come from the calendar server. A task typed before they are
    // there has nowhere to go (it failed that way on Windows).
    // (Found by name: a list's id is its calendar's address, encoded.)
    await browser.waitUntil(
      () =>
        browser.execute(() =>
          Array.from(
            document.querySelectorAll('[data-testid="tasks-nav"] [data-testid^="tasks-list-"]'),
          ).some((button) => /Personal/.test(button.textContent || '')),
        ),
      { timeout: 30_000, timeoutMsg: 'the Personal list from the calendar server did not show' },
    );
    await fill(browser, '[data-testid="tasks-quick-add"]', 'Book the dentist tomorrow');
    await browser.execute(() =>
      document.querySelector('[data-testid="tasks-quick-add"]')?.closest('form')?.requestSubmit(),
    );
    const added = await waitForTaskOnServer(
      browser,
      'personal',
      (ical) => /^SUMMARY:Book the dentist\r?$/m.test(ical),
      'the new task',
    );
    expect(added).toMatch(/^DUE;VALUE=DATE:\d{8}\r?$/m);
    expect(added).not.toMatch(/BEGIN:VEVENT/);

    // Ticked off: the server copy says it is done. Upcoming shows tomorrow.
    await click(browser, '[data-testid="tasks-view-upcoming"]');
    await clickInTaskRow(browser, 'Book the dentist', 'task-check');
    await waitForTaskOnServer(
      browser,
      'personal',
      (ical) => /^SUMMARY:Book the dentist\r?$/m.test(ical) && /^STATUS:COMPLETED\r?$/m.test(ical),
      'the task marked done',
    );

    // From an email: the reader's message actions, Add to tasks. The task
    // links back to the email by its Message-ID.
    // Back to the mailbox through the app's router: the section switcher
    // with a Mail button is only there with the layout preview on.
    await browser.execute(() => {
      history.pushState({}, '', '/mailbox');
      dispatchEvent(new PopStateEvent('popstate'));
    });
    await browser.waitUntil(
      () =>
        browser.execute(() => {
          const row = Array.from(
            document.querySelectorAll<HTMLElement>('[data-testid="message-row"]'),
          ).find((r) => /Lunch on Thursday\?/.test(r.textContent || ''));
          row?.click();
          return Boolean(row);
        }),
      { timeout: 30_000, timeoutMsg: 'the "Lunch on Thursday?" row did not show' },
    );
    await click(browser, 'button[aria-label="Message actions"]');
    await click(browser, '[data-testid="action-menu-add-task"]');
    await browser.$('[data-testid="add-task-popover"]').waitForExist({ timeout: 15_000 });
    await click(browser, '[data-testid="add-task-submit"]');
    const fromEmail = await waitForTaskOnServer(
      browser,
      'personal',
      (ical) => /Lunch on Thursday/.test(ical),
      'a task from the email',
    );
    expect(fromEmail).toMatch(/^URL:mid:\S+/m);

    // The reader says the email has a task now.
    await browser.$('[data-testid="reader-task-strip"]').waitForExist({ timeout: 15_000 });
    expect(await textOf(browser, '[data-testid="reader-task-strip"]')).toMatch(/Lunch on Thursday/);
  });
});
