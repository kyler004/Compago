import type { FormNode, FormSchema, Locale, QuestionNode, SubmissionPayload } from './types.js';

const FORMULA_TRIGGER_PREFIXES = ['=', '+', '-', '@', '\t', '\r'];

export function sanitizeSpreadsheetCell(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return value;

  const str = typeof value === 'string' ? value : JSON.stringify(value);
  if (str.length > 0 && FORMULA_TRIGGER_PREFIXES.some((prefix) => str.startsWith(prefix))) {
    return `'${str}`;
  }
  return str;
}

export interface ExportColumn {
  fieldId: string;
  header: string;
  type: QuestionNode['type'];
}

export interface FlattenedSubmissionTables {
  mainColumns: ExportColumn[];
  mainRow: Record<string, string | number | boolean | null>;
  repeatSheets: Record<
    string,
    {
      columns: ExportColumn[];
      rows: Array<Record<string, string | number | boolean | null>>;
    }
  >;
}

function getLabel(node: FormNode, locale: Locale, useLabels: boolean): string {
  if (!useLabels) return node.fieldId;
  return node.label[locale] ?? node.label.en ?? node.fieldId;
}

function collectQuestions(nodes: FormNode[], acc: QuestionNode[] = []): QuestionNode[] {
  for (const node of nodes) {
    if (node.type === 'group') {
      collectQuestions(node.children, acc);
    } else if (node.type !== 'repeat_group') {
      acc.push(node);
    }
  }
  return acc;
}

function formatCellValue(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return sanitizeSpreadsheetCell(value.join('; '));
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.lat === 'number' && typeof obj.lon === 'number') {
      return `${obj.lat},${obj.lon}`;
    }
    if (typeof obj.attachmentId === 'string') {
      return sanitizeSpreadsheetCell(obj.fileName ?? obj.attachmentId);
    }
    return sanitizeSpreadsheetCell(JSON.stringify(obj));
  }
  return sanitizeSpreadsheetCell(value);
}

export function flattenSubmissionForExport(
  schema: FormSchema,
  submissionId: string,
  payload: SubmissionPayload,
  options: { locale?: Locale; useLabels?: boolean } = {},
): FlattenedSubmissionTables {
  const locale = options.locale ?? schema.defaultLocale;
  const useLabels = options.useLabels ?? false;

  const mainQuestions = collectQuestions(schema.nodes);
  const mainColumns: ExportColumn[] = mainQuestions.map((q) => ({
    fieldId: q.fieldId,
    header: getLabel(q, locale, useLabels),
    type: q.type,
  }));

  const mainRow: Record<string, string | number | boolean | null> = {
    _submission_id: submissionId,
  };
  for (const q of mainQuestions) {
    mainRow[q.fieldId] = formatCellValue(payload[q.fieldId]);
  }

  const repeatSheets: FlattenedSubmissionTables['repeatSheets'] = {};

  const walkRepeats = (nodes: FormNode[], scope: SubmissionPayload, parentIndex: number | null) => {
    for (const node of nodes) {
      if (node.type === 'group') {
        walkRepeats(node.children, scope, parentIndex);
      } else if (node.type === 'repeat_group') {
        const repeatQuestions = collectQuestions(node.children);
        const sheet = (repeatSheets[node.fieldId] ??= {
          columns: repeatQuestions.map((q) => ({
            fieldId: q.fieldId,
            header: getLabel(q, locale, useLabels),
            type: q.type,
          })),
          rows: [],
        });

        const rawItems = scope[node.fieldId];
        const items: unknown[] = Array.isArray(rawItems) ? rawItems : [];
        items.forEach((rawItem: unknown, idx: number) => {
          if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) return;
          const item = rawItem as SubmissionPayload;
          const row: Record<string, string | number | boolean | null> = {
            _submission_id: submissionId,
            _parent_index: parentIndex ?? 0,
            _repeat_index: idx,
          };
          for (const q of repeatQuestions) {
            row[q.fieldId] = formatCellValue(item[q.fieldId]);
          }
          sheet.rows.push(row);
          walkRepeats(node.children, item, idx);
        });
      }
    }
  };

  walkRepeats(schema.nodes, payload, null);

  return { mainColumns, mainRow, repeatSheets };
}
