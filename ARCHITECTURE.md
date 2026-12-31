# Architecture Specification — Offline-First Field Survey & Form Platform

> **Purpose:** Self-hosted, ODK/ODK-X/Enketo-alternative platform engineered for drag-and-drop survey authoring, reliable offline data collection on budget mobile devices, resilient synchronization over flaky 2G/3G networks (e.g., Cameroon field conditions), web-based supervisor editing & conflict resolution, and multi-format data exports (`Excel`, `ZIP + Media`, `JSON`/`GeoJSON`).

---

## 1. Product & Engineering Goals

### Problems Solved (vs. ODK Collect, ODK-X & Enketo)
1. **No XLSForm Spreadsheet Friction:** Non-technical coordinators build complex forms (skip logic, validations, calculations, cascading selects, repeat groups) in a visual drag-and-drop Web Studio with live preview.
2. **No Enketo Browser Fragility:** Field agents use a native **React Native (Expo)** app backed by **SQLite**, eliminating mobile browser storage eviction, background sync suspension, and low-RAM Android camera tab-kills.
3. **Resilient on Flaky 2G/3G Connections:** Decouples tiny JSON submission syncs from resumable chunked (`tus`) media uploads, compresses photos on-device, uses monotonic server sequence cursors instead of device clocks, and exposes transparent per-record sync states.
4. **Simple Field Model + Rich Web Governance:** Mobile collection is strictly **append-only** (plus read-only lookup datasets), eliminating multi-device field merge corruption. Supervisors pull, edit, deduplicate, reconcile schema versions, and resolve merge conflicts exclusively in the **Web Dashboard** while keeping every raw field capture immutable.
5. **Analysis-Ready Exports:** Asynchronous worker-driven exports produce clean multi-sheet Excel workbooks (with separate linked sheets for repeat groups), media-bundled ZIP archives, and structured JSON/GeoJSON.
6. **Bilingual Field Readiness:** First-class `en` / `fr` localization across form schemas, validation messages, and client UI.

---

## 2. Scale Contract & Operational Guardrails

Design targets from day one: **1,000+ active users**, **100x MVP data volume** (500k–1M+ submissions, multi-million repeat/attachment items), and **>= 2 stateless API + worker replicas** with zero shared local disk.

| Parameter | Baseline Limit / Target |
| :--- | :--- |
| **API Replicas / Workers** | `>= 2` stateless `api` containers + `>= 2` `worker` containers |
| **Sync Push Batch Size** | Max `50` submissions or `1 MB` compressed JSON per HTTP request |
| **Single Media Attachment** | Target `< 250 KB` compressed image (`1280px` max edge); hard upload cap `25 MB` (audio/photo) via chunked `tus` |
| **API Collection Pagination** | Cursor/keyset pagination mandatory; default `50`, hard max `200` rows per page |
| **Bulk DB Write Chunking** | `500–1,000` rows per batch (`= ANY($1)` instead of oversized `IN (...)` lists) |
| **Export Job Limits** | Async only; streaming chunks (`1,000` rows/page); export artifact TTL `72 hours` |
| **Idempotency / Sync Window** | Client UUID primary key (`ON CONFLICT DO NOTHING`), safe unlimited 2G retries |
| **Auth Token Grace Window** | `15s` concurrent refresh-token grace window (`SELECT ... FOR UPDATE`) |

---

## 3. Monorepo & Technology Stack

Managed with **`pnpm` workspaces** and **Turborepo**.

```text
.
├── apps/
│   ├── api/                 # NestJS + FastifyAdapter + Prisma + BullMQ producers
│   ├── worker/              # NestJS Standalone + BullMQ export/media/cleanup consumers
│   ├── web/                 # React + Vite + TypeScript (Form Builder, Review & Merge UI, Exports)
│   └── mobile/              # React Native (Expo) + expo-sqlite (Offline Field Collector)
├── packages/
│   ├── schema-engine/       # Pure TS: Form AST, hashing, validation, safe expression DSL, CSV sanitizer
│   ├── api-contracts/       # Shared DTO interfaces, sync payloads, error codes
│   └── eslint-config/       # Shared lint & tsconfig presets
├── prisma/
│   ├── schema.prisma        # Declarative PostgreSQL schema
│   └── migrations/          # Versioned SQL migrations + custom GIN/sequence indexes
├── infra/
│   ├── docker-compose.yml   # Self-hosted stack definition
│   ├── caddy/ or nginx/     # Reverse proxy config (TLS, gzip/brotli, timeouts, security headers)
│   └── tusd/                # Resumable upload server hooks config
└── ARCHITECTURE.md
```

