/**
 * The calendar is mounted with every mailbox, the demo's too. In the phone
 * apps its reminders ask for notification permission, and in the demo that
 * put the system prompt over the inbox of someone only looking around.
 */
vi.mock('../../src/utils/platform.js', async (importOriginal) => ({
  ...(await importOriginal()),
  isTauri: true,
}));
vi.mock('../../src/utils/notification-bridge.js', () => ({
  notify: vi.fn(async () => {}),
  requestPermission: vi.fn(async () => 'granted'),
}));
const demo = vi.hoisted(() => ({ on: true }));
vi.mock('../../src/utils/demo-mode.js', () => ({ isDemoMode: () => demo.on }));

import { requestPermission } from '../../src/utils/notification-bridge.js';
import { clearTaskReminders, refreshTaskReminders } from '../../src/utils/task-reminders.ts';

it('asks for permission once an account is signed in, never in the demo', () => {
  refreshTaskReminders([]);
  expect(requestPermission).not.toHaveBeenCalled();

  demo.on = false;
  refreshTaskReminders([]);
  refreshTaskReminders([]);
  expect(requestPermission).toHaveBeenCalledTimes(1);
  clearTaskReminders();
});
