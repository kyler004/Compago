import type {
  SyncManifestResponseDto,
  SyncSubmissionsBatchRequestDto,
  SyncSubmissionsBatchResponseDto,
} from '@compago/api-contracts';
import * as ImageManipulator from 'expo-image-manipulator';
import * as SecureStore from 'expo-secure-store';
import * as tus from 'tus-js-client';
import { getLocalDb, listOutboxSubmissions } from '../storage/localDb';

const ACCESS_TOKEN_KEY = 'compago_access_token';
const REFRESH_TOKEN_KEY = 'compago_refresh_token';

export async function saveOfflineAuthTokens(accessToken: string, refreshToken: string): Promise<void> {
  await SecureStore.setItemAsync(ACCESS_TOKEN_KEY, accessToken);
  await SecureStore.setItemAsync(REFRESH_TOKEN_KEY, refreshToken);
}

export async function compressFieldPhoto(uri: string): Promise<{ uri: string }> {
  // Target <= 1280px edge & 0.75 JPEG compression to reduce 4MB camera shots to ~150-250KB for 2G/3G
  const result = await ImageManipulator.manipulateAsync(
    uri,
    [{ resize: { width: 1280 } }],
    { compress: 0.75, format: ImageManipulator.SaveFormat.JPEG },
  );
  return { uri: result.uri };
}

export async function pullDeltaManifest(apiBaseUrl: string): Promise<{ updatedForms: number; lookupRows: number }> {
  const token = await SecureStore.getItemAsync(ACCESS_TOKEN_KEY);
  if (!token) {
    throw new Error('Authentication required (local outbox preserved safely).');
  }

  const db = await getLocalDb();
  const seqRow = await db.getFirstAsync<{ value: string }>(
    'SELECT value FROM sync_state WHERE key = ?',
    'last_manifest_seq',
  );
  const sinceSeq = seqRow?.value ?? '0';

  const res = await fetch(`${apiBaseUrl}/api/v1/sync/manifest?since_seq=${encodeURIComponent(sinceSeq)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Error(`Manifest pull failed (${res.status})`);
  }

  const manifest = (await res.json()) as SyncManifestResponseDto;
  await db.withTransactionAsync(async () => {
    for (const fv of manifest.forms) {
      await db.runAsync(
        `INSERT INTO local_form_versions
          (form_version_id, form_id, project_id, form_slug, version_number, schema_hash, schema_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(form_version_id) DO UPDATE SET
           schema_hash = excluded.schema_hash,
           schema_json = excluded.schema_json`,
        fv.formVersionId,
        fv.formId,
        fv.projectId,
        fv.formSlug,
        fv.versionNumber,
        fv.schemaHash,
        JSON.stringify(fv.schema),
      );
    }

    for (const lr of manifest.lookupRows) {
      if (lr.deletedAt) {
        await db.runAsync('DELETE FROM local_lookup_rows WHERE id = ?', lr.id);
      } else {
        await db.runAsync(
          `INSERT INTO local_lookup_rows (id, table_name, row_key, data_json, sync_seq)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, sync_seq = excluded.sync_seq`,
          lr.id,
          lr.tableName,
          lr.rowKey,
          JSON.stringify(lr.data),
          lr.syncSeq,
        );
      }
    }

    await db.runAsync(
      `INSERT INTO sync_state (key, value) VALUES ('last_manifest_seq', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      manifest.serverSeq,
    );
  });

  return { updatedForms: manifest.forms.length, lookupRows: manifest.lookupRows.length };
}

export async function runTwoStageOutboxSync(params: {
  apiBaseUrl: string;
  tusBaseUrl: string;
  deferMediaOnSlowNetwork: boolean;
}): Promise<{ syncedTextCount: number; uploadedMediaCount: number }> {
  const token = await SecureStore.getItemAsync(ACCESS_TOKEN_KEY);
  if (!token) {
    throw new Error('Authentication required (local drafts & outbox remain safe).');
  }

  const db = await getLocalDb();
  const queued = (await listOutboxSubmissions()).filter((s) => s.status === 'queued').slice(0, 25);

  let syncedTextCount = 0;
  if (queued.length > 0) {
    const batchReq: SyncSubmissionsBatchRequestDto = {
      items: queued.map((row) => ({
        id: row.id,
        projectId: row.projectId,
        formId: row.formId,
        formVersionId: row.formVersionId,
        capturedAt: row.capturedAt,
        payload: JSON.parse(row.payloadJson) as Record<string, unknown>,
        attachments: [],
      })),
    };

    const res = await fetch(`${params.apiBaseUrl}/api/v1/sync/submissions/batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(batchReq),
    });

    if (!res.ok) {
      throw new Error(`Batch sync HTTP ${res.status}`);
    }

    const batchRes = (await res.json()) as SyncSubmissionsBatchResponseDto;
    for (const receipt of batchRes.receipts) {
      if (receipt.status === 'accepted' || receipt.status === 'duplicate') {
        const hasMissing = (receipt.missingAttachmentIds?.length ?? 0) > 0;
        await db.runAsync(
          'UPDATE sync_outbox_submissions SET status = ?, last_error = NULL WHERE id = ?',
          hasMissing ? 'text_synced' : 'complete',
          receipt.id,
        );
        syncedTextCount += 1;
      } else {
        await db.runAsync(
          'UPDATE sync_outbox_submissions SET status = ?, last_error = ? WHERE id = ?',
          'validation_error',
          JSON.stringify(receipt.issues ?? []),
          receipt.id,
        );
      }
    }
  }

  let uploadedMediaCount = 0;
  if (!params.deferMediaOnSlowNetwork) {
    const pendingAttachments = await db.getAllAsync<{
      id: string;
      local_uri: string;
      mime_type: string;
      tus_upload_url: string | null;
    }>("SELECT id, local_uri, mime_type, tus_upload_url FROM sync_outbox_attachments WHERE status IN ('pending', 'failed') LIMIT 10");

    for (const att of pendingAttachments) {
      const response = await fetch(att.local_uri);
      const blob = await response.blob();
      await uploadBlobViaTus({
        endpoint: params.tusBaseUrl,
        blob,
        attachmentId: att.id,
        mimeType: att.mime_type,
        previousUrl: att.tus_upload_url ?? undefined,
      });
      await db.runAsync("UPDATE sync_outbox_attachments SET status = 'verified' WHERE id = ?", att.id);
      uploadedMediaCount += 1;
    }
  }

  return { syncedTextCount, uploadedMediaCount };
}

function uploadBlobViaTus(params: {
  endpoint: string;
  blob: Blob;
  attachmentId: string;
  mimeType: string;
  previousUrl?: string;
}): Promise<string> {
  return new Promise((resolve, reject) => {
    const upload = new tus.Upload(params.blob, {
      endpoint: params.endpoint,
      chunkSize: 128 * 1024, // 128KB chunks tuned for flaky 2G/3G connections
      retryDelays: [0, 2000, 5000, 12000],
      metadata: {
        attachmentId: params.attachmentId,
        filetype: params.mimeType,
      },
      onError(error) {
        reject(error);
      },
      onSuccess() {
        resolve(upload.url ?? params.previousUrl ?? '');
      },
    });
    upload.start();
  });
}
