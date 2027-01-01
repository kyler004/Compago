# Compago — Architecture Specification

**Compago** is a self-hosted, offline-first form builder, survey platform, and data synchronization engine designed as a modern alternative to **ODK Collect**, **ODK-X**, and **Enketo**—engineered explicitly for **flaky, high-latency, intermittent 2G/3G mobile networks** (such as rural field deployments in Cameroon).

This document is the shared source of truth across all engineering chats and workspaces in the **Compago** project (**Backend**, **Web Studio/Dashboard**, and **Mobile Field App**). For complete endpoint payloads and error codes, see [`docs/API.md`](./docs/API.md) and [`docs/openapi.json`](./docs/openapi.json).

---

## 1. Core Design Philosophy & Decisions

| Concern | Chosen Approach | Rationale (vs. ODK / Enketo) |
| --- | --- | --- |
| **Field Client** | **React Native (Expo)** with `expo-sqlite` + WorkManager background tasks | Reliable local SQLite queue, native GPS/camera/compression before upload, survives OS kills better than PWA IndexedDB/Service Workers on low-RAM Android devices. |
| **Web Studio & Dashboard** | **React + TypeScript + Vite** (`apps/web`) | Fast SPA form designer, inspection workspace, 3-way conflict resolution, duplicate merging, and export management. |
| **Backend API** | **NestJS (`FastifyAdapter` / TypeScript)** (`apps/api`) | Enterprise DI/RBAC guards + ~2x Fastify HTTP throughput; shares `@compago/schema-engine` AST & validators directly with Web and Mobile. |
| **Async Workers** | **Standalone NestJS Worker + BullMQ (Redis)** (`apps/worker`) | Decouples heavy streaming `.xlsx`/`.zip`+media generation from API HTTP threads with zero OOM risk. |
| **Database & Migrations** | **PostgreSQL 16 + Prisma ORM (SQL migrations)** (`packages/db`) | Relational integrity (`users`, `projects`, `forms`, `revisions`) combined with flexible `JSONB` payloads, monotonic `BIGSERIAL sync_seq` cursors, and GIN/composite keyset indexes. |
| **Resumable Media** | **`tusd` (`tus` v1.0.0)** + S3-compatible object storage (`SeaweedFS` / MinIO-compatible) | Binary photos/audio upload cleanly in small resumable chunks over 2G connections; completely separate from JSON form sync. |
| **Sync Authority** | **Mobile = Write-Only Submission Queue; Web = Review, Edit, Merge & Reconcile** | Eliminates unpredictable multi-device field-vs-field conflicts while enabling audited supervisor editing and duplicate merging on Web. |
| **Localization** | **Bilingual `en` / `fr` at schema level** | Native English + French field labels, hints, and validation messages inside every `FormSchema` AST. |
| **Deployment** | **Self-hosted Docker Compose** (`docker-compose.yml`) | Single-command reproducible stack behind Nginx reverse proxy; works on local VPS or institutional infrastructure without external SaaS dependencies. |

---

## 2. Monorepo Layout (`pnpm` + Turborepo)

```text
Compago/
├── ARCHITECTURE.md                  # Canonical system & cross-chat architecture specification
├── README.md                        # Quick-start, local dev, Docker & verification guide
├── docker-compose.yml               # Full self-hosted stack (postgres, redis, s3, tusd, migrate, api x2, worker x2, web)
├── docs/
│   ├── API.md                       # Complete API contract, RBAC matrix & 2G/3G sync guide
│   └── openapi.json                 # Generated NestJS OpenAPI 3.0 spec
├── infra/
│   ├── docker/                      # Multi-stage non-root Alpine Dockerfiles (api, worker, migrate, web)
│   └── nginx/nginx.conf             # Reverse proxy routing /api/, /health/, /uploads/, blocking internal paths
├── apps/
│   ├── web/                         # React + Vite Admin Dashboard & Form Studio (@compago/web)
│   ├── mobile/                      # React Native Expo offline field collector (@compago/mobile)
│   ├── api/                         # NestJS + Fastify REST API + integration & scale suites (@compago/api)
│   └── worker/                      # Standalone BullMQ export & cleanup worker (@compago/worker)
└── packages/
    ├── schema-engine/               # Pure TS Form AST, SHA-256 hash, iterative safe DSL, export sanitizer (@compago/schema-engine)
    ├── api-contracts/               # Shared REST, sync, merge, reconcile & export DTO types (@compago/api-contracts)
    └── db/                          # Prisma schema, SQL migrations, singleton PrismaClient (@compago/db)
```

---

## 3. System Context & Deployment Architecture

