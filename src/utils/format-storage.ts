/**
 * Storage figures as the account menu, the sidebar and Settings show them.
 *
 * Bytes in binary units (a mail server's GB is 2^30 bytes), with TB for the
 * big plans. A quota past any real mailbox is a server saying it sets none
 * (a Google Workspace account on pooled storage reports 7 * 2^60 bytes), so
 * it is no quota.
 */
export const MAX_REAL_QUOTA_BYTES = 2 ** 50; // 1 PiB

export const isRealQuota = (total: unknown): boolean => {
  const value = Number(total);
  return Number.isFinite(value) && value > 0 && value <= MAX_REAL_QUOTA_BYTES;
};

export function formatStorage(bytes: unknown = 0): string {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 GB';
  const tb = value / 2 ** 40;
  if (tb >= 1) return `${tb >= 10 ? Math.round(tb) : Math.round(tb * 10) / 10} TB`;
  const gb = value / 2 ** 30;
  if (gb >= 1) return `${gb >= 10 ? Math.round(gb) : Math.round(gb * 10) / 10} GB`;
  return `${Math.max(1, Math.round(value / 2 ** 20))} MB`;
}
