import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AuthSessionDto, ExportJobDto } from '@compago/api-contracts';
import { SAMPLE_WATER_SURVEY_SCHEMA } from '@compago/schema-engine';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  bootIntegrationApp,
  jsonFetch,
  resetTestDatabase,
  type IntegrationContext,
} from './setup';

interface ExplainPlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: ExplainPlanNode[];
}

function collectPlanNodes(root: ExplainPlanNode, acc: ExplainPlanNode[] = []): ExplainPlanNode[] {
  acc.push(root);
  for (const child of root.Plans ?? []) {
    collectPlanNodes(child, acc);
  }
  return acc;
}

async function waitForExportReady(
  baseUrl: string,
  token: string,
  projectId: string,
  jobId: string,
): Promise<ExportJobDto> {
  for (let i = 0; i < 180; i += 1) {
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

describe('Scale Verification Gates: 10,500 Skewed Rows, EXPLAIN ANALYZE & 10k Streaming Export', () => {
  let ctx: IntegrationContext;
  let workerProc: ChildProcess;

  beforeAll(async () => {
    ctx = await bootIntegrationApp(3099);

    const workerEntry = path.resolve(process.cwd(), '../worker/dist/main.js');
    workerProc = spawn(process.execPath, [workerEntry], {
      env: { ...process.env, NODE_ENV: 'test' },
      stdio: 'pipe',
    });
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

  it(
    'enforces index-backed EXPLAIN plans on skewed 10.5k rows and streams a 10,000-row export cleanly',
    async () => {
      const admin = await jsonFetch<AuthSessionDto>(`${ctx.baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        body: { email: 'scale@compago.cm', password: 'Password123!', fullName: 'Scale Lead' },
      });
      const userId = admin.data.user.id;

      const hubProjRes = await jsonFetch<{ project: { id: string } }>(
        `${ctx.baseUrl}/api/v1/projects`,
        {
          method: 'POST',
          token: admin.data.accessToken,
          body: { name: 'Hub Scale Project', slug: 'hub-scale' },
        },
      );
      const hubProjectId = hubProjRes.data.project.id;

      const tailProjRes = await jsonFetch<{ project: { id: string } }>(
        `${ctx.baseUrl}/api/v1/projects`,
        {
          method: 'POST',
          token: admin.data.accessToken,
          body: { name: 'Tail Scale Project', slug: 'tail-scale' },
        },
      );
      const tailProjectId = tailProjRes.data.project.id;

      const hubFormRes = await jsonFetch<{ form: { id: string } }>(
        `${ctx.baseUrl}/api/v1/projects/${hubProjectId}/forms`,
        {
          method: 'POST',
          token: admin.data.accessToken,
          body: {
            slug: 'hub-water',
            title: SAMPLE_WATER_SURVEY_SCHEMA.title,
            schema: SAMPLE_WATER_SURVEY_SCHEMA,
          },
        },
      );
      const hubFormId = hubFormRes.data.form.id;
      const hubPub = await jsonFetch<{ id: string }>(
        `${ctx.baseUrl}/api/v1/projects/${hubProjectId}/forms/${hubFormId}/publish`,
        { method: 'POST', token: admin.data.accessToken },
      );
      const hubVersionId = hubPub.data.id;

      const tailFormRes = await jsonFetch<{ form: { id: string } }>(
        `${ctx.baseUrl}/api/v1/projects/${tailProjectId}/forms`,
        {
          method: 'POST',
          token: admin.data.accessToken,
          body: {
            slug: 'tail-water',
            title: SAMPLE_WATER_SURVEY_SCHEMA.title,
            schema: SAMPLE_WATER_SURVEY_SCHEMA,
          },
        },
      );
      const tailFormId = tailFormRes.data.form.id;
      const tailPub = await jsonFetch<{ id: string }>(
        `${ctx.baseUrl}/api/v1/projects/${tailProjectId}/forms/${tailFormId}/publish`,
        { method: 'POST', token: admin.data.accessToken },
      );
      const tailVersionId = tailPub.data.id;

      // 1. Seed 1,000 lookup rows in 500-row chunks via unnest
      const lookupTable = await ctx.prisma.lookupTable.create({
        data: {
          projectId: hubProjectId,
          name: 'villages_cm',
          columnsJson: ['code', 'label'] as never,
        },
      });
      for (let offset = 0; offset < 1000; offset += 500) {
        const ids = Array.from({ length: 500 }, () => randomUUID());
        const keys = Array.from({ length: 500 }, (_, i) => `VIL_${offset + i}`);
        const payloads = Array.from({ length: 500 }, (_, i) =>
          JSON.stringify({ code: `VIL_${offset + i}`, label: `Village ${offset + i}` }),
        );
        await ctx.prisma.$executeRaw`
          INSERT INTO lookup_rows (id, table_id, row_key, data)
          SELECT u.id, ${lookupTable.id}::uuid, u.row_key, u.data
          FROM unnest(${ids}::uuid[], ${keys}::text[], ${payloads}::jsonb[]) AS u(id, row_key, data)
        `;
      }

      // 2. Seed 10,500 skewed submissions in 500-row chunks (10,000 on hubForm, 500 on tailForm)
      const insertChunk = async (
        projectId: string,
        formId: string,
        formVersionId: string,
        count: number,
        startIdx: number,
      ) => {
        const ids = Array.from({ length: count }, () => randomUUID());
        const statuses = Array.from({ length: count }, (_, i) =>
          (startIdx + i) % 10 === 0 ? 'approved' : 'submitted',
        );
        const capturedAts = Array.from(
          { length: count },
          (_, i) => new Date(Date.UTC(2026, 11, 1) + (startIdx + i) * 1000),
        );
        const payloads = Array.from({ length: count }, (_, i) =>
          JSON.stringify({
            region_code: 'LT',
            village_name: `Locality ${startIdx + i}`,
            is_functional: 'yes',
            gps_location: { lat: 4.05 + (i % 100) * 0.0001, lon: 9.65 + (i % 100) * 0.0001 },
            water_outlets: [{ flow_liters_per_min: 10, outlet_condition: 'good' }],
          }),
        );

        await ctx.prisma.$executeRaw`
          INSERT INTO submissions (
            id, project_id, form_id, form_version_id, submitted_by,
            status, raw_payload, current_payload, revision, captured_at
          )
          SELECT
            u.id,
            ${projectId}::uuid,
            ${formId}::uuid,
            ${formVersionId}::uuid,
            ${userId}::uuid,
            u.status::"SubmissionStatus",
            u.payload,
            u.payload,
            1,
            u.captured_at
          FROM unnest(
            ${ids}::uuid[],
            ${statuses}::text[],
            ${payloads}::jsonb[],
            ${capturedAts}::timestamptz[]
          ) AS u(id, status, payload, captured_at)
        `;
      };

      for (let offset = 0; offset < 10_000; offset += 500) {
        await insertChunk(hubProjectId, hubFormId, hubVersionId, 500, offset);
      }
      await insertChunk(tailProjectId, tailFormId, tailVersionId, 500, 10_000);

      // Update PostgreSQL statistics before checking query planner paths
      await ctx.prisma.$executeRawUnsafe('ANALYZE submissions');
      await ctx.prisma.$executeRawUnsafe('ANALYZE lookup_rows');

      // 3. EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) assertions on hot paths
      const keysetExplain = await ctx.prisma.$queryRaw<Array<{ 'QUERY PLAN': Array<{ Plan: ExplainPlanNode }> }>>`
        EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
        SELECT id, sync_seq, current_payload
        FROM submissions
        WHERE form_id = ${hubFormId}::uuid AND sync_seq > 5000
        ORDER BY sync_seq ASC
        LIMIT 500
      `;
      const keysetNodes = collectPlanNodes(keysetExplain[0]!['QUERY PLAN'][0]!.Plan);
      expect(keysetNodes.some((n) => n['Node Type'].includes('Index'))).toBe(true);
      expect(
        keysetNodes.some((n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'submissions'),
      ).toBe(false);

      const statusListExplain = await ctx.prisma.$queryRaw<
        Array<{ 'QUERY PLAN': Array<{ Plan: ExplainPlanNode }> }>
      >`
        EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
        SELECT id, captured_at
        FROM submissions
        WHERE project_id = ${tailProjectId}::uuid AND status = 'approved'::"SubmissionStatus"
        ORDER BY captured_at DESC, id DESC
        LIMIT 50
      `;
      const statusNodes = collectPlanNodes(statusListExplain[0]!['QUERY PLAN'][0]!.Plan);
      expect(statusNodes.some((n) => n['Node Type'].includes('Index'))).toBe(true);
      expect(
        statusNodes.some((n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'submissions'),
      ).toBe(false);

      const lookupExplain = await ctx.prisma.$queryRaw<
        Array<{ 'QUERY PLAN': Array<{ Plan: ExplainPlanNode }> }>
      >`
        EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
        SELECT id, row_key, data, sync_seq
        FROM lookup_rows
        WHERE table_id = ${lookupTable.id}::uuid AND sync_seq > 400
        ORDER BY sync_seq ASC
        LIMIT 250
      `;
      const lookupNodes = collectPlanNodes(lookupExplain[0]!['QUERY PLAN'][0]!.Plan);
      expect(lookupNodes.some((n) => n['Node Type'].includes('Index'))).toBe(true);
      expect(
        lookupNodes.some((n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'lookup_rows'),
      ).toBe(false);

      // 4. Bulk 10,000-row streaming export via BullMQ ExportProcessor
      const exportJob = await jsonFetch<ExportJobDto>(
        `${ctx.baseUrl}/api/v1/projects/${hubProjectId}/forms/${hubFormId}/exports`,
        {
          method: 'POST',
          token: admin.data.accessToken,
          body: { format: 'csv', options: { locale: 'en', useLabels: false } },
        },
      );
      expect(exportJob.status).toBe(201);

      const ready = await waitForExportReady(
        ctx.baseUrl,
        admin.data.accessToken,
        hubProjectId,
        exportJob.data.id,
      );
      expect(ready.rowCount).toBe(10_000);
      expect(ready.downloadUrl).toBeTruthy();

      const csvBody = await (await fetch(ready.downloadUrl!)).text();
      const lines = csvBody.trim().split('\n');
      expect(lines).toHaveLength(10_001); // header + 10,000 data rows
    },
    120_000,
  );
});
