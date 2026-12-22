import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/svelte';

// The status bar is desktop-app only; the flag is read at module evaluation,
// so it is flipped per test through a hoisted holder the mock reads live.
const platform = vi.hoisted(() => ({
  desktop: true,
  mobile: false,
  native: 'macos' as string | null,
}));
vi.mock('../../src/utils/platform.js', () => ({
  isTauri: false,
  get isTauriDesktop() {
    return platform.desktop;
  },
  get isTauriMobile() {
    return platform.mobile;
  },
  get nativePlatform() {
    return platform.native;
  },
}));

const probe = vi.hoisted(() => ({
  supported: true as boolean | null,
  answer: Promise.resolve(true),
  mustBeOpaque: false,
}));
vi.mock('../../src/utils/frame-isolation-probe', () => ({
  emailFrameMustBeOpaque: () => probe.mustBeOpaque,
  knownOpaqueFrameSupport: () => probe.supported,
  probeOpaqueFrameSupport: () => probe.answer,
}));

import EmailIframe from '../../src/svelte/components/EmailIframe.svelte';

afterEach(() => {
  cleanup();
  platform.desktop = true;
  platform.mobile = false;
  platform.native = 'macos';
  vi.useRealTimers();
  probe.supported = true;
  probe.answer = Promise.resolve(true);
  probe.mustBeOpaque = false;
});

/** Post a message the way the sandboxed runtime would, from this iframe's window. */
function postFromIframe(data: Record<string, unknown>) {
  const iframe = document.querySelector('iframe.fe-email-iframe') as HTMLIFrameElement;
  expect(iframe).not.toBeNull();
  window.dispatchEvent(
    new MessageEvent('message', { data, origin: 'null', source: iframe.contentWindow }),
  );
}

describe('<EmailIframe /> link preview status bar', () => {
  it('is hidden until the runtime reports a hovered link', async () => {
    render(EmailIframe, { props: { html: '<p>hi</p>', messageId: 'm1' } });
    expect(screen.queryByTestId('link-preview')).toBeNull();

    postFromIframe({
      type: 'link-hover',
      payload: { url: 'https://forwardemail.net/docs?x=1', text: 'Docs' },
    });
    const bar = await screen.findByTestId('link-preview');
    expect(bar.textContent).toContain('https://');
    expect(bar.textContent).toContain('forwardemail.net');
    expect(bar.textContent).toContain('/docs?x=1');
    expect(bar.classList.contains('fe-link-preview-warn')).toBe(false);

    postFromIframe({ type: 'link-hover-end', payload: {} });
    await waitFor(() => expect(screen.queryByTestId('link-preview')).toBeNull());
  });

  it('warns when the link text names a different host', async () => {
    render(EmailIframe, { props: { html: '<p>hi</p>', messageId: 'm2' } });
    postFromIframe({
      type: 'link-hover',
      payload: { url: 'https://evil.example/login', text: 'https://www.paypal.com/' },
    });
    const bar = await screen.findByTestId('link-preview');
    expect(bar.classList.contains('fe-link-preview-warn')).toBe(true);
    expect(bar.textContent).toContain('Text says www.paypal.com, link goes to');
    expect(bar.textContent).toContain('evil.example');
  });

  it('renders the href as text, never as markup', async () => {
    render(EmailIframe, { props: { html: '<p>hi</p>', messageId: 'm3' } });
    postFromIframe({
      type: 'link-hover',
      payload: { url: 'https://example.org/<img src=x onerror=alert(1)>', text: '' },
    });
    const bar = await screen.findByTestId('link-preview');
    expect(bar.querySelector('img')).toBeNull();
    expect(bar.textContent).toContain('%3Cimg');
  });

  it('ignores unsupported schemes and messages from other windows', async () => {
    render(EmailIframe, { props: { html: '<p>hi</p>', messageId: 'm4' } });
    postFromIframe({ type: 'link-hover', payload: { url: 'javascript:alert(1)', text: 'x' } });
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'link-hover', payload: { url: 'https://example.org/', text: '' } },
        origin: 'null',
        source: window,
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('link-preview')).toBeNull();
  });

  it('stays off in a browser, where the browser draws its own status bar', async () => {
    platform.desktop = false;
    render(EmailIframe, { props: { html: '<p>hi</p>', messageId: 'm6' } });
    postFromIframe({
      type: 'link-hover',
      payload: { url: 'https://forwardemail.net/', text: 'Forward Email' },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('link-preview')).toBeNull();
  });

  it('clears the preview when the link is clicked', async () => {
    const onLinkClick = vi.fn();
    render(EmailIframe, { props: { html: '<p>hi</p>', messageId: 'm5', onLinkClick } });
    postFromIframe({
      type: 'link-hover',
      payload: { url: 'https://example.org/', text: '' },
    });
    await screen.findByTestId('link-preview');
    postFromIframe({ type: 'link', payload: { url: 'https://example.org/', isMailto: false } });
    await waitFor(() => expect(screen.queryByTestId('link-preview')).toBeNull());
    expect(onLinkClick).toHaveBeenCalledWith('https://example.org/', false, '');
  });
});