### Key Technology Choices
* **Backend (`apps/api`):** **NestJS** running on **`@nestjs/platform-fastify`** (`FastifyAdapter`) for modular DI/RBAC/OpenAPI combined with Fastify's low-overhead async event loop and built-in `pino` structured logging.
* **ORM & Migrations:** **Prisma** (`prisma migrate deploy` in a dedicated pre-deploy init container). Standard CRUD/relations use Prisma Client; PostgreSQL-specific hot paths (`BIGSERIAL` cursor queries, bulk `ON CONFLICT DO NOTHING`, keyset export streaming, `SELECT ... FOR UPDATE` refresh locking, and GIN/partial indexes) use typed `$queryRaw` / `$executeRaw` and custom SQL inside Prisma migrations.
* **Database:** **PostgreSQL 16+** (`JSONB` payloads + relational metadata + monotonic `sync_seq`).
* **Queue & Coordination:** **Redis 7+** (BullMQ job queues, distributed rate limiting, export concurrency caps, lock coordination).
* **Object Storage:** **S3-compatible (`MinIO` or `Garage`)** for field media blobs and generated export files.
* **Resumable Uploads:** **`tusd`** fronting object storage, handling byte-offset resume for slow 2G/3G media uploads without occupying NestJS worker threads.
* **Web Dashboard (`apps/web`):** React + TypeScript + Vite + Tailwind CSS + `dnd-kit` (drag-and-drop builder) + `@tanstack/react-table` / `@tanstack/react-virtual` (virtualized large datasets) + `i18next`.
* **Mobile App (`apps/mobile`):** React Native (Expo) + `expo-sqlite` + `expo-secure-store` + `expo-image-manipulator` + `expo-location` + `tus-js-client` (or chunked `tus` uploader).

---

## 4. Self-Hosted Docker Topology

All services run inside Docker Compose with **no shared local disk** across `api`, `worker`, and `tusd`.

```text
                    [Internet / 2G-3G Mobile / Web Browser]
                                      │
                                      ▼ (HTTPS, Gzip/Brotli, Rate-Limited)
                       ┌──────────────────────────────┐
                       │   Reverse Proxy (Nginx/Caddy)│
                       └───────┬──────────────┬───────┘
                 /api/*        │              │ /uploads/*
                               ▼              ▼
                  ┌──────────────────┐   ┌──────────┐
                  │  API (NestJS x2) │   │   tusd   │
                  └────┬────────┬────┘   └────┬─────┘
                       │        │             │ (post-finish webhook -> api)
            ┌──────────┘        └──────┐      │
            ▼                          ▼      ▼
     ┌─────────────┐           ┌──────────────────────┐
     │ PostgreSQL  │           │ MinIO / Garage (S3)  │
     └─────────────┘           └──────────────────────┘
            ▲                          ▲
            │     ┌─────────────┐      │
            ├─────┤ Worker (x2) ├──────┘
            │     └──────▲──────┘
            │            │
            └───────► [Redis]
```

### Container Hardening & Startup Rules
* **Migrations:** Dedicated `migrate` one-shot container runs `prisma migrate deploy` before `api` and `worker` start—never race migrations across booting API replicas.
* **Non-root Execution:** All application Dockerfiles run under an unprivileged `USER`, built with `pnpm install --frozen-lockfile`.
* **Health Probes:**
  * `GET /health/live`: lightweight process liveness (`200 OK`).
  * `GET /health/ready`: verifies pooled Postgres, Redis, and S3 connectivity; returns `503` if any critical dependency is degraded.
