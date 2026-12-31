import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { COMPAGO_QUEUE_MAINTENANCE } from '@compago/api-contracts';
import { PrismaClient } from '@compago/db';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';

@Processor(COMPAGO_QUEUE_MAINTENANCE, { concurrency: 1 })
export class MaintenanceProcessor extends WorkerHost {
  private readonly logger = new Logger(MaintenanceProcessor.name);
  private readonly exportsBucket = process.env.S3_EXPORTS_BUCKET ?? 'compago-exports';
  private readonly s3: S3Client;

  constructor(private readonly prisma: PrismaClient) {
    super();
    this.s3 = new S3Client({
      endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:9000',
      region: process.env.S3_REGION ?? 'us-east-1',
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY ?? 'compago_minio',
        secretAccessKey: process.env.S3_SECRET_KEY ?? 'compago_minio_secret_change_me',
      },
    });
  }

  async process(_job: Job): Promise<void> {
    const now = new Date();
    const staleThreshold = new Date(Date.now() - 30 * 60_000);

    // 1. Reap zombie export jobs stuck in processing (e.g. OOM / SIGKILL)
    const reaped = await this.prisma.exportJob.updateMany({
      where: { status: 'processing', createdAt: { lt: staleThreshold } },
      data: { status: 'failed', errorMessage: 'Worker timed out or crashed during processing.' },
    });

    // 2. Purge expired refresh tokens in bounded batches
    const deletedTokens = await this.prisma.refreshToken.deleteMany({
      where: { expiresAt: { lt: now } },
    });

    // 3. Clean expired export artifacts from MinIO and mark expired
    const expiredExports = await this.prisma.exportJob.findMany({
      where: { status: 'ready', expiresAt: { lt: now } },
      take: 100,
      select: { id: true, objectKey: true },
    });

    for (const exp of expiredExports) {
      if (exp.objectKey) {
        try {
          await this.s3.send(
            new DeleteObjectCommand({ Bucket: this.exportsBucket, Key: exp.objectKey }),
          );
        } catch {
          // Best-effort S3 cleanup
        }
      }
      await this.prisma.exportJob.update({
        where: { id: exp.id },
        data: { status: 'expired' },
      });
    }

    this.logger.log(
      {
        reapedJobs: reaped.count,
        deletedRefreshTokens: deletedTokens.count,
        expiredExports: expiredExports.length,
      },
      'Completed maintenance sweep',
    );
  }
}
