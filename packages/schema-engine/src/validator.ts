import { evaluateExpr, isNodeRelevant } from './expr.js';
import type {
  AttachmentValue,
  FormNode,
  FormSchema,
  GeoPointValue,
  QuestionNode,
  SubmissionPayload,
  ValidationIssue,
  ValidationResult,
} from './types.js';

function isBlank(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

function isGeoPoint(value: unknown): value is GeoPointValue {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.lat === 'number' &&
    Number.isFinite(v.lat) &&
    v.lat >= -90 &&
    v.lat <= 90 &&
    typeof v.lon === 'number' &&
    Number.isFinite(v.lon) &&
    v.lon >= -180 &&
    v.lon <= 180
  );
}

function isAttachment(value: unknown): value is AttachmentValue {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.attachmentId === 'string' &&
    v.attachmentId.length > 0 &&
    typeof v.mimeType === 'string' &&
    typeof v.byteSize === 'number' &&
    v.byteSize >= 0 &&
    typeof v.sha256 === 'string' &&
    v.sha256.length > 0
  );
}

function validateQuestion(
  node: QuestionNode,
  value: unknown,
  path: string,
  rootPayload: SubmissionPayload,
  localScope: SubmissionPayload,
  issues: ValidationIssue[],
): void {
  if (node.type === 'note' || node.type === 'calculate') {
    return;
  }

  if (isBlank(value)) {
    if (node.required) {
      issues.push({
        path,
        fieldId: node.fieldId,
        code: 'required',
        message: {
          en: `${node.label.en} is required.`,
          fr: `${node.label.fr ?? node.label.en} est obligatoire.`,
        },
      });
    }
    return;
  }

  switch (node.type) {
    case 'text':
    case 'textarea':
    case 'date':
    case 'time':
    case 'datetime': {
      if (typeof value !== 'string') {
        issues.push({
          path,
          fieldId: node.fieldId,
          code: 'type',
          message: { en: 'Expected text value.', fr: 'Valeur texte attendue.' },
        });
        return;
      }
      if (node.minLength !== undefined && value.length < node.minLength) {
        issues.push({
          path,
          fieldId: node.fieldId,
          code: 'min_length',
          message: {
            en: `Minimum length is ${node.minLength}.`,
            fr: `Longueur minimale : ${node.minLength}.`,
          },
        });
      }
      if (node.maxLength !== undefined && value.length > node.maxLength) {
        issues.push({
          path,
          fieldId: node.fieldId,
          code: 'max_length',
          message: {
            en: `Maximum length is ${node.maxLength}.`,
            fr: `Longueur maximale : ${node.maxLength}.`,
          },
        });
      }
      if (node.pattern) {
        const regex = new RegExp(node.pattern);
        if (!regex.test(value)) {
          issues.push({
            path,
            fieldId: node.fieldId,
            code: 'pattern',
            message: { en: 'Invalid format.', fr: 'Format invalide.' },
          });
        }
      }
      break;
    }
    case 'integer':
    case 'decimal': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        issues.push({
          path,
          fieldId: node.fieldId,
          code: 'type',
          message: { en: 'Expected numeric value.', fr: 'Valeur numérique attendue.' },
        });
        return;
      }
      if (node.type === 'integer' && !Number.isInteger(value)) {
        issues.push({
          path,
          fieldId: node.fieldId,
          code: 'type',
          message: { en: 'Expected whole integer.', fr: 'Nombre entier attendu.' },
        });
        return;
      }
      if (node.min !== undefined && value < node.min) {
        issues.push({
          path,
          fieldId: node.fieldId,
          code: 'min',
          message: { en: `Minimum value is ${node.min}.`, fr: `Valeur minimale : ${node.min}.` },
        });
      }
      if (node.max !== undefined && value > node.max) {
        issues.push({
          path,
          fieldId: node.fieldId,
          code: 'max',
          message: { en: `Maximum value is ${node.max}.`, fr: `Valeur maximale : ${node.max}.` },
        });
      }
      break;
    }
    case 'select_one': {
      if (typeof value !== 'string') {
        issues.push({
          path,
          fieldId: node.fieldId,
          code: 'type',
          message: { en: 'Expected option key.', fr: 'Option attendue.' },
        });
        return;
      }
      if (node.options && !node.options.some((opt) => opt.value === value)) {
        issues.push({
          path,
          fieldId: node.fieldId,
          code: 'invalid_option',
          message: { en: 'Selected option is not valid.', fr: 'Option sélectionnée invalide.' },
        });
      }
      break;
    }
    case 'select_multiple': {
      if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
        issues.push({
          path,
          fieldId: node.fieldId,
          code: 'type',
          message: { en: 'Expected list of options.', fr: 'Liste d’options attendue.' },
        });
        return;
      }
      if (node.options) {
        const validValues = new Set(node.options.map((opt) => opt.value));
        if (value.some((v) => !validValues.has(v))) {
          issues.push({
            path,
            fieldId: node.fieldId,
            code: 'invalid_option',
            message: { en: 'Contains invalid option.', fr: 'Contient une option invalide.' },
          });
        }
      }
      break;
    }
    case 'cascading_select': {
      if (typeof value !== 'string') {
        issues.push({
          path,
          fieldId: node.fieldId,
          code: 'type',
          message: { en: 'Expected lookup key.', fr: 'Clé de sélection attendue.' },
        });
      }
      break;
    }
    case 'geopoint': {
      if (!isGeoPoint(value)) {
        issues.push({
          path,
          fieldId: node.fieldId,
          code: 'type',
          message: { en: 'Invalid GPS coordinates.', fr: 'Coordonnées GPS invalides.' },
        });
      }
      break;
    }
    case 'geotrace': {
      if (!Array.isArray(value) || !value.every((p) => isGeoPoint(p))) {
        issues.push({
          path,
          fieldId: node.fieldId,
          code: 'type',
          message: { en: 'Invalid GPS trace.', fr: 'Tracé GPS invalide.' },
        });
      }
      break;
    }
    case 'image':
    case 'audio':
    case 'signature': {
      if (!isAttachment(value)) {
        issues.push({
          path,
          fieldId: node.fieldId,
          code: 'type',
          message: { en: 'Invalid attachment metadata.', fr: 'Métadonnées de fichier invalides.' },
        });
      }
      break;
    }
  }

  if (node.constraint && !evaluateExpr(node.constraint.expr, rootPayload, localScope)) {
    issues.push({
      path,
      fieldId: node.fieldId,
      code: 'constraint',
      message: node.constraint.message,
    });
  }
}