// The token the component gave the document now in the iframe
function currentToken() {
  const iframe = document.querySelector('iframe.fe-email-iframe') as HTMLIFrameElement;
  const match = /data-fe-token="([^"]*)"/.exec(iframe.getAttribute('srcdoc') || '');
  return match ? match[1] : '';
}

const frame = () => document.querySelector('iframe.fe-email-iframe') as HTMLIFrameElement;

describe('<EmailIframe /> frame per message', () => {
  it('gives each message a frame of its own', async () => {
    const view = render(EmailIframe, { props: { html: '<p>first</p>', messageId: 'a' } });
    const first = frame();
    await view.rerender({ html: '<p>second</p>', messageId: 'b' });
    // A fresh element can only run the document it was created with, so the
    // reader can never be left showing the previous message's document.
    expect(frame()).not.toBe(first);
    expect(first.isConnected).toBe(false);
    expect(frame().getAttribute('srcdoc')).toContain('second');
  });

  it('updates the same frame in place when the body of one message changes', async () => {
    const view = render(EmailIframe, { props: { html: '<p>blocked images</p>', messageId: 'c' } });
    const first = frame();
    await view.rerender({ html: '<p>images loaded</p>', messageId: 'c' });
    expect(frame()).toBe(first);
    expect(first.getAttribute('srcdoc')).toContain('images loaded');
  });

  it('shows the frame as soon as there is a body, and a placeholder before', async () => {
    const view = render(EmailIframe, { props: { html: '', messageId: 'm' } });
    expect(document.querySelector('iframe.fe-email-iframe')).toBeNull();
    expect(document.querySelector('.fe-email-loading')).not.toBeNull();
    await view.rerender({ html: '<p>body</p>', messageId: 'm' });
    expect(frame().getAttribute('aria-hidden')).toBeNull();
    expect(getComputedStyle(frame()).visibility).not.toBe('hidden');
    expect(document.querySelector('.fe-email-loading')).toBeNull();
  });

  it('does not reload the frame when the document it would build is unchanged', async () => {
    const view = render(EmailIframe, { props: { html: '<p>same</p>', messageId: 'n' } });
    const first = frame();
    const token = currentToken();
    await view.rerender({ html: '<p>same</p>', messageId: 'n' });
    expect(frame()).toBe(first);
    expect(currentToken()).toBe(token);
  });

  it('ignores a height from the document it replaced', async () => {
    const view = render(EmailIframe, { props: { html: '<p>old</p>', messageId: 'd' } });
    const oldToken = currentToken();
    await view.rerender({ html: '<p>new</p>', messageId: 'd' });
    // The document the body update replaced answers late; its height is not
    // the new document's and must not be applied or cached.
    postFromIframe({ type: 'height', payload: { height: 1234, token: oldToken } });
    await Promise.resolve();
    expect(frame().style.height).not.toBe('1234px');
    postFromIframe({ type: 'height', payload: { height: 321, token: currentToken() } });
    await waitFor(() => expect(frame().style.height).toBe('321px'));
  });

  it('reserves the measured height when a message is shown again', async () => {
    const view = render(EmailIframe, { props: { html: '<p>tall</p>', messageId: 'f' } });
    postFromIframe({ type: 'height', payload: { height: 950, token: currentToken() } });
    await waitFor(() => expect(frame().style.height).toBe('950px'));
    view.unmount();
    // A fresh instance, as after the reader skeleton or a tab switch
    render(EmailIframe, { props: { html: '<p>tall</p>', messageId: 'f' } });
    expect(frame().style.height).toBe('950px');
  });
});

