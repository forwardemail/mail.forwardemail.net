import { i18n } from './i18n';

const INVALID_FOLDER_CHARS = /[/\\:*?"<>|]/;

export interface FolderValidationResult {
  ok: boolean;
  value?: string;
  error?: string;
}

export const validateFolderName = (name: string | null | undefined): FolderValidationResult => {
  const trimmed = (name || '').trim();
  if (!trimmed) {
    return { ok: false, error: i18n.t('ui.utils.folderValidation.required') };
  }
  if (INVALID_FOLDER_CHARS.test(trimmed)) {
    return {
      ok: false,
      error: i18n.t('ui.utils.folderValidation.invalidCharacters', {
        characters: '/ \\ : * ? " < > |',
      }),
    };
  }
  return { ok: true, value: trimmed };
};
