import {
  ConditionalLogicGroup,
  ConditionalRule,
  FILE_FIELD_TYPES,
  LAYOUT_ONLY_FIELD_TYPES,
} from './dynamic-forms.constants';

export interface EvaluatableSection {
  id?: number;
  sectionKey: string;
  title: string;
  isVisible?: boolean;
  conditionalLogic?: ConditionalLogicGroup | null;
}

export interface EvaluatableField {
  id?: number;
  sectionId?: number | null;
  fieldKey: string;
  fieldType: string;
  label: string;
  isRequired?: boolean;
  isHidden?: boolean;
  optionsJson?: any;
  validationJson?: any;
  conditionalLogic?: ConditionalLogicGroup | null;
}

function isValueEmpty(val: any): boolean {
  if (val === null || val === undefined) return true;
  if (typeof val === 'string') return val.trim() === '';
  if (Array.isArray(val)) return val.length === 0;
  if (typeof val === 'object') return Object.keys(val).length === 0;
  return false;
}

export function evaluateSingleRule(
  rule: ConditionalRule,
  answers: Record<string, any>,
): boolean {
  if (!rule || !rule.fieldKey) return true;
  const actual = answers?.[rule.fieldKey];
  const expected = rule.value;

  switch (rule.operator) {
    case 'is_empty':
      return isValueEmpty(actual);
    case 'is_not_empty':
      return !isValueEmpty(actual);
    case 'equals':
      if (Array.isArray(actual)) {
        return actual.map(String).includes(String(expected));
      }
      return String(actual ?? '').trim().toLowerCase() === String(expected ?? '').trim().toLowerCase();
    case 'not_equals':
      if (Array.isArray(actual)) {
        return !actual.map(String).includes(String(expected));
      }
      return String(actual ?? '').trim().toLowerCase() !== String(expected ?? '').trim().toLowerCase();
    case 'contains':
      if (Array.isArray(actual)) {
        return actual.some((item) =>
          String(item).toLowerCase().includes(String(expected ?? '').toLowerCase()),
        );
      }
      return String(actual ?? '').toLowerCase().includes(String(expected ?? '').toLowerCase());
    case 'gt': {
      const nActual = Number(actual);
      const nExpected = Number(expected);
      return !Number.isNaN(nActual) && !Number.isNaN(nExpected) && nActual > nExpected;
    }
    case 'lt': {
      const nActual = Number(actual);
      const nExpected = Number(expected);
      return !Number.isNaN(nActual) && !Number.isNaN(nExpected) && nActual < nExpected;
    }
    default:
      return true;
  }
}

export function evaluateConditionalGroup(
  group: ConditionalLogicGroup | null | undefined,
  answers: Record<string, any>,
): boolean {
  if (!group || !Array.isArray(group.rules) || group.rules.length === 0) {
    return true;
  }
  const mode = (group.logic || 'AND').toUpperCase();
  if (mode === 'OR') {
    return group.rules.some((rule) => evaluateSingleRule(rule, answers));
  }
  return group.rules.every((rule) => evaluateSingleRule(rule, answers));
}

export function isSectionVisible(
  section: EvaluatableSection | undefined,
  answers: Record<string, any>,
): boolean {
  if (!section) return true;
  if (section.isVisible === false) return false;
  return evaluateConditionalGroup(section.conditionalLogic, answers);
}

export function isFieldVisible(
  field: EvaluatableField,
  sectionMap: Map<number, EvaluatableSection>,
  answers: Record<string, any>,
): boolean {
  if (field.isHidden && field.fieldType !== 'hidden') return false;
  if (field.sectionId && sectionMap.has(field.sectionId)) {
    if (!isSectionVisible(sectionMap.get(field.sectionId), answers)) {
      return false;
    }
  }
  return evaluateConditionalGroup(field.conditionalLogic, answers);
}

export interface SubmissionValidationResult {
  valid: boolean;
  errors: Array<{ fieldKey: string; label: string; message: string }>;
  consentRecords: Record<string, { accepted: boolean; label: string; acceptedAt: string }>;
  submittedByName: string | null;
  submittedByEmail: string | null;
  submittedByPhone: string | null;
}

