import {
  COMPAGO_QUEUE_EXPORTS,
  type CreateExportJobRequestDto,
  type ExportBullJobPayload,
  type ExportJobDto,
  type ExportJobsListResponseDto,
} from '@compago/api-contracts';
import { InjectQueue } from '@nestjs/bullmq';
import {
  Body,
  Controller,
  Get,
  Module,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Queue } from 'bullmq';
import { z } from 'zod';
import {
  JwtAuthGuard,
  ProjectRoleGuard,
  ProjectRoles,
  type AuthenticatedRequest,
} from '../auth/auth.guards';
import { AuthModule } from '../auth/auth.module';
import { loadEnv } from '../config/env';
import { PrismaService } from '../prisma/prisma.module';
import { S3Service } from '../storage/storage.module';

const createExportSchema = z.object({
  format: z.enum(['xlsx', 'zip', 'json', 'geojson', 'csv']),
  filters: z
    .object({
      status: z.array(z.enum(['submitted', 'needs_review', 'approved', 'merged', 'rejected'])).optional(),
      fromCapturedAt: z.string().datetime().optional(),
      toCapturedAt: z.string().datetime().optional(),
      formVersionId: z.string().uuid().optional(),
    })
    .optional(),
  options: z
    .object({
      locale: z.enum(['en', 'fr']).optional(),
      useLabels: z.boolean().optional(),
      includeMedia: z.boolean().optional(),
    })
    .optional(),
});

@ApiTags('exports')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, ProjectRoleGuard)
@Controller('api/v1/projects/:projectId')
export class ExportsController {
  private readonly env = loadEnv();

  constructor(
    private readonly prisma: PrismaService,
    private readonly s3: S3Service,
    @InjectQueue(COMPAGO_QUEUE_EXPORTS) private readonly exportQueue: Queue<ExportBullJobPayload>,
  ) {}

  @Get('exports')
  @ProjectRoles('admin', 'form_designer', 'supervisor', 'analyst')
  async listExports(
    @Param('projectId') projectId: string,
    @Query('formId') formId?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limitRaw?: string,
  ): Promise<ExportJobsListResponseDto> {
    const limit = Math.min(Math.max(Number(limitRaw ?? 50) || 50, 1), 200);
    const rows = await this.prisma.exportJob.findMany({
      where: {
        projectId,
        ...(formId ? { formId } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });

    const hasMore = rows.length > limit;
    const data = hasMore ? rows.slice(0, limit) : rows;
    const items = await Promise.all(
      data.map(async (job) => ({
        id: job.id,
        projectId: job.projectId,
        formId: job.formId,
        format: job.format,
        status: job.status,
        rowCount: job.rowCount,
        byteSize: job.byteSize?.toString(),
        downloadUrl:
          job.status === 'ready' && job.objectKey
            ? await this.s3.getSignedDownloadUrl(this.env.S3_EXPORTS_BUCKET, job.objectKey)
            : undefined,
        errorMessage: job.errorMessage ?? undefined,
        createdAt: job.createdAt.toISOString(),
        completedAt: job.completedAt?.toISOString(),
        expiresAt: job.expiresAt?.toISOString(),
      })),
    );

    return {
      items,
      nextCursor: hasMore ? data[data.length - 1]?.id ?? null : null,
    };
  }

  @Post('forms/:formId/exports')
  @ProjectRoles('admin', 'form_designer', 'supervisor', 'analyst')
  async createExport(
    @Param('projectId') projectId: string,
    @Param('formId') formId: string,
    @Req() req: AuthenticatedRequest,
    @Body() rawBody: CreateExportJobRequestDto,
  ): Promise<ExportJobDto> {
    const body = createExportSchema.parse(rawBody);
    const form = await this.prisma.form.findFirst({ where: { id: formId, projectId } });
    if (!form) throw new NotFoundException('Form not found.');

    const job = await this.prisma.exportJob.create({
      data: {
        projectId,
        formId,
        requestedById: req.user!.userId,
        format: body.format,
        filters: (body.filters ?? {}) as never,
        options: (body.options ?? {}) as never,
        status: 'queued',
      },
    });

    try {
      await this.exportQueue.add(
        'generate-export',
        { exportJobId: job.id },
        {
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: 100,
          removeOnFail: 100,
        },
      );
    } catch (err) {
      await this.prisma.exportJob.update({
        where: { id: job.id },
        data: { status: 'failed', errorMessage: 'Failed to enqueue export job.' },
      });
      throw err;
    }

    return {
      id: job.id,
      projectId: job.projectId,
      formId: job.formId,
      format: job.format,
      status: job.status,
      rowCount: job.rowCount,
      createdAt: job.createdAt.toISOString(),
    };
  }

  @Get('exports/:jobId')
  @ProjectRoles('admin', 'form_designer', 'supervisor', 'analyst')
  async getExport(
    @Param('projectId') projectId: string,
    @Param('jobId') jobId: string,
  ): Promise<ExportJobDto> {
    const job = await this.prisma.exportJob.findFirst({ where: { id: jobId, projectId } });
    if (!job) throw new NotFoundException('Export job not found.');

    let downloadUrl: string | undefined;
    if (job.status === 'ready' && job.objectKey) {
      downloadUrl = await this.s3.getSignedDownloadUrl(this.env.S3_EXPORTS_BUCKET, job.objectKey);
    }

    return {
      id: job.id,
      projectId: job.projectId,
      formId: job.formId,
      format: job.format,
      status: job.status,
      rowCount: job.rowCount,
      byteSize: job.byteSize?.toString(),
      downloadUrl,
      errorMessage: job.errorMessage ?? undefined,
      createdAt: job.createdAt.toISOString(),
      completedAt: job.completedAt?.toISOString(),
      expiresAt: job.expiresAt?.toISOString(),
    };
  }
}

@Module({
  imports: [AuthModule, BullModule.registerQueue({ name: COMPAGO_QUEUE_EXPORTS })],
  controllers: [ExportsController],
})
export class ExportsModule {}
