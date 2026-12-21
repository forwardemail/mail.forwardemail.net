/**
 * The templates saved on this device (Settings > Templates).
 *
 * They are one device setting, `mail_templates`, so pairing carries them to
 * another device and the last sign-out removes them. In a desktop compose
 * window the list comes from the main window instead: storage may be separate
 * there (WebView2), and a template saved there is sent back to be stored.
 */
import { derived, get, writable, type Readable } from 'svelte/store';
import {
  MAX_TEMPLATES,
  mergeTemplates,
  normalizeTemplate,
  normalizeTemplates,
  type MailTemplate,
} from '../utils/templates';
import { getEffectiveSettingValue, localSettingsVersion, setSettingValue } from './settingsStore';

const handedOver = writable<MailTemplate[] | null>(null);
let relay: ((template: MailTemplate) => void) | null = null;

const stored = (): MailTemplate[] =>
  (getEffectiveSettingValue('mail_templates') as MailTemplate[]) || [];

export const templates: Readable<MailTemplate[]> = derived(
  [handedOver, localSettingsVersion],
  ([$handedOver]) => $handedOver ?? stored(),
);

export const listTemplates = (): MailTemplate[] => get(handedOver) ?? stored();

const store = async (list: MailTemplate[]): Promise<boolean> => {
  await setSettingValue('mail_templates', list);
  // Local.set reports a full disk by logging, so look at what is there now.
  return JSON.stringify(stored()) === JSON.stringify(normalizeTemplates(list));
};

/** Save one: replaces the template with the same id, or adds it first. */
export async function saveTemplate(value: MailTemplate): Promise<boolean> {
  const template = normalizeTemplate({ ...value, updatedAt: Date.now() });
  if (!template) return false;
  const list = listTemplates();
  const at = list.findIndex((item) => item.id === template.id);
  if (at === -1 && list.length >= MAX_TEMPLATES) return false;
  const next = at === -1 ? [template, ...list] : list.with(at, template);
  if (get(handedOver)) {
    handedOver.set(next);
    relay?.(template);
    return true;
  }
  return store(next);
}

export const deleteTemplate = (id: string): Promise<boolean> =>
  store(listTemplates().filter((item) => item.id !== id));

/** Add templates from a file. Returns how many are new or newer. */
export async function importTemplates(incoming: MailTemplate[]): Promise<number> {
  const before = listTemplates();
  const merged = mergeTemplates(before, incoming);
  const known = new Map(before.map((item) => [item.id, item.updatedAt]));
  const count = merged.filter((item) => known.get(item.id) !== item.updatedAt).length;
  if (count && !(await store(merged))) return -1;
  return count;
}

/** Desktop compose window: the main window's list, and how to send one back. */
export function setHandedOverTemplates(
  value: unknown,
  sendBack: (template: MailTemplate) => void,
): void {
  if (!Array.isArray(value)) return;
  handedOver.set(normalizeTemplates(value));
  relay = sendBack;
}
