import type {
  SubmissionConflict409Dto,
  SubmissionEditRequestDto,
  SubmissionMergeRequestDto,
} from '@compago/api-contracts';
import {
  Body,
  ConflictException,
  Controller,
  Get,
  Module,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  JwtAuthGuard,
  ProjectRoleGuard,
  ProjectRoles,
  type AuthenticatedRequest,
} from '../auth/auth.guards';
import { AuthModule } from '../auth/auth.module';
import { PrismaService } from '../prisma/prisma.module';

const editSubmissionSchema = z.object({
  expectedRevision: z.number().int().positive(),
  payload: z.record(z.unknown()),
  status: z.enum(['submitted', 'needs_review', 'approved', 'merged', 'rejected']).optional(),
  reason: z.string().max(500).optional(),
});

const mergeSubmissionsSchema = z.object({
  canonicalSubmissionId: z.string().uuid(),
  mergedSubmissionIds: z.array(z.string().uuid()).min(1).max(20),
  expectedCanonicalRevision: z.number().int().positive(),
  resolvedPayload: z.record(z.unknown()),
  reason: z.string().min(3).max(500),
});

@ApiTags('submissions')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, ProjectRoleGuard)
@Controller('api/v1/projects/:projectId/submissions')
export class SubmissionsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @ProjectRoles('admin', 'form_designer', 'supervisor', 'analyst')
  async list(
    @Param('projectId') projectId: string,
    @Query('formId') formId?: string,
    @Query('cursorSeq') cursorSeq?: string,
    @Query('limit') limitRaw?: string,
  ) {
    const limit = Math.min(Math.max(Number(limitRaw ?? 50) || 50, 1), 200);
    const cursor = cursorSeq && /^\d+$/.test(cursorSeq) ? BigInt(cursorSeq) : undefined;

    const rows = await this.prisma.submission.findMany({
      where: {
        projectId,
        ...(formId ? { formId } : {}),
        ...(cursor ? { syncSeq: { lt: cursor } } : {}),
      },
      orderBy: [{ syncSeq: 'desc' }],
      take: limit + 1,
      select: {
        id: true,
        formId: true,
        formVersionId: true,
        submittedById: true,
        status: true,
        revision: true,
        syncSeq: true,
        duplicateOfId: true,
        capturedAt: true,
        syncedAt: true,
        currentPayload: true,
      },
    });

    const hasMore = rows.length > limit;
    const data = hasMore ? rows.slice(0, limit) : rows;
    return {
      items: data.map((r) => ({ ...r, syncSeq: r.syncSeq.toString() })),
      nextCursorSeq: hasMore ? data[data.length - 1]?.syncSeq.toString() ?? null : null,
    };
  }

  @Get(':submissionId')
  @ProjectRoles('admin', 'form_designer', 'supervisor', 'analyst')
  async getOne(@Param('projectId') projectId: string, @Param('submissionId') submissionId: string) {
    const submission = await this.prisma.submission.findFirst({
      where: { id: submissionId, projectId },
      include: {
        revisions: { orderBy: { revision: 'desc' }, take: 50 },
        attachments: true,
      },
    });
    if (!submission) throw new NotFoundException('Submission not found.');
    return { ...submission, syncSeq: submission.syncSeq.toString() };
  }

  @Patch(':submissionId')
  @ProjectRoles('admin', 'supervisor')
  async editSubmission(
    @Param('projectId') projectId: string,
    @Param('submissionId') submissionId: string,
    @Req() req: AuthenticatedRequest,
    @Body() rawBody: SubmissionEditRequestDto,
  ) {
    const body = editSubmissionSchema.parse(rawBody);
    const actorId = req.user!.userId;

    return this.prisma.$transaction(async (tx) => {
      const current = await tx.submission.findFirst({
        where: { id: submissionId, projectId },
      });
      if (!current) throw new NotFoundException('Submission not found.');

      if (current.revision !== body.expectedRevision) {
        const conflict: SubmissionConflict409Dto = {
          code: 'REVISION_CONFLICT',
          message: 'Submission was modified by another reviewer. Resolve field conflicts and retry.',
          baseRevision: body.expectedRevision,
          latestRevision: current.revision,
          latestPayload: current.currentPayload as Record<string, unknown>,
          latestStatus: current.status,
        };
        throw new ConflictException(conflict);
      }

      const nextRevision = current.revision + 1;
      const updated = await tx.submission.update({
        where: { id: current.id },
        data: {
          currentPayload: body.payload as never,
          status: body.status ?? current.status,
          revision: nextRevision,
        },
      });

      const changedKeys = Object.keys(body.payload).filter(
        (k) =>
          JSON.stringify((current.currentPayload as Record<string, unknown>)[k]) !==
          JSON.stringify(body.payload[k]),
      );

      await tx.submissionRevision.create({
        data: {
          submissionId: current.id,
          revision: nextRevision,
          parentRevision: current.revision,
          changeType: 'web_edit',
          payloadSnapshot: body.payload as never,
          changedFields: changedKeys as never,
          sourceSubmissionIds: [current.id],
          actorId,
          reason: body.reason ?? null,
        },
      });

      return { ...updated, syncSeq: updated.syncSeq.toString() };
    });
  }

  @Post('merge')
  @ProjectRoles('admin', 'supervisor')
  async mergeDuplicates(
    @Param('projectId') projectId: string,
    @Req() req: AuthenticatedRequest,
    @Body() rawBody: SubmissionMergeRequestDto,
  ) {
    const body = mergeSubmissionsSchema.parse(rawBody);
    const actorId = req.user!.userId;

    return this.prisma.$transaction(async (tx) => {
      const canonical = await tx.submission.findFirst({
        where: { id: body.canonicalSubmissionId, projectId },
      });
      if (!canonical) throw new NotFoundException('Canonical submission not found.');

      if (canonical.revision !== body.expectedCanonicalRevision) {
        const conflict: SubmissionConflict409Dto = {
          code: 'REVISION_CONFLICT',
          message: 'Canonical submission changed before merge.',
          baseRevision: body.expectedCanonicalRevision,
          latestRevision: canonical.revision,
          latestPayload: canonical.currentPayload as Record<string, unknown>,
          latestStatus: canonical.status,
        };
        throw new ConflictException(conflict);
      }

      const nextRevision = canonical.revision + 1;
      const updated = await tx.submission.update({
        where: { id: canonical.id },
        data: {
          currentPayload: body.resolvedPayload as never,
          revision: nextRevision,
          status: 'approved',
        },
      });

      await tx.submission.updateMany({
        where: { id: { in: body.mergedSubmissionIds }, projectId },
        data: {
          status: 'merged',
          duplicateOfId: canonical.id,
        },
      });

      await tx.submissionRevision.create({
        data: {
          submissionId: canonical.id,
          revision: nextRevision,
          parentRevision: canonical.revision,
          changeType: 'duplicate_merge',
          payloadSnapshot: body.resolvedPayload as never,
          changedFields: Object.keys(body.resolvedPayload) as never,
          sourceSubmissionIds: [canonical.id, ...body.mergedSubmissionIds],
          actorId,
          reason: body.reason,
        },
      });

      return { ...updated, syncSeq: updated.syncSeq.toString() };
    });
  }
}

@Module({
  imports: [AuthModule],
  controllers: [SubmissionsController],
})
export class SubmissionsModule {}
