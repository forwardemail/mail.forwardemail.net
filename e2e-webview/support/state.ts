export async function clearStorage(browser: WebdriverIO.Browser): Promise<void> {
  await browser.execute(() => {
    try {
      localStorage.clear();
      sessionStorage.clear();
    } catch {
      // Origin may not be ready yet; navigation will retry.
    }
  });
}

export async function currentPath(browser: WebdriverIO.Browser): Promise<string> {
  return browser.execute(() => location.pathname) as Promise<string>;
}

/**
 * Turn Settings > Appearance > Layout preview off for the next load. The
 * preview is the default on desktop, so specs written against the top bar
 * (its Settings, Calendar, theme and sidebar buttons, and the Back buttons on
 * other pages) pin it off. Call it after clearStorage and before the openApp
 * that loads the page.
 */
export async function turnOffLayoutPreview(browser: WebdriverIO.Browser): Promise<void> {
  await browser.execute(() => {
    try {
      localStorage.setItem('webmail_layout_preview', 'false');
    } catch {
      // Origin may not be ready yet; navigation will retry.
    }
  });
}
