import { i18n } from './i18n';

export const LABEL_NAME_PATTERN = /^([A-Za-z\d]|\$)[\w.-]*$/;

export interface LabelValidationResult {
  ok: boolean;
  value?: string;
  error?: string;
}

export function validateLabelName(name: string | null | undefined): LabelValidationResult {
  const trimmed = (name || '').trim();
  if (!trimmed) {
    return { ok: false, error: i18n.t('ui.utils.labelValidation.required') };
  }
  if (!LABEL_NAME_PATTERN.test(trimmed)) {
    return { ok: false, error: i18n.t('ui.utils.labelValidation.invalid') };
  }
  return { ok: true, value: trimmed };
}
