/**
 * QR device pairing, sender side, through a real canvas and a real optical
 * decode.
 *
 * This is the layer the unit tests structurally cannot reach: jsdom has no
 * canvas, so nothing below `encodeFrames` is exercised there. Here the app
 * paints an actual QR, jsQR reads it back out of the pixels, and the decoded
 * strings go through the real frame/seal/plan pipeline.
 *
 * It exists mainly to guard DENSITY. The symbol size was chosen from a measured
 * 60% decode rate on a physical phone, and it is quietly easy to regress -
 * growing the frame header by 13 bytes once pushed it from version 20 to 21
 * with nothing failing. A decode here is the cheap standing proof.
 *
 * jsQR is injected into the page rather than run in Node so only the decoded
 * string crosses the CDP boundary; shipping a 400x400 ImageData per frame is
 * needlessly slow. That injection needs bypassCSP, since the app serves
 * script-src 'self'.
 */
import { test, expect } from '@playwright/test';
import { createRequire } from 'node:module';
import { setupAuthenticatedSession } from '../fixtures/calendar-helpers.js';
import { mockApi } from './mockApi.js';
import { FrameCollector, decodeFrame } from '../../src/utils/device-sync/frames';
import { openSealedBundle } from '../../src/utils/device-sync/seal';
import { unwrapSealKey } from '../../src/utils/device-sync/pairing-code';

const require = createRequire(import.meta.url);
const JSQR_PATH = require.resolve('jsqr/dist/jsQR.js');

/**
 * Settings opens on General, and the pairing card is there, right under the
 * list of accounts: nothing has to be found first.
 */
async function openPairingSection(page: import('@playwright/test').Page) {
  await page.goto('/mailbox/settings');
  const showButton = page.getByRole('button', { name: /show pairing code/i });
  await showButton.scrollIntoViewIfNeeded();
  return showButton;
}

const ACCOUNT = 'test@example.com';
const ARMORED_KEY =
  '-----BEGIN PGP PRIVATE KEY BLOCK-----\n' +
  'x'.repeat(600) +
  '\n-----END PGP PRIVATE KEY BLOCK-----';

// Argon2id at 256 MiB runs for over a second, and the sender does it before
// the code appears.
test.use({ bypassCSP: true });

