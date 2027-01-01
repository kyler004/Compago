import { COMPAGO_QUEUE_EXPORTS } from '@compago/api-contracts';
import { BullModule, InjectQueue } from '@nestjs/bullmq';
import { Controller, Get, Header, Injectable, Module } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Queue } from 'bullmq';

@Injectable()
export class MetricsService {
  private readonly httpCounters = new Map<string, number>();
  private durationSumMs = 0;
  private durationCount = 0;

  recordHttpRequest(method: string, statusCode: number, durationMs: number): void {
    const statusClass = `${Math.floor(statusCode / 100)}xx`;
    const key = `${method.toUpperCase()}:${statusClass}`;
    this.httpCounters.set(key, (this.httpCounters.get(key) ?? 0) + 1);
    this.durationSumMs += Number.isFinite(durationMs) ? durationMs : 0;
    this.durationCount += 1;
  }

  getSnapshot() {
    return {
      httpCounters: [...this.httpCounters.entries()],
      durationSumMs: this.durationSumMs,
      durationCount: this.durationCount,
    };
  }
}

@ApiExcludeController()
@Controller('metrics')
export class MetricsController {
  constructor(
    private readonly metrics: MetricsService,
    @InjectQueue(COMPAGO_QUEUE_EXPORTS) private readonly exportQueue: Queue,
  ) {}

  @Get()
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  async getMetrics(): Promise<string> {
    const snap = this.metrics.getSnapshot();
    const mem = process.memoryUsage();
    let counts = { waiting: 0, active: 0, failed: 0, delayed: 0 };
    try {
      const qCounts = await this.exportQueue.getJobCounts('waiting', 'active', 'failed', 'delayed');
      counts = {
        waiting: qCounts.waiting ?? 0,
        active: qCounts.active ?? 0,
        failed: qCounts.failed ?? 0,
        delayed: qCounts.delayed ?? 0,
      };
    } catch {
      // Keep metrics endpoint responsive even if Redis queue stats fail transiently
    }

    const lines: string[] = [
      '# HELP compago_http_requests_total Total HTTP requests handled by the API',
      '# TYPE compago_http_requests_total counter',
    ];
    for (const [key, val] of snap.httpCounters) {
      const [method, statusClass] = key.split(':');
      lines.push(`compago_http_requests_total{method="${method}",status_class="${statusClass}"} ${val}`);
    }

    lines.push(
      '# HELP compago_http_request_duration_ms_sum Sum of HTTP request durations in milliseconds',
      '# TYPE compago_http_request_duration_ms_sum counter',
      `compago_http_request_duration_ms_sum ${snap.durationSumMs.toFixed(2)}`,
      '# HELP compago_http_request_duration_ms_count Count of observed HTTP requests',
      '# TYPE compago_http_request_duration_ms_count counter',
      `compago_http_request_duration_ms_count ${snap.durationCount}`,
      '# HELP compago_bullmq_exports_waiting Number of waiting export jobs in BullMQ',
      '# TYPE compago_bullmq_exports_waiting gauge',
      `compago_bullmq_exports_waiting ${counts.waiting}`,
      '# HELP compago_bullmq_exports_active Number of active export jobs in BullMQ',
      '# TYPE compago_bullmq_exports_active gauge',
      `compago_bullmq_exports_active ${counts.active}`,
      '# HELP compago_bullmq_exports_failed Number of failed export jobs in BullMQ',
      '# TYPE compago_bullmq_exports_failed gauge',
      `compago_bullmq_exports_failed ${counts.failed}`,
      '# HELP process_resident_memory_bytes Resident memory size in bytes',
      '# TYPE process_resident_memory_bytes gauge',
      `process_resident_memory_bytes ${mem.rss}`,
      '# HELP process_uptime_seconds Process uptime in seconds',
      '# TYPE process_uptime_seconds gauge',
      `process_uptime_seconds ${process.uptime().toFixed(2)}`,
    );

    return `${lines.join('\n')}\n`;
  }
}

@Module({
  imports: [BullModule.registerQueue({ name: COMPAGO_QUEUE_EXPORTS })],
  controllers: [MetricsController],
  providers: [MetricsService],
  exports: [MetricsService],
})
export class MetricsModule {}
