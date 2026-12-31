import {
  SAMPLE_WATER_SURVEY_SCHEMA,
  computeSchemaHash,
  type FormSchema,
  type SubmissionPayload,
} from '@compago/schema-engine';
import * as SQLite from 'expo-sqlite';

export type OutboxSubmissionStatus =
  | 'queued'
  | 'syncing_text'
  | 'text_synced'
  | 'complete'
  | 'validation_error';

export type OutboxAttachmentStatus = 'pending' | 'uploading' | 'verified' | 'failed';

export interface LocalFormVersionRow {
  formVersionId: string;
  formId: string;
  projectId: string;
  formSlug: string;
  versionNumber: number;
  schemaHash: string;
  schemaJson: string;
}

export interface OutboxSubmissionRow {
  id: string;
  projectId: string;
  formId: string;
  formVersionId: string;
  capturedAt: string;
  payloadJson: string;
  status: OutboxSubmissionStatus;
  retryCount: number;
  lastError: string | null;
}

export interface OutboxAttachmentRow {
  id: string;
  submissionId: string;
  fieldId: string;
  repeatPath: string | null;
  localUri: string;
  mimeType: string;
  byteSize: number;
  sha256: string;
  tusUploadUrl: string | null;
  bytesUploaded: number;
  status: OutboxAttachmentStatus;
}

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

export async function getLocalDb(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = (async () => {
      const db = await SQLite.openDatabaseAsync('compago_field.db');
      await db.execAsync(`
        PRAGMA journal_mode = WAL;

        CREATE TABLE IF NOT EXISTS local_form_versions (
          form_version_id TEXT PRIMARY KEY NOT NULL,
          form_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          form_slug TEXT NOT NULL,
          version_number INTEGER NOT NULL,
          schema_hash TEXT NOT NULL,
          schema_json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS local_lookup_rows (
          id TEXT PRIMARY KEY NOT NULL,
          table_name TEXT NOT NULL,
          row_key TEXT NOT NULL,
          data_json TEXT NOT NULL,
          sync_seq TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS draft_submissions (
          id TEXT PRIMARY KEY NOT NULL,
          form_version_id TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sync_outbox_submissions (
          id TEXT PRIMARY KEY NOT NULL,
          project_id TEXT NOT NULL,
          form_id TEXT NOT NULL,
          form_version_id TEXT NOT NULL,
          captured_at TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL,
          retry_count INTEGER NOT NULL DEFAULT 0,
          last_error TEXT
        );

        CREATE TABLE IF NOT EXISTS sync_outbox_attachments (
          id TEXT PRIMARY KEY NOT NULL,
          submission_id TEXT NOT NULL,
          field_id TEXT NOT NULL,
          repeat_path TEXT,
          local_uri TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          byte_size INTEGER NOT NULL,
          sha256 TEXT NOT NULL,
          tus_upload_url TEXT,
          bytes_uploaded INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sync_state (
          key TEXT PRIMARY KEY NOT NULL,
          value TEXT NOT NULL
        );
      `);

      // Seed offline starter template on fresh device so field testing works out of the box
      const existing = await db.getFirstAsync<{ count: number }>(
        'SELECT COUNT(*) as count FROM local_form_versions',
      );
      if ((existing?.count ?? 0) === 0) {
        await db.runAsync(
          `INSERT INTO local_form_versions
            (form_version_id, form_id, project_id, form_slug, version_number, schema_hash, schema_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          '00000000-0000-4000-8000-000000000101',
          '00000000-0000-4000-8000-000000000100',
          '00000000-0000-4000-8000-000000000001',
          SAMPLE_WATER_SURVEY_SCHEMA.formKey,
          1,
          computeSchemaHash(SAMPLE_WATER_SURVEY_SCHEMA),
          JSON.stringify(SAMPLE_WATER_SURVEY_SCHEMA),
        );
      }

      return db;
    })();
  }
  return dbPromise;
}

export async function listLocalForms(): Promise<Array<LocalFormVersionRow & { schema: FormSchema }>> {
  const db = await getLocalDb();
  const rows = await db.getAllAsync<{
    form_version_id: string;
    form_id: string;
    project_id: string;
    form_slug: string;
    version_number: number;
    schema_hash: string;
    schema_json: string;
  }>('SELECT * FROM local_form_versions ORDER BY form_slug ASC, version_number DESC');

  return rows.map((r) => ({
    formVersionId: r.form_version_id,
    formId: r.form_id,
    projectId: r.project_id,
    formSlug: r.form_slug,
    versionNumber: r.version_number,
    schemaHash: r.schema_hash,
    schemaJson: r.schema_json,
    schema: JSON.parse(r.schema_json) as FormSchema,
  }));
}

export async function autosaveDraft(
  draftId: string,
  formVersionId: string,
  payload: SubmissionPayload,
): Promise<void> {
  const db = await getLocalDb();
  await db.runAsync(
    `INSERT INTO draft_submissions (id, form_version_id, payload_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at`,
    draftId,
    formVersionId,
    JSON.stringify(payload),
    new Date().toISOString(),
  );
}

export async function queueSubmissionForSync(params: {
  id: string;
  projectId: string;
  formId: string;
  formVersionId: string;
  payload: SubmissionPayload;
}): Promise<void> {
  const db = await getLocalDb();
  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `INSERT INTO sync_outbox_submissions
        (id, project_id, form_id, form_version_id, captured_at, payload_json, status, retry_count, last_error)
       VALUES (?, ?, ?, ?, ?, ?, 'queued', 0, NULL)`,
      params.id,
      params.projectId,
      params.formId,
      params.formVersionId,
      new Date().toISOString(),
      JSON.stringify(params.payload),
    );
    await db.runAsync('DELETE FROM draft_submissions WHERE id = ?', params.id);
  });
}

export async function listOutboxSubmissions(): Promise<OutboxSubmissionRow[]> {
  const db = await getLocalDb();
  const rows = await db.getAllAsync<{
    id: string;
    project_id: string;
    form_id: string;
    form_version_id: string;
    captured_at: string;
    payload_json: string;
    status: OutboxSubmissionStatus;
    retry_count: number;
    last_error: string | null;
  }>('SELECT * FROM sync_outbox_submissions ORDER BY captured_at DESC');

  return rows.map((r) => ({
    id: r.id,
    projectId: r.project_id,
    formId: r.form_id,
    formVersionId: r.form_version_id,
    capturedAt: r.captured_at,
    payloadJson: r.payload_json,
    status: r.status,
    retryCount: r.retry_count,
    lastError: r.last_error,
  }));
}
