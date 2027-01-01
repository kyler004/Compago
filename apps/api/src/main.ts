import 'reflect-metadata';
import compress from '@fastify/compress';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { ZodExceptionFilter } from './common/zod-exception.filter';
import { loadEnv } from './config/env';
import { MetricsService } from './metrics/metrics.module';

async function bootstrap(): Promise<void> {
  const env = loadEnv();
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({
      bodyLimit: 2 * 1024 * 1024,
      trustProxy: true,
    }),
    { bufferLogs: true },
  );

  app.useLogger(app.get(Logger));
  app.useGlobalFilters(new ZodExceptionFilter());
  app.enableShutdownHooks();

  const metrics = app.get(MetricsService);
  app.getHttpAdapter().getInstance().addHook('onResponse', (req, reply, done) => {
    metrics.recordHttpRequest(req.method, reply.statusCode, reply.elapsedTime);
    done();
  });

  await app.register(helmet);
  await app.register(compress, { global: true, threshold: 512 });
  await app.register(cors, {
    origin: env.CORS_ORIGIN.split(',').map((o) => o.trim()),
    credentials: true,
  });

  if (env.ENABLE_SWAGGER) {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('Compago API')
      .setDescription('Offline-first field survey & synchronization API')
      .setVersion('0.1.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('docs', app, document);
  }

  await app.listen(env.API_PORT, '0.0.0.0');
}

void bootstrap();