describe('<EmailIframe /> sandbox', () => {
  // With allow-same-origin next to allow-scripts, script in the email
  // document would share the app's origin and reach its native bridge
  it('gives the email document an opaque origin on desktop', () => {
    render(EmailIframe, { props: { html: '<p>hi</p>', messageId: 'sb1' } });
    const iframe = document.querySelector('iframe.fe-email-iframe') as HTMLIFrameElement;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
  });

  it('keeps allow-same-origin on an engine that cannot run an opaque frame', () => {
    probe.supported = false;
    render(EmailIframe, { props: { html: '<p>hi</p>', messageId: 'sb3' } });
    const iframe = document.querySelector('iframe.fe-email-iframe') as HTMLIFrameElement;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin');
    expect(iframe.getAttribute('data-frame-isolation')).toBe('same-origin');
  });

  // A probe that ran out of time on a busy start says no for the whole page
  // load. With a custom server's password in the mail engine, script in a
  // same-origin frame could have used it.
  it('stays opaque, whatever the probe said, when the mail engine holds a password', () => {
    probe.supported = false;
    probe.mustBeOpaque = true;
    render(EmailIframe, { props: { html: '<p>hi</p>', messageId: 'sb5' } });
    const iframe = document.querySelector('iframe.fe-email-iframe') as HTMLIFrameElement;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.getAttribute('data-frame-isolation')).toBe('opaque');
  });

  // A phone keeps the app's origin for the frame (the app reads touches
  // from it there), until an account gives the mail engine a password.
  it('on a phone keeps the frame as before with only Forward Email accounts', () => {
    platform.desktop = false;
    platform.mobile = true;
    render(EmailIframe, { props: { html: '<p>hi</p>', messageId: 'sb6' } });
    const iframe = document.querySelector('iframe.fe-email-iframe') as HTMLIFrameElement;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin');
  });

  it('on a phone is opaque once the mail engine holds a password', () => {
    platform.desktop = false;
    platform.mobile = true;
    probe.mustBeOpaque = true;
    render(EmailIframe, { props: { html: '<p>hi</p>', messageId: 'sb7' } });
    const iframe = document.querySelector('iframe.fe-email-iframe') as HTMLIFrameElement;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.getAttribute('data-frame-isolation')).toBe('opaque');
  });

  it('rebuilds the frame with allow-same-origin when the probe says no', async () => {
    let answer: (supported: boolean) => void = () => {};
    probe.supported = null;
    probe.answer = new Promise((resolve) => (answer = resolve));
    render(EmailIframe, { props: { html: '<p>hi</p>', messageId: 'sb4' } });
    const frame = () => document.querySelector('iframe.fe-email-iframe') as HTMLIFrameElement;

    // Opaque while the engine is being asked
    expect(frame().getAttribute('data-frame-isolation')).toBe('opaque');
    const first = frame();

    answer(false);
    await waitFor(() => expect(frame().getAttribute('data-frame-isolation')).toBe('same-origin'));
    expect(frame().getAttribute('sandbox')).toBe('allow-scripts allow-same-origin');
    // A new frame: a sandbox change only applies to a document loaded after it
    expect(frame()).not.toBe(first);
  });

  // A demo-length body: the recovery check skips very short ones
  const longBody = `<p>${'Quarterly numbers attached, see the summary below. '.repeat(4)}</p>`;
  const pastRecoveryCheck = () => new Promise((r) => setTimeout(r, 650));

  // The runtime of an opaque frame can take longer than the check waits
  // (WebView2 starts a process for it). Rebuilding threw that frame away and
  // the new one never reported in.
  it('waits for a slow opaque frame instead of rebuilding it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(EmailIframe, { props: { html: longBody, messageId: 'slow-opaque' } });
    const first = frame();
    await pastRecoveryCheck();
    expect(frame()).toBe(first);
    expect(first.isConnected).toBe(true);

    postFromIframe({ type: 'ready', payload: { token: currentToken() } });
    await waitFor(() => expect(first.getAttribute('data-frame-ready')).toBe('true'));
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('forcing recreation'),
      expect.anything(),
    );
    warn.mockRestore();
  });

  it('still rebuilds a same-origin frame that shows nothing', async () => {
    probe.supported = false;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(EmailIframe, { props: { html: longBody, messageId: 'blank-same-origin' } });
    const first = frame();
    await pastRecoveryCheck();
    await waitFor(() => expect(frame()).not.toBe(first));
    expect(frame().getAttribute('data-frame-isolation')).toBe('same-origin');
    warn.mockRestore();
  });

  it('still reports ready over postMessage', async () => {
    render(EmailIframe, { props: { html: '<p>hi</p>', messageId: 'sb2' } });
    const iframe = document.querySelector('iframe.fe-email-iframe') as HTMLIFrameElement;
    expect(iframe.getAttribute('data-frame-ready')).toBe('false');
    const token = iframe.getAttribute('srcdoc')?.match(/data-fe-token="([^"]*)"/)?.[1];
    postFromIframe({ type: 'ready', payload: { token } });
    await waitFor(() => expect(iframe.getAttribute('data-frame-ready')).toBe('true'));
  });

  // On Windows an opaque frame now and then never reports in (seen in the
  // desktop tests on WebView2). After a wait well past a healthy start it is
  // built once more; a frame that reported in, or another system, is left be.
  describe('a frame that never reports in', () => {
    const silentFrame = async (native: string, messageId: string) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      platform.native = native;
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      render(EmailIframe, { props: { html: longBody, messageId } });
      return frame();
    };

    it('is built once more on Windows, after 8 seconds', async () => {
      const first = await silentFrame('windows', 'win-silent');
      await vi.advanceTimersByTimeAsync(7000);
      expect(frame()).toBe(first);
      await vi.advanceTimersByTimeAsync(1500);
      await waitFor(() => expect(frame()).not.toBe(first));
      expect(frame().getAttribute('data-frame-rebuilds')).toBe('1');
      expect(frame().getAttribute('data-frame-isolation')).toBe('opaque');
      expect(currentToken()).toBe(
        first.getAttribute('srcdoc')?.match(/data-fe-token="([^"]*)"/)?.[1],
      );

      // Only once: the new frame staying quiet too is not rebuilt again.
      const second = frame();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(frame()).toBe(second);
    });

    it('is left alone on Windows once it said it is ready', async () => {
      const first = await silentFrame('windows', 'win-ready');
      postFromIframe({ type: 'ready', payload: { token: currentToken() } });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(frame()).toBe(first);
      expect(first.getAttribute('data-frame-rebuilds')).toBe('0');
    });

    it('is left alone on macOS and Linux', async () => {
      for (const native of ['macos', 'linux']) {
        const first = await silentFrame(native, `quiet-${native}`);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(frame()).toBe(first);
        cleanup();
      }
    });
  });
});

describe('<EmailIframe /> beside another', () => {
  it('ignores a link clicked in another message while it has no frame itself', () => {
    const shown = vi.fn();
    const empty = vi.fn();
    render(EmailIframe, { props: { html: '<p>hi</p>', messageId: 'a', onLinkClick: shown } });
    render(EmailIframe, { props: { html: '', messageId: 'b', onLinkClick: empty } });
    expect(document.querySelectorAll('iframe.fe-email-iframe')).toHaveLength(1);
    postFromIframe({ type: 'link', payload: { url: 'https://example.org/', isMailto: false } });
    expect(shown).toHaveBeenCalledTimes(1);
    expect(empty).not.toHaveBeenCalled();
  });
});
