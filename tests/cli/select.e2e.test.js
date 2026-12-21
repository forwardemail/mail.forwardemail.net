/**
 * A native <select>, drawn by TermDOM, chosen from with the mouse: a click
 * opens its list and a click on an option chooses it, as in a browser.
 */
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canRunInteractive, startTerminal, tempHome } from './terminal.js';

let session;
afterEach(async () => {
  await session?.stop();
  session = null;
});

describe.skipIf(!canRunInteractive)('a select in the terminal', () => {
  it('chooses the option that is clicked in its open list', async () => {
    session = startTerminal({
      home: tempHome(),
      cols: 120,
      rows: 40,
      // (the one-step sign-in, whatever engine this machine has built)
      env: { FORWARDEMAIL_ENGINE: path.join(os.tmpdir(), 'no-such-engine') },
    });
    // The language list under the sign-in form is a native select.
    await session.waitFor('Automatic (browser language) ▾');
    session.click('Automatic (browser language) ▾');
    // (the list runs past the bottom of the screen: an option near its top)
    await session.waitFor('Čeština', { label: 'the open list' });
    session.click('Čeština');
    await session.waitFor('Přihlásit se', { label: 'the sign-in form in Czech' });
    expect(session.screen()).toContain('Čeština ▾');
  });
});
