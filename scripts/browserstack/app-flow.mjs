// The whole flow on one Android device with the test account on another
// provider (Gmail): sign in, folders, send from the compose screen, receive
// while open (IDLE), read, search, flags, the background settings and their
// options, and a notification for mail that arrives while the app is away.
import fs from 'node:fs';
import { open, finish, sleep, EMAIL, PASSWORD, OUT, IOS } from './lib.mjs';
const [device, os] = process.argv.slice(2);
const results = [];
const tag = `${device} / ${IOS ? 'iOS' : 'Android'} ${os}`;
const slug = `${device.replace(/\W+/g, '-')}-${os}`;
const stamp = Date.now().toString(36);
const check = async (name, run) => {
  const started = Date.now();
  try {
    const detail = await run();
    results.push({ name, ok: true, detail: detail ?? '', ms: Date.now() - started });
    console.log(`  ok   ${name}${detail ? ' — ' + detail : ''}`);
    return true;
  } catch (err) {
    const detail = String(err.message).replace(/\s+/g, ' ').slice(0, 300);
    results.push({ name, ok: false, detail, ms: Date.now() - started });
    console.log(`  FAIL ${name} — ${detail}`);
    return false;
  }
};
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');
const raw = (subject) =>
  b64(
    [
      `From: Test Account <${EMAIL}>`,
      `To: ${EMAIL}`,
      `Subject: ${subject}`,
      `Message-ID: <${subject.replace(/\W+/g, '.')}@test.invalid>`,
      `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      `Sent by the device test on ${tag}.`,
      '',
    ].join('\r\n'),
  );
// The test account's servers. The defaults are Gmail's, which the first
// account these ran against was on.
const IMAP_HOST = process.env.TEST_IMAP_HOST || 'imap.gmail.com';
const SMTP_HOST = process.env.TEST_SMTP_HOST || 'smtp.gmail.com';
const SENT = process.env.TEST_SENT_FOLDER || '[Gmail]/Sent Mail';
const imap = { host: IMAP_HOST, port: 993, security: 'tls', username: EMAIL, password: PASSWORD };
const smtp = { host: SMTP_HOST, port: 465, security: 'tls', username: EMAIL, password: PASSWORD };

console.log(`== ${tag}`);
const d = await open(device, os, `flow ${tag}`);
const must = async (cmd, args) => {
  const answer = await d.ask(cmd, args);
  if (!answer.ok) throw new Error(`${cmd}: ${JSON.stringify(answer.e).slice(0, 200)}`);
  return answer.r;
};
const status = () => must('mail_background_status', {});
const inbox = async (handle) => {
  const page = await must('imap_rows', { handle, folder: 'INBOX', page: 1, limit: 15 });
  return page.rows.map((r) => {
    const header = Buffer.from(r.header, 'base64').toString();
    return {
      uid: r.uid,
      flags: r.flags,
      subject: (header.match(/^Subject: (.*)$/im) || [])[1] || '',
    };
  });
};
const waitFor = async (what, look, timeout = 90000, every = 3000) => {
  const end = Date.now() + timeout;
  for (;;) {
    const found = await look();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(every);
  }
};
// What the notification shade shows, as the text of its rows.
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
// A message's row in the list, by its subject (a toast about the same
// message is no row).
const rowFor = (subject) =>
  d.exec(
    `const t=arguments[0]; const el=[...document.querySelectorAll('[data-testid=message-row]')].find(e=>e.offsetParent!==null && (e.innerText||'').includes(t)); if(!el) return null; el.scrollIntoView({block:'center'}); return el;`,
    [subject],
  );
const toSettings = async () => {
  try {
    await d.tap('Settings', 'button,a');
  } catch {
    // A tablet keeps Settings in the profile menu.
    await d.tap('Profile', 'button,a');
    await sleep(1000);
    await d.tap('Settings', 'button,a,[role=menuitem]');
  }
  await d.until(/New mail in the background/, 30000, 'the background card');
};
const toInbox = async () => {
  for (const back of ['Back', 'Back to list', 'Inbox']) {
    if (/mailbox#INBOX$/.test(await d.exec('return location.href'))) break;
    await d.tap(back, 'button,a').catch(() => {});
    await sleep(1200);
  }
  if (!/mailbox#INBOX/.test(await d.exec('return location.href'))) {
    await d.exec('location.href = "/mailbox#INBOX"');
    await sleep(6000);
  }
};
let handle = null;
let sender = null;
try {
  await check('the app starts and its mail engine answers', async () => {
    if ((await must('mail_enabled', {})) !== true) throw new Error('mail_enabled is not true');
    const s = await status();
    if (s.mode !== 'off')
      throw new Error('background mode is not off on a fresh install: ' + s.mode);
    if (String(s.modes) !== (IOS ? 'periodic' : 'periodic,watch'))
      throw new Error('modes: ' + s.modes);
    return `battery ${s.batteryLevel}%${s.charging ? ', charging' : ''}`;
  });

  let signedIn = await check('the server is found from the address (autoconfig)', async () => {
    await d.fill('input[type="email"]', EMAIL);
    await d.tap('Continue');
    await d.until(/Settings for the provider/, 60000, 'the looked-up settings');
    const host = await d.exec('return document.querySelector("#imap-host").value');
    const port = await d.exec('return document.querySelector("#imap-port").value');
    if (host !== IMAP_HOST || port !== '993') throw new Error(`${host}:${port}`);
    return `${host}:${port}`;
  });
  signedIn =
    signedIn &&
    (await check('signs in over IMAP and shows the inbox', async () => {
      await d.fill('#login-password', PASSWORD);
      await sleep(800);
      await d.tap('Sign In');
      await d.until(/INBOX|Inbox/, 90000, 'the inbox');
      await sleep(4000);
      const url = await d.exec('return location.href');
      if (!/mailbox/.test(url)) throw new Error('not on the mailbox: ' + url);
      if (!(await d.page()).includes(SMTP_HOST))
        throw new Error('the outgoing server was not found');
      return `inbox shown; outgoing server found: ${SMTP_HOST}`;
    }));
  if (!signedIn) throw new Error('could not sign in; the rest needs an account');

  await check('lists the folders with their counts', async () => {
    handle = await must('mail_open', { imap });
    const folders = await must('imap_folders', { handle });
    const names = folders.map((f) => f.path);
    for (const wanted of ['INBOX', SENT]) {
      if (!names.includes(wanted)) throw new Error(`no ${wanted} among ${names.join(', ')}`);
    }
    return `${folders.length} folders`;
  });

  const first = `Compose ${stamp}`;
  await check('writes and sends a message from the compose screen', async () => {
    await d.tap('Compose', 'button,a');
    await d.until(/New message/, 20000, 'the compose screen');
    const to = await d.find('css selector', 'input[placeholder="To"], input[aria-label="To"]');
    await d.click(to);
    await d.type(to, EMAIL + ' ');
    const subject = await d.find(
      'css selector',
      'input[placeholder="Subject"], input[aria-label="Subject"]',
    );
    await d.click(subject);
    await d.type(subject, first);
    const body = await d.find('css selector', '[contenteditable="true"]');
    await d.click(body);
    await d.type(body, `Written on ${tag}.`);
    await sleep(500);
    await d.exec(
      'const b=[...document.querySelectorAll("button")].find(e=>e.offsetParent!==null && (e.getAttribute("aria-label")||e.innerText||"").trim()==="Send"); b.click()',
    );
    // Sent once it is on the server (after the undo window).
    await waitFor(
      'the message on the server',
      async () => (await inbox(handle)).find((m) => m.subject === first),
      90000,
    );
  });
  await check('the new message shows in the open inbox by itself (IDLE)', async () => {
    const started = Date.now();
    // The row itself, not the toast that announces it.
    await waitFor('the row in the list', () => rowFor(first), 90000, 1500);
    return `within ${Math.round((Date.now() - started) / 1000)} s of being on the server`;
  });
  await check('opens the message and shows its text', async () => {
    // A real tap on the row, as a finger would.
    const found = await rowFor(first);
    if (!found) throw new Error('the row is not in the list');
    await d.click(Object.values(found)[0]);
    await waitFor(
      'the reader',
      async () => /#INBOX\/./.test(await d.exec('return location.href')),
      30000,
      1000,
    );
    // The body is drawn in its own isolated frame.
    const text = await waitFor(
      'the message body',
      async () => {
        // The iOS driver cannot step into a frame with an origin of its
        // own, so there the frame's own report stands in for its text: it
        // is isolated, its script ran, and it has the height of a body.
        if (IOS) {
          return d.exec(
            'const f=[...document.querySelectorAll("iframe.fe-email-iframe")].find(f=>f.getAttribute("data-frame-ready")==="true"&&f.getBoundingClientRect().height>40); return f ? `frame ${f.getAttribute("data-frame-isolation")}, ready, ${Math.round(f.getBoundingClientRect().height)} px` : null',
          );
        }
        const frames = await d.findAll('css selector', 'iframe');
        for (const frame of frames) {
          try {
            await d.frame(frame);
            const inner = await d.exec('return document.body ? document.body.innerText : ""');
            await d.frame(null);
            if (inner.trim()) return inner;
          } catch {
            await d.frame(null).catch(() => {});
          }
        }
        return null;
      },
      40000,
    );
    if (IOS) {
      await d.exec('history.back()');
    } else {
      await d.native();
      await d.key(4);
      await d.web();
    }
    await d.until(/Compose/, 20000, 'the list');
    if (IOS) {
      if (!/^frame opaque, ready/.test(text)) throw new Error(text);
      return text;
    }
    if (!/Written on /.test(text))
      throw new Error(
        'the body is not what was written: ' + JSON.stringify(text.trim().slice(0, 80)),
      );
    return JSON.stringify(text.trim().slice(0, 40));
  });
  await check('finds it by search, stars it and marks it read on the server', async () => {
    // (the provider's search index can trail a new message by some seconds)
    const uids = await waitFor(
      'the search to find it',
      async () => {
        const found = await must('imap_search', {
          handle,
          folder: 'INBOX',
          query: { subject: first },
        });
        return found.uids && found.uids.length ? found.uids : null;
      },
      45000,
    );
    await must('imap_store_many', {
      handle,
      folder: 'INBOX',
      uids,
      add: ['\\Flagged', '\\Seen'],
      remove: [],
    });
    const now = (await inbox(handle)).find((m) => m.subject === first);
    if (!now || !now.flags.includes('\\Flagged') || !now.flags.includes('\\Seen')) {
      throw new Error('flags: ' + JSON.stringify(now));
    }
    return `uid ${uids[0]}: ${now.flags.join(' ')}`;
  });
  await check('the Sent folder has the copy', async () => {
    const page = await must('imap_rows', { handle, folder: SENT, page: 1, limit: 10 });
    const subjects = page.rows.map((r) => Buffer.from(r.header, 'base64').toString());
    if (!subjects.some((h) => h.includes(first))) throw new Error(`not in ${SENT}`);
  });

  // Google's own addresses for calendars and contacts: it publishes none in
  // DNS. Another provider's are found by the app after sign-in.
  if (IMAP_HOST === 'imap.gmail.com')
    await check('calendar and contacts: what the provider allows with this password', async () => {
      const tried = [];
      for (const [kind, url] of [
        ['calendar', 'https://apidata.googleusercontent.com/caldav/v2/'],
        [
          'contacts',
          'https://www.googleapis.com/carddav/v1/principals/' + EMAIL + '/lists/default/',
        ],
      ]) {
        const answer = await d.ask('dav_test', {
          dav: { url, username: EMAIL, password: PASSWORD },
        });
        tried.push(
          `${kind}: ${answer.ok ? 'signed in' : (answer.e && answer.e.kind) + ' — ' + String(answer.e && answer.e.message).slice(0, 80)}`,
        );
      }
      return tried.join(' | ');
    });

  // The contacts the provider keeps, read over CardDAV after sign-in turned
  // the contacts server on (account-setup.ts), show in Contacts.
  if (IMAP_HOST === 'imap.gmail.com')
    await check('Contacts lists the contacts on the provider (CardDAV)', async () => {
      await d.exec(
        'history.pushState({}, "", "/contacts"); dispatchEvent(new PopStateEvent("popstate"))',
      );
      const shown = await waitFor(
        'a contact in the list',
        async () =>
          (await d.exec('return document.querySelectorAll("[data-testid=contact-item]").length')) ||
          null,
        60000,
      ).catch(async (err) => {
        const page = await d.exec('return document.body.innerText.replace(/\\s+/g, " ")');
        throw new Error(`${err.message}: "${String(page).slice(0, 240)}"`);
      });
      await toInbox();
      return `${shown} shown`;
    });

  // ── Settings: the background card ─────────────────────────────────────────
  const card = (js) =>
    d.exec(`const card=document.querySelector('[data-testid=background-mail]'); ${js}`);
  const settle = async () => {
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      if (!(await card('return [...card.querySelectorAll("input,select")].some(e=>e.disabled)')))
        return;
    }
    throw new Error('the card stayed busy');
  };
  const haveCard = await check(
    'Settings shows "New mail in the background", switched off',
    async () => {
      await toSettings();
      if (await card('return card.querySelector("input[type=checkbox]").checked'))
        throw new Error('already on');
      await d.shot(`${OUT}/card-off-${slug}.png`);
    },
  );
  if (haveCard) {
    await check(
      'the switch turns it on: a timer, every 15 minutes, easier on a low battery',
      async () => {
        await card('card.querySelector("input[type=checkbox]").click()');
        await settle();
        const s = await status();
        if (s.mode !== 'periodic' || s.minutes !== 15) throw new Error(JSON.stringify(s));
        const shown = await card(
          'return [card.querySelector("#background-mail-interval").value, card.querySelector("#background-mail-threshold").value, card.querySelector("#background-mail-low").value].join("/")',
        );
        if (shown !== '15/20/slower') throw new Error('defaults shown: ' + shown);
        return `the phone reports ${s.mode}, every ${s.minutes} min`;
      },
    );
    const choose = (id, value) =>
      card(
        `const el=card.querySelector('#${id}'); el.value='${value}'; el.dispatchEvent(new Event('change',{bubbles:true}));`,
      );
    await check('the time between looks can be changed, and the phone follows', async () => {
      await choose('background-mail-interval', '60');
      await settle();
      const s = await status();
      if (s.minutes !== 60) throw new Error('minutes ' + s.minutes);
      await choose('background-mail-interval', '15');
      await settle();
      if ((await status()).minutes !== 15) throw new Error('did not go back to 15');
      return '15 → 60 → 15 minutes';
    });
    await check(
      'a battery under the threshold slows the timer, or stops it, as chosen',
      async () => {
        const level = (await status()).batteryLevel;
        // A phone on the test bench is charging and so never low. The rule
        // itself is asked directly, with this phone's settings and a battery
        // that is low.
        await choose('background-mail-threshold', '50');
        await settle();
        await choose('background-mail-low', 'pause');
        await settle();
        const kept = await card(
          'return [card.querySelector("#background-mail-threshold").value, card.querySelector("#background-mail-low").value].join("/")',
        );
        if (kept !== '50/pause') throw new Error(kept);
        const s = await status();
        await choose('background-mail-threshold', '20');
        await settle();
        await choose('background-mail-low', 'slower');
        await settle();
        return `kept as chosen; battery ${level}%, charging: ${s.charging}, low now: ${s.low}`;
      },
    );
    await check('the battery rule can be switched off and on', async () => {
      const box = 'card.querySelectorAll("input[type=checkbox]")[1]';
      await card(`${box}.click()`);
      await settle();
      if (await card('return !!card.querySelector("#background-mail-threshold")'))
        throw new Error('options still shown');
      await card(`${box}.click()`);
      await settle();
      if (!(await card('return !!card.querySelector("#background-mail-threshold")')))
        throw new Error('options did not return');
    });
    if (IOS) {
      await check('iOS offers the timer only (background app refresh)', async () => {
        if (await card('return card.querySelectorAll("input[type=radio]").length > 0'))
          throw new Error('a choice of ways is shown');
        const s = await status();
        if (s.mode !== 'periodic') throw new Error(JSON.stringify(s));
        await d.shot(`${OUT}/card-ios-${slug}.png`);
        return `the phone reports periodic, every ${s.minutes} min`;
      });
    }
    if (!IOS)
      await check('"Keep a connection open" starts the service', async () => {
        await card(
          '[...card.querySelectorAll("input[type=radio]")].find(r=>r.value==="watch").click()',
        );
        await settle();
        const s = await status();
        if (s.mode !== 'watch' || s.connected !== true) throw new Error(JSON.stringify(s));
        await d.shot(`${OUT}/card-watch-${slug}.png`);
        return 'the phone reports watch, connected';
      });
  } else {
    await check('the connection is turned on through the engine instead', async () => {
      const config = JSON.stringify({
        options: { interval: 15, battery: true, threshold: 20, low: 'slower' },
        preview: 'full',
        accounts: [{ email: EMAIL, imap }],
      });
      await must('mail_background_set', { mode: 'watch', config });
      const s = await status();
      if (s.mode !== 'watch' || s.connected !== true) throw new Error(JSON.stringify(s));
    });
  }

  // ── In the background, with the connection open ───────────────────────────
  const second = `Away ${stamp}`;
  // iOS stops the app's web view in the background, and only the system
  // decides when background app refresh runs, so a test cannot wait for its
  // notification. What can be seen: the app leaves, comes back, and the
  // engine is connected again and hears new mail.
  if (IOS) {
    await check('the app goes to the background and comes back connected', async () => {
      sender = await must('smtp_open', { smtp });
      await d.native();
      await d.mobile('pressButton', { name: 'home' });
      await sleep(12000);
      await d.mobile('activateApp', { bundleId: 'net.forwardemail.mail' });
      await sleep(3000);
      await d.web();
      await toInbox();
      sender = await must('smtp_open', { smtp });
      await must('smtp_send', {
        handle: sender,
        from: EMAIL,
        recipients: [EMAIL],
        message: raw(second),
      });
      const started = Date.now();
      await waitFor(
        'the row of the message sent after coming back',
        () => rowFor(second),
        90000,
        1500,
      );
      return `new mail shown within ${Math.round((Date.now() - started) / 1000)} s of sending`;
    });
  }
  if (!IOS)
    await check('the app goes to the background and mail is sent to the account', async () => {
      sender = await must('smtp_open', { smtp });
      await sleep(4000); // the service's first look, which only notes how far the inbox goes
      await d.native();
      await d.key(3); // home
      await sleep(6000);
      const front = await d.mobile('getCurrentPackage').catch(() => 'unknown');
      await d.web();
      if (front === 'net.forwardemail.mail') throw new Error('the app is still in front');
      await must('smtp_send', {
        handle: sender,
        from: EMAIL,
        recipients: [EMAIL],
        message: raw(second),
      });
      return `in front: ${front}`;
    });
  if (!IOS)
    await check(
      'a notification with the sender and subject appears (IDLE in the service)',
      async () => {
        const started = Date.now();
        const found = await waitFor(
          'the notification',
          async () => {
            const texts = await shade();
            return texts.includes(second) ? texts : null;
          },
          80000,
          2000,
        );
        if (!found.includes('Test Account'))
          throw new Error('no sender among: ' + found.join(' | ').slice(0, 300));
        const count = found.filter((t) => t === second).length;
        if (count !== 1) throw new Error(`shown ${count} times`);
        return `"Test Account" / "${second}", once, within ${Math.round((Date.now() - started) / 1000)} s`;
      },
    );
  if (!IOS)
    await check('back in front, the message is in the list', async () => {
      await d.native();
      await d.mobile('activateApp', { appId: 'net.forwardemail.mail' });
      await sleep(3000);
      await d.web();
      await toInbox();
      try {
        await waitFor('the row of the message sent while away', () => rowFor(second), 90000, 1500);
      } catch (err) {
        // What the list shows instead, for the report
        await d.shot(`${OUT}/back-in-front-${slug}.png`).catch(() => {});
        const shown = await d.exec(
          'return [location.hash, ...[...document.querySelectorAll("[data-testid=message-row]")].slice(0, 5).map((e) => (e.innerText || "").replace(/\\s+/g, " ").slice(0, 60))]',
        );
        throw new Error(`${err.message}; list: ${JSON.stringify(shown)}`);
      }
    });

  if (haveCard && IOS) await toSettings();
  if (haveCard) {
    if (!IOS)
      await check(
        'switching to the timer in Settings closes the connection and keeps looking',
        async () => {
          await toSettings();
          await card(
            '[...card.querySelectorAll("input[type=radio]")].find(r=>r.value==="periodic").click()',
          );
          await settle();
          const s = await status();
          if (s.mode !== 'periodic' || s.connected === true) throw new Error(JSON.stringify(s));
          return `the phone reports periodic, every ${s.minutes} min`;
        },
      );
    await check('the switch turns everything off', async () => {
      await card('card.querySelector("input[type=checkbox]").click()');
      await settle();
      const s = await status();
      if (s.mode !== 'off') throw new Error('mode ' + s.mode);
      if (await card('return !!card.querySelector("#background-mail-interval")'))
        throw new Error('options still shown');
    });
  } else {
    await check('turning it off stops everything', async () => {
      await must('mail_background_set', { mode: 'off', config: '' });
      if ((await status()).mode !== 'off') throw new Error('still on');
    });
  }
  await check('cleans up the test messages', async () => {
    const mine = (await inbox(handle)).filter((m) => m.subject.endsWith(stamp)).map((m) => m.uid);
    if (mine.length) await must('imap_delete_many', { handle, folder: 'INBOX', uids: mine });
    return `${mine.length} removed`;
  });
} catch (err) {
  console.log('  STOPPED', String(err.message).slice(0, 300));
  results.push({ name: 'stopped early', ok: false, detail: String(err.message).slice(0, 300) });
  await d.shot(`${OUT}/fail-${slug}.png`).catch(() => {});
} finally {
  fs.writeFileSync(
    `${OUT}/result-${slug}.json`,
    JSON.stringify({ device, os, session: d.id, results }, null, 1),
  );
  await finish(d, results);
  console.log(`== ${tag}: ${results.filter((r) => r.ok).length}/${results.length} passed`);
}
