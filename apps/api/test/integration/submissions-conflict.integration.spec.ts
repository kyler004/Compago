import { randomUUID } from 'node:crypto';
import type {
  AuthSessionDto,
  SubmissionConflict409Dto,
  SyncSubmissionsBatchResponseDto,
} from '@compago/api-contracts';
import { SAMPLE_WATER_SURVEY_SCHEMA } from '@compago/schema-engine';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  bootIntegrationApp,
  jsonFetch,
  resetTestDatabase,
  type IntegrationContext,
} from './setup';

describe('Web Submissions, 409 Optimistic Lock & Duplicate Merging (Live Infra)', () => {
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

  it('preserves immutable raw_payload, enforces 409 REVISION_CONFLICT on stale edits, and merges duplicates', async () => {
    const supervisor = await jsonFetch<AuthSessionDto>(`${ctx.baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      body: { email: 'sup@compago.cm', password: 'Password123!', fullName: 'Supervisor' },
    });
    const agent = await jsonFetch<AuthSessionDto>(`${ctx.baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      body: { email: 'agent2@compago.cm', password: 'Password123!', fullName: 'Agent 2' },
    });

    const proj = await jsonFetch<{ project: { id: string } }>(`${ctx.baseUrl}/api/v1/projects`, {
      method: 'POST',
      token: supervisor.data.accessToken,
      body: { name: 'Conflict Resolution Test', slug: 'conflict-test' },
    });
    const projectId = proj.data.project.id;

    await jsonFetch(`${ctx.baseUrl}/api/v1/projects/${projectId}/members`, {
      method: 'POST',
      token: supervisor.data.accessToken,
      body: { email: 'agent2@compago.cm', role: 'field_agent' },
    });

    const formRes = await jsonFetch<{ form: { id: string } }>(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/forms`,
      {
        method: 'POST',
        token: supervisor.data.accessToken,
        body: {
          slug: 'water-conflict',
          title: SAMPLE_WATER_SURVEY_SCHEMA.title,
          schema: SAMPLE_WATER_SURVEY_SCHEMA,
        },
      },
    );
    const formId = formRes.data.form.id;

    const pub = await jsonFetch<{ id: string }>(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/forms/${formId}/publish`,
      { method: 'POST', token: supervisor.data.accessToken },
    );
    const formVersionId = pub.data.id;

    const subAId = randomUUID();
    const subBId = randomUUID();

    const batch = await jsonFetch<SyncSubmissionsBatchResponseDto>(
      `${ctx.baseUrl}/api/v1/sync/submissions/batch`,
      {
        method: 'POST',
        token: agent.data.accessToken,
        body: {
          items: [
            {
              id: subAId,
              projectId,
              formId,
              formVersionId,
              capturedAt: '2026-12-31T08:00:00.000Z',
              payload: {
                region_code: 'LT',
                village_name: 'Bonaberi Raw',
                is_functional: 'no',
                downtime_days: 10,
                gps_location: { lat: 4.07, lon: 9.67 },
                water_outlets: [{ flow_liters_per_min: 0, outlet_condition: 'blocked' }],
              },
              attachments: [],
            },
            {
              id: subBId,
              projectId,
              formId,
              formVersionId,
              capturedAt: '2026-12-31T08:05:00.000Z',
              payload: {
                region_code: 'LT',
                village_name: 'Bonaberi Duplicate',
                is_functional: 'no',
                downtime_days: 12,
                gps_location: { lat: 4.0701, lon: 9.6701 },
                water_outlets: [{ flow_liters_per_min: 0, outlet_condition: 'blocked' }],
              },
              attachments: [],
            },
          ],
        },
      },
    );
    expect(batch.status).toBe(201);
    expect(batch.data.receipts.every((r) => r.status === 'accepted')).toBe(true);

    // 1. Supervisor A saves edit on revision 1 -> succeeds (revision 2)
    const edit1 = await jsonFetch<{ revision: number; currentPayload: Record<string, unknown> }>(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/submissions/${subAId}`,
      {
        method: 'PATCH',
        token: supervisor.data.accessToken,
        body: {
          expectedRevision: 1,
          status: 'needs_review',
          reason: 'Standardize locality spelling',
          payload: {
            region_code: 'LT',
            village_name: 'Bonaberi-Centre',
            is_functional: 'no',
            downtime_days: 10,
            gps_location: { lat: 4.07, lon: 9.67 },
            water_outlets: [{ flow_liters_per_min: 0, outlet_condition: 'blocked' }],
          },
        },
      },
    );
    expect(edit1.status).toBe(200);
    expect(edit1.data.revision).toBe(2);

    // 2. Concurrent Supervisor B attempts stale edit with expectedRevision 1 -> 409 REVISION_CONFLICT
    const staleEdit = await jsonFetch<SubmissionConflict409Dto>(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/submissions/${subAId}`,
      {
        method: 'PATCH',
        token: supervisor.data.accessToken,
        body: {
          expectedRevision: 1,
          payload: { village_name: 'Stale Overwrite' },
        },
      },
    );
    expect(staleEdit.status).toBe(409);
    expect(staleEdit.data.code).toBe('REVISION_CONFLICT');
    expect(staleEdit.data.latestRevision).toBe(2);
    expect(staleEdit.data.latestPayload.village_name).toBe('Bonaberi-Centre');

    // 3. Merge duplicate subB into canonical subA
    const merge = await jsonFetch<{ revision: number; status: string }>(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/submissions/merge`,
      {
        method: 'POST',
        token: supervisor.data.accessToken,
        body: {
          canonicalSubmissionId: subAId,
          mergedSubmissionIds: [subBId],
          expectedCanonicalRevision: 2,
          reason: 'Duplicate survey at same pump GPS coordinate',
          resolvedPayload: {
            region_code: 'LT',
            village_name: 'Bonaberi-Centre',
            is_functional: 'no',
            downtime_days: 12,
            gps_location: { lat: 4.07, lon: 9.67 },
            water_outlets: [{ flow_liters_per_min: 0, outlet_condition: 'blocked' }],
          },
        },
      },
    );
    expect(merge.status).toBe(201);
    expect(merge.data.revision).toBe(3);
    expect(merge.data.status).toBe('approved');

    // Verify immutable rawPayload preserved & secondary record marked merged
    const subDetail = await jsonFetch<{
      rawPayload: Record<string, unknown>;
      currentPayload: Record<string, unknown>;
      revisions: Array<{ revision: number; changeType: string; sourceSubmissionIds: string[] }>;
    }>(`${ctx.baseUrl}/api/v1/projects/${projectId}/submissions/${subAId}`, {
      token: supervisor.data.accessToken,
    });
    expect(subDetail.status).toBe(200);
    expect(subDetail.data.rawPayload.village_name).toBe('Bonaberi Raw');
    expect(subDetail.data.currentPayload.downtime_days).toBe(12);
    expect(subDetail.data.revisions.map((r) => r.changeType)).toEqual([
      'duplicate_merge',
      'web_edit',
      'initial',
    ]);

    const mergedRow = await ctx.prisma.submission.findUniqueOrThrow({ where: { id: subBId } });
    expect(mergedRow.status).toBe('merged');
    expect(mergedRow.duplicateOfId).toBe(subAId);

    // 4. Reject invalid schema edit with 400
    const badEdit = await jsonFetch(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/submissions/${subAId}`,
      {
        method: 'PATCH',
        token: supervisor.data.accessToken,
        body: {
          expectedRevision: 3,
          payload: {
            region_code: 'LT',
            village_name: 'Bonaberi-Centre',
            is_functional: 'no',
            // missing required downtime_days
            gps_location: { lat: 4.07, lon: 9.67 },
            water_outlets: [{ flow_liters_per_min: 0, outlet_condition: 'blocked' }],
          },
        },
      },
    );
    expect(badEdit.status).toBe(400);

    // 5. Filter submission list by status
    const approvedList = await jsonFetch<{ items: Array<{ id: string; status: string }> }>(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/submissions?status=approved`,
      { token: supervisor.data.accessToken },
    );
    expect(approvedList.status).toBe(200);
    expect(approvedList.data.items.map((i) => i.id)).toEqual([subAId]);

    // 6. Publish v2 form schema and reconcile v1 submission -> v2
    const v2Schema = {
      ...SAMPLE_WATER_SURVEY_SCHEMA,
      nodes: [
        ...SAMPLE_WATER_SURVEY_SCHEMA.nodes,
        {
          id: 'n_committee',
          fieldId: 'has_committee',
          type: 'text',
          required: true,
          label: { en: 'Management Committee?', fr: 'Comité de gestion ?' },
        },
      ],
    };
    await jsonFetch(`${ctx.baseUrl}/api/v1/projects/${projectId}/forms/${formId}/draft`, {
      method: 'PUT',
      token: supervisor.data.accessToken,
      body: { schema: v2Schema },
    });
    const pubV2 = await jsonFetch<{ id: string; versionNumber: number }>(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/forms/${formId}/publish`,
      { method: 'POST', token: supervisor.data.accessToken },
    );
    expect(pubV2.status).toBe(201);
    expect(pubV2.data.versionNumber).toBe(2);

    const reconcile = await jsonFetch<{ formVersionId: string; revision: number }>(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/submissions/${subAId}/reconcile`,
      {
        method: 'POST',
        token: supervisor.data.accessToken,
        body: {
          expectedRevision: 3,
          targetFormVersionId: pubV2.data.id,
          reason: 'Upgrade v1 field capture to v2 schema',
          resolvedPayload: {
            ...subDetail.data.currentPayload,
            has_committee: 'yes',
          },
        },
      },
    );
    expect(reconcile.status).toBe(201);
    expect(reconcile.data.formVersionId).toBe(pubV2.data.id);
    expect(reconcile.data.revision).toBe(4);
  });
});
