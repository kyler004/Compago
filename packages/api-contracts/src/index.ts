import type { FormSchema, Locale, SubmissionPayload, ValidationIssue } from '@compago/schema-engine';

export const COMPAGO_QUEUE_EXPORTS = 'compago-exports';
export const COMPAGO_QUEUE_MAINTENANCE = 'compago-maintenance';

export type ProjectRoleDto = 'admin' | 'form_designer' | 'supervisor' | 'field_agent' | 'analyst';
export type SubmissionStatusDto = 'submitted' | 'needs_review' | 'approved' | 'merged' | 'rejected';
export type ExportFormatDto = 'xlsx' | 'zip' | 'json' | 'geojson' | 'csv';
export type ExportStatusDto = 'queued' | 'processing' | 'ready' | 'failed' | 'expired';

export interface LoginRequestDto {
  email: string;
  password: string;
  deviceFingerprint?: string;
  platform?: 'android' | 'ios';
  appVersion?: string;
}

export interface RefreshRequestDto {
  refreshToken: string;
}

export interface AuthSessionDto {
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
  user: {
    id: string;
    email: string;
    fullName: string;
    preferredLocale: Locale;
  };
}

export interface AuthMeResponseDto {
  user: {
    id: string;
    email: string;
    fullName: string;
    preferredLocale: Locale;
    createdAt: string;
  };
  memberships: Array<{
    projectId: string;
    projectSlug: string;
    projectName: string;
    role: ProjectRoleDto;
  }>;
}

export interface FormVersionDetailDto {
  id: string;
  formId: string;
  versionNumber: number;
  status: 'draft' | 'published' | 'archived';
  schemaHash: string;
  schemaJson: FormSchema;
  publishedAt: string | null;
  createdAt: string;
}

export interface FormDetailResponseDto {
  id: string;
  projectId: string;
  slug: string;
  title: Record<string, string>;
  submissionCount: number;
  createdAt: string;
  updatedAt: string;
  versions: FormVersionDetailDto[];
}

export interface SyncManifestFormVersionDto {
  projectId: string;
  formId: string;
  formVersionId: string;
  formSlug: string;
  versionNumber: number;
  schemaHash: string;
  schema: FormSchema;
  publishedAt: string;
}

export interface SyncManifestLookupRowDto {
  id: string;
  tableId: string;
  tableName: string;
  rowKey: string;
  data: Record<string, unknown>;
  syncSeq: string;
  deletedAt: string | null;
}

export interface SyncManifestResponseDto {
  serverSeq: string;
  forms: SyncManifestFormVersionDto[];
  lookupRows: SyncManifestLookupRowDto[];
  hasMoreLookups: boolean;
}

export interface SyncAttachmentRefDto {
  id: string;
  fieldId: string;
  repeatPath?: string;
  mimeType: string;
  byteSize: number;
  sha256: string;
}

export interface SyncSubmissionItemDto {
  id: string;
  projectId: string;
  formId: string;
  formVersionId: string;
  deviceId?: string;
  capturedAt: string;
  payload: SubmissionPayload;
  attachments: SyncAttachmentRefDto[];
}

export interface SyncSubmissionsBatchRequestDto {
  items: SyncSubmissionItemDto[];
}

export interface SyncSubmissionReceiptDto {
  id: string;
  status: 'accepted' | 'duplicate' | 'validation_error';
  syncSeq?: string;
  missingAttachmentIds?: string[];
  issues?: ValidationIssue[];
}

export interface SyncSubmissionsBatchResponseDto {
  receipts: SyncSubmissionReceiptDto[];
}

export interface SubmissionEditRequestDto {
  expectedRevision: number;
  payload: SubmissionPayload;
  status?: SubmissionStatusDto;
  reason?: string;
}

export interface SubmissionConflict409Dto {
  code: 'REVISION_CONFLICT';
  message: string;
  baseRevision: number;
  latestRevision: number;
  latestPayload: SubmissionPayload;
  latestStatus: SubmissionStatusDto;
}

export interface SubmissionMergeRequestDto {
  canonicalSubmissionId: string;
  mergedSubmissionIds: string[];
  expectedCanonicalRevision: number;
  resolvedPayload: SubmissionPayload;
  reason: string;
}

export interface SubmissionReconcileRequestDto {
  expectedRevision: number;
  targetFormVersionId: string;
  resolvedPayload: SubmissionPayload;
  reason: string;
}

export interface CreateExportJobRequestDto {
  format: ExportFormatDto;
  filters?: {
    status?: SubmissionStatusDto[];
    fromCapturedAt?: string;
    toCapturedAt?: string;
    formVersionId?: string;
  };
  options?: {
    locale?: Locale;
    useLabels?: boolean;
    includeMedia?: boolean;
  };
}

export interface ExportJobDto {
  id: string;
  projectId: string;
  formId: string;
  format: ExportFormatDto;
  status: ExportStatusDto;
  rowCount: number;
  byteSize?: string;
  downloadUrl?: string;
  errorMessage?: string;
  createdAt: string;
  completedAt?: string;
  expiresAt?: string;
}

export interface ExportJobsListResponseDto {
  items: ExportJobDto[];
  nextCursor: string | null;
}

export interface ExportBullJobPayload {
  exportJobId: string;
}