test.describe('QR device pairing (sender)', () => {
  let signedOut = false;

  test.beforeEach(async ({ page }) => {
    signedOut = false;
    await setupAuthenticatedSession(page);
    await page.addInitScript(
      ({ account, key }) => {
        localStorage.setItem(
          `webmail_pgp_keys_${account}`,
          JSON.stringify([{ name: 'work', value: key }]),
        );
        localStorage.setItem(`webmail_pgp_passphrases_${account}`, JSON.stringify({ work: 'pw' }));
        localStorage.setItem('webmail_theme', 'dark');
      },
      { account: ACCOUNT, key: ARMORED_KEY },
    );
    // Anything mockApi does not cover would otherwise reach the real API and
    // 401, which trips auth recovery and drops the app back to the sign-in
    // screen mid-test. Registered BEFORE mockApi so its specific routes still
    // win - Playwright prefers the most recently added matching route.
    await page.route('**/api.forwardemail.net/**', (route) =>
      route.fulfill({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ Result: [] }),
      }),
    );
    await mockApi(page);

    // If the app does sign itself out, fail with that fact rather than an
    // opaque timeout waiting for a control that will never appear.
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame() && new URL(frame.url()).pathname === '/') {
        signedOut = true;
      }
    });
  });

  test('renders a scannable code that round-trips through a real optical decode', async ({
    page,
  }) => {
    test.setTimeout(120_000);

    const showButton = await openPairingSection(page);
    await showButton.click();

    // The sender derives an Argon2id key before painting anything.
    await expect(page.getByText(/expires in/i)).toBeVisible({ timeout: 60_000 });

    // Pin the code visible rather than simulating press-and-hold: the pointer
    // path is covered by the component tests, and this keeps the canvas painted
    // while frames are captured.
    expect(signedOut, 'the app signed itself out mid-test').toBe(false);
    await page.getByRole('checkbox', { name: /keep the code visible/i }).click();

    const pairingCode = (await page
      .getByText(/^[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}$/)
      .textContent()) as string;
    expect(pairingCode).toMatch(/^[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}$/);

    await page.addScriptTag({ path: JSQR_PATH });

    const collector = new FrameCollector();
    const seenVersions = new Set<number>();
    const deadline = Date.now() + 60_000;

    // The code animates when the payload needs more than one frame, so keep
    // sampling until every chunk has been seen.
    while (!collector.complete && Date.now() < deadline) {
      const result = await page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>(
          '[data-testid="pairing-qr-canvas"]',
        );
        if (!canvas) return null;
        const context = canvas.getContext('2d');
        if (!context) return null;
        const image = context.getImageData(0, 0, canvas.width, canvas.height);
        const jsQR = (globalThis as unknown as { jsQR: (...args: unknown[]) => unknown }).jsQR;
        const found = jsQR(image.data, image.width, image.height) as {
          data: string;
          version: number;
        } | null;
        return found ? { data: found.data, version: found.version } : null;
      });

      if (result) {
        seenVersions.add(result.version);
        collector.accept(result.data);
      }
      await page.waitForTimeout(120);
    }

    expect(
      collector.complete,
      `never captured a full frame set (got ${collector.progress.received}/${collector.progress.total})`,
    ).toBe(true);

    // A `for ... of` over an empty set passes without checking anything, which
    // is precisely how the reveal test above once passed while reading a blank
    // canvas. Prove something was actually decoded before trusting the guard.
    expect(seenVersions.size, 'no QR symbol was ever decoded').toBeGreaterThan(0);

    // THE density guard. Version 20 is 97 modules, the density measured at a
    // 60% decode rate on a real phone. Going above it silently costs scan
    // reliability on hardware no test can see.
    for (const version of seenVersions) {
      expect(version, 'QR symbol grew past the measured-scannable density').toBeLessThanOrEqual(20);
    }

    // Every captured frame must parse as one of ours, and declare that a
    // pairing code is required.
    const assembled = collector.assemble();
    expect(assembled.codeProtected).toBe(true);

    // Full round trip: the code shown on screen must open what the QR carried.
    const sealKey = await unwrapSealKey(assembled.key, pairingCode, assembled.sessionSalt);
    const bundle = await openSealedBundle(assembled.sealed, sealKey);

    expect(bundle.account?.email).toBe(ACCOUNT);
    expect(bundle.pgp?.keys?.[0]?.value).toBe(ARMORED_KEY);
    expect(bundle.pgp?.passphrases?.work).toBe('pw');
    expect(bundle.settings?.theme).toBe('dark');
  });

  test('keeps the code out of the pixels until it is revealed', async ({ page }) => {
    test.setTimeout(120_000);

    const showButton = await openPairingSection(page);
    await showButton.click();
    await expect(page.getByText(/expires in/i)).toBeVisible({ timeout: 60_000 });

    await page.addScriptTag({ path: JSQR_PATH });

    const readCanvas = () =>
      page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>(
          '[data-testid="pairing-qr-canvas"]',
        );
        if (!canvas) return { found: 'no-canvas' as const };
        const context = canvas.getContext('2d');
        if (!context) return { found: 'no-context' as const };
        const image = context.getImageData(0, 0, canvas.width, canvas.height);
        const jsQR = (globalThis as unknown as { jsQR: (...args: unknown[]) => unknown }).jsQR;
        const result = jsQR(image.data, image.width, image.height) as { data: string } | null;
        return { found: result ? result.data : null, pixels: image.width * image.height };
      });

    const hidden = await readCanvas();
    expect(hidden.found, 'the pairing payload was readable before it was revealed').toBeNull();

    // Reveal, and require the SAME canvas to decode. Without this the check
    // above passes against any blank canvas - which is exactly how an earlier
    // version of this test passed while reading the wrong element entirely.
    expect(signedOut, 'the app signed itself out mid-test').toBe(false);
    await page.getByRole('checkbox', { name: /keep the code visible/i }).click();
    await expect.poll(async () => (await readCanvas()).found, { timeout: 15_000 }).not.toBeNull();

    const revealed = await readCanvas();
    expect(decodeFrame(revealed.found as string)).not.toBeNull();
  });
});

/* -------------------------------------------------- several accounts, both ends */

const SECOND = 'second@example.com';
const OTHER = 'other@example.org';
const OTHER_IMAP = {
  host: 'imap.example.org',
  port: 993,
  security: 'tls',
  username: OTHER,
  password: 'other-imap-Pa55word',
};
const OTHER_SMTP = {
  host: 'smtp.example.org',
  port: 465,
  security: 'tls',
  username: OTHER,
  password: 'other-smtp-Pa55word',
};
const PAIRING_CODE_RE = /^[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}$/;

