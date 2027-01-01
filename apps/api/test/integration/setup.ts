import 'reflect-metadata';
import { createRequire } from 'node:module';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';

const requireFromHere = createRequire(__filename);
const { AppModule } = requireFromHere('../../dist/app.module.js') as typeof import('../../src/app.module');
const { ZodExceptionFilter } = requireFromHere(
  '../../dist/common/zod-exception.filter.js',
) as typeof import('../../src/common/zod-exception.filter');
const { PrismaService } = requireFromHere(
  '../../dist/prisma/prisma.module.js',
) as typeof import('../../src/prisma/prisma.module');
const { MetricsService } = requireFromHere(
  '../../dist/metrics/metrics.module.js',
) as typeof import('../../src/metrics/metrics.module');
const { REDIS_CLIENT } = requireFromHere(
  '../../dist/redis/redis.module.js',
) as typeof import('../../src/redis/redis.module');
const { S3Service } = requireFromHere(
  '../../dist/storage/storage.module.js',
) as typeof import('../../src/storage/storage.module');
import type Redis from 'ioredis';

type PrismaServiceInstance = InstanceType<typeof PrismaService>;
type S3ServiceInstance = InstanceType<typeof S3Service>;

export function applyIntegrationTestEnv(): void {
  process.env.NODE_ENV ??= 'test';
  process.env.LOG_LEVEL ??= 'warn';
  process.env.API_PORT ??= '3099';
  process.env.DATABASE_URL ??=
    'postgresql://compago:compago_dev_change_me@127.0.0.1:5432/compago?schema=public';
  process.env.REDIS_URL ??= 'redis://127.0.0.1:6379';
  process.env.S3_ENDPOINT ??= 'http://127.0.0.1:9000';
  process.env.S3_PUBLIC_ENDPOINT ??= 'http://127.0.0.1:9000';
  process.env.S3_REGION ??= 'us-east-1';
  process.env.S3_ACCESS_KEY ??= 'compago_minio';
  process.env.S3_SECRET_KEY ??= 'compago_minio_secret_change_me';
  process.env.S3_MEDIA_BUCKET ??= 'compago-media';
  process.env.S3_EXPORTS_BUCKET ??= 'compago-exports';
  process.env.TUSD_HOOK_SECRET ??= 'compago_tusd_hook_secret_change_me';
  process.env.JWT_ACCESS_SECRET ??= 'integration_test_access_secret_32_chars_min';
  process.env.JWT_REFRESH_SECRET ??= 'integration_test_refresh_secret_32_chars_min';
}

export interface IntegrationContext {
  app: NestFastifyApplication;
  prisma: PrismaServiceInstance;
  redis: Redis;
  s3: S3ServiceInstance;
  baseUrl: string;
}

export async function bootIntegrationApp(listenPort = 3099): Promise<IntegrationContext> {
  applyIntegrationTestEnv();

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({
      bodyLimit: 2 * 1024 * 1024,
      trustProxy: true,
    }),
    { logger: false },
  );

  app.useGlobalFilters(new ZodExceptionFilter());
  app.enableShutdownHooks();

  const metrics = app.get(MetricsService);
  app.getHttpAdapter().getInstance().addHook('onResponse', (req, reply, done) => {
    metrics.recordHttpRequest(req.method, reply.statusCode, reply.elapsedTime);
    done();
  });

  await app.init();
  await app.listen(listenPort, '0.0.0.0');

  const prisma = app.get(PrismaService);
  const redis = app.get<Redis>(REDIS_CLIENT);
  const s3 = app.get(S3Service);
  await s3.ensureBuckets();

  const address = app.getHttpServer().address();
  const actualPort = typeof address === 'object' && address ? address.port : listenPort;

  return {
    app,
    prisma,
    redis,
    s3,
    baseUrl: `http://127.0.0.1:${actualPort}`,
  };
}

export async function resetTestDatabase(
  prisma: PrismaServiceInstance,
  redis?: Redis,
): Promise<void> {
  if (redis) {
    const keys = await redis.keys('rl:*');
    if (keys.length > 0) {
      await redis.del(...keys);
    }
  }
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      export_jobs,
      attachments,
      submission_revisions,
      submissions,
      lookup_rows,
      lookup_tables,
      form_versions,
      forms,
      project_memberships,
      projects,
      refresh_tokens,
      devices,
      users
    RESTART IDENTITY CASCADE
  `);
}

export async function jsonFetch<T>(
  url: string,
  options: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; data: T }> {
  const res = await fetch(url, {
    method: options.method ?? 'GET',
    headers: {
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const text = await res.text();
  const data = (text ? JSON.parse(text) : null) as T;
  return { status: res.status, data };
}
