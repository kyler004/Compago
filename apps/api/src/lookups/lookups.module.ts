import { randomUUID } from 'node:crypto';
import { Body, Controller, Get, Module, Param, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { JwtAuthGuard, ProjectRoleGuard, ProjectRoles } from '../auth/auth.guards';
import { AuthModule } from '../auth/auth.module';
import { PrismaService } from '../prisma/prisma.module';

const upsertLookupRowsSchema = z.object({
  columns: z.array(z.string().min(1)).max(50).optional(),
  rows: z
    .array(
      z.object({
        rowKey: z.string().min(1).max(160),
        data: z.record(z.unknown()),
        deleted: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(500),
});

@ApiTags('lookups')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, ProjectRoleGuard)
@Controller('api/v1/projects/:projectId/lookups')
export class LookupTablesController {
  constructor(private readonly prisma: PrismaService) {}

  @Put(':tableName/rows')
  @ProjectRoles('admin', 'form_designer')
  async upsertRows(
    @Param('projectId') projectId: string,
    @Param('tableName') tableName: string,
    @Body() rawBody: unknown,
  ) {
    const body = upsertLookupRowsSchema.parse(rawBody);

    return this.prisma.$transaction(async (tx) => {
      const table = await tx.lookupTable.upsert({
        where: { projectId_name: { projectId, name: tableName } },
        update: {
          version: { increment: 1 },
          ...(body.columns ? { columnsJson: body.columns as never } : {}),
        },
        create: {
          projectId,
          name: tableName,
          columnsJson: (body.columns ?? Object.keys(body.rows[0]?.data ?? {})) as never,
          version: 1,
        },
      });

      let maxSyncSeq = 0n;
      for (const row of body.rows) {
        const deletedAt = row.deleted ? new Date() : null;
        const result = await tx.$queryRaw<Array<{ sync_seq: bigint }>>`
          INSERT INTO lookup_rows (id, table_id, row_key, data, deleted_at)
          VALUES (
            ${randomUUID()}::uuid,
            ${table.id}::uuid,
            ${row.rowKey},
            ${JSON.stringify(row.data)}::jsonb,
            ${deletedAt}
          )
          ON CONFLICT (table_id, row_key) DO UPDATE SET
            data = EXCLUDED.data,
            deleted_at = EXCLUDED.deleted_at,
            sync_seq = nextval(pg_get_serial_sequence('lookup_rows', 'sync_seq'))
          RETURNING sync_seq
        `;
        const seq = result[0]?.sync_seq ?? 0n;
        if (seq > maxSyncSeq) maxSyncSeq = seq;
      }

      return {
        tableId: table.id,
        tableName: table.name,
        version: table.version,
        upsertedCount: body.rows.length,
        maxSyncSeq: maxSyncSeq.toString(),
      };
    });
  }

  @Get(':tableName/rows')
  @ProjectRoles('admin', 'form_designer', 'supervisor', 'analyst', 'field_agent')
  async listRows(
    @Param('projectId') projectId: string,
    @Param('tableName') tableName: string,
    @Query('sinceSeq') sinceSeqRaw?: string,
    @Query('limit') limitRaw?: string,
  ) {
    const table = await this.prisma.lookupTable.findUnique({
      where: { projectId_name: { projectId, name: tableName } },
      select: { id: true, name: true, version: true },
    });
    if (!table) {
      return { table: null, items: [], nextSyncSeq: null };
    }

    const limit = Math.min(Math.max(Number(limitRaw ?? 100) || 100, 1), 500);
    const sinceSeq = sinceSeqRaw && /^\d+$/.test(sinceSeqRaw) ? BigInt(sinceSeqRaw) : 0n;

    const rows = await this.prisma.lookupRow.findMany({
      where: { tableId: table.id, syncSeq: { gt: sinceSeq } },
      orderBy: { syncSeq: 'asc' },
      take: limit + 1,
    });
    const hasMore = rows.length > limit;
    const data = hasMore ? rows.slice(0, limit) : rows;
    return {
      table,
      items: data.map((r) => ({ ...r, syncSeq: r.syncSeq.toString() })),
      nextSyncSeq: hasMore ? data[data.length - 1]?.syncSeq.toString() ?? null : null,
    };
  }
}

@Module({
  imports: [AuthModule],
  controllers: [LookupTablesController],
})
export class LookupTablesModule {}