/** Key-sized text that does not compress, so the code needs several frames. */
const bulkyKey = (seed: number) => {
  let state = seed;
  let body = '';
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < 1400; i += 1) {
    state = (state * 1103515245 + 12345) % 2147483648;
    // The high bits: the low ones of this generator repeat every 64 steps.
    body += alphabet[(state >> 16) % 64];
  }
  return `-----BEGIN PGP PRIVATE KEY BLOCK-----\n${body}\n-----END PGP PRIVATE KEY BLOCK-----`;
};

type Page = import('@playwright/test').Page;

/** A desktop browser signed in to three accounts, one on another provider. */
async function signInSender(page: Page) {
  await setupAuthenticatedSession(page);
  await page.addInitScript(
    ({ accounts, keys }) => {
      localStorage.setItem('webmail_accounts', JSON.stringify(accounts));
      localStorage.setItem('webmail_active_account', accounts[0].email);
      for (const [email, key] of Object.entries(keys)) {
        localStorage.setItem(
          `webmail_pgp_keys_${email}`,
          JSON.stringify([{ name: 'main', value: key }]),
        );
      }
    },
    {
      accounts: [
        { email: ACCOUNT, aliasAuth: `${ACCOUNT}:mock-password`, addedAt: 1 },
        { email: SECOND, aliasAuth: `${SECOND}:second-Pa55word`, addedAt: 2 },
        { email: OTHER, kind: 'imap', imap: OTHER_IMAP, smtp: OTHER_SMTP, addedAt: 3 },
      ],
      keys: { [ACCOUNT]: bulkyKey(7), [OTHER]: bulkyKey(11) },
    },
  );
  await page.route('**/api.forwardemail.net/**', (route) =>
    route.fulfill({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ Result: [] }),
    }),
  );
  await mockApi(page);
}

/**
 * Read every frame of the code on screen: the decoded text, as the scanner
 * would see it, and the picture of each frame, for a camera to be shown.
 */
async function captureCode(page: Page) {
  await page.addScriptTag({ path: JSQR_PATH });
  const collector = new FrameCollector();
  const texts = new Map<number, string>();
  const pictures = new Map<number, string>();
  const deadline = Date.now() + 60_000;

  while (!collector.complete && Date.now() < deadline) {
    const result = await page.evaluate(() => {
      const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="pairing-qr-canvas"]');
      const context = canvas?.getContext('2d');
      if (!canvas || !context) return null;
      const image = context.getImageData(0, 0, canvas.width, canvas.height);
      const jsQR = (globalThis as unknown as { jsQR: (...args: unknown[]) => unknown }).jsQR;
      const found = jsQR(image.data, image.width, image.height) as { data: string } | null;
      return found ? { data: found.data, picture: canvas.toDataURL('image/png') } : null;
    });
    const frame = result ? decodeFrame(result.data) : null;
    if (result && frame && !texts.has(frame.seq)) {
      // The picture is kept only if it is the frame that was decoded: the
      // canvas may have moved on between the two reads.
      texts.set(frame.seq, result.data);
      pictures.set(frame.seq, result.picture);
      collector.accept(result.data);
    }
    await page.waitForTimeout(100);
  }

  expect(collector.complete, 'never captured every frame of the code').toBe(true);
  return {
    collector,
    texts: [...texts.values()],
    pictures: [...pictures.values()],
  };
}

/**
 * A phone app with nobody signed in. `platform` picks the decoder the app
 * uses: iOS has no BarcodeDetector and reads the camera picture with the
 * bundled jsQR; Android asks the system's BarcodeDetector.
 *
 * The camera is a canvas the test draws the sender's frames on. On iOS the
 * app decodes those pixels itself. Android's detector is the system's, which
 * a desktop browser does not have, so there it answers with the text of the
 * frame the camera is showing.
 *
 * The app's native side is not here (this is the web build, where the calls
 * to it are stubs), so this phone has no mail engine: an account on another
 * provider is the one the import has to refuse and report. That account
 * being added where there is an engine is covered by the component test.
 */
