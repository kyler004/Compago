import type {
  SyncManifestResponseDto,
  SyncSubmissionReceiptDto,
  SyncSubmissionsBatchRequestDto,
  SyncSubmissionsBatchResponseDto,
} from '@compago/api-contracts';
import { validateSubmissionPayload, type FormSchema } from '@compago/schema-engine';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpException,
  HttpStatus,
  Module,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { JwtAuthGuard, type AuthenticatedRequest } from '../auth/auth.guards';
import { AuthModule } from '../auth/auth.module';
import { PrismaService } from '../prisma/prisma.module';
import { RateLimitService } from '../redis/redis.module';

const batchSubmissionSchema = z.object({
  items: z
    .array(
      z.object({
        id: z.string().uuid(),
        projectId: z.string().uuid(),
        formId: z.string().uuid(),
        formVersionId: z.string().uuid(),
        deviceId: z.string().uuid().optional(),
        capturedAt: z.string().datetime(),
        payload: z.record(z.unknown()),
        attachments: z
          .array(
            z.object({
              id: z.string().uuid(),
              fieldId: z.string().min(1),
              repeatPath: z.string().optional(),
              mimeType: z.string().min(1),
              byteSize: z.number().int().nonnegative(),
              sha256: z.string().min(16),
            }),
          )
          .max(50),
      }),
    )
    .min(1)
    .max(50),
});