```text
  [ Field Agents: Mobile App (Expo) ]           [ Admins / Designers / Supervisors: Web App ]
     - Offline SQLite queue & form cache           - Drag-and-drop Form Studio & Lookups
     - Auto-saved local drafts                     - Submission review, 3-way conflict UI & merges
     - On-device photo resize/compress             - Schema reconciliation (v1 -> v2) & Async exports
     - Resumable chunked tus uploads
                |                                               |
                +-----------------------+-----------------------+
                                        | HTTPS / TLS
                                        v
                     [ Nginx Reverse Proxy (:8080) ]
                      - Blocks /api/v1/internal/* & /metrics externally (403)
                      - Routes /api/* & /health/* -> api replicas (2m timeout)
                      - Routes /uploads/* -> tusd (30m timeout for flaky 2G chunks)
                      - Serves built React SPA (/)
                                        |
              +-------------------------+-------------------------+
              v                                                   v
   [ NestJS Fastify API x2 (:3000) ]                    [ tusd Server (:1080) ]
    - Zod validation & RBAC guards                       - Resumable tus v1.0.0 chunks
    - Keyset sync_seq manifest & batch                   - Hooks: pre-create & post-finish
    - Optimistic lock (409) & merge                      - Streams objects straight to S3
    - Prometheus /metrics (internal)                              |
              |                                                   |
     +--------+-----------------+--------------------+            |
     v                          v                    |            v
[ PostgreSQL 16 ]         [ Redis 7 ]                |   [ S3 Object Storage ]
 - Schema & Submissions    - BullMQ export queues    |    (SeaweedFS / MinIO S3 API :9000)
 - Audit revisions         - Sliding/fixed rate      |    - compago-media
 - GIN + Keyset indexes      limits                  |    - compago-exports
                                ^                    |            ^
                                |                    +------------+
                                |                                 |
                      [ NestJS Worker x2 ] -----------------------+
                       - Streaming ExcelJS (.xlsx multi-sheet repeat groups)
                       - Streaming ZIP (.zip: data.csv + verified media)
                       - Streaming JSON, GeoJSON & CSV + TTL cleanup
```

> [!NOTE]
> The S3 container uses `chrislusf/seaweedfs:latest` (`mini` mode) listening on port `9000` with Docker network alias `minio` alongside `s3`, providing full AWS S3 SDK compatibility (`forcePathStyle: true`) after MinIO's official Docker Hub community images were discontinued.

---

## 4. Database Architecture (`packages/db`)

Migrations are SQL-first via Prisma (`packages/db/prisma/migrations`), plus custom partial, GIN, and keyset indexes verified against 10,000+ row skewed datasets:

- **`users` & `devices` & `refresh_tokens`**: Argon2id password hashes, per-device `last_sync_seq`, and `refresh_tokens` rotated atomically via `SELECT ... FOR UPDATE` with a 15s concurrency/2G-retry grace window and family revocation on replay.
- **`projects` & `project_memberships`**: Five-role project RBAC (`admin`, `form_designer`, `supervisor`, `analyst`, `field_agent`).
- **`forms` & `form_versions`**: Bilingual titles (`en`/`fr`), cached `submission_count`, mutable `draft`, and strictly immutable `published` `FormVersion` rows with SHA-256 `schema_hash` + `schema_json`.
- **`lookup_tables` & `lookup_rows`**: Dynamic cascading reference tables synced incrementally using `sync_seq` and `deleted_at` tombstones (`@@index([tableId, syncSeq])`).
- **`submissions` & `submission_revisions`**:
  - `id` is generated client-side (UUIDv4) enabling `ON CONFLICT (id) DO NOTHING` 2G retry idempotency.
  - **`raw_payload`** (`JSONB`) preserves original field capture permanently; **`current_payload`** (`JSONB`) holds curator edits/merges.
  - **`revision`** (`INT`) drives optimistic concurrency (`409 REVISION_CONFLICT`).
  - **`sync_seq`** (`BIGSERIAL`) and **`@@index([formId, syncSeq])`** + **`@@index([projectId, status, capturedAt, id])`** eliminate deep `OFFSET` scans.
  - Chronological `submission_revisions` track `initial`, `web_edit`, `conflict_merge`, `duplicate_merge`, and `schema_reconcile`.
- **`attachments`**: Tracks two-stage upload state (`pending` -> `uploading` -> `verified` | `missing`), client `sha256`, `byte_size`, `tus_upload_id`, and `object_key`.
- **`export_jobs`**: Tracks queued/streaming export jobs (`xlsx`, `zip`, `csv`, `json`, `geojson`), query `filters`, `options`, `object_key`, and `expires_at`.

---

## 5. Shared Validation & Safe DSL (`packages/schema-engine`)

`@compago/schema-engine` is pure, zero-side-effect TypeScript running identically in Web, Mobile, API, and Worker:

- **Form AST (`FormSchema`):** Recursive `group` / `repeat_group` containers and 17 scalar field types (`text`, `textarea`, `integer`, `decimal`, `date`, `time`, `datetime`, `select_one`, `select_multiple`, `cascading_select`, `geopoint`, `geotrace`, `image`, `audio`, `signature`, `note`, `calculate`).
- **Safe Iterative DSL:** Skip logic (`relevant`), validation `constraint`, and `calculate` expressions use JSON AST nodes evaluated iteratively without `eval` or `new Function`, avoiding stack overflows and injection risks.
- **Spreadsheet Formula Sanitization:** Exports prefix strings beginning with `=`, `+`, `-`, `@`, `\t`, or `\r` with `'` before writing `.csv` or `.xlsx` cells.
- **Canonical Schema Hash:** `computeSchemaHash()` produces deterministic SHA-256 hashes over stable-sorted JSON keys so mobile clients verify downloaded versions reliably.

