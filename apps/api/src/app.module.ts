import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import { AuthModule } from './auth/auth.module';
import { loadEnv } from './config/env';
import { ExportsModule } from './exports/exports.module';
import { FormsModule } from './forms/forms.module';
import { HealthModule } from './health/health.module';
import { LookupTablesModule } from './lookups/lookups.module';
import { MediaModule } from './media/media.module';
import { MetricsModule } from './metrics/metrics.module';
import { PrismaModule } from './prisma/prisma.module';
import { ProjectsModule } from './projects/projects.module';
import { RedisModule } from './redis/redis.module';
import { StorageModule } from './storage/storage.module';
import { SubmissionsModule } from './submissions/submissions.module';
import { SyncModule } from './sync/sync.module';

const env = loadEnv();

@Module({
  imports: [
    LoggerModule.forRoot({
      pinoHttp: {
        level: env.LOG_LEVEL,
        redact: ['req.headers.authorization', 'req.body.password', 'req.body.refreshToken'],
      },
    }),
    BullModule.forRoot({
      connection: {
        url: env.REDIS_URL,
      },
    }),
    PrismaModule,
    RedisModule,
    StorageModule,
    HealthModule,
    MetricsModule,
    AuthModule,
    ProjectsModule,
    LookupTablesModule,
    FormsModule,
    SyncModule,
    SubmissionsModule,
    MediaModule,
    ExportsModule,
  ],
})
export class AppModule {}
