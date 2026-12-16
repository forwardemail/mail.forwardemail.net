/**
 * The probe asks the engine once per session whether the email frame can run
 * with an opaque origin. jsdom runs no script in frames, so the frame's
 * "ready" is posted here the way the runtime would, from the probe frame.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  knownOpaqueFrameSupport,
  opaqueFrameSupportConfirmed,
  probeOpaqueFrameSupport,
  resetFrameIsolationProbeForTests,
} from '../../src/utils/frame-isolation-probe';

afterEach(() => {
  resetFrameIsolationProbeForTests();
  vi.useRealTimers();
  // a probe that ran out of time keeps its frame while it waits for a late ready
  document.querySelectorAll('iframe[aria-hidden="true"]').forEach((frame) => frame.remove());
});

function probeFrame(): HTMLIFrameElement {
  const frame = document.querySelector('iframe[aria-hidden="true"]') as HTMLIFrameElement;
  expect(frame).not.toBeNull();
  return frame;
}

/** The probe frame finished loading; its time to report in starts now. */
function loaded(frame: HTMLIFrameElement) {
  frame.dispatchEvent(new Event('load'));
}

function postReady(frame: HTMLIFrameElement, token: string) {
  window.dispatchEvent(
    new MessageEvent('message', {
      data: { type: 'ready', payload: { token } },
      source: frame.contentWindow,
    }),
  );
}

describe('probeOpaqueFrameSupport', () => {
  it('says yes when the opaque frame runtime reports ready, and remembers it', async () => {
    const result = probeOpaqueFrameSupport(1000);
    const frame = probeFrame();
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    const token = frame.srcdoc.match(/data-fe-token="([^"]+)"/)?.[1] || '';
    expect(token).toMatch(/^probe-/);
    postReady(frame, token);

    await expect(result).resolves.toBe(true);
    expect(document.querySelector('iframe[aria-hidden="true"]')).toBeNull();
    expect(knownOpaqueFrameSupport()).toBe(true);
    expect(sessionStorage.getItem('fe_opaque_frame_support')).toBe('1');
  });

  it('says no when the runtime never reports in, until the app is next loaded', async () => {
    vi.useFakeTimers();
    const result = probeOpaqueFrameSupport(500);
    loaded(probeFrame());
    vi.advanceTimersByTime(600);
    await expect(result).resolves.toBe(false);
    expect(knownOpaqueFrameSupport()).toBe(false);
    // A busy main thread at launch also runs out the time: not stored
    expect(sessionStorage.getItem('fe_opaque_frame_support')).toBeNull();
    vi.resetModules();
    const nextLoad = await import('../../src/utils/frame-isolation-probe');
    expect(nextLoad.knownOpaqueFrameSupport()).toBeNull();
  });

  it('takes a ready that comes after the time ran out, and stores it', async () => {
    vi.useFakeTimers();
    const result = probeOpaqueFrameSupport(500);
    const frame = probeFrame();
    const token = frame.srcdoc.match(/data-fe-token="([^"]+)"/)?.[1] || '';
    loaded(frame);
    vi.advanceTimersByTime(600);
    await expect(result).resolves.toBe(false);

    postReady(frame, token);
    expect(knownOpaqueFrameSupport()).toBe(true);
    expect(sessionStorage.getItem('fe_opaque_frame_support')).toBe('1');
    await expect(probeOpaqueFrameSupport(500)).resolves.toBe(true);
    expect(document.querySelector('iframe[aria-hidden="true"]')).toBeNull();
  });

  it('tells a screen that was told no when the late ready comes', async () => {
    vi.useFakeTimers();
    const result = probeOpaqueFrameSupport(500);
    const frame = probeFrame();
    const token = frame.srcdoc.match(/data-fe-token="([^"]+)"/)?.[1] || '';
    loaded(frame);
    vi.advanceTimersByTime(600);
    await expect(result).resolves.toBe(false);

    let told = false;
    void opaqueFrameSupportConfirmed().then(() => {
      told = true;
    });
    await Promise.resolve();
    expect(told).toBe(false);

    postReady(frame, token);
    await Promise.resolve();
    expect(told).toBe(true);
    // and at once for whoever asks after that
    await expect(opaqueFrameSupportConfirmed()).resolves.toBeUndefined();
  });

  it('stops waiting for a late ready after a while', async () => {
    vi.useFakeTimers();
    const result = probeOpaqueFrameSupport(500);
    const frame = probeFrame();
    const token = frame.srcdoc.match(/data-fe-token="([^"]+)"/)?.[1] || '';
    loaded(frame);
    vi.advanceTimersByTime(600);
    await expect(result).resolves.toBe(false);
    vi.advanceTimersByTime(30000);
    expect(document.querySelector('iframe[aria-hidden="true"]')).toBeNull();
    postReady(frame, token);
    expect(knownOpaqueFrameSupport()).toBe(false);
  });

  it('ignores a ready from another window or with another token', async () => {
    vi.useFakeTimers();
    const result = probeOpaqueFrameSupport(500);
    const frame = probeFrame();
    postReady(frame, 'probe-wrong');
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'ready', payload: { token: 'anything' } },
        source: window,
      }),
    );
    loaded(frame);
    vi.advanceTimersByTime(600);
    await expect(result).resolves.toBe(false);
  });

  it('starts counting when the probe frame has loaded, not while the app is busy starting', async () => {
    vi.useFakeTimers();
    let answer: boolean | null = null;
    const result = probeOpaqueFrameSupport(500);
    void result.then((supported) => {
      answer = supported;
    });
    const frame = probeFrame();
    const token = frame.srcdoc.match(/data-fe-token="([^"]+)"/)?.[1] || '';
    // A slow launch: the frame has not loaded long after the time allowed.
    vi.advanceTimersByTime(5000);
    await Promise.resolve();
    expect(answer).toBeNull();

    loaded(frame);
    vi.advanceTimersByTime(400);
    postReady(frame, token);
    await expect(result).resolves.toBe(true);
  });

  it('says no when the probe frame never loads', async () => {
    vi.useFakeTimers();
    const result = probeOpaqueFrameSupport(500);
    vi.advanceTimersByTime(15000);
    await expect(result).resolves.toBe(false);
  });

  it('does not ask on Windows, whose WebView2 always runs the frame opaque', async () => {
    vi.resetModules();
    vi.doMock('../../src/utils/platform.js', async (importOriginal) => ({
      ...(await importOriginal<Record<string, unknown>>()),
      nativePlatform: 'windows',
    }));
    try {
      const onWindows = await import('../../src/utils/frame-isolation-probe');
      expect(onWindows.knownOpaqueFrameSupport()).toBe(true);
      await expect(onWindows.probeOpaqueFrameSupport(500)).resolves.toBe(true);
      expect(document.querySelector('iframe[aria-hidden="true"]')).toBeNull();
    } finally {
      vi.doUnmock('../../src/utils/platform.js');
      vi.resetModules();
    }
  });

  it('asks only once per session', async () => {
    sessionStorage.setItem('fe_opaque_frame_support', '1');
    await expect(probeOpaqueFrameSupport(500)).resolves.toBe(true);
    expect(document.querySelector('iframe[aria-hidden="true"]')).toBeNull();
  });

  it('asks again over a "no" an earlier version stored for the session', async () => {
    vi.useFakeTimers();
    sessionStorage.setItem('fe_opaque_frame_support', '0');
    const result = probeOpaqueFrameSupport(500);
    const frame = probeFrame();
    postReady(frame, frame.srcdoc.match(/data-fe-token="([^"]+)"/)?.[1] || '');
    await expect(result).resolves.toBe(true);
  });
});
