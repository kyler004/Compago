import { createHash, randomUUID } from 'node:crypto';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import type {
  AuthSessionDto,
  SyncManifestResponseDto,
  SyncSubmissionsBatchResponseDto,
} from '@compago/api-contracts';
import { SAMPLE_WATER_SURVEY_SCHEMA, computeSchemaHash } from '@compago/schema-engine';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  bootIntegrationApp,
  jsonFetch,
  resetTestDatabase,
  type IntegrationContext,
} from './setup';

describe('Forms, Delta Manifest, Idempotent Sync & Live tusd Media (Live Infra)', () => {
  let ctx: IntegrationContext;

  beforeAll(async () => {
    ctx = await bootIntegrationApp(3099);
  });

  beforeEach(async () => {
    await resetTestDatabase(ctx.prisma, ctx.redis);
  });

  afterAll(async () => {
    await ctx.app.close();
  });

  it('publishes immutable forms, pulls incremental lookup deltas, deduplicates 2G retries, and verifies chunked tusd uploads in S3', async () => {
    const admin = await jsonFetch<AuthSessionDto>(`${ctx.baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      body: { email: 'designer@compago.cm', password: 'Password123!', fullName: 'Designer' },
    });
    const agent = await jsonFetch<AuthSessionDto>(`${ctx.baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      body: { email: 'collector@compago.cm', password: 'Password123!', fullName: 'Collector' },
    });

    const projectRes = await jsonFetch<{ project: { id: string } }>(`${ctx.baseUrl}/api/v1/projects`, {
      method: 'POST',
      token: admin.data.accessToken,
      body: { name: 'Cameroon WASH Survey', slug: 'cm-wash-survey' },
    });
    const projectId = projectRes.data.project.id;

    await jsonFetch(`${ctx.baseUrl}/api/v1/projects/${projectId}/members`, {
      method: 'POST',
      token: admin.data.accessToken,
      body: { email: 'collector@compago.cm', role: 'field_agent' },
    });

    // 1. Create draft form, update draft, and publish immutable v1
    const createdForm = await jsonFetch<{ form: { id: string }; draft: { id: string } }>(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/forms`,
      {
        method: 'POST',
        token: admin.data.accessToken,
        body: {
          slug: 'water-audit',
          title: SAMPLE_WATER_SURVEY_SCHEMA.title,
          schema: SAMPLE_WATER_SURVEY_SCHEMA,
        },
      },
    );
    expect(createdForm.status).toBe(201);
    const formId = createdForm.data.form.id;

    const published = await jsonFetch<{ id: string; status: string; schemaHash: string }>(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/forms/${formId}/publish`,
      { method: 'POST', token: admin.data.accessToken },
    );
    expect(published.status).toBe(201);
    expect(published.data.status).toBe('published');
    expect(published.data.schemaHash).toBe(computeSchemaHash(SAMPLE_WATER_SURVEY_SCHEMA));
    const formVersionId = published.data.id;

    const formDetail = await jsonFetch<{
      id: string;
      versions: Array<{ id: string; schemaJson: { formKey: string } }>;
    }>(`${ctx.baseUrl}/api/v1/projects/${projectId}/forms/${formId}`, {
      token: admin.data.accessToken,
    });
    expect(formDetail.status).toBe(200);
    expect(formDetail.data.versions[0]?.schemaJson.formKey).toBe(SAMPLE_WATER_SURVEY_SCHEMA.formKey);

    const versionDetail = await jsonFetch<{
      id: string;
      schemaJson: { nodes: unknown[] };
    }>(`${ctx.baseUrl}/api/v1/projects/${projectId}/forms/${formId}/versions/${formVersionId}`, {
      token: agent.data.accessToken,
    });
    expect(versionDetail.status).toBe(200);
    expect(versionDetail.data.schemaJson.nodes.length).toBeGreaterThan(0);

    // 2. Seed initial lookup rows and verify delta sync_seq manifest pull
    await jsonFetch(`${ctx.baseUrl}/api/v1/projects/${projectId}/lookups/regions/rows`, {
      method: 'PUT',
      token: admin.data.accessToken,
      body: {
        columns: ['code', 'name_en', 'name_fr'],
        rows: [
          { rowKey: 'LT', data: { code: 'LT', name_en: 'Littoral', name_fr: 'Littoral' } },
          { rowKey: 'CE', data: { code: 'CE', name_en: 'Centre', name_fr: 'Centre' } },
        ],
      },
    });

    const manifest1 = await jsonFetch<SyncManifestResponseDto>(
      `${ctx.baseUrl}/api/v1/sync/manifest?since_seq=0`,
      { token: agent.data.accessToken },
    );
    expect(manifest1.status).toBe(200);
    expect(manifest1.data.forms).toHaveLength(1);
    expect(manifest1.data.forms[0]?.projectId).toBe(projectId);
    expect(manifest1.data.lookupRows).toHaveLength(2);

    // Add one more lookup row and verify since_seq only pulls the new delta
    await jsonFetch(`${ctx.baseUrl}/api/v1/projects/${projectId}/lookups/regions/rows`, {
      method: 'PUT',
      token: admin.data.accessToken,
      body: {
        rows: [{ rowKey: 'EN', data: { code: 'EN', name_en: 'Far North', name_fr: 'Extrême-Nord' } }],
      },
    });

    const manifest2 = await jsonFetch<SyncManifestResponseDto>(
      `${ctx.baseUrl}/api/v1/sync/manifest?since_seq=${manifest1.data.serverSeq}`,
      { token: agent.data.accessToken },
    );
    expect(manifest2.status).toBe(200);
    expect(manifest2.data.lookupRows).toHaveLength(1);
    expect(manifest2.data.lookupRows[0]?.rowKey).toBe('EN');

    // 3. Push mixed batch (1 valid with attachment, 1 failing skip-logic validation)
    const submissionId = randomUUID();
    const invalidSubId = randomUUID();
    const attachmentId = randomUUID();
    const photoBytes = Buffer.concat([
      Buffer.from('COMPAGO-JPEG-HEADER-'),
      Buffer.alloc(2048, 0xab),
      Buffer.from('-EOF'),
    ]);
    const photoSha256 = createHash('sha256').update(photoBytes).digest('hex');

    const batchPayload = {
      items: [
        {
          id: submissionId,
          projectId,
          formId,
          formVersionId,
          capturedAt: '2026-12-31T10:00:00.000Z',
          payload: {
            region_code: 'LT',
            village_name: 'Bonaberi',
            is_functional: 'yes',
            gps_location: { lat: 4.071, lon: 9.673, accuracy: 6 },
            site_photo: {
              attachmentId,
              mimeType: 'image/jpeg',
              byteSize: photoBytes.byteLength,
              sha256: photoSha256,
              fileName: 'site.jpg',
            },
            water_outlets: [{ flow_liters_per_min: 12.5, outlet_condition: 'good' }],
          },
          attachments: [
            {
              id: attachmentId,
              fieldId: 'site_photo',
              mimeType: 'image/jpeg',
              byteSize: photoBytes.byteLength,
              sha256: photoSha256,
            },
          ],
        },
        {
          id: invalidSubId,
          projectId,
          formId,
          formVersionId,
          capturedAt: '2026-12-31T10:05:00.000Z',
          payload: {
            region_code: 'CE',
            village_name: 'Mbalmayo',
            is_functional: 'no',
            // missing required downtime_days triggered by skip logic
            gps_location: { lat: 3.51, lon: 11.5 },
            water_outlets: [{ flow_liters_per_min: 0, outlet_condition: 'blocked' }],
          },
          attachments: [],
        },
      ],
    };

    const push1 = await jsonFetch<SyncSubmissionsBatchResponseDto>(
      `${ctx.baseUrl}/api/v1/sync/submissions/batch`,
      { method: 'POST', token: agent.data.accessToken, body: batchPayload },
    );
    expect(push1.status).toBe(201);
    expect(push1.data.receipts[0]?.status).toBe('accepted');
    expect(push1.data.receipts[0]?.missingAttachmentIds).toEqual([attachmentId]);
    expect(push1.data.receipts[1]?.status).toBe('validation_error');

    // Retry exact item 1 (2G network dropped 200 OK) -> idempotent duplicate, count stays 1
    const pushRetry = await jsonFetch<SyncSubmissionsBatchResponseDto>(
      `${ctx.baseUrl}/api/v1/sync/submissions/batch`,
      {
        method: 'POST',
        token: agent.data.accessToken,
        body: { items: [batchPayload.items[0]] },
      },
    );
    expect(pushRetry.status).toBe(201);
    expect(pushRetry.data.receipts[0]?.status).toBe('duplicate');

    const formRow = await ctx.prisma.form.findUniqueOrThrow({ where: { id: formId } });
    expect(formRow.submissionCount).toBe(1);

    // 4. Verify tusd pre-create rejects unknown attachmentId
    const badMeta = Buffer.from(randomUUID()).toString('base64');
    const rejectedTus = await fetch('http://127.0.0.1:1080/uploads/', {
      method: 'POST',
      headers: {
        'Tus-Resumable': '1.0.0',
        'Upload-Length': String(photoBytes.byteLength),
        'Upload-Metadata': `attachmentId ${badMeta}`,
      },
    });
    expect(rejectedTus.ok).toBe(false);

    // 5. Resumable 2-chunk tus upload -> S3 storage -> post-finish hook marks attachment verified
    const validMeta = `attachmentId ${Buffer.from(attachmentId).toString('base64')},filetype ${Buffer.from('image/jpeg').toString('base64')}`;
    const createUpload = await fetch('http://127.0.0.1:1080/uploads/', {
      method: 'POST',
      headers: {
        'Tus-Resumable': '1.0.0',
        'Upload-Length': String(photoBytes.byteLength),
        'Upload-Metadata': validMeta,
      },
    });
    expect(createUpload.status).toBe(201);
    const locationHeader = createUpload.headers.get('location')!;
    const uploadUrl = new URL(locationHeader, 'http://127.0.0.1:1080').toString();

    const splitPoint = Math.floor(photoBytes.byteLength / 2);
    const chunk1 = photoBytes.subarray(0, splitPoint);
    const chunk2 = photoBytes.subarray(splitPoint);

    const patch1 = await fetch(uploadUrl, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': '1.0.0',
        'Upload-Offset': '0',
        'Content-Type': 'application/offset+octet-stream',
      },
      body: chunk1,
    });
    expect(patch1.status).toBe(204);
    expect(patch1.headers.get('upload-offset')).toBe(String(splitPoint));

    // Query HEAD (simulating 2G reconnect checking exact acknowledged offset)
    const headCheck = await fetch(uploadUrl, {
      method: 'HEAD',
      headers: { 'Tus-Resumable': '1.0.0' },
    });
    expect(headCheck.status).toBe(200);
    const resumeOffset = Number(headCheck.headers.get('upload-offset'));
    expect(resumeOffset).toBe(splitPoint);

    const patch2 = await fetch(uploadUrl, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': '1.0.0',
        'Upload-Offset': String(resumeOffset),
        'Content-Type': 'application/offset+octet-stream',
      },
      body: chunk2,
    });
    expect(patch2.status).toBe(204);
    expect(patch2.headers.get('upload-offset')).toBe(String(photoBytes.byteLength));

    // Poll briefly for tusd post-finish webhook completion
    let verifiedAtt = await ctx.prisma.attachment.findUniqueOrThrow({ where: { id: attachmentId } });
    for (let i = 0; i < 20 && verifiedAtt.status !== 'verified'; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      verifiedAtt = await ctx.prisma.attachment.findUniqueOrThrow({ where: { id: attachmentId } });
    }
    expect(verifiedAtt.status).toBe('verified');
    expect(verifiedAtt.byteSize).toBe(photoBytes.byteLength);
    expect(verifiedAtt.objectKey).toBeTruthy();

    // Confirm exact bytes landed in S3 (SeaweedFS)
    const s3Obj = await ctx.s3.client.send(
      new GetObjectCommand({
        Bucket: process.env.S3_MEDIA_BUCKET ?? 'compago-media',
        Key: verifiedAtt.objectKey!,
      }),
    );
    const downloaded = Buffer.from(await s3Obj.Body!.transformToByteArray());
    expect(downloaded.equals(photoBytes)).toBe(true);
  });
});
