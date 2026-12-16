// The timer on a real phone: with "Check on a timer" on and the app in the
// background, mail that arrives is announced by the periodic job.
import fs from 'node:fs';
import { open, finish, sleep, EMAIL, PASSWORD, OUT } from './lib.mjs';
const [device, os] = process.argv.slice(2);
const tag = `${device} / Android ${os}`;
const stamp = Date.now().toString(36);
const results = [];
const b64 = (t) => Buffer.from(t).toString('base64');
const imap = {
  host: process.env.TEST_IMAP_HOST || 'imap.gmail.com',
  port: 993,
  security: 'tls',
  username: EMAIL,
  password: PASSWORD,
};
const smtp = {
  host: process.env.TEST_SMTP_HOST || 'smtp.gmail.com',
  port: 465,
  security: 'tls',
  username: EMAIL,
  password: PASSWORD,
};
console.log(`== timer on ${tag}`);
const d = await open(device, os, `timer ${tag}`);
const must = async (cmd, args) => {
  const a = await d.ask(cmd, args);
  if (!a.ok) throw new Error(`${cmd}: ${JSON.stringify(a.e).slice(0, 200)}`);
  return a.r;
};
const shade = async () => {
  await d.native();
  try {
    await d.mobile('openNotifications');
    await sleep(2500);
    const xml = await d.source();
    await d.key(4);
    return [...xml.matchAll(/ text="([^"]+)"/g)].map((m) => m[1]);
  } finally {
    await sleep(800);
    await d.web().catch(() => {});
  }
};
const note = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
};
try {
  await d.fill('input[type="email"]', EMAIL);
  await d.tap('Continue');
  await d.until(/Settings for the provider/, 60000);
  await d.fill('#login-password', PASSWORD);
  await sleep(800);
  await d.tap('Sign In');
  await d.until(/INBOX|Inbox/, 90000);
  await sleep(4000);
  const config = JSON.stringify({
    options: { interval: 15, battery: true, threshold: 20, low: 'slower' },
    preview: 'sender_subject',
    accounts: [{ email: EMAIL, imap }],
  });
  await must('mail_background_set', { mode: 'periodic', config });
  const s = await must('mail_background_status', {});
  note(
    'the timer is on, with no open connection',
    s.mode === 'periodic' && s.connected !== true,
    `every ${s.minutes} min`,
  );
  const sender = await must('smtp_open', { smtp });
  await d.native();
  await d.key(3);
  await sleep(8000);
  await d.web();
  // The look on leaving the screen has noted how far the inbox goes.
  const left = await must('mail_background_status', {});
  note(
    'leaving the screen notes how far the inbox was read',
    left.lastCheck > 0,
    left.lastCheck
      ? `looked ${Math.round((Date.now() - left.lastCheck) / 1000)} s ago`
      : 'no look recorded',
  );
  const subject = `Timer ${stamp}`;
  await must('smtp_send', {
    handle: sender,
    from: EMAIL,
    recipients: [EMAIL],
    message: b64(
      `From: Test Account <${EMAIL}>\r\nTo: ${EMAIL}\r\nSubject: ${subject}\r\nMessage-ID: <timer.${stamp}@test.invalid>\r\nDate: ${new Date().toUTCString().replace('GMT', '+0000')}\r\n\r\nSent while away.\r\n`,
    ),
  });
  const sentAt = Date.now();
  const reader = await must('mail_open', { imap });
  let seenCheck = left.lastCheck;
  let found = null;
  while (Date.now() - sentAt < 26 * 60 * 1000) {
    // Each look the phone records is noted, with what it found and what the
    // inbox held then.
    const now = await must('mail_background_status', {});
    if (now.lastCheck !== seenCheck) {
      seenCheck = now.lastCheck;
      const held = await must('imap_rows', { handle: reader, folder: 'INBOX', page: 1, limit: 8 });
      const subjects = held.rows.map((r) => {
        const header = Buffer.from(r.header, 'base64').toString();
        return `${r.uid}[${r.flags.join(' ')}] ${(header.match(/^Subject: (.*)$/im) || [])[1] || ''}`.slice(
          0,
          40,
        );
      });
      console.log(
        `  look at +${((Date.now() - sentAt) / 60000).toFixed(1)} min: found ${now.lastFound || 0}, failed ${now.lastFailed || 0}; inbox: ${subjects.join(' | ')}`,
      );
    }
    const texts = await shade();
    if (texts.includes(subject)) {
      found = texts;
      break;
    }
    await sleep(30000);
  }
  const minutes = ((Date.now() - sentAt) / 60000).toFixed(1);
  note(
    'the periodic job announces mail that arrived while away',
    Boolean(found),
    found
      ? `after ${minutes} min, once: ${found.filter((t) => t === subject).length === 1}`
      : `nothing within ${minutes} min`,
  );
  const after = await must('mail_background_status', {});
  note(
    'the job recorded its look',
    after.lastCheck > left.lastCheck,
    `last look ${Math.round((Date.now() - after.lastCheck) / 1000)} s ago`,
  );
  await must('mail_background_set', { mode: 'off', config: '' });
  const handle = await must('mail_open', { imap });
  const page = await must('imap_rows', { handle, folder: 'INBOX', page: 1, limit: 15 });
  const mine = page.rows
    .filter((r) => Buffer.from(r.header, 'base64').toString().includes(subject))
    .map((r) => r.uid);
  if (mine.length) await must('imap_delete_many', { handle, folder: 'INBOX', uids: mine });
} catch (err) {
  note('stopped early', false, String(err.message).slice(0, 300));
} finally {
  fs.writeFileSync(
    `${OUT}/timer-${device.replace(/\W+/g, '-')}-${os}.json`,
    JSON.stringify({ device, os, results }, null, 1),
  );
  await finish(d, results);
  console.log(`== timer on ${tag}: ${results.filter((r) => r.ok).length}/${results.length} passed`);
}