async function openPhone(page: Page, platform: 'ios' | 'android') {
  await page.addInitScript((platform) => {
    const w = window as unknown as Record<string, unknown>;
    w.__TAURI_OS_PLUGIN_INTERNALS__ = { platform };
    w.__TAURI_INTERNALS__ = {
      invoke: async () => null,
      transformCallback: () => 0,
      unregisterCallback() {},
      convertFileSrc: (path: string) => path,
      postMessage() {},
      metadata: {
        currentWindow: { label: 'main' },
        currentWebview: { label: 'main', windowLabel: 'main' },
      },
      plugins: {},
    };

    const camera = document.createElement('canvas');
    camera.width = 480;
    camera.height = 480;
    const context = camera.getContext('2d')!;
    context.fillStyle = '#808080';
    context.fillRect(0, 0, 480, 480);
    let shownText = '';
    w.__showToCamera = async (picture: string, text: string) => {
      const image = new Image();
      image.src = picture;
      await image.decode();
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, 480, 480);
      context.drawImage(image, 40, 40, 400, 400);
      shownText = text;
    };
    // A canvas only sends a picture to its stream when it is drawn on.
    setInterval(() => {
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, 1, 1);
    }, 50);
    w.__cameraAsked = 0;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async () => {
          (w.__cameraAsked as number) += 1;
          return camera.captureStream(20);
        },
      },
    });

    if (platform === 'android') {
      w.BarcodeDetector = class {
        static getSupportedFormats = async () => ['qr_code'];
        detect = async () => (shownText ? [{ rawValue: shownText }] : []);
      };
    } else {
      delete w.BarcodeDetector;
    }
  }, platform);
  await page.routeWebSocket(/\/v1\/ws/, () => {});
  await page.route('**/api.forwardemail.net/**', (route) =>
    route.fulfill({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ Result: [] }),
    }),
  );
  await mockApi(page);
  await page.goto('/');
}

/** Hold each frame up to the phone's camera in turn until it has them all. */
async function showCodeToPhone(phone: Page, pictures: string[], texts: string[]) {
  const deadline = Date.now() + 60_000;
  const scanning = phone.getByText('Point at a Forward Email setup code');
  for (let i = 0; Date.now() < deadline; i += 1) {
    if (!(await scanning.isVisible().catch(() => false))) return;
    const at = i % pictures.length;
    await phone.evaluate(
      ([picture, text]) =>
        (
          window as unknown as { __showToCamera: (p: string, t: string) => Promise<void> }
        ).__showToCamera(picture, text),
      [pictures[at], texts[at]],
    );
    await phone.waitForTimeout(350);
  }
  throw new Error('the phone never finished reading the code');
}

const storedAccounts = (page: Page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem('webmail_accounts') || '[]'));

