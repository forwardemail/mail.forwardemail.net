/**
 * The demo signs in as a mailbox, and a mailbox's account answer carries its
 * `settings`. Without them the settings store read the demo as an API-key
 * session ("Account response missing `settings`") and would not treat the
 * answer as the label list.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  activateDemoMode,
  deactivateDemoMode,
  interceptDemoRequest,
} from '../../src/utils/demo-mode';
import { extractSettingsFromAccount } from '../../src/stores/settings-helpers';

beforeEach(() => activateDemoMode());
afterEach(() => deactivateDemoMode());

describe('demo account answer', () => {
  it('has the settings of a mailbox account', () => {
    const res = interceptDemoRequest('Account', {}, { method: 'GET' });
    expect(res.handled).toBe(true);
    const account = res.result as { email: string; settings?: unknown };

    expect(account.email).toBe('demo@forwardemail.net');
    expect(account.settings).toBeTypeOf('object');
    expect(account.settings).not.toBeNull();
    // and they read as a mailbox with no labels of its own yet
    expect(extractSettingsFromAccount(account as never).labels).toEqual([]);
  });
});
