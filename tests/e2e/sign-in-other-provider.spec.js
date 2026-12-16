import { expect, test } from '@playwright/test';

// A password for an address at another provider never leaves for Forward
// Email. Before anything is sent, the API is asked whether the address's
// domain is on Forward Email, with the domain alone.

const PASSWORD = 'a-made-up-Pa55word';

// Every request to the API, and what the API says about a domain.
async function watchApi(page, answer) {
  const seen = [];
  await page.route('https://api.forwardemail.net/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    seen.push({
      path: url.pathname,
      search: url.search,
      authorization: request.headers().authorization || null,
      body: request.postData() || '',
    });
    if (url.pathname === '/v1/mail-route') {
      if (answer === null) return route.abort('failed');
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ route: answer }),
      });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  });
  return seen;
}

async function signIn(page, address) {
  await page.goto('/');
  await page.locator('#login-email').fill(address);
  await page.locator('#login-password').fill(PASSWORD);
  await page.locator('form button[type="submit"]').click();
}

const withPassword = (seen) =>
  seen.filter(
    (request) =>
      request.authorization ||
      request.body.includes(PASSWORD) ||
      request.search.includes(encodeURIComponent(PASSWORD)),
  );

test.describe('Signing in with an address that is not on Forward Email', () => {
  test.skip(({ isMobile }) => isMobile, 'The setup card is for desktop browsers');

  test('a custom domain at another provider: the password is not sent', async ({ page }) => {
    const seen = await watchApi(page, 'other');
    await signIn(page, 'kim@smallshop.example');

    const card = page.getByTestId('mail-engine-missing');
    await expect(card).toHaveAttribute('role', 'alert');
    await expect(card).toContainText('smallshop.example addresses need one more step');
    await expect(card).toContainText('Nothing was sent');
    await expect(page.locator('#login-password')).toHaveValue('');
    await expect(page).toHaveURL(/\/$/);

    // asked about the domain alone, and nothing carried the password
    expect(seen.map((request) => request.path + request.search)).toEqual([
      '/v1/mail-route?domain=smallshop.example',
    ]);
    expect(withPassword(seen)).toEqual([]);
  });

  test('a Gmail address: nothing is asked and nothing is sent', async ({ page }) => {
    const seen = await watchApi(page, 'forwardemail');
    await signIn(page, 'someone@gmail.com');
    await expect(page.getByTestId('mail-engine-missing')).toContainText(
      'Gmail addresses need one more step',
    );
    expect(seen).toEqual([]);
  });

  test('when the check cannot be made, the password stays and the form says so', async ({
    page,
  }) => {
    const seen = await watchApi(page, null);
    await signIn(page, 'kim@smallshop.example');
    await expect(page.locator('#login-error')).toContainText(
      'Could not check where smallshop.example is hosted, so your password was not sent',
    );
    expect(withPassword(seen)).toEqual([]);
  });

  test('an address on Forward Email signs in as before', async ({ page }) => {
    const seen = await watchApi(page, 'forwardemail');
    await signIn(page, 'ada@ourshop.example');
    await expect(page).toHaveURL(/\/mailbox/);
    const sent = withPassword(seen);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent[0].path).toBe('/v1/folders');
    // the question came first
    expect(seen[0].path + seen[0].search).toBe('/v1/mail-route?domain=ourshop.example');
  });
});
