import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopChoices, detectPlatform } from '../../src/utils/desktop-download.js';

const asset = (name) => ({ name, url: `https://example.com/${name}`, size: 1 });
const release = [
  asset('Forward.Email_1.0.0_aarch64.dmg'),
  asset('Forward.Email_1.0.0_x64.dmg'),
  asset('Forward.Email_1.0.0_x64-setup.exe'),
];

afterEach(() => vi.unstubAllGlobals());

describe('desktop download on a Mac', () => {
  it('offers both builds when the browser does not say which chip it has', async () => {
    // Safari on Apple Silicon.
    vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: 'Macintosh; Intel Mac OS X' });
    const platform = await detectPlatform();
    expect(platform).toMatchObject({ os: 'mac', arch: 'unknown' });
    expect(desktopChoices(release, platform).map(({ name, label }) => [name, label])).toEqual([
      ['Forward.Email_1.0.0_aarch64.dmg', 'macOS (Apple Silicon)'],
      ['Forward.Email_1.0.0_x64.dmg', 'macOS (Intel)'],
    ]);
    expect(desktopChoices([asset('App_universal.dmg')], platform)).toMatchObject([
      { name: 'App_universal.dmg', label: 'macOS' },
    ]);
  });

  it('offers one build otherwise', () => {
    const mac = { os: 'mac', arch: 'arm64', label: 'macOS (Apple Silicon)' };
    expect(desktopChoices(release, mac)).toHaveLength(1);
    const windows = { os: 'windows', arch: 'x64', label: 'Windows (64-bit)' };
    expect(desktopChoices(release, windows)).toMatchObject([
      { name: 'Forward.Email_1.0.0_x64-setup.exe', label: 'Windows (64-bit)' },
    ]);
    expect(desktopChoices(release, { os: 'unknown', arch: 'unknown', label: '' })).toEqual([]);
  });
});