* **Network Isolation:** `postgres`, `redis`, and `minio` (internal S3 API) are bound only to the private Docker network; downloads use short-lived presigned URLs proxied safely through the reverse proxy.
* **Proxy Alignment:** Reverse proxy `client_max_body_size` and read/send timeouts are explicitly aligned with sync batch limits (`2 MB` on `/api/v1/sync/*`) and `tus` chunk sizes (`512 KB–2 MB` chunks).

---

## 5. Shared Dynamic Schema Engine (`packages/schema-engine`)

One pure TypeScript package runs identically in:
- `apps/web` (builder validation & live form preview)
- `apps/mobile` (offline rendering, skip logic, calculated values, constraint checks)
- `apps/api` (submission validation on sync & web edits)
- `apps/worker` (export flattening, header mapping, formula sanitization)

### Form AST Structure
* **Immutable Version Snapshots:** Editing a form modifies a mutable `draft`. Publishing compiles and freezes an immutable `form_versions` row (`version_number`, `schema_hash` SHA-256, `schema_json`).
* **Stable Question IDs:** Every field has an immutable UUID/key (`field_id`, e.g., `q_household_size`) decoupled from localized display labels (`label: { en: "...", fr: "..." }`). Renaming labels never breaks historical submissions or exports.
* **Supported Field Types (v1 -> v2):**
  * Core: `text`, `textarea`, `integer`, `decimal`, `date`, `time`, `datetime`, `note`, `calculate`
  * Choice: `select_one`, `select_multiple`, `cascading_select` (backed by synced `lookup_tables`)
  * Spatial & Media: `geopoint` (lat, lon, alt, accuracy), `geotrace`, `image`, `audio`, `signature`
  * Structural: `group` (logical section), `repeat_group` (repeatable sub-form array)

### Safe Declarative Expression DSL (Skip Logic, Constraints & Calculations)
* **No `eval()` or `new Function()`:** Rules (`relevant`, `constraint`, `calculate`, `choice_filter`) use a bounded **JSON AST / JSONLogic-compatible expression tree** evaluated iteratively (no unbounded recursion) with a strict max node/depth cap.
* **Deterministic Parity:** Shared unit test vectors guarantee identical evaluation across Expo mobile and NestJS server.

---

## 6. PostgreSQL & Prisma Data Model

### Core Entities

#### Identity, Devices & RBAC
* **`users`**: `id` (UUID), `email`, `password_hash` (Argon2id), `full_name`, `preferred_locale` (`en` | `fr`), `is_active`, `created_at`
* **`refresh_tokens`**: `id`, `user_id`, `device_id`, `token_hash`, `family_id`, `rotated_at`, `replaced_by_id`, `expires_at`, `revoked_at` *(indexed on `expires_at` for automated TTL cleanup)*
* **`devices`**: `id` (UUID), `user_id`, `device_fingerprint`, `platform` (`android` | `ios`), `app_version`, `last_sync_seq`, `last_seen_at`
* **`projects`** & **`project_memberships`**: roles = `admin`, `form_designer`, `supervisor`, `field_agent`, `analyst`

#### Forms & Offline Lookup Tables
* **`forms`**: `id` (UUID), `project_id`, `slug`, `title` (`JSONB` i18n), `submission_count` (denormalized counter updated transactionally on accepted inserts), `created_at`, `archived_at`
* **`form_versions`**:
  * `id` (UUID), `form_id`, `version_number` (`INT`), `status` (`draft` | `published` | `archived`), `schema_hash` (`TEXT`), `schema_json` (`JSONB`), `published_at`
  * Unique constraint: `(form_id, version_number)`
* **`lookup_tables`**: `id`, `project_id`, `name`, `columns_json` (`JSONB`), `version`, `updated_at`
* **`lookup_rows`**: `id`, `table_id`, `row_key` (`TEXT`), `data` (`JSONB`), `sync_seq` (`BIGSERIAL`), `deleted_at`
  * Index: `(table_id, sync_seq)` for incremental delta pulls by mobile agents.

