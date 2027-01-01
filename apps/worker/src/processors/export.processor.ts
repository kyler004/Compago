import { PassThrough, Readable } from 'node:stream';
import { DeleteObjectCommand, GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import {
  COMPAGO_QUEUE_EXPORTS,
  type CreateExportJobRequestDto,
  type ExportBullJobPayload,
} from '@compago/api-contracts';
import { PrismaClient, type Prisma } from '@compago/db';
import {
  flattenSubmissionForExport,
  sanitizeSpreadsheetCell,
  type ExportColumn,
  type FormSchema,
  type Locale,
  type SubmissionPayload,
} from '@compago/schema-engine';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import archiver from 'archiver';
import type { Job } from 'bullmq';
import ExcelJS from 'exceljs';

const CHUNK_SIZE = 500;
const EXPORT_TTL_MS = 72 * 3600 * 1000;

type ExportFilters = NonNullable<CreateExportJobRequestDto['filters']>;
type ExportOptions = NonNullable<CreateExportJobRequestDto['options']>;

function csvCell(value: unknown): string {
  const safe = sanitizeSpreadsheetCell(value);
  const str = safe === null || safe === undefined ? '' : String(safe);
  return `"${str.replaceAll('"', '""')}"`;
}

@Processor(COMPAGO_QUEUE_EXPORTS, {
  concurrency: 2,
  lockDuration: 120_000,
  stalledInterval: 30_000,
})
export class ExportProcessor extends WorkerHost {
  private readonly logger = new Logger(ExportProcessor.name);
  private readonly s3: S3Client;
  private readonly exportsBucket = process.env.S3_EXPORTS_BUCKET ?? 'compago-exports';
  private readonly mediaBucket = process.env.S3_MEDIA_BUCKET ?? 'compago-media';

  constructor(private readonly prisma: PrismaClient) {
    super();
    this.s3 = new S3Client({
      endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:9000',
      region: process.env.S3_REGION ?? 'us-east-1',
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY ?? 'compago_minio',
        secretAccessKey: process.env.S3_SECRET_KEY ?? 'compago_minio_secret_change_me',
      },
    });
  }

  async process(job: Job<ExportBullJobPayload>): Promise<void> {
    const { exportJobId } = job.data;
    const record = await this.prisma.exportJob.findUnique({ where: { id: exportJobId } });
    if (!record) return;

    await this.prisma.exportJob.update({
      where: { id: exportJobId },
      data: { status: 'processing', errorMessage: null },
    });

    try {
      const versions = await this.prisma.formVersion.findMany({
        where: { formId: record.formId },
        orderBy: { versionNumber: 'asc' },
      });
      const versionMap = new Map(versions.map((v) => [v.id, v]));
      const latestVersion = versions[versions.length - 1];
      if (!latestVersion) {
        throw new Error('Form has no schema versions.');
      }

      const filters = (record.filters ?? {}) as ExportFilters;
      const options = (record.options ?? {}) as ExportOptions;
      const unionColumns = this.collectUnionColumns(
        versions.map((v) => v.schemaJson as unknown as FormSchema),
        options,
      );
      const objectKey = `exports/${record.projectId}/${record.id}.${record.format}`;

      let rowCount = 0;
      let byteSize = 0;

      if (record.format === 'xlsx') {
        const result = await this.generateXlsx(
          record.formId,
          filters,
          versionMap,
          unionColumns,
          options,
          objectKey,
        );
        rowCount = result.rowCount;
        byteSize = result.byteSize;
      } else if (record.format === 'zip') {
        const result = await this.generateZip(
          record.formId,
          filters,
          versionMap,
          unionColumns,
          options,
          objectKey,
        );
        rowCount = result.rowCount;
        byteSize = result.byteSize;
      } else {
        const result = await this.generateJsonOrCsv(
          record.formId,
          filters,
          record.format,
          versionMap,
          unionColumns,
          options,
          objectKey,
        );
        rowCount = result.rowCount;
        byteSize = result.byteSize;
      }

      await this.prisma.exportJob.update({
        where: { id: exportJobId },
        data: {
          status: 'ready',
          rowCount,
          objectKey,
          byteSize: BigInt(byteSize),
          completedAt: new Date(),
          expiresAt: new Date(Date.now() + EXPORT_TTL_MS),
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Export failed.';
      this.logger.error({ exportJobId, err: message }, 'Export job failed');
      await this.prisma.exportJob.update({
        where: { id: exportJobId },
        data: { status: 'failed', errorMessage: message },
      });
      throw err;
    }
  }

  private collectUnionColumns(schemas: FormSchema[], options: ExportOptions): ExportColumn[] {
    const seen = new Map<string, ExportColumn>();
    for (const schema of schemas) {
      const flat = flattenSubmissionForExport(schema, '_probe', {}, options);
      for (const col of flat.mainColumns) {
        seen.set(col.fieldId, col);
      }
    }
    return [...seen.values()];
  }

  private buildWhereClause(formId: string, filters: ExportFilters): Prisma.SubmissionWhereInput {
    const capturedAtFilter: Prisma.DateTimeFilter | undefined =
      filters.fromCapturedAt || filters.toCapturedAt
        ? {
            ...(filters.fromCapturedAt ? { gte: new Date(filters.fromCapturedAt) } : {}),
            ...(filters.toCapturedAt ? { lte: new Date(filters.toCapturedAt) } : {}),
          }
        : undefined;

    return {
      formId,
      ...(filters.formVersionId ? { formVersionId: filters.formVersionId } : {}),
      ...(filters.status && filters.status.length > 0
        ? { status: { in: filters.status } }
        : { status: { not: 'merged' } }),
      ...(capturedAtFilter ? { capturedAt: capturedAtFilter } : {}),
    };
  }

  private async streamSubmissions(
    formId: string,
    filters: ExportFilters,
    onBatch: (
      rows: Array<{
        id: string;
        formVersionId: string;
        status: string;
        capturedAt: Date;
        syncSeq: bigint;
        currentPayload: SubmissionPayload;
      }>,
    ) => Promise<void>,
  ): Promise<number> {
    let cursor = 0n;
    let total = 0;
    const baseWhere = this.buildWhereClause(formId, filters);

    while (true) {
      const batch = await this.prisma.submission.findMany({
        where: { ...baseWhere, syncSeq: { gt: cursor } },
        orderBy: { syncSeq: 'asc' },
        take: CHUNK_SIZE,
        select: {
          id: true,
          formVersionId: true,
          status: true,
          capturedAt: true,
          syncSeq: true,
          currentPayload: true,
        },
      });
      if (batch.length === 0) break;

      await onBatch(
        batch.map((b) => ({
          ...b,
          currentPayload: b.currentPayload as SubmissionPayload,
        })),
      );
      total += batch.length;
      cursor = batch[batch.length - 1]!.syncSeq;
      if (batch.length < CHUNK_SIZE) break;
    }

    return total;
  }

  private async generateXlsx(
    formId: string,
    filters: ExportFilters,
    versionMap: Map<string, { schemaJson: unknown }>,
    unionColumns: ExportColumn[],
    options: ExportOptions,
    objectKey: string,
  ): Promise<{ rowCount: number; byteSize: number }> {
    const passThrough = new PassThrough();
    let byteSize = 0;
    passThrough.on('data', (chunk: Buffer) => {
      byteSize += chunk.length;
    });

    const upload = new Upload({
      client: this.s3,
      params: {
        Bucket: this.exportsBucket,
        Key: objectKey,
        Body: passThrough,
        ContentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      },
    });
    const uploadPromise = upload.done();

    const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: passThrough });
    const mainSheet = workbook.addWorksheet('submissions');
    const repeatSheets = new Map<string, ExcelJS.Worksheet>();

    mainSheet
      .addRow([
        '_submission_id',
        '_status',
        '_captured_at',
        ...unionColumns.map((c) => sanitizeSpreadsheetCell(c.header)),
      ])
      .commit();

    const rowCount = await this.streamSubmissions(formId, filters, async (batch) => {
      for (const row of batch) {
        const version = versionMap.get(row.formVersionId);
        if (!version) continue;
        const schema = version.schemaJson as FormSchema;
        const flat = flattenSubmissionForExport(schema, row.id, row.currentPayload, options);

        mainSheet
          .addRow([
            row.id,
            row.status,
            row.capturedAt.toISOString(),
            ...unionColumns.map((c) => flat.mainRow[c.fieldId] ?? ''),
          ])
          .commit();

        for (const [repeatKey, repeatData] of Object.entries(flat.repeatSheets)) {
          let sheet = repeatSheets.get(repeatKey);
          if (!sheet) {
            sheet = workbook.addWorksheet(repeatKey.slice(0, 31));
            sheet
              .addRow([
                '_submission_id',
                '_parent_index',
                '_repeat_index',
                ...repeatData.columns.map((c) => sanitizeSpreadsheetCell(c.header)),
              ])
              .commit();
            repeatSheets.set(repeatKey, sheet);
          }
          for (const repeatRow of repeatData.rows) {
            sheet
              .addRow([
                repeatRow._submission_id,
                repeatRow._parent_index,
                repeatRow._repeat_index,
                ...repeatData.columns.map((c) => repeatRow[c.fieldId] ?? ''),
              ])
              .commit();
          }
        }
      }
    });

    await workbook.commit();
    await uploadPromise;
    return { rowCount, byteSize };
  }

  private async generateZip(
    formId: string,
    filters: ExportFilters,
    versionMap: Map<string, { schemaJson: unknown }>,
    unionColumns: ExportColumn[],
    options: ExportOptions,
    objectKey: string,
  ): Promise<{ rowCount: number; byteSize: number }> {
    const passThrough = new PassThrough();
    let byteSize = 0;
    passThrough.on('data', (chunk: Buffer) => {
      byteSize += chunk.length;
    });

    const upload = new Upload({
      client: this.s3,
      params: {
        Bucket: this.exportsBucket,
        Key: objectKey,
        Body: passThrough,
        ContentType: 'application/zip',
      },
    });
    const uploadPromise = upload.done();

    const archive = archiver('zip', { zlib: { level: 6 } });
    archive.pipe(passThrough);

    const jsonLines: string[] = [];
    const csvLines: string[] = [
      ['_submission_id', '_status', '_captured_at', ...unionColumns.map((c) => c.header)]
        .map((h) => csvCell(h))
        .join(','),
    ];
    const attachmentIds: string[] = [];
    const includeMedia = options.includeMedia !== false;

    const rowCount = await this.streamSubmissions(formId, filters, async (batch) => {
      const batchIds = batch.map((b) => b.id);
      const attachments = includeMedia
        ? await this.prisma.attachment.findMany({
            where: { submissionId: { in: batchIds }, status: 'verified' },
            select: { id: true, submissionId: true, fieldId: true, objectKey: true, mimeType: true },
          })
        : [];

      for (const row of batch) {
        const schema = versionMap.get(row.formVersionId)?.schemaJson as FormSchema | undefined;
        jsonLines.push(
          JSON.stringify({
            id: row.id,
            status: row.status,
            formVersionId: row.formVersionId,
            capturedAt: row.capturedAt.toISOString(),
            schemaFormKey: schema?.formKey,
            payload: row.currentPayload,
          }),
        );
        if (schema) {
          const flat = flattenSubmissionForExport(schema, row.id, row.currentPayload, options);
          csvLines.push(
            [
              row.id,
              row.status,
              row.capturedAt.toISOString(),
              ...unionColumns.map((c) => flat.mainRow[c.fieldId] ?? ''),
            ]
              .map((v) => csvCell(v))
              .join(','),
          );
        }
      }

      for (const att of attachments) {
        if (!att.objectKey) continue;
        attachmentIds.push(att.id);
        try {
          const obj = await this.s3.send(
            new GetObjectCommand({ Bucket: this.mediaBucket, Key: att.objectKey }),
          );
          if (obj.Body) {
            const ext = att.mimeType.split('/')[1] ?? 'bin';
            archive.append(obj.Body as Readable, {
              name: `media/${att.submissionId}/${att.fieldId}_${att.id}.${ext}`,
            });
          }
        } catch (err) {
          this.logger.warn({ attachmentId: att.id, err }, 'Missing media object during ZIP export');
        }
      }
    });

    archive.append(csvLines.join('\n'), { name: 'data.csv' });
    archive.append(jsonLines.join('\n'), { name: 'submissions.jsonl' });
    archive.append(
      JSON.stringify(
        { formId, rowCount, attachmentCount: attachmentIds.length, filters, options },
        null,
        2,
      ),
      { name: 'manifest.json' },
    );

    await archive.finalize();
    await uploadPromise;
    return { rowCount, byteSize };
  }

  private async generateJsonOrCsv(
    formId: string,
    filters: ExportFilters,
    format: 'json' | 'geojson' | 'csv',
    versionMap: Map<string, { schemaJson: unknown }>,
    unionColumns: ExportColumn[],
    options: ExportOptions,
    objectKey: string,
  ): Promise<{ rowCount: number; byteSize: number }> {
    const chunks: string[] = [];
    const features: unknown[] = [];

    if (format === 'csv') {
      chunks.push(
        ['_submission_id', '_status', '_captured_at', ...unionColumns.map((c) => c.header)]
          .map((v) => csvCell(v))
          .join(','),
      );
    }

    const rowCount = await this.streamSubmissions(formId, filters, async (batch) => {
      for (const row of batch) {
        if (format === 'csv') {
          const schema = versionMap.get(row.formVersionId)?.schemaJson as FormSchema | undefined;
          if (!schema) continue;
          const flat = flattenSubmissionForExport(schema, row.id, row.currentPayload, options);
          chunks.push(
            [
              row.id,
              row.status,
              row.capturedAt.toISOString(),
              ...unionColumns.map((c) => flat.mainRow[c.fieldId] ?? ''),
            ]
              .map((v) => csvCell(v))
              .join(','),
          );
        } else if (format === 'geojson') {
          const point = Object.values(row.currentPayload).find(
            (v) =>
              v &&
              typeof v === 'object' &&
              typeof (v as { lat?: unknown }).lat === 'number' &&
              typeof (v as { lon?: unknown }).lon === 'number',
          ) as { lat: number; lon: number } | undefined;

          features.push({
            type: 'Feature',
            id: row.id,
            geometry: point ? { type: 'Point', coordinates: [point.lon, point.lat] } : null,
            properties: {
              status: row.status,
              formVersionId: row.formVersionId,
              capturedAt: row.capturedAt.toISOString(),
              ...row.currentPayload,
            },
          });
        } else {
          chunks.push(
            JSON.stringify({
              id: row.id,
              status: row.status,
              formVersionId: row.formVersionId,
              capturedAt: row.capturedAt.toISOString(),
              payload: row.currentPayload,
            }),
          );
        }
      }
    });

    const bodyStr =
      format === 'geojson'
        ? JSON.stringify({ type: 'FeatureCollection', features })
        : format === 'json'
          ? `[${chunks.join(',\n')}]`
          : chunks.join('\n');

    const bodyBuf = Buffer.from(bodyStr, 'utf8');
    await new Upload({
      client: this.s3,
      params: {
        Bucket: this.exportsBucket,
        Key: objectKey,
        Body: bodyBuf,
        ContentType: format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
      },
    }).done();

    return { rowCount, byteSize: bodyBuf.byteLength };
  }

  async deleteExpiredObject(key: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.exportsBucket, Key: key }));
  }
}
