import { timingSafeEqual } from 'node:crypto';
import { Body, Controller, Headers, Module, Post, UnauthorizedException } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { z } from 'zod';
import { loadEnv } from '../config/env';
import { PrismaService } from '../prisma/prisma.module';

const tusdHookPayloadSchema = z.object({
  Type: z.string(),
  Event: z.object({
    Upload: z.object({
      ID: z.string().min(1),
      Size: z.number().int().nonnegative(),
      MetaData: z.record(z.string()).optional(),
      Storage: z
        .object({
          Key: z.string().optional(),
        })
        .optional(),
    }),
  }),
});

@ApiExcludeController()
@Controller('api/v1/internal')
export class MediaHookController {
  private readonly env = loadEnv();

  constructor(private readonly prisma: PrismaService) {}

  @Post('tusd-hook')
  async handleTusdHook(
    @Headers('x-compago-hook-secret') hookSecret: string | undefined,
    @Body() rawBody: unknown,
  ) {
    const expected = Buffer.from(this.env.TUSD_HOOK_SECRET, 'utf8');
    const provided = Buffer.from(hookSecret ?? '', 'utf8');
    if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
      throw new UnauthorizedException('Invalid hook secret.');
    }

    const parsed = tusdHookPayloadSchema.parse(rawBody);
    if (parsed.Type !== 'post-finish') {
      return { ok: true };
    }

    const upload = parsed.Event.Upload;
    const attachmentId = upload.MetaData?.attachmentId;
    if (!attachmentId) {
      return { ok: true, ignored: true };
    }

    await this.prisma.attachment.updateMany({
      where: { id: attachmentId },
      data: {
        tusUploadId: upload.ID,
        objectKey: upload.Storage?.Key ?? `tus/${upload.ID}`,
        byteSize: upload.Size,
        status: 'verified',
        verifiedAt: new Date(),
      },
    });

    return { ok: true };
  }
}

@Module({
  controllers: [MediaHookController],
})
export class MediaModule {}
