import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  API_PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1).default('postgresql://compago:compago_dev_change_me@localhost:5432/compago?schema=public'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  S3_ENDPOINT: z.string().min(1).default('http://localhost:9000'),
  S3_PUBLIC_ENDPOINT: z.string().min(1).default('http://localhost:9000'),
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_ACCESS_KEY: z.string().min(1).default('compago_minio'),
  S3_SECRET_KEY: z.string().min(1).default('compago_minio_secret_change_me'),
  S3_MEDIA_BUCKET: z.string().min(1).default('compago-media'),
  S3_EXPORTS_BUCKET: z.string().min(1).default('compago-exports'),
  TUSD_HOOK_SECRET: z.string().min(8).default('compago_tusd_hook_secret_change_me'),
  JWT_ACCESS_SECRET: z.string().min(16).default('dev_only_access_secret_change_in_prod'),
  JWT_REFRESH_SECRET: z.string().min(16).default('dev_only_refresh_secret_change_in_prod'),
  JWT_ACCESS_TTL: z.string().default('15m'),
  JWT_REFRESH_TTL_DAYS: z.coerce.number().int().positive().default(30),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  ENABLE_SWAGGER: z
    .string()
    .transform((v) => v === 'true')
    .default('true'),
});

export type AppEnv = z.infer<typeof envSchema>;

export function loadEnv(): AppEnv {
  const parsed = envSchema.parse(process.env);
  if (parsed.NODE_ENV === 'production') {
    if (
      parsed.JWT_ACCESS_SECRET.includes('dev_only') ||
      parsed.JWT_ACCESS_SECRET.includes('replace_with') ||
      parsed.JWT_REFRESH_SECRET.includes('dev_only') ||
      parsed.JWT_REFRESH_SECRET.includes('replace_with')
    ) {
      throw new Error('Production environment requires non-default JWT secrets.');
    }
  }
  return parsed;
}
