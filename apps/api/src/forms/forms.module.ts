import { computeSchemaHash, type FormSchema } from '@compago/schema-engine';
import {
  Body,
  Controller,
  Get,
  Module,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { JwtAuthGuard, ProjectRoleGuard, ProjectRoles } from '../auth/auth.guards';
import { AuthModule } from '../auth/auth.module';
import { PrismaService } from '../prisma/prisma.module';

const createFormSchema = z.object({
  slug: z.string().min(2).max(80).regex(/^[a-z0-9_-]+$/),
  title: z.object({ en: z.string().min(1), fr: z.string().optional() }),
  schema: z.record(z.unknown()),
});

const updateDraftSchema = z.object({
  schema: z.record(z.unknown()),
});

@ApiTags('forms')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, ProjectRoleGuard)
@Controller('api/v1/projects/:projectId/forms')
export class FormsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @ProjectRoles('admin', 'form_designer', 'supervisor', 'analyst', 'field_agent')
  async listForms(
    @Param('projectId') projectId: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limitRaw?: string,
  ) {
    const limit = Math.min(Math.max(Number(limitRaw ?? 50) || 50, 1), 200);
    const items = await this.prisma.form.findMany({
      where: { projectId, archivedAt: null },
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: {
        versions: {
          orderBy: { versionNumber: 'desc' },
          take: 2,
          select: { id: true, versionNumber: true, status: true, schemaHash: true, publishedAt: true },
        },
      },
    });

    const hasMore = items.length > limit;
    const data = hasMore ? items.slice(0, limit) : items;
    return {
      items: data,
      nextCursor: hasMore ? data[data.length - 1]?.id ?? null : null,
    };
  }

  @Get(':formId')
  @ProjectRoles('admin', 'form_designer', 'supervisor', 'analyst', 'field_agent')
  async getForm(@Param('projectId') projectId: string, @Param('formId') formId: string) {
    const form = await this.prisma.form.findFirst({
      where: { id: formId, projectId },
      include: {
        versions: {
          orderBy: { versionNumber: 'desc' },
          take: 20,
        },
      },
    });
    if (!form) throw new NotFoundException('Form not found.');
    return form;
  }

  @Get(':formId/versions/:versionId')
  @ProjectRoles('admin', 'form_designer', 'supervisor', 'analyst', 'field_agent')
  async getFormVersion(
    @Param('projectId') projectId: string,
    @Param('formId') formId: string,
    @Param('versionId') versionId: string,
  ) {
    const version = await this.prisma.formVersion.findFirst({
      where: { id: versionId, formId, form: { projectId } },
    });
    if (!version) throw new NotFoundException('Form version not found.');
    return version;
  }

  @Post()
  @ProjectRoles('admin', 'form_designer')
  async createForm(@Param('projectId') projectId: string, @Body() body: unknown) {
    const parsed = createFormSchema.parse(body);
    const schemaHash = computeSchemaHash(parsed.schema);

    return this.prisma.$transaction(async (tx) => {
      const form = await tx.form.create({
        data: {
          projectId,
          slug: parsed.slug,
          title: parsed.title,
        },
      });

      const draft = await tx.formVersion.create({
        data: {
          formId: form.id,
          versionNumber: 1,
          status: 'draft',
          schemaHash,
          schemaJson: parsed.schema as unknown as FormSchema as never,
        },
      });

      return { form, draft };
    });
  }

  @Put(':formId/draft')
  @ProjectRoles('admin', 'form_designer')
  async saveDraft(
    @Param('projectId') projectId: string,
    @Param('formId') formId: string,
    @Body() body: unknown,
  ) {
    const parsed = updateDraftSchema.parse(body);
    const form = await this.prisma.form.findFirst({ where: { id: formId, projectId } });
    if (!form) throw new NotFoundException('Form not found.');

    const schemaHash = computeSchemaHash(parsed.schema);
    const existingDraft = await this.prisma.formVersion.findFirst({
      where: { formId, status: 'draft' },
      orderBy: { versionNumber: 'desc' },
    });

    if (existingDraft) {
      return this.prisma.formVersion.update({
        where: { id: existingDraft.id },
        data: { schemaHash, schemaJson: parsed.schema as never },
      });
    }

    const latest = await this.prisma.formVersion.findFirst({
      where: { formId },
      orderBy: { versionNumber: 'desc' },
      select: { versionNumber: true },
    });

    return this.prisma.formVersion.create({
      data: {
        formId,
        versionNumber: (latest?.versionNumber ?? 0) + 1,
        status: 'draft',
        schemaHash,
        schemaJson: parsed.schema as never,
      },
    });
  }

  @Post(':formId/publish')
  @ProjectRoles('admin', 'form_designer')
  async publishDraft(@Param('projectId') projectId: string, @Param('formId') formId: string) {
    const form = await this.prisma.form.findFirst({ where: { id: formId, projectId } });
    if (!form) throw new NotFoundException('Form not found.');

    const draft = await this.prisma.formVersion.findFirst({
      where: { formId, status: 'draft' },
      orderBy: { versionNumber: 'desc' },
    });
    if (!draft) throw new NotFoundException('No draft version available to publish.');

    const schemaHash = computeSchemaHash(draft.schemaJson);
    return this.prisma.formVersion.update({
      where: { id: draft.id },
      data: {
        status: 'published',
        schemaHash,
        publishedAt: new Date(),
      },
    });
  }
}

@Module({
  imports: [AuthModule],
  controllers: [FormsController],
})
export class FormsModule {}
