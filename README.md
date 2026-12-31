# Compago

**Compago** is a self-hosted, offline-first field survey and data collection platform designed as a modern alternative to ODK Collect, ODK-X, and Enketo—engineered specifically for **flaky 2G/3G networks** (such as rural Cameroon field deployments).

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the complete system specification, database schema, 2G/3G sync protocol, and security/scalability contract.

## Architecture Highlights

- **Monorepo (`pnpm` + Turborepo):**
  - [`packages/schema-engine`](./packages/schema-engine): Pure TypeScript form AST, SHA-256 version hashing, safe iterative skip-logic/validation DSL, and CSV/Excel formula sanitization—shared identically across Web, Mobile, API, and Workers.
  - [`packages/api-contracts`](./packages/api-contracts): Shared DTOs and sync/merge/export contracts.
  - [`packages/db`](./packages/db): Prisma schema, PostgreSQL SQL migrations (`JSONB` + `BIGSERIAL` sync cursors + GIN/keyset indexes), and connection-pooled client.
  - [`apps/api`](./apps/api): NestJS running on `@nestjs/platform-fastify` (`FastifyAdapter`), Prisma, Redis/BullMQ producers, and `pino` structured logging.
  - [`apps/worker`](./apps/worker): Standalone NestJS + BullMQ async workers for streaming `.xlsx` (multi-sheet repeat groups), `.zip` + media bundles, `.json`/`.geojson` exports, and TTL cleanup.
  - [`apps/web`](./apps/web): React + Vite drag-and-drop Form Studio (`dnd-kit`), bilingual `en`/`fr` authoring, submission inspection, 3-way conflict resolution, and export manager.
  - [`apps/mobile`](./apps/mobile): React Native (Expo) + `expo-sqlite` offline field collector with auto-saved drafts, on-device photo compression, append-only outbox, and resumable chunked `tus` uploads.
- **Self-Hosted Docker Stack:** Nginx reverse proxy, stateless `api` & `worker` containers, `tusd` resumable upload server, PostgreSQL 16, Redis 7, and MinIO S3-compatible object storage.

## Quick Start

### 1. Configure Environment
```bash
cp .env.example .env
```

### 2. Start Infrastructure (PostgreSQL, Redis, MinIO, tusd)
```bash
pnpm infra:up
```

### 3. Install Dependencies, Generate Prisma Client & Build
```bash
pnpm install
pnpm db:generate
pnpm db:migrate:deploy
pnpm build
pnpm test
```

### 4. Run Full Self-Hosted Stack via Docker Compose
```bash
docker compose up --build
```
