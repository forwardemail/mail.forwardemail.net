import { i18n } from './i18n';
import { isHiddenLabel } from './label-filters';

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

/**
 * A keyword for a new label. Mail systems use some keywords themselves and
 * the app never lists those (isHiddenLabel), so a label under one would be
 * saved and then not appear. A label's display name has no such limit.
 */
export function validateLabelKeyword(keyword: string | null | undefined): LabelValidationResult {
  const result = validateLabelName(keyword);
  if (result.ok && isHiddenLabel(result.value)) {
    return { ok: false, error: i18n.t('ui.utils.labelValidation.reserved') };
  }
  return result;
}