#### Submissions, Audit Revisions & Web Conflict Resolution
* **`submissions`**:
  * `id` (`UUID` — **client-generated offline**, serves as idempotency key)
  * `project_id`, `form_id`, `form_version_id`
  * `submitted_by` (`user_id`), `device_id`
  * `status` (`submitted` | `needs_review` | `approved` | `merged` | `rejected`)
  * `raw_payload` (`JSONB` — **immutable** original capture from field agent)
  * `current_payload` (`JSONB` — latest supervisor-edited/merged values)
  * `revision` (`INT`, default `1` — incremented on every web edit for **optimistic locking**)
  * `sync_seq` (`BIGSERIAL` — monotonic server ingestion cursor for web polling/exports)
  * `duplicate_of_id` (`UUID`, nullable — set if merged into another canonical submission)
  * `captured_at` (device timestamp), `synced_at` (server timestamp)
* **`submission_revisions`** (Immutable edit & merge ledger):
  * `id` (UUID), `submission_id`, `revision` (`INT`), `parent_revision` (`INT`)
  * `change_type` (`initial` | `web_edit` | `conflict_merge` | `duplicate_merge` | `schema_reconcile`)
  * `payload_snapshot` (`JSONB`), `changed_fields` (`JSONB`), `source_submission_ids` (`UUID[]`)
  * `actor_id`, `reason` (`TEXT`), `created_at`
* **`attachments`**:
  * `id` (`UUID` — client-generated offline), `submission_id`, `field_id`, `repeat_path` (`TEXT`, nullable, e.g., `"household[2]"`)
  * `tus_upload_id`, `object_key`, `mime_type`, `byte_size`, `sha256`
  * `status` (`pending` | `uploading` | `verified` | `missing`), `created_at`, `verified_at`

#### Exports & Operational Pruning
* **`export_jobs`**:
  * `id` (UUID), `project_id`, `form_id`, `requested_by`
  * `format` (`xlsx` | `zip` | `json` | `geojson` | `csv`)
  * `filters` (`JSONB` — date range, status, version), `options` (`JSONB` — label mode, repeat strategy)
  * `status` (`queued` | `processing` | `ready` | `failed` | `expired`)
  * `row_count`, `object_key`, `byte_size`, `error_message`
  * `created_at`, `completed_at`, `expires_at` *(indexed for TTL cleanup)*

### Critical Indexing & Query Rules
* Keyset cursor indexes: `(form_id, sync_seq)`, `(project_id, status, captured_at, id)`.
* Attachment lookup index: `(submission_id, status)` and unique `(tus_upload_id)`.
* Targeted GIN index on `submissions.current_payload` (`jsonb_path_ops`) only if ad-hoc JSON field filtering is enabled; prefer extracted metadata columns for frequent filters.
* **No unbounded `SELECT`**, **no live `COUNT(*)` polling**, **no `IN (...)` with large ID lists** (use `= ANY($1)`).
* Connection pools sized explicitly across `api` + `worker` replicas (`(N_api * pool_api) + (N_worker * pool_worker) < postgres_max_connections`).

---

## 7. Offline Mobile Client (`apps/mobile`) & 2G/3G Sync Protocol

### Local SQLite Storage (`expo-sqlite`)
1. `local_form_versions` — downloaded published schemas (`form_id`, `version_number`, `schema_json`, `schema_hash`).
2. `local_lookup_rows` — indexed key/value + parent filter keys for offline cascading selects (e.g., Region -> Division -> Subdivision -> Health Area).
3. `draft_submissions` — autosaved on every field change/blur (prevents data loss if OS restarts app during camera capture).
4. `sync_outbox_submissions` — finalized records waiting for sync (`id`, `form_version_id`, `payload_json`, `status`, `retry_count`, `next_retry_at`, `last_error`).
5. `sync_outbox_attachments` — queued media files (`id`, `submission_id`, `local_uri`, `sha256`, `byte_size`, `tus_upload_url`, `bytes_uploaded`, `status`).
6. `sync_state` — `last_manifest_seq`, `low_bandwidth_mode` flag, device ID.

### 2-Stage Sync Protocol (Optimized for Flaky 2G/3G)

