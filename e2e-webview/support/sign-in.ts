/**
 * The sign-in form says which kind it is once the app has checked whether
 * custom servers can be offered: "two-step" (address, then password) or
 * "one-step" (Forward Email only). Until then it reads "checking" and cannot
 * be sent. Tests wait for it so they never type into the form mid-switch.
 */
export async function signInForm(browser: WebdriverIO.Browser): Promise<'one-step' | 'two-step'> {
  let kind = '';
  await browser.waitUntil(
    async () => {
      kind = await browser.execute(
        () => document.querySelector('form[data-sign-in]')?.getAttribute('data-sign-in') ?? '',
      );
      return kind === 'one-step' || kind === 'two-step';
    },
    { timeout: 20_000, timeoutMsg: 'the sign-in form never finished checking which kind it is' },
  );
  // These tests are not about the setup after a first sign-in, whose dialog
  // would lie over the mailbox (tests/e2e/first-run.spec.js covers it).
  await browser.execute(() => localStorage.setItem('webmail_first_run', 'done'));
  return kind as 'one-step' | 'two-step';
}
