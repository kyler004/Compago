import 'reflect-metadata';
import { COMPAGO_QUEUE_EXPORTS, COMPAGO_QUEUE_MAINTENANCE } from '@compago/api-contracts';
import { PrismaClient } from '@compago/db';
import { BullModule, InjectQueue } from '@nestjs/bullmq';
import { Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Queue } from 'bullmq';
import { ExportProcessor } from './processors/export.processor';
import { MaintenanceProcessor } from './processors/maintenance.processor';

@Module({
  imports: [
    BullModule.forRoot({
      connection: {
        url: process.env.REDIS_URL ?? 'redis://localhost:6379',
      },
    }),
    BullModule.registerQueue({ name: COMPAGO_QUEUE_EXPORTS }),
    BullModule.registerQueue({ name: COMPAGO_QUEUE_MAINTENANCE }),
  ],
  providers: [
    {
      provide: PrismaClient,
      useFactory: () => new PrismaClient(),
    },
    ExportProcessor,
    MaintenanceProcessor,
  ],
})
class WorkerModule implements OnModuleInit, OnModuleDestroy {
  constructor(
    private readonly prisma: PrismaClient,
    @InjectQueue(COMPAGO_QUEUE_MAINTENANCE) private readonly maintenanceQueue: Queue,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.prisma.$connect();
    await this.maintenanceQueue.upsertJobScheduler(
      'compago-hourly-maintenance',
      { every: 3_600_000 },
      { name: 'sweep', data: {} },
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.prisma.$disconnect();
  }
}

async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  app.enableShutdownHooks();
}

void bootstrap();
