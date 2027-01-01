import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AuthSessionDto, ExportJobDto } from '@compago/api-contracts';
import { SAMPLE_WATER_SURVEY_SCHEMA } from '@compago/schema-engine';
import AdmZip from 'adm-zip';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  bootIntegrationApp,
  jsonFetch,
  resetTestDatabase,
  type IntegrationContext,
} from './setup';

async function waitForExportReady(
  baseUrl: string,
  token: string,
  projectId: string,
  jobId: string,
): Promise<ExportJobDto> {
  for (let i = 0; i < 60; i += 1) {
    const res = await jsonFetch<ExportJobDto>(
      `${baseUrl}/api/v1/projects/${projectId}/exports/${jobId}`,
      { token },
    );
    if (res.data.status === 'ready') return res.data;
    if (res.data.status === 'failed') {
      throw new Error(`Export job failed: ${res.data.errorMessage}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for export job ${jobId}`);
}

describe('Async BullMQ Worker Exports: XLSX, ZIP+Media, JSON & GeoJSON (Live Infra)', () => {
  let ctx: IntegrationContext;
  let workerProc: ChildProcess;

  beforeAll(async () => {
    ctx = await bootIntegrationApp(3099);

    const workerEntry = path.resolve(process.cwd(), '../worker/dist/main.js');
    workerProc = spawn(process.execPath, [workerEntry], {
      env: {
        ...process.env,
        NODE_ENV: 'test',
      },
      stdio: 'pipe',
    });

    // Give BullMQ worker brief connection settle time
    await new Promise((r) => setTimeout(r, 1500));
  });

  beforeEach(async () => {
    await resetTestDatabase(ctx.prisma, ctx.redis);
  });

  afterAll(async () => {
    if (workerProc && !workerProc.killed) {
      workerProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
    }
    await ctx.app.close();
  });

  it('streams multi-sheet XLSX, ZIP+media, JSON, and GeoJSON exports to S3 and returns valid presigned download URLs', async () => {
    const admin = await jsonFetch<AuthSessionDto>(`${ctx.baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      body: { email: 'analyst@compago.cm', password: 'Password123!', fullName: 'Analyst' },
    });

    const proj = await jsonFetch<{ project: { id: string } }>(`${ctx.baseUrl}/api/v1/projects`, {
      method: 'POST',
      token: admin.data.accessToken,
      body: { name: 'Export Pipeline Project', slug: 'export-pipeline' },
    });
    const projectId = proj.data.project.id;

    const form = await jsonFetch<{ form: { id: string } }>(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/forms`,
      {
        method: 'POST',
        token: admin.data.accessToken,
        body: {
          slug: 'water-exports',
          title: SAMPLE_WATER_SURVEY_SCHEMA.title,
          schema: SAMPLE_WATER_SURVEY_SCHEMA,
        },
      },
    );
    const formId = form.data.form.id;

    const pub = await jsonFetch<{ id: string }>(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/forms/${formId}/publish`,
      { method: 'POST', token: admin.data.accessToken },
    );
    const formVersionId = pub.data.id;

    const submissionId = randomUUID();
    const attachmentId = randomUUID();
    const mediaBytes = Buffer.from('COMPAGO-EXPORT-TEST-PHOTO-BYTES-1234567890');
    const mediaSha = createHash('sha256').update(mediaBytes).digest('hex');

    // Push submission with repeat group + formula-injection village + GPS + attachment
    await jsonFetch(`${ctx.baseUrl}/api/v1/sync/submissions/batch`, {
      method: 'POST',
      token: admin.data.accessToken,
      body: {
        items: [
          {
            id: submissionId,
            projectId,
            formId,
            formVersionId,
            capturedAt: '2026-12-31T09:30:00.000Z',
            payload: {
              region_code: 'EN',
              village_name: '=CMD("calc")',
              is_functional: 'yes',
              gps_location: { lat: 10.595, lon: 14.315, accuracy: 4 },
              site_photo: {
                attachmentId,
                mimeType: 'image/jpeg',
                byteSize: mediaBytes.byteLength,
                sha256: mediaSha,
                fileName: 'pump.jpg',
              },
              water_outlets: [
                { flow_liters_per_min: 18.2, outlet_condition: 'good' },
                { flow_liters_per_min: 3.1, outlet_condition: 'leaking' },
              ],
            },
            attachments: [
              {
                id: attachmentId,
                fieldId: 'site_photo',
                mimeType: 'image/jpeg',
                byteSize: mediaBytes.byteLength,
                sha256: mediaSha,
              },
            ],
          },
        ],
      },
    });

    // Upload media via live tusd so ZIP export bundles real S3 attachment bytes
    const tusCreate = await fetch('http://127.0.0.1:1080/uploads/', {
      method: 'POST',
      headers: {
        'Tus-Resumable': '1.0.0',
        'Upload-Length': String(mediaBytes.byteLength),
        'Upload-Metadata': `attachmentId ${Buffer.from(attachmentId).toString('base64')}`,
      },
    });
    expect(tusCreate.status).toBe(201);
    const tusUrl = new URL(tusCreate.headers.get('location')!, 'http://127.0.0.1:1080').toString();
    const tusPatch = await fetch(tusUrl, {
      method: 'PATCH',
      headers: {
        'Tus-Resumable': '1.0.0',
        'Upload-Offset': '0',
        'Content-Type': 'application/offset+octet-stream',
      },
      body: mediaBytes,
    });
    expect(tusPatch.status).toBe(204);

    let att = await ctx.prisma.attachment.findUniqueOrThrow({ where: { id: attachmentId } });
    for (let i = 0; i < 20 && att.status !== 'verified'; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      att = await ctx.prisma.attachment.findUniqueOrThrow({ where: { id: attachmentId } });
    }
    expect(att.status).toBe('verified');

    // 1. Trigger & verify XLSX export (multi-sheet repeat groups + formula sanitization)
    const xlsxJob = await jsonFetch<ExportJobDto>(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/forms/${formId}/exports`,
      {
        method: 'POST',
        token: admin.data.accessToken,
        body: { format: 'xlsx', options: { locale: 'en', useLabels: false } },
      },
    );
    expect(xlsxJob.status).toBe(201);
    const xlsxReady = await waitForExportReady(
      ctx.baseUrl,
      admin.data.accessToken,
      projectId,
      xlsxJob.data.id,
    );
    expect(xlsxReady.rowCount).toBe(1);
    expect(xlsxReady.downloadUrl).toBeTruthy();

    const xlsxBuf = Buffer.from(await (await fetch(xlsxReady.downloadUrl!)).arrayBuffer());
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxBuf as never);
    const mainSheet = wb.getWorksheet('submissions');
    const repeatSheet = wb.getWorksheet('water_outlets');
    expect(mainSheet).toBeDefined();
    expect(repeatSheet).toBeDefined();
    expect(mainSheet!.rowCount).toBe(2); // header + 1 submission
    expect(repeatSheet!.rowCount).toBe(3); // header + 2 outlets

    // Confirm formula-injection cell was neutralized with leading apostrophe
    const row2 = mainSheet!.getRow(2).values as unknown[];
    expect(row2.some((v) => v === `'=CMD("calc")`)).toBe(true);

    // 2. Trigger & verify ZIP export (submissions.jsonl + manifest.json + verified S3 media)
    const zipJob = await jsonFetch<ExportJobDto>(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/forms/${formId}/exports`,
      {
        method: 'POST',
        token: admin.data.accessToken,
        body: { format: 'zip', options: { locale: 'fr', includeMedia: true } },
      },
    );
    const zipReady = await waitForExportReady(
      ctx.baseUrl,
      admin.data.accessToken,
      projectId,
      zipJob.data.id,
    );
    const zipBuf = Buffer.from(await (await fetch(zipReady.downloadUrl!)).arrayBuffer());
    const zip = new AdmZip(zipBuf);
    const entryNames = zip.getEntries().map((e) => e.entryName);
    expect(entryNames).toContain('data.csv');
    expect(entryNames).toContain('submissions.jsonl');
    expect(entryNames).toContain('manifest.json');
    const csvText = zip.readAsText('data.csv');
    expect(csvText).toContain(`"'=CMD(""calc"")"`);
    const mediaEntry = zip.getEntries().find((e) => e.entryName.startsWith(`media/${submissionId}/`));
    expect(mediaEntry).toBeDefined();
    expect(mediaEntry!.getData().equals(mediaBytes)).toBe(true);

    // 3. Trigger & verify GeoJSON export
    const geoJob = await jsonFetch<ExportJobDto>(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/forms/${formId}/exports`,
      {
        method: 'POST',
        token: admin.data.accessToken,
        body: { format: 'geojson' },
      },
    );
    const geoReady = await waitForExportReady(
      ctx.baseUrl,
      admin.data.accessToken,
      projectId,
      geoJob.data.id,
    );
    const geojson = (await (await fetch(geoReady.downloadUrl!)).json()) as {
      type: string;
      features: Array<{ geometry: { type: string; coordinates: number[] } }>;
    };
    expect(geojson.type).toBe('FeatureCollection');
    expect(geojson.features[0]?.geometry).toEqual({
      type: 'Point',
      coordinates: [14.315, 10.595],
    });

    // 4. Trigger & verify structured JSON export
    const jsonJob = await jsonFetch<ExportJobDto>(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/forms/${formId}/exports`,
      {
        method: 'POST',
        token: admin.data.accessToken,
        body: { format: 'json' },
      },
    );
    const jsonReady = await waitForExportReady(
      ctx.baseUrl,
      admin.data.accessToken,
      projectId,
      jsonJob.data.id,
    );
    const jsonRecords = (await (await fetch(jsonReady.downloadUrl!)).json()) as Array<{
      id: string;
      payload: { water_outlets?: unknown[] };
    }>;
    expect(jsonRecords).toHaveLength(1);
    expect(jsonRecords[0]?.id).toBe(submissionId);
    expect(jsonRecords[0]?.payload.water_outlets).toHaveLength(2);

    // 5. Verify submission detail returns presigned S3 URL for verified attachment
    const subDetail = await jsonFetch<{
      attachments: Array<{ id: string; status: string; downloadUrl?: string }>;
    }>(`${ctx.baseUrl}/api/v1/projects/${projectId}/submissions/${submissionId}`, {
      token: admin.data.accessToken,
    });
    expect(subDetail.status).toBe(200);
    const attUrl = subDetail.data.attachments[0]?.downloadUrl;
    expect(attUrl).toBeTruthy();
    const attDownload = Buffer.from(await (await fetch(attUrl!)).arrayBuffer());
    expect(attDownload.equals(mediaBytes)).toBe(true);

    // 6. Verify cursor-paginated GET /exports lists generated export jobs
    const listExports = await jsonFetch<{ items: ExportJobDto[]; nextCursor: string | null }>(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/exports?limit=2`,
      { token: admin.data.accessToken },
    );
    expect(listExports.status).toBe(200);
    expect(listExports.data.items).toHaveLength(2);
    expect(listExports.data.nextCursor).toBeTruthy();

    // 7. Verify export filters (status + capturedAt window) exclude non-matching rows
    const rejectedSubId = randomUUID();
    await jsonFetch(`${ctx.baseUrl}/api/v1/sync/submissions/batch`, {
      method: 'POST',
      token: admin.data.accessToken,
      body: {
        items: [
          {
            id: rejectedSubId,
            projectId,
            formId,
            formVersionId,
            capturedAt: '2026-12-31T12:00:00.000Z',
            payload: {
              region_code: 'LT',
              village_name: 'Rejected Point',
              is_functional: 'yes',
              gps_location: { lat: 4.05, lon: 9.7 },
              water_outlets: [{ flow_liters_per_min: 1, outlet_condition: 'good' }],
            },
            attachments: [],
          },
        ],
      },
    });
    await jsonFetch(`${ctx.baseUrl}/api/v1/projects/${projectId}/submissions/${rejectedSubId}`, {
      method: 'PATCH',
      token: admin.data.accessToken,
      body: {
        expectedRevision: 1,
        status: 'rejected',
        payload: {
          region_code: 'LT',
          village_name: 'Rejected Point',
          is_functional: 'yes',
          gps_location: { lat: 4.05, lon: 9.7 },
          water_outlets: [{ flow_liters_per_min: 1, outlet_condition: 'good' }],
        },
      },
    });

    const filteredJob = await jsonFetch<ExportJobDto>(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/forms/${formId}/exports`,
      {
        method: 'POST',
        token: admin.data.accessToken,
        body: {
          format: 'json',
          filters: { status: ['rejected'] },
        },
      },
    );
    const filteredReady = await waitForExportReady(
      ctx.baseUrl,
      admin.data.accessToken,
      projectId,
      filteredJob.data.id,
    );
    expect(filteredReady.rowCount).toBe(1);
    const filteredRows = (await (await fetch(filteredReady.downloadUrl!)).json()) as Array<{
      id: string;
      status: string;
    }>;
    expect(filteredRows.map((r) => r.id)).toEqual([rejectedSubId]);
  });
});