#### Step 1 — Delta Manifest Pull (`GET /api/v1/sync/manifest?since_seq=N`)
* Returns compressed JSON containing only:
  * Newly published `form_versions` assigned to the user's projects (skipped if `schema_hash` matches local cache).
  * Incremental `lookup_rows` changes (`sync_seq > N`, paginated in chunks of 500 rows).

#### Step 2 — Stage A: Idempotent JSON Submission Push (`POST /api/v1/sync/submissions/batch`)
* Client sends batches of up to 20–50 tiny JSON payloads (`2–10 KB` each) without media binaries.
* Server validates each payload against its bound `form_version_id` using `@repo/schema-engine` and inserts inside short DB transactions with `ON CONFLICT (id) DO NOTHING`.
* Response returns per-item receipts:
  * `accepted` / `duplicate` -> mobile marks submission text as `text_synced` (safe from retry duplication!).
  * `validation_error` -> mobile surfaces specific field diagnostics to the agent/supervisor without blocking valid records in the same batch.
  * Server creates `pending` rows in `attachments` for every referenced media ID.

#### Step 3 — Stage B: Resumable Chunked Media Upload (`tus`)
* Media files (`image` pre-compressed locally via `expo-image-manipulator` to `<= 1280px`, ~75% quality) upload independently via `tus` in `64 KB–128 KB` chunks (`PATCH /uploads/:id` with `Upload-Offset`).
* If 2G drops mid-upload, `tus-js-client` queries `HEAD /uploads/:id` on reconnect and resumes from the exact acknowledged byte offset.
* On upload completion, `tusd` fires an internal authenticated webhook to `apps/api`, which verifies `sha256`, links `object_key`, and flips `attachments.status` to `verified` (and stores a thumbnail key if needed).
* **Low-Bandwidth Toggle:** Agents can configure *"Sync text immediately on 2G; defer media uploads to 3G/Wi-Fi"*.

### Offline Authentication Invariant
* Access tokens (`15 min`) + long-lived device-bound refresh tokens (`30–90 days`) stored in `expo-secure-store`.
* If a refresh token expires or is revoked after weeks offline, the app prompts re-login **without touching or clearing local SQLite drafts/outbox**. Once re-authenticated, queued submissions resume syncing immediately.

---

## 8. Web Dashboard (`apps/web`): Authoring, Editing & Conflict Resolution

### 1. Drag-and-Drop Form Builder
* Built with `dnd-kit`: component palette, canvas supporting nested `group` and `repeat_group`, right-side property inspector, visual skip-logic (`relevant`) & constraint builder, cascading lookup mapper, and bilingual (`en`/`fr`) text editor.
* Live interactive test-runner panel rendered with the exact `@repo/schema-engine` used by Expo.

### 2. Submission Review & Conflict Resolution Workflows
All mutations happen **exclusively on the Web Dashboard**, leaving `submissions.raw_payload` permanently intact:

1. **Concurrent Web Edit Conflict (`409 Conflict`):**
   * Supervisor opens submission at `revision = 3` and submits `PATCH /api/v1/submissions/:id` with `expected_revision: 3`.
   * If another supervisor already saved `revision = 4`, the server rejects with `409 Conflict` and returns `{ base_payload (rev 3), latest_payload (rev 4), latest_revision: 4 }`.
   * The Web UI launches a **3-Way Field Merge Resolver** highlighting conflicting field keys (`Base` vs. `Yours` vs. `Saved`) so the reviewer explicitly picks field values and commits `revision = 5` (`change_type = 'conflict_merge'`).
2. **Duplicate Field Submission Merge:**
   * When two agents accidentally submit duplicate entries for the same entity, a supervisor selects both records in the review UI, resolves any differing fields side-by-side, and executes `POST /api/v1/submissions/merge`.
   * Creates a new revision on the canonical submission (`change_type = 'duplicate_merge'`, `source_submission_ids = [idA, idB]`) and marks the secondary record `status = 'merged'`, `duplicate_of_id = idA`.
3. **Cross-Version Schema Reconciliation:**
   * Allows mapping legacy `v2` answers into `v3` structure inside `current_payload` (`change_type = 'schema_reconcile'`) while keeping `raw_payload` tied to `v2`.