export function validateSubmissionPayload(
  schema: FormSchema,
  payload: SubmissionPayload,
): ValidationResult {
  const computedPayload: SubmissionPayload = JSON.parse(
    JSON.stringify(payload ?? {}),
  ) as SubmissionPayload;
  const issues: ValidationIssue[] = [];

  type WalkFrame = {
    nodes: FormNode[];
    scope: SubmissionPayload;
    prefix: string;
  };

  const stack: WalkFrame[] = [{ nodes: schema.nodes, scope: computedPayload, prefix: '' }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    for (const node of frame.nodes) {
      const path = frame.prefix ? `${frame.prefix}.${node.fieldId}` : node.fieldId;
      if (!isNodeRelevant(node.relevant, computedPayload, frame.scope)) {
        continue;
      }

      if (node.type === 'group') {
        stack.push({ nodes: node.children, scope: frame.scope, prefix: frame.prefix });
        continue;
      }

      if (node.type === 'repeat_group') {
        const rawItems = frame.scope[node.fieldId];
        const items = Array.isArray(rawItems) ? rawItems : [];
        if (node.minRepeat !== undefined && items.length < node.minRepeat) {
          issues.push({
            path,
            fieldId: node.fieldId,
            code: 'min_repeat',
            message: {
              en: `At least ${node.minRepeat} entries required.`,
              fr: `Au moins ${node.minRepeat} entrées requises.`,
            },
          });
        }
        if (node.maxRepeat !== undefined && items.length > node.maxRepeat) {
          issues.push({
            path,
            fieldId: node.fieldId,
            code: 'max_repeat',
            message: {
              en: `Maximum ${node.maxRepeat} entries allowed.`,
              fr: `Maximum ${node.maxRepeat} entrées autorisées.`,
            },
          });
        }

        items.forEach((item, idx) => {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            stack.push({
              nodes: node.children,
              scope: item as SubmissionPayload,
              prefix: `${path}[${idx}]`,
            });
          }
        });
        continue;
      }

      if (node.type === 'calculate' && node.calculate) {
        frame.scope[node.fieldId] = evaluateExpr(node.calculate, computedPayload, frame.scope);
        continue;
      }

      validateQuestion(node, frame.scope[node.fieldId], path, computedPayload, frame.scope, issues);
    }
  }

  return {
    valid: issues.length === 0,
    issues,
    computedPayload,
  };
}