---

## 6. Two-Stage 2G/3G Sync & Export Architecture

1. **Delta Manifest Pull (`GET /api/v1/sync/manifest?since_seq=`):** Returns newly published `FormVersion`s, user memberships, and lookup delta cursors.
2. **Batch Metadata Sync (`POST /api/v1/sync/submissions/batch`):** Compact JSON batches (max 50 submissions/request) validate server-side via `@compago/schema-engine`, insert atomically via `ON CONFLICT (id) DO NOTHING`, and create `pending` attachment rows.
3. **Resumable Chunked Media (`tusd`):** Clients upload compressed images/audio in chunks to `/uploads/` with base64 `attachmentId` metadata; `tusd` verifies via internal webhook (`pre-create`, `post-finish`) and updates S3 object keys cleanly.
4. **Web Curation & Reconciliation:** Dashboard users filter (`status`, `formId`, `cursorSeq`), inspect enriched attachments (presigned `downloadUrl`), resolve `409 REVISION_CONFLICT` edits, merge duplicates (`duplicate_merge`), and reconcile older v1 submissions onto v2 schemas (`schema_reconcile`).
5. **BullMQ Streaming Exports (`apps/worker`):** Honors date/status/version filters, computes column unions across multiple form versions, streams multi-sheet ExcelJS workbooks (`repeat_group` child sheets) or `.zip` archives (`data.csv` + verified media + `manifest.json`), and signs short-lived S3 download URLs via `S3_PUBLIC_ENDPOINT`.

---

## 7. Security, Observability & Production Scale Gates

- **Fail-Closed Secrets:** `loadEnv()` rejects default JWT secrets in `NODE_ENV=production`; `tusd` webhooks validate `TUSD_HOOK_SECRET` and Nginx denies external access (`403`) to `/metrics` and `/api/v1/internal/*`.
- **Rate Limiting & Brute-Force Protection:** Redis fixed-window limits on auth routes.
- **Observability:** Structured `pino` JSON logs (`authorization` and `cookie` redacted), `GET /health/live` & `GET /health/ready`, and internal Prometheus `GET /metrics` (`compago_http_requests_total`, `compago_http_request_duration_ms`, `compago_bullmq_exports_*`).
- **Verified Query & Export Performance:** Keyset cursor queries and lookup delta scans verified via `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` on 10,500 skewed submissions + 1,000 lookup rows with zero sequential scans, paired with live 10,000-row streaming CSV export verification.

---

## 8. Milestone Progress & Integration Contract for Web & Mobile Chats

- **Milestone 1 (Complete):** Monorepo setup, `packages/schema-engine`, `packages/db` migrations, NestJS/Fastify API & BullMQ worker scaffolding, initial Web/Mobile shells, Dockerfiles & Compose stack.
- **Milestone 2 (Complete):** Full live-infrastructure integration test suite against PostgreSQL, Redis, SeaweedFS S3, and `tusd` covering token rotation grace windows, RBAC, 2G retries, `tus` chunk resume, 409 conflicts, merges, and all worker export formats.
- **Milestone 3 — Backend Completeness, Scale & Documentation (Complete):**
  - Added `/api/v1/auth/me`, `/api/v1/auth/logout`, form & version inspection routes, `?status=` submission filtering, signed attachment URLs, strict payload validation on `PATCH`/merge, `POST .../reconcile`, and `GET /api/v1/projects/:projectId/exports`.
  - Applied export job filters & multi-version column unions in `apps/worker` and bundled formula-sanitized `data.csv` inside `.zip` archives.
  - Added Prometheus `/metrics`, OpenAPI spec generator (`docs/openapi.json`), API reference (`docs/API.md`), 10,500-row scale/EXPLAIN gate tests, and verified full multi-replica `docker compose up --build` stack (`api` x2, `worker` x2, `web`, `migrate`, `postgres`, `redis`, `s3`, `tusd`).

### Guidance for Next Chats (`apps/web` & `apps/mobile`)

- **Shared Packages:** Always import DTOs from `@compago/api-contracts` and form evaluation/validation helpers from `@compago/schema-engine` — do not duplicate types or validation rules in `apps/web` or `apps/mobile`.
- **Web (`apps/web`):** Consume `docs/openapi.json` and `docs/API.md`. Every project route lives under `/api/v1/projects/:projectId/...`. Implement optimistic conflict resolution handling HTTP `409 REVISION_CONFLICT` (`latestRevision`, `latestPayload`), duplicate merge UI, schema reconciliation (`POST .../reconcile`), and async export polling.
- **Mobile (`apps/mobile`):** Authenticate via `/api/v1/auth/login` with `deviceFingerprint`, persist `sync_seq` watermarks in `expo-sqlite`, pull deltas via `/api/v1/sync/manifest` + `/lookups/:tableName/rows`, push idempotent batches to `/api/v1/sync/submissions/batch`, and stream compressed photos/audio via `tus-js-client` to `/uploads/` with base64 `attachmentId` metadata.
