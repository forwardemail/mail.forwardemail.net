import { get } from 'svelte/store';
import { afterEach, describe, expect, it } from 'vitest';
import { createToastHost } from '../../src/svelte/toastsHost.js';

describe('changing a toast in place', () => {
  let host: ReturnType<typeof createToastHost>;
  afterEach(() => host.destroy());

  it('keeps the same toast and its button, and does not bring back a closed one', () => {
    host = createToastHost(document.body);
    const action = { label: 'Cancel', callback: () => {} };
    const id = host.show('1 of 2', 'info', { duration: 0, action });
    expect(host.update(id, '2 of 2')).toBe(true);
    expect(get(host.items)).toEqual([{ id, message: '2 of 2', type: 'info', action }]);
    host.dismiss(id);
    expect(host.update(id, '3 of 3')).toBe(false);
    expect(get(host.items)).toEqual([]);
  });
});