---

## 9. Asynchronous Export Engine (`apps/worker`)

Exports never execute inside HTTP request handlers.

1. **Enqueue:** `POST /api/v1/forms/:id/exports` inserts an `export_jobs` row (`queued`) and enqueues a BullMQ job inside a transactional outbox/rollback-safe pattern.
2. **Stream & Generate:** Worker claims job, streams `submissions` via keyset pagination (`sync_seq > cursor ORDER BY sync_seq ASC LIMIT 1000`), applies version-reconciliation options, and streams output straight to MinIO multipart upload:
   * **Excel (`.xlsx`):**
     * Sheet 1: `submissions` (main flat questions + metadata + GPS lat/lon/accuracy).
     * Sheets 2..N: one normalized sheet per `repeat_group` (`repeat_household_members`, etc.) containing `_submission_id`, `_parent_index`, `_repeat_index`, and repeat fields.
     * Header toggle: machine `field_id` keys vs. localized `en`/`fr` labels.
   * **ZIP Archive (`.zip`):**
     * Contains `data.xlsx` (or `data.csv`) + `manifest.json` + `/media/<submission_id>/<field_id>_<idx>.<ext>` streamed directly from MinIO blobs without buffering the full archive in memory.
   * **JSON / GeoJSON:**
     * Clean nested JSON preserving repeat arrays and attachment download metadata, or RFC 7946 `FeatureCollection` for GIS tools (QGIS).
3. **Security & Lifecycle:**
   * **CSV/Excel Formula Injection Protection:** Any string cell beginning with `=`, `+`, `-`, `@`, `\t`, or `\r` is neutralized (prefixed with `'`) in CSV/Excel outputs.
   * **Crash Recovery & TTL:** BullMQ stalled-job recovery + periodic stale-job reaper (`processing` > 30 min marked `failed`) + scheduled cleanup removing expired MinIO export artifacts after 72h.

---

## 10. Security, Observability & Phased Roadmap

### Security & Observability
* **RBAC Guards:** NestJS Guards enforce project-scoped permissions (`field_agent` can only `sync:manifest` and `sync:push`; `supervisor`/`analyst` can review, merge, and export; `form_designer`/`admin` manage schemas and users).
* **Rate Limiting:** Redis-backed Fastify/NestJS rate limits on `/auth/*`, `/sync/*`, `/uploads/*`, and `/exports/*`.
* **Logs & Metrics:** Structured JSON logs (`pino`) carrying `request_id`, `user_id`, `device_id`, and `job_id`; `/metrics` endpoint exposing HTTP p95 latency, DB pool saturation, BullMQ queue depth, sync failure counts, and export durations.

### Implementation Roadmap
* **Milestone 1 — Foundation & Infra:** `pnpm` + Turborepo setup, `docker-compose.yml` (Postgres, Redis, MinIO, `tusd`, Caddy/Nginx), Prisma schema + initial migrations, `@repo/schema-engine` core AST & expression DSL.
* **Milestone 2 — NestJS API & Auth:** `FastifyAdapter`, RBAC, device-safe JWT/refresh rotation, Form CRUD + immutable publishing, `sync/manifest`, idempotent `sync/submissions/batch`, `tusd` webhook integration.
* **Milestone 3 — Web Studio & Governance:** React + `dnd-kit` drag-and-drop builder, live preview, virtualized submission grid, optimistic-lock edit flow + 3-way conflict merge & duplicate merge UI.
* **Milestone 4 — Expo Offline Mobile Collector:** `expo-sqlite` local DB, offline form renderer powered by `@repo/schema-engine`, image compression, 2-stage outbox + resumable `tus` uploader, EN/FR switcher, sync diagnostics screen.
* **Milestone 5 — Async Worker Exports & Scale Verification:** BullMQ streaming `.xlsx` (multi-sheet repeat groups), `.zip` + media, `.json`/`.geojson`, plus mandatory verification gates (`EXPLAIN ANALYZE` at 10x scale, 10,000-row bulk export test, 2x API + 2x Worker failover check, 2G network throttling test).
