import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllGlobals());

describe('unread badge on the tab icon', () => {
  it('stays off when everything is read while the icon loads', async () => {
    document.head.innerHTML = '<link rel="icon" href="https://example.com/icon.png">';
    const link = document.querySelector('link')!;
    let loaded = () => {};
    vi.stubGlobal(
      'Image',
      class {
        set onload(run: () => void) {
          loaded = run;
        }
      },
    );
    const context = new Proxy({}, { get: () => () => {}, set: () => true });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as never);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,AA');
    const { updateFaviconBadge } = await import('../../src/utils/favicon-badge.js');

    const five = updateFaviconBadge(5);
    await updateFaviconBadge(0);
    loaded();
    await five;
    expect(link.href).toBe('https://example.com/icon.png');

    await updateFaviconBadge(2);
    expect(link.href).toMatch(/^data:/);
  });
});
