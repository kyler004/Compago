import { timingSafeEqual } from 'node:crypto';
import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  Module,
  Post,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { z } from 'zod';
import { loadEnv } from '../config/env';
import { PrismaService } from '../prisma/prisma.module';

const tusdHookPayloadSchema = z.object({
  Type: z.string(),
  Event: z.object({
    Upload: z.object({
      ID: z.string().optional(),
      Size: z.number().int().nonnegative().optional(),
      MetaData: z.record(z.string()).optional(),
      Storage: z
        .object({
          Key: z.string().optional(),
        })
        .optional()
        .nullable(),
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
    @Headers('x-compago-hook-secret') hookSecretHeader: string | undefined,
    @Query('token') hookSecretQuery: string | undefined,
    @Body() rawBody: unknown,
  ) {
    const providedRaw = hookSecretHeader ?? hookSecretQuery ?? '';
    const expected = Buffer.from(this.env.TUSD_HOOK_SECRET, 'utf8');
    const provided = Buffer.from(providedRaw, 'utf8');
    if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
      throw new UnauthorizedException('Invalid hook secret.');
    }

    const parsed = tusdHookPayloadSchema.parse(rawBody);
    const upload = parsed.Event.Upload;
    const attachmentId = upload.MetaData?.attachmentId;

    if (parsed.Type === 'pre-create') {
      if (!attachmentId || !z.string().uuid().safeParse(attachmentId).success) {
        throw new BadRequestException('Upload metadata requires valid attachmentId UUID.');
      }
      const attachment = await this.prisma.attachment.findUnique({
        where: { id: attachmentId },
        select: { id: true, status: true },
      });
      if (!attachment) {
        throw new BadRequestException('Unknown attachmentId.');
      }
      await this.prisma.attachment.update({
        where: { id: attachmentId },
        data: { status: 'uploading' },
      });
      return { ok: true };
    }

    if (parsed.Type !== 'post-finish' || !attachmentId || !upload.ID) {
      return { ok: true };
    }

    await this.prisma.attachment.updateMany({
      where: { id: attachmentId },
      data: {
        tusUploadId: upload.ID,
        objectKey: upload.Storage?.Key ?? `tus/${upload.ID}`,
        byteSize: upload.Size ?? 0,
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