@ApiTags('sync')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1/sync')
export class SyncController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly rateLimit: RateLimitService,
  ) {}

  @Get('manifest')
  async getManifest(
    @Req() req: AuthenticatedRequest,
    @Query('since_seq') sinceSeqRaw?: string,
  ): Promise<SyncManifestResponseDto> {
    const userId = req.user!.userId;
    const sinceSeq = BigInt(sinceSeqRaw && /^\d+$/.test(sinceSeqRaw) ? sinceSeqRaw : '0');

    const memberships = await this.prisma.projectMembership.findMany({
      where: { userId },
      select: { projectId: true },
    });
    const projectIds = memberships.map((m) => m.projectId);
    if (projectIds.length === 0) {
      return { serverSeq: sinceSeq.toString(), forms: [], lookupRows: [], hasMoreLookups: false };
    }

    const publishedVersions = await this.prisma.formVersion.findMany({
      where: {
        status: 'published',
        form: { projectId: { in: projectIds }, archivedAt: null },
      },
      include: {
        form: { select: { id: true, slug: true, projectId: true } },
      },
      orderBy: [{ publishedAt: 'desc' }],
      take: 200,
    });

    const lookupRows = await this.prisma.$queryRaw<
      Array<{
        id: string;
        table_id: string;
        table_name: string;
        row_key: string;
        data: Record<string, unknown>;
        sync_seq: bigint;
        deleted_at: Date | null;
      }>
    >`
      SELECT lr.id, lr.table_id, lt.name AS table_name, lr.row_key, lr.data, lr.sync_seq, lr.deleted_at
      FROM lookup_rows lr
      INNER JOIN lookup_tables lt ON lt.id = lr.table_id
      WHERE lt.project_id = ANY(${projectIds}::uuid[])
        AND lr.sync_seq > ${sinceSeq}
      ORDER BY lr.sync_seq ASC
      LIMIT 501
    `;

    const hasMoreLookups = lookupRows.length > 500;
    const pageRows = hasMoreLookups ? lookupRows.slice(0, 500) : lookupRows;
    const maxLookupSeq = pageRows.length > 0 ? pageRows[pageRows.length - 1]!.sync_seq : sinceSeq;

    return {
      serverSeq: maxLookupSeq.toString(),
      forms: publishedVersions.map((fv) => ({
        projectId: fv.form.projectId,
        formId: fv.formId,
        formVersionId: fv.id,
        formSlug: fv.form.slug,
        versionNumber: fv.versionNumber,
        schemaHash: fv.schemaHash,
        schema: fv.schemaJson as unknown as FormSchema,
        publishedAt: (fv.publishedAt ?? fv.createdAt).toISOString(),
      })),
      lookupRows: pageRows.map((row) => ({
        id: row.id,
        tableId: row.table_id,
        tableName: row.table_name,
        rowKey: row.row_key,
        data: row.data,
        syncSeq: row.sync_seq.toString(),
        deletedAt: row.deleted_at ? row.deleted_at.toISOString() : null,
      })),
      hasMoreLookups,
    };
  }

  @Post('submissions/batch')
  async pushBatch(
    @Req() req: AuthenticatedRequest,
    @Body() rawBody: SyncSubmissionsBatchRequestDto,
  ): Promise<SyncSubmissionsBatchResponseDto> {
    const userId = req.user!.userId;
    const allowed = await this.rateLimit.consume(`rl:sync:${userId}`, 60, 60);
    if (!allowed) {
      throw new HttpException('Sync rate limit exceeded.', HttpStatus.TOO_MANY_REQUESTS);
    }

    const parsed = batchSubmissionSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.flatten());
    }

    const items = parsed.data.items;
    const projectIds = [...new Set(items.map((i) => i.projectId))];
    const versionIds = [...new Set(items.map((i) => i.formVersionId))];

    const [memberships, versions] = await Promise.all([
      this.prisma.projectMembership.findMany({
        where: { userId, projectId: { in: projectIds } },
        select: { projectId: true },
      }),
      this.prisma.formVersion.findMany({
        where: { id: { in: versionIds } },
        include: { form: { select: { projectId: true } } },
      }),
    ]);

    const memberSet = new Set(memberships.map((m) => m.projectId));
    const versionMap = new Map(versions.map((v) => [v.id, v]));

    const receipts: SyncSubmissionReceiptDto[] = [];

    for (const item of items) {
      if (!memberSet.has(item.projectId)) {
        receipts.push({
          id: item.id,
          status: 'validation_error',
          issues: [
            {
              path: '_project',
              fieldId: '_project',
              code: 'constraint',
              message: { en: 'Not a member of project.', fr: 'Accès projet refusé.' },
            },
          ],
        });
        continue;
      }

      const version = versionMap.get(item.formVersionId);
      if (!version || version.formId !== item.formId || version.form.projectId !== item.projectId) {
        receipts.push({
          id: item.id,
          status: 'validation_error',
          issues: [
            {
              path: '_formVersion',
              fieldId: '_formVersion',
              code: 'constraint',
              message: { en: 'Unknown form version.', fr: 'Version de formulaire inconnue.' },
            },
          ],
        });
        continue;
      }

      const validation = validateSubmissionPayload(version.schemaJson as unknown as FormSchema, item.payload);
      if (!validation.valid) {
        receipts.push({
          id: item.id,
          status: 'validation_error',
          issues: validation.issues,
        });
        continue;
      }

      const txResult = await this.prisma.$transaction(async (tx) => {
        const inserted = await tx.$queryRaw<Array<{ sync_seq: bigint }>>`
          INSERT INTO submissions (
            id, project_id, form_id, form_version_id, submitted_by, device_id,
            status, raw_payload, current_payload, revision, captured_at
          )
          VALUES (
            ${item.id}::uuid,
            ${item.projectId}::uuid,
            ${item.formId}::uuid,
            ${item.formVersionId}::uuid,
            ${userId}::uuid,
            ${item.deviceId ?? null}::uuid,
            'submitted',
            ${JSON.stringify(validation.computedPayload)}::jsonb,
            ${JSON.stringify(validation.computedPayload)}::jsonb,
            1,
            ${new Date(item.capturedAt)}
          )
          ON CONFLICT (id) DO NOTHING
          RETURNING sync_seq
        `;

        if (inserted.length === 0) {
          const existing = await tx.submission.findUnique({
            where: { id: item.id },
            select: {
              syncSeq: true,
              attachments: { where: { status: { not: 'verified' } }, select: { id: true } },
            },
          });
          return {
            status: 'duplicate' as const,
            syncSeq: existing?.syncSeq.toString(),
            missingAttachmentIds: existing?.attachments.map((a) => a.id) ?? [],
          };
        }

        await tx.submissionRevision.create({
          data: {
            submissionId: item.id,
            revision: 1,
            parentRevision: null,
            changeType: 'initial',
            payloadSnapshot: validation.computedPayload as never,
            changedFields: Object.keys(validation.computedPayload) as never,
            sourceSubmissionIds: [item.id],
            actorId: userId,
            reason: 'Initial field capture',
          },
        });

        if (item.attachments.length > 0) {
          await tx.attachment.createMany({
            data: item.attachments.map((att) => ({
              id: att.id,
              submissionId: item.id,
              fieldId: att.fieldId,
              repeatPath: att.repeatPath ?? null,
              mimeType: att.mimeType,
              byteSize: att.byteSize,
              sha256: att.sha256,
              status: 'pending',
            })),
            skipDuplicates: true,
          });
        }

        await tx.form.update({
          where: { id: item.formId },
          data: { submissionCount: { increment: 1 } },
        });

        return {
          status: 'accepted' as const,
          syncSeq: inserted[0]!.sync_seq.toString(),
          missingAttachmentIds: item.attachments.map((a) => a.id),
        };
      });

      receipts.push({ id: item.id, ...txResult });
    }

    return { receipts };
  }
}

@Module({
  imports: [AuthModule],
  controllers: [SyncController],
})
export class SyncModule {}
