import {
  BadRequestException,
  Body,
  ConflictException,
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

const createProjectSchema = z.object({
  name: z.string().min(2).max(120),
  slug: z.string().min(2).max(80).regex(/^[a-z0-9-]+$/),
  description: z.string().max(500).optional(),
});

const upsertMemberSchema = z
  .object({
    userId: z.string().uuid().optional(),
    email: z.string().email().optional(),
    role: z.enum(['admin', 'form_designer', 'supervisor', 'field_agent', 'analyst']),
  })
  .refine((v) => Boolean(v.userId || v.email), {
    message: 'Either userId or email must be provided.',
  });

@ApiTags('projects')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, ProjectRoleGuard)
@Controller('api/v1/projects')
export class ProjectsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async listProjects(
    @Req() req: AuthenticatedRequest,
    @Query('cursor') cursor?: string,
    @Query('limit') limitRaw?: string,
  ) {
    const limit = Math.min(Math.max(Number(limitRaw ?? 50) || 50, 1), 200);
    const memberships = await this.prisma.projectMembership.findMany({
      where: { userId: req.user!.userId },
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: { project: true },
    });

    const hasMore = memberships.length > limit;
    const data = hasMore ? memberships.slice(0, limit) : memberships;
    return {
      items: data.map((m) => ({
        ...m.project,
        role: m.role,
      })),
      nextCursor: hasMore ? data[data.length - 1]?.id ?? null : null,
    };
  }

  @Post()
  async createProject(@Req() req: AuthenticatedRequest, @Body() rawBody: unknown) {
    const body = createProjectSchema.parse(rawBody);
    const existing = await this.prisma.project.findUnique({
      where: { slug: body.slug },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException('Project slug already exists.');
    }

    return this.prisma.$transaction(async (tx) => {
      const project = await tx.project.create({
        data: {
          name: body.name.trim(),
          slug: body.slug,
          description: body.description?.trim() ?? null,
        },
      });
      const membership = await tx.projectMembership.create({
        data: {
          projectId: project.id,
          userId: req.user!.userId,
          role: 'admin',
        },
      });
      return { project, membership };
    });
  }

  @Get(':projectId/members')
  @ProjectRoles('admin', 'form_designer', 'supervisor')
  async listMembers(
    @Param('projectId') projectId: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limitRaw?: string,
  ) {
    const limit = Math.min(Math.max(Number(limitRaw ?? 50) || 50, 1), 200);
    const rows = await this.prisma.projectMembership.findMany({
      where: { projectId },
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: {
        user: { select: { id: true, email: true, fullName: true, preferredLocale: true } },
      },
    });
    const hasMore = rows.length > limit;
    const data = hasMore ? rows.slice(0, limit) : rows;
    return {
      items: data,
      nextCursor: hasMore ? data[data.length - 1]?.id ?? null : null,
    };
  }

  @Post(':projectId/members')
  @ProjectRoles('admin')
  async upsertMember(@Param('projectId') projectId: string, @Body() rawBody: unknown) {
    const body = upsertMemberSchema.parse(rawBody);
    const user = body.userId
      ? await this.prisma.user.findUnique({ where: { id: body.userId }, select: { id: true } })
      : await this.prisma.user.findUnique({
          where: { email: body.email!.trim().toLowerCase() },
          select: { id: true },
        });
    if (!user) {
      throw new NotFoundException('Target user not found.');
    }
    if (!user.id) {
      throw new BadRequestException('Invalid target user.');
    }

    return this.prisma.projectMembership.upsert({
      where: { projectId_userId: { projectId, userId: user.id } },
      update: { role: body.role },
      create: { projectId, userId: user.id, role: body.role },
    });
  }
}

@Module({
  imports: [AuthModule],
  controllers: [ProjectsController],
})
export class ProjectsModule {}
