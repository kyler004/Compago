import { Controller, Get, HttpStatus, Inject, Module, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import type Redis from 'ioredis';
import { PrismaService } from '../prisma/prisma.module';
import { REDIS_CLIENT } from '../redis/redis.module';
import { S3Service } from '../storage/storage.module';

@Controller('health')
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly s3: S3Service,
  ) {}

  @Get('live')
  live() {
    return { status: 'ok', timestamp: new Date().toISOString() };
  }

  @Get('ready')
  async ready(@Res() reply: FastifyReply) {
    const checks: Record<string, 'up' | 'down'> = {
      postgres: 'down',
      redis: 'down',
      storage: 'down',
    };

    try {
      await this.prisma.$queryRaw`SELECT 1`;
      checks.postgres = 'up';
    } catch {
      checks.postgres = 'down';
    }

    try {
      const pong = await this.redis.ping();
      checks.redis = pong === 'PONG' ? 'up' : 'down';
    } catch {
      checks.redis = 'down';
    }

    try {
      await this.s3.checkReady();
      checks.storage = 'up';
    } catch {
      checks.storage = 'down';
    }

    const healthy = Object.values(checks).every((state) => state === 'up');
    return reply
      .status(healthy ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE)
      .send({ status: healthy ? 'ready' : 'degraded', checks });
  }
}

@Module({
  controllers: [HealthController],
})
export class HealthModule {}
