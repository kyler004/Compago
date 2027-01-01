import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Global, Injectable, Logger, Module, type OnModuleInit } from '@nestjs/common';
import { loadEnv } from '../config/env';

@Injectable()
export class S3Service implements OnModuleInit {
  private readonly logger = new Logger(S3Service.name);
  private readonly env = loadEnv();
  readonly client: S3Client;
  readonly publicSignerClient: S3Client;

  constructor() {
    const credentials = {
      accessKeyId: this.env.S3_ACCESS_KEY,
      secretAccessKey: this.env.S3_SECRET_KEY,
    };
    this.client = new S3Client({
      endpoint: this.env.S3_ENDPOINT,
      region: this.env.S3_REGION,
      forcePathStyle: true,
      credentials,
    });
    this.publicSignerClient = new S3Client({
      endpoint: this.env.S3_PUBLIC_ENDPOINT,
      region: this.env.S3_REGION,
      forcePathStyle: true,
      credentials,
    });
  }

  async onModuleInit(): Promise<void> {
    try {
      await this.ensureBuckets();
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Initial S3 bucket ensure skipped; readiness probe will verify S3 status.',
      );
    }
  }

  async ensureBuckets(): Promise<void> {
    for (const bucket of [this.env.S3_MEDIA_BUCKET, this.env.S3_EXPORTS_BUCKET]) {
      try {
        await this.client.send(new HeadBucketCommand({ Bucket: bucket }));
      } catch {
        await this.client.send(new CreateBucketCommand({ Bucket: bucket }));
      }
    }
  }

  async checkReady(): Promise<void> {
    await this.client.send(new HeadBucketCommand({ Bucket: this.env.S3_MEDIA_BUCKET }));
  }

  async getSignedDownloadUrl(bucket: string, key: string, expiresInSeconds = 900): Promise<string> {
    return getSignedUrl(
      this.publicSignerClient,
      new GetObjectCommand({ Bucket: bucket, Key: key }),
      { expiresIn: expiresInSeconds },
    );
  }
}

@Global()
@Module({
  providers: [S3Service],
  exports: [S3Service],
})
export class StorageModule {}