export function validateDynamicSubmission(
  sections: EvaluatableSection[],
  fields: EvaluatableField[],
  answers: Record<string, any>,
  uploadedFiles: Array<{ fieldKey: string }> = [],
  nowIso: string = new Date().toISOString(),
): SubmissionValidationResult {
  const errors: Array<{ fieldKey: string; label: string; message: string }> = [];
  const consentRecords: Record<string, { accepted: boolean; label: string; acceptedAt: string }> = {};
  const sectionMap = new Map<number, EvaluatableSection>();
  for (const sec of sections) {
    if (sec.id != null) sectionMap.set(sec.id, sec);
  }

  const fileCountByKey = new Map<string, number>();
  for (const f of uploadedFiles) {
    fileCountByKey.set(f.fieldKey, (fileCountByKey.get(f.fieldKey) || 0) + 1);
  }

  let submittedByName: string | null = null;
  let submittedByEmail: string | null = null;
  let submittedByPhone: string | null = null;

  for (const field of fields) {
    if (LAYOUT_ONLY_FIELD_TYPES.has(field.fieldType)) continue;
    if (!isFieldVisible(field, sectionMap, answers)) continue;

    const rawVal = answers?.[field.fieldKey];
    const validation = (field.validationJson || {}) as Record<string, any>;

    if (field.fieldType === 'consent_checkbox') {
      const accepted = rawVal === true || rawVal === 'true';
      consentRecords[field.fieldKey] = {
        accepted,
        label: field.label,
        acceptedAt: accepted ? nowIso : '',
      };
      if (field.isRequired && !accepted) {
        errors.push({
          fieldKey: field.fieldKey,
          label: field.label,
          message: `Consent is required for "${field.label}".`,
        });
      }
      continue;
    }

    if (FILE_FIELD_TYPES.has(field.fieldType)) {
      const hasFiles =
        (fileCountByKey.get(field.fieldKey) || 0) > 0 || !isValueEmpty(rawVal);
      if (field.isRequired && !hasFiles) {
        errors.push({
          fieldKey: field.fieldKey,
          label: field.label,
          message: `${field.label} is required.`,
        });
      }
      continue;
    }

    if (field.isRequired && isValueEmpty(rawVal)) {
      errors.push({
        fieldKey: field.fieldKey,
        label: field.label,
        message: `${field.label} is required.`,
      });
      continue;
    }

    if (isValueEmpty(rawVal)) continue;

    const strVal = Array.isArray(rawVal) ? rawVal.join(', ') : String(rawVal).trim();

    if (!submittedByEmail && field.fieldType === 'email') {
      submittedByEmail = strVal;
    }
    if (!submittedByPhone && field.fieldType === 'phone') {
      submittedByPhone = strVal;
    }
    if (
      !submittedByName &&
      (field.fieldKey.includes('name') || field.label.toLowerCase().includes('name'))
    ) {
      submittedByName = strVal;
    }

    if (field.fieldType === 'email') {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(strVal)) {
        errors.push({
          fieldKey: field.fieldKey,
          label: field.label,
          message: `${field.label} must be a valid email address.`,
        });
      }
    }

    if (field.fieldType === 'phone') {
      const digits = strVal.replace(/[^\d]/g, '');
      if (digits.length < 7 || digits.length > 15) {
        errors.push({
          fieldKey: field.fieldKey,
          label: field.label,
          message: `${field.label} must be a valid phone number.`,
        });
      }
    }

    if (field.fieldType === 'url') {
      try {
        const parsed = new URL(strVal);
        if (!['http:', 'https:'].includes(parsed.protocol)) {
          throw new Error('Invalid protocol');
        }
      } catch {
        errors.push({
          fieldKey: field.fieldKey,
          label: field.label,
          message: `${field.label} must be a valid URL starting with http:// or https://.`,
        });
      }
    }

    if (validation.minLength != null && strVal.length < Number(validation.minLength)) {
      errors.push({
        fieldKey: field.fieldKey,
        label: field.label,
        message: `${field.label} must be at least ${validation.minLength} characters.`,
      });
    }
    if (validation.maxLength != null && strVal.length > Number(validation.maxLength)) {
      errors.push({
        fieldKey: field.fieldKey,
        label: field.label,
        message: `${field.label} must be at most ${validation.maxLength} characters.`,
      });
    }

    if (['number', 'age', 'rating', 'linear_scale'].includes(field.fieldType)) {
      const numVal = Number(rawVal);
      if (Number.isNaN(numVal)) {
        errors.push({
          fieldKey: field.fieldKey,
          label: field.label,
          message: `${field.label} must be a valid number.`,
        });
      } else {
        if (validation.min != null && numVal < Number(validation.min)) {
          errors.push({
            fieldKey: field.fieldKey,
            label: field.label,
            message: `${field.label} must be at least ${validation.min}.`,
          });
        }
        if (validation.max != null && numVal > Number(validation.max)) {
          errors.push({
            fieldKey: field.fieldKey,
            label: field.label,
            message: `${field.label} must be at most ${validation.max}.`,
          });
        }
      }
    }

    if (validation.pattern) {
      try {
        const regex = new RegExp(String(validation.pattern));
        if (!regex.test(strVal)) {
          errors.push({
            fieldKey: field.fieldKey,
            label: field.label,
            message: validation.patternMessage || `${field.label} format is invalid.`,
          });
        }
      } catch {
        // Ignore malformed admin regex
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    consentRecords,
    submittedByName,
    submittedByEmail,
    submittedByPhone,
  };
}
