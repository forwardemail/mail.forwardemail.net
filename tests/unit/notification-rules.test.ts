import { beforeEach, describe, expect, it, vi } from 'vitest';

const stored = vi.hoisted(() => new Map<string, string>());
vi.mock('../../src/utils/storage', () => ({
  Local: {
    get: (key: string) => stored.get(key) ?? null,
    set: (key: string, value: string) => stored.set(key, value),
  },
}));

import {
  inQuietHours,
  loadNotificationRules,
  newMailMayAlert,
  saveNotificationRules,
} from '../../src/utils/notification-rules';

const at = (time: string) => new Date(`2026-12-14T${time}:00`);
const night = { enabled: true, from: '22:00', to: '07:00' };

beforeEach(() => stored.clear());

describe('quiet hours', () => {
  it('runs past midnight when the end is earlier than the start', () => {
    expect(inQuietHours(night, at('23:30'))).toBe(true);
    expect(inQuietHours(night, at('00:00'))).toBe(true);
    expect(inQuietHours(night, at('06:59'))).toBe(true);
    expect(inQuietHours(night, at('12:00'))).toBe(false);
    expect(inQuietHours(night, at('21:59'))).toBe(false);
  });

  it('starts at the start time and is over at the end time', () => {
    expect(inQuietHours(night, at('22:00'))).toBe(true);
    expect(inQuietHours(night, at('07:00'))).toBe(false);
  });

  it('handles a range inside one day', () => {
    const lunch = { enabled: true, from: '12:00', to: '13:30' };
    expect(inQuietHours(lunch, at('12:45'))).toBe(true);
    expect(inQuietHours(lunch, at('13:30'))).toBe(false);
    expect(inQuietHours(lunch, at('23:00'))).toBe(false);
  });

  it('is never quiet when switched off, or when both times are the same', () => {
    expect(inQuietHours({ ...night, enabled: false }, at('23:30'))).toBe(false);
    expect(inQuietHours({ enabled: true, from: '09:00', to: '09:00' }, at('09:00'))).toBe(false);
  });
});

describe('whether new mail may alert', () => {
  it('alerts for every account until rules are set', () => {
    expect(newMailMayAlert('ada@example.org', at('03:00'))).toBe(true);
  });

  it('holds back a muted account however its address is written, and no other', () => {
    saveNotificationRules({ ...loadNotificationRules(), mutedAccounts: ['Lists@Example.org '] });
    expect(newMailMayAlert('lists@example.org', at('12:00'))).toBe(false);
    expect(newMailMayAlert('LISTS@example.org', at('12:00'))).toBe(false);
    expect(newMailMayAlert('ada@example.org', at('12:00'))).toBe(true);
  });

  it('holds back every account during quiet hours', () => {
    saveNotificationRules({ mutedAccounts: [], quietHours: night });
    expect(newMailMayAlert('ada@example.org', at('23:10'))).toBe(false);
    expect(newMailMayAlert('ada@example.org', at('08:00'))).toBe(true);
  });
});

describe('stored rules', () => {
  it('come back as they were saved', () => {
    saveNotificationRules({
      mutedAccounts: ['lists@example.org'],
      quietHours: { enabled: true, from: '21:15', to: '06:45' },
    });
    expect(loadNotificationRules()).toEqual({
      mutedAccounts: ['lists@example.org'],
      quietHours: { enabled: true, from: '21:15', to: '06:45' },
    });
  });

  it('fall back to the defaults for anything unreadable', () => {
    stored.set('notification_rules', '{not json');
    expect(loadNotificationRules().quietHours).toEqual({
      enabled: false,
      from: '22:00',
      to: '07:00',
    });
    stored.set(
      'notification_rules',
      JSON.stringify({
        mutedAccounts: 'all',
        quietHours: { enabled: 'yes', from: '25:00', to: 7 },
      }),
    );
    expect(loadNotificationRules()).toEqual({
      mutedAccounts: [],
      quietHours: { enabled: false, from: '22:00', to: '07:00' },
    });
  });
});
