/** Says whether the Forward Email app is installed, and what to do next. */
import { browser } from 'wxt/browser';

const WEBMAIL = 'https://mail.forwardemail.net';
const DOWNLOAD = 'https://github.com/forwardemail/mail.forwardemail.net/releases/latest';

const status = document.getElementById('status')!;
const next = document.getElementById('next')!;
const link = (href: string, text: string) => {
  const a = document.createElement('a');
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener';
  a.textContent = text;
  return a;
};

browser.runtime
  .sendMessage('status')
  .catch(() => false)
  .then((ready) => {
    if (ready === true) {
      status.textContent = 'Ready. Your mail goes straight from this computer to your provider.';
      status.className = 'ok';
      next.append('Sign in with any mail account at ', link(WEBMAIL, 'mail.forwardemail.net'), '.');
      return;
    }
    status.textContent = 'The Forward Email app is not installed, or has not been opened yet.';
    status.className = 'missing';
    next.append(
      link(DOWNLOAD, 'Install the app'),
      ' and open it once. It connects to your mail provider for this extension; nothing goes through our servers.',
    );
  });
