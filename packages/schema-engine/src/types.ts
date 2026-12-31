export type Locale = 'en' | 'fr';

export interface LocalizedText {
  en: string;
  fr?: string;
}

export type ScalarFieldType =
  | 'text'
  | 'textarea'
  | 'integer'
  | 'decimal'
  | 'date'
  | 'time'
  | 'datetime'
  | 'select_one'
  | 'select_multiple'
  | 'cascading_select'
  | 'geopoint'
  | 'geotrace'
  | 'image'
  | 'audio'
  | 'signature'
  | 'note'
  | 'calculate';

export type ContainerNodeType = 'group' | 'repeat_group';
export type FieldType = ScalarFieldType | ContainerNodeType;

export interface SelectOption {
  value: string;
  label: LocalizedText;
  filterValue?: string;
}

export interface LookupBinding {
  tableName: string;
  valueColumn: string;
  labelColumn: string;
  parentFieldId?: string;
  parentColumn?: string;
}

export type ExprLiteral = string | number | boolean | null;

export type ExprBinaryOp =
  | '=='
  | '!='
  | '>'
  | '>='
  | '<'
  | '<='
  | '+'
  | '-'
  | '*'
  | '/'
  | 'and'
  | 'or'
  | 'in'
  | 'contains'
  | 'selected';

export type ExprNode =
  | { kind: 'lit'; value: ExprLiteral }
  | { kind: 'var'; path: string }
  | { kind: 'not'; arg: ExprNode }
  | { kind: 'len'; arg: ExprNode }
  | { kind: 'coalesce'; args: ExprNode[] }
  | { kind: 'if'; test: ExprNode; then: ExprNode; else: ExprNode }
  | { kind: 'bin'; op: ExprBinaryOp; left: ExprNode; right: ExprNode };

export interface ConstraintRule {
  expr: ExprNode;
  message: LocalizedText;
}

export interface BaseFormNode {
  id: string;
  fieldId: string;
  type: FieldType;
  label: LocalizedText;
  hint?: LocalizedText;
  relevant?: ExprNode;
}

export interface QuestionNode extends BaseFormNode {
  type: ScalarFieldType;
  required?: boolean;
  defaultValue?: unknown;
  options?: SelectOption[];
  lookup?: LookupBinding;
  constraint?: ConstraintRule;
  calculate?: ExprNode;
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  pattern?: string;
  maxImageDimension?: number;
  imageQuality?: number;
}

export interface GroupNode extends BaseFormNode {
  type: 'group';
  children: FormNode[];
}

export interface RepeatGroupNode extends BaseFormNode {
  type: 'repeat_group';
  minRepeat?: number;
  maxRepeat?: number;
  children: FormNode[];
}

export type FormNode = QuestionNode | GroupNode | RepeatGroupNode;

export interface FormSchema {
  schemaVersion: 1;
  formKey: string;
  title: LocalizedText;
  defaultLocale: Locale;
  nodes: FormNode[];
}

export interface GeoPointValue {
  lat: number;
  lon: number;
  alt?: number;
  accuracy?: number;
}

export interface AttachmentValue {
  attachmentId: string;
  mimeType: string;
  byteSize: number;
  sha256: string;
  fileName?: string;
}

export type SubmissionPayload = Record<string, unknown>;

export interface ValidationIssue {
  path: string;
  fieldId: string;
  code:
    | 'required'
    | 'type'
    | 'min'
    | 'max'
    | 'min_length'
    | 'max_length'
    | 'pattern'
    | 'invalid_option'
    | 'constraint'
    | 'min_repeat'
    | 'max_repeat';
  message: LocalizedText;
}

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
  computedPayload: SubmissionPayload;
}