test.describe('QR device pairing (several accounts)', () => {
  test.skip(({ isMobile }) => isMobile, 'The sender is the desktop layout');

  test('the card is under the accounts in General and linked from About & Help', async ({
    page,
  }) => {
    await signInSender(page);
    await page.goto('/mailbox/settings');

    // No section to pick: it is on the page Settings opens with.
    const card = page.getByTestId('pairing-accounts');
    await expect(card).toBeVisible({ timeout: 15_000 });
    for (const email of [ACCOUNT, SECOND, OTHER]) {
      await expect(page.getByRole('checkbox', { name: `Include ${email}` })).toBeChecked();
    }
    await expect(card.getByText('example.org', { exact: true })).toBeVisible();

    // From the two sections people look in.
    for (const section of ['About & Help', 'Privacy & Security']) {
      await page.getByRole('button', { name: section, exact: true }).click();
      await expect(card).toBeHidden();
      await page.getByTestId('device-sync-link').click();
      await expect(card).toBeInViewport();
    }

    // And by a link.
    await page.getByRole('button', { name: 'Appearance', exact: true }).click();
    await page.evaluate(() => {
      window.location.hash = '#device-sync';
    });
    await expect(card).toBeInViewport();
  });

  for (const platform of ['ios', 'android'] as const) {
    test(`chosen accounts go from the browser to the ${platform} app`, async ({
      page,
      browser,
    }) => {
      test.setTimeout(240_000);

      /* ---- the computer: choose accounts, show the code ---- */
      await signInSender(page);
      const showButton = await openPairingSection(page);
      await expect(page.getByText('Accounts (3 of 3)')).toBeVisible();
      await page.getByRole('checkbox', { name: `Include ${SECOND}` }).click();
      await expect(page.getByText('Accounts (2 of 3)')).toBeVisible();

      await showButton.click();
      await expect(page.getByText(/expires in/i)).toBeVisible({ timeout: 60_000 });
      await page.getByRole('checkbox', { name: /keep the code visible/i }).click();
      const pairingCode = (await page.getByText(PAIRING_CODE_RE).textContent()) as string;

      // Two accounts with their keys do not fit one symbol: the code animates
      // and says how many frames it has.
      await expect(page.getByTestId('pairing-frame-count')).toBeVisible();
      const frameCount = Number(await page.getByTestId('pairing-frame-count').textContent());
      expect(frameCount).toBeGreaterThan(1);

      const { collector, texts, pictures } = await captureCode(page);
      expect(texts).toHaveLength(frameCount);

      // What the code carries is what was ticked, and nothing else.
      const assembled = collector.assemble();
      const sealKey = await unwrapSealKey(assembled.key, pairingCode, assembled.sessionSalt);
      const bundle = await openSealedBundle(assembled.sealed, sealKey);
      expect(bundle.v).toBe(2);
      expect(bundle.accounts?.map((entry) => entry.email)).toEqual([ACCOUNT, OTHER]);
      expect(bundle.accounts?.[1].account).toEqual({
        email: OTHER,
        kind: 'imap',
        imap: OTHER_IMAP,
        smtp: OTHER_SMTP,
      });
      expect(JSON.stringify(bundle)).not.toContain(SECOND);

      /* ---- the phone: scan it from the sign-in screen ---- */
      const context = await browser.newContext({ bypassCSP: true });
      const phone = await context.newPage();
      await phone.addInitScript(() => localStorage.setItem('webmail_first_run', 'done'));
      const requests: { url: string; headers: Record<string, string>; body: string }[] = [];
      phone.on('request', (request) =>
        requests.push({
          url: request.url(),
          headers: request.headers(),
          body: request.postData() || '',
        }),
      );
      await openPhone(phone, platform);

      await phone.getByTestId('scan-pairing-btn').click();
      await expect(phone.getByText('Point at a Forward Email setup code')).toBeVisible({
        timeout: 15_000,
      });
      await showCodeToPhone(phone, pictures, texts);

      // The frames alone open nothing: the code typed by hand does.
      await expect(phone.getByText('Enter the pairing code')).toBeVisible();
      await phone.getByPlaceholder('XXXX-XXXX').fill(pairingCode);
      await phone.getByRole('button', { name: 'Continue' }).click();

      // Everything is listed before anything is written.
      await expect(phone.getByText('Add these 2 accounts?')).toBeVisible({ timeout: 60_000 });
      const listed = phone.getByTestId('pairing-import-account');
      await expect(listed).toHaveCount(2);
      await expect(listed.nth(0)).toContainText(ACCOUNT);
      await expect(listed.nth(0)).toContainText('New account on this device');
      await expect(listed.nth(1)).toContainText(OTHER);
      await expect(listed.nth(1)).toContainText('cannot sign in to other email providers');
      expect(await storedAccounts(phone)).toEqual([]);
      const beforeAdd = requests.length;
      expect(
        requests.filter((request) => request.headers.authorization),
        'a request carried a sign-in before anything was approved',
      ).toEqual([]);

      await phone.getByRole('button', { name: 'Add account' }).click();

      // One line for each account, then on to the first one added.
      await expect(phone.getByText('1 of 2 done')).toBeVisible({ timeout: 30_000 });
      const lines = phone.getByTestId('pairing-import-result');
      await expect(lines.nth(0)).toContainText('Added');
      await expect(lines.nth(1)).toContainText('Not added');

      const saved = await storedAccounts(phone);
      // The one that could be added is, and the refused one left nothing.
      expect(saved.map((account: { email: string }) => account.email)).toEqual([ACCOUNT]);
      expect(saved[0].aliasAuth).toBe(`${ACCOUNT}:mock-password`);
      expect(await phone.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain(
        OTHER_IMAP.password,
      );
      expect(await phone.evaluate(() => localStorage.getItem('webmail_active_account'))).toBe(
        ACCOUNT,
      );
      // The keys came with their accounts.
      expect(
        await phone.evaluate(
          (email) => JSON.parse(localStorage.getItem(`webmail_pgp_keys_${email}`) || '[]').length,
          ACCOUNT,
        ),
      ).toBe(1);

      await phone.getByRole('button', { name: 'Done' }).click();
      await expect(phone).toHaveURL(/\/mailbox/, { timeout: 30_000 });

      // The other provider's passwords went from one device to the other in
      // the code and nowhere else: no request, before or after, carries them.
      await phone.waitForTimeout(2_000);
      expect(requests.length).toBeGreaterThan(beforeAdd);
      const secrets = [OTHER_IMAP.password, OTHER_SMTP.password].flatMap((password) => [
        password,
        Buffer.from(`${OTHER}:${password}`).toString('base64'),
      ]);
      for (const request of requests) {
        const sent = `${request.url}\n${JSON.stringify(request.headers)}\n${request.body}`;
        for (const secret of secrets) {
          expect(sent.includes(secret), `${request.url} carried another provider's password`).toBe(
            false,
          );
        }
      }

      await context.close();
    });
  }
});
