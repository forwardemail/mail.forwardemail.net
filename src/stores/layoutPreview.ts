/**
 * Settings > Appearance > Layout preview, as a store.
 *
 * One reading of the setting for everything that needs it: main.ts for the
 * html attribute, the mailbox for its preview-only markup, the section
 * switcher for whether it renders at all.
 */

import { derived } from 'svelte/store';
import { getEffectiveSettingValue, localSettingsVersion } from './settingsStore';

export const layoutPreviewEnabled = derived(localSettingsVersion, () =>
  Boolean(getEffectiveSettingValue('layout_preview')),
);
