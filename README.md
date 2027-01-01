# Compago

**Compago** is a self-hosted, offline-first field survey and data collection platform designed as a modern alternative to ODK Collect, ODK-X, and Enketo—engineered specifically for **flaky 2G/3G networks** (such as rural Cameroon field deployments).

- Architecture Specification: [`ARCHITECTURE.md`](./ARCHITECTURE.md)
- REST API & Sync Reference: [`docs/API.md`](./docs/API.md)
- OpenAPI 3.0 Spec: [`docs/openapi.json`](./docs/openapi.json)

## Monorepo Packages

- [`packages/schema-engine`](./packages/schema-engine) (`@compago/schema-engine`): Pure TypeScript form AST, SHA-256 version hashing, safe iterative skip-logic/validation DSL, and CSV/Excel formula sanitization—shared identically across Web, Mobile, API, and Workers.
- [`packages/api-contracts`](./packages/api-contracts) (`@compago/api-contracts`): Shared REST, sync, conflict merge, schema reconciliation, and export DTO contracts.
- [`packages/db`](./packages/db) (`@compago/db`): Prisma schema, PostgreSQL SQL migrations (`JSONB` + `BIGSERIAL` sync cursors + GIN/keyset indexes), and connection-pooled client.
- [`apps/api`](./apps/api) (`@compago/api`): NestJS running on `@nestjs/platform-fastify` (`FastifyAdapter`), Prisma, Redis/BullMQ producers, Prometheus `/metrics`, OpenAPI generator, and `pino` structured logging.
- [`apps/worker`](./apps/worker) (`@compago/worker`): Standalone NestJS + BullMQ async workers for streaming `.xlsx` (multi-sheet repeat groups), `.zip` (`data.csv` + verified media), `.csv`, `.json`/`.geojson` exports, and TTL cleanup.
- [`apps/web`](./apps/web) (`@compago/web`): React + Vite drag-and-drop Form Studio, submission curation, 3-way conflict resolution, and export manager.
- [`apps/mobile`](./apps/mobile) (`@compago/mobile`): React Native (Expo) + `expo-sqlite` offline field collector with auto-saved drafts, on-device photo compression, append-only outbox, and resumable chunked `tus` uploads.

**Self-Hosted Docker Stack:** Nginx reverse proxy (`:8080`), stateless `api` (x2) & `worker` (x2) replicas, `tusd` resumable upload server, PostgreSQL 16, Redis 7, and SeaweedFS S3-compatible object storage (`s3` / `minio` alias).

## Quick Start

### 1. Configure Environment
```bash
cp .env.example .env
# In production, set strong 32+ char JWT_ACCESS_SECRET and JWT_REFRESH_SECRET values
```

### 2. Start Backing Infrastructure (PostgreSQL, Redis, S3, tusd)
```bash
pnpm infra:up
```

### 3. Install Dependencies, Generate Prisma Client & Build
```bash
pnpm install
pnpm db:generate
pnpm db:migrate:deploy
pnpm build
pnpm typecheck
pnpm test
```

### 4. Run Backend Integration & Scale Verification Suites (Requires Live Infra)
Ensure `pnpm infra:up` is running (without conflicting Docker `api`/`worker` containers pulling local BullMQ test jobs), and `tusd` points webhooks to the test API port (`TUSD_HOOKS_HTTP=http://host.docker.internal:3099/api/v1/internal/tusd-hook?token=compago_tusd_hook_secret_change_me`):

```bash
pnpm --filter @compago/api test:integration
```

### 5. Regenerate OpenAPI Spec
```bash
pnpm --filter @compago/api openapi:generate
```

### 6. Run Full Self-Hosted Stack via Docker Compose
```bash
JWT_ACCESS_SECRET="change_me_to_32_plus_chars_access_secret" \
JWT_REFRESH_SECRET="change_me_to_32_plus_chars_refresh_secret" \
docker compose up -d --build
```

The reverse proxy exposes the SPA and public API on `http://localhost:8080` while blocking `/metrics` and `/api/v1/internal/*` with `403`.
