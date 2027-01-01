# Compago Backend API Reference

Complete API contract for the **Web Studio/Admin Dashboard** (`apps/web`) and **Mobile Offline Field Collector** (`apps/mobile`).
Machine-readable OpenAPI 3.0 specification: [`docs/openapi.json`](./openapi.json) (generated via `pnpm --filter @compago/api openapi:generate`).

> [!IMPORTANT]
> When running behind the Nginx reverse proxy (`docker compose up`), all public endpoints sit under `http://<host>:8080/api/v1/...`, health checks under `/health/*`, and resumable uploads under `/uploads/`. Internal endpoints (`/metrics`, `/api/v1/internal/tusd-hook`) return `403` externally and are reachable only on the Docker private network.

---

## 1. Authentication, Device Sessions & Error Envelope

### 1.1 Standard Error Format

- **Zod Request/Schema Validation (`400 Bad Request`):**
  ```json
  {
    "statusCode": 400,
    "error": "Bad Request",
    "issues": {
      "formErrors": [],
      "fieldErrors": { "email": ["Invalid email"] }
    }
  }
  ```
- **Schema Validation Failures (`400` on sync/edit/merge/reconcile):** returns `ValidationIssue[]` from `@compago/schema-engine` with bilingual `{ en, fr }` messages.
- **Optimistic Concurrency Conflict (`409 Conflict`):** see [Section 6](#6-web-curation-optimistic-locking--conflict-resolution).
- **Rate Limits (`429 Too Many Requests`):** enforced via Redis fixed-window counters on `/auth/register`, `/auth/login`, `/auth/refresh`.

### 1.2 Endpoints (`/api/v1/auth`)

| Method | Path | Auth | Request Body | Response (`2xx`) |
| --- | --- | --- | --- | --- |
| `POST` | `/api/v1/auth/register` | Public | `{ email, password (8..128), fullName (2..120), preferredLocale?: 'en' \| 'fr' }` | `201` `AuthSessionDto` (`409` if email exists) |
| `POST` | `/api/v1/auth/login` | Public | `{ email, password, deviceFingerprint?, platform?: 'android' \| 'ios', appVersion? }` | `201` `AuthSessionDto` (registers/updates `Device` record when `deviceFingerprint` supplied) |
| `POST` | `/api/v1/auth/refresh` | Public | `{ refreshToken }` | `201` `AuthSessionDto` (rotates token atomically) |
| `GET` | `/api/v1/auth/me` | Bearer | — | `200` `{ user, memberships }` |
| `POST` | `/api/v1/auth/logout` | Bearer | `{ refreshToken? }` | `200` `{ ok: true }` (revokes refresh token family) |

### 1.3 Refresh Token Rotation & 15-Second Grace Window

Refresh tokens are stored hashed in `refresh_tokens` with a `family_id`. On `POST /api/v1/auth/refresh`:
1. The row is locked using PostgreSQL `SELECT ... FOR UPDATE` to prevent race conditions.
2. If the token has already been rotated **within the last 15 seconds** (`rotated_at` grace window), concurrent browser tabs or flaky 2G retries succeed cleanly without revoking the session.
3. Any replay **outside** the 15-second grace window immediately revokes the entire `family_id` and returns `401 Unauthorized` (compromised token protection).

---

## 2. Project-Scoped RBAC Matrix

All `/api/v1/projects/:projectId/*` routes enforce both `JwtAuthGuard` and `ProjectRoleGuard` using `ProjectMembership` roles:

| Endpoint Group | `admin` | `form_designer` | `supervisor` | `analyst` | `field_agent` |
| --- | :---: | :---: | :---: | :---: | :---: |
| `GET/POST /api/v1/projects` | Own | Own | Own | Own | Own |
| `GET /projects/:projectId/members` | Yes | Yes | Yes | — | — |
| `POST /projects/:projectId/members` | Yes | — | — | — | — |
| `GET /projects/:projectId/forms` (+ detail / version) | Yes | Yes | Yes | Yes | Yes |
| `POST/PUT/POST .../forms`, `/draft`, `/publish` | Yes | Yes | — | — | — |
| `GET /projects/:projectId/lookups/:tableName/rows` | Yes | Yes | Yes | Yes | Yes |
| `PUT /projects/:projectId/lookups/:tableName/rows` | Yes | Yes | — | — | — |
| `GET /api/v1/sync/manifest` | Yes | Yes | Yes | Yes | Yes |
| `POST /api/v1/sync/submissions/batch` | Yes | Yes | Yes | Yes | Yes |
| `GET /projects/:projectId/submissions` & `/:submissionId` | Yes | Yes | Yes | Yes | **403** |
| `PATCH /submissions/:submissionId`, `/merge`, `/reconcile` | Yes | — | Yes | — | **403** |
| `GET/POST /projects/:projectId/.../exports` | Yes | Yes | Yes | Yes | **403** |

> [!NOTE]
> Field agents (`field_agent`) are intentionally write-only for field submissions: they pull published forms and lookup tables (`sync/manifest`) and push offline batches (`sync/submissions/batch`), while dashboard review, edits, merges, and exports are restricted to supervisor/analyst/admin roles.

---

## 3. Projects, Members & Lookup Tables

### Projects & Members

- **`GET /api/v1/projects?cursor=<uuid>&limit=50`** (`limit` `1..200`)
  - Returns projects where caller is a member plus caller's `role`: `{ items, nextCursor }`.
- **`POST /api/v1/projects`**
  - Body: `{ name: string (2..120), slug: /^[a-z0-9-]+$/ (2..80), description?: string }`
  - Creates project and assigns caller `admin`.
- **`GET /api/v1/projects/:projectId/members?cursor=<uuid>&limit=50`**
  - Roles: `admin`, `form_designer`, `supervisor`.
- **`POST /api/v1/projects/:projectId/members`**
  - Roles: `admin`. Body: `{ userId?: uuid, email?: string, role: ProjectRole }` (one of `userId` or `email` required).

### Lookup Tables (Cascading / Reference Data)

- **`PUT /api/v1/projects/:projectId/lookups/:tableName/rows`**
  - Roles: `admin`, `form_designer`.
  - Body:
    ```json
    {
      "columns": ["code", "name", "region_code"],
      "rows": [
        { "rowKey": "DLA-1", "data": { "code": "DLA-1", "name": "Douala I", "region_code": "LT" } },
        { "rowKey": "OLD-9", "data": {}, "deleted": true }
      ]
    }
    ```
  - Increments table `version` and advances per-row `BIGSERIAL sync_seq` for delta synchronization (soft-deletes use `deletedAt` tombstones).
- **`GET /api/v1/projects/:projectId/lookups/:tableName/rows?sinceSeq=0&limit=100`** (`limit` `1..500`)
  - Roles: all 5 roles. Returns rows with `syncSeq > sinceSeq` (ordered ascending) plus `deletedAt` tombstones.

---

## 4. Forms & Immutable Publishing Workflow

All form endpoints sit under `/api/v1/projects/:projectId/forms`. See `@compago/schema-engine` (`FormSchema` AST) for the `schema` JSON structure.

- **`GET /api/v1/projects/:projectId/forms?cursor=<uuid>&limit=50`** (`limit` `1..200`)
  - Lists project forms with latest version summaries.
- **`POST /api/v1/projects/:projectId/forms`** (`admin`, `form_designer`)
  - Body: `{ slug: /^[a-z0-9_-]+$/, title: { en: string, fr?: string }, schema: FormSchema }`
  - Creates the `Form` and initial `FormVersion` v1 (`status: 'draft'`).
- **`GET /api/v1/projects/:projectId/forms/:formId`**
  - Returns `FormDetailResponseDto`: form metadata plus all `versions` including full `schemaJson`.
- **`GET /api/v1/projects/:projectId/forms/:formId/versions/:versionId`**
  - Returns the specific immutable `FormVersion` and `schemaJson` (useful when inspecting historical submissions on older schema versions).
- **`PUT /api/v1/projects/:projectId/forms/:formId/draft`** (`admin`, `form_designer`)
  - Body: `{ schema: FormSchema }`. Updates the draft version (or creates a new draft version if the latest is already published).
- **`POST /api/v1/projects/:projectId/forms/:formId/publish`** (`admin`, `form_designer`)
  - Validates the draft schema AST and transitions it to `status: 'published'`, setting `publishedAt` and computing deterministic SHA-256 `schemaHash`. Published versions are strictly immutable.

---

## 5. Mobile Two-Stage 2G/3G Sync & Resumable Media (`tusd`)

Compago decouples lightweight JSON metadata upload from resumable binary media upload so bad cell coverage never loses a completed interview form.

### Stage A — Delta Pull & Idempotent Batch Push

1. **`GET /api/v1/sync/manifest?since_seq=0`**
   - Pulls deltas across all projects the user belongs to:
     - `cursorSeq`: high-watermark `BIGINT` string to persist in `expo-sqlite` after applying updates.
     - `projects`: project memberships & roles.
     - `publishedForms`: newly published/updated immutable `FormVersion`s (including `schemaJson` and `schemaHash`).
     - `lookupTables`: table metadata + watermark hints for incremental `/lookups/:tableName/rows?sinceSeq=` pulls.
2. **`POST /api/v1/sync/submissions/batch`**
   - Accepts up to **50 items** per batch:
     ```json
     {
       "items": [
         {
           "id": "550e8400-e29b-41d4-a716-446655440000",
           "projectId": "...",
           "formId": "...",
           "formVersionId": "...",
           "deviceId": "...",
           "capturedAt": "2027-01-01T10:30:00.000Z",
           "payload": { "region_code": "LT", "village_name": "Bonaberi" },
           "attachments": [
             {
               "id": "770e8400-e29b-41d4-a716-446655440111",
               "fieldId": "pump_photo",
               "repeatPath": "water_outlets[0]",
               "mimeType": "image/jpeg",
               "byteSize": 84210,
               "sha256": "e3b0c44298fc1c149afbf4c8996fb924..."
             }
           ]
         }
       ]
     }
     ```
   - Validates each payload against its `published` `FormVersion` using `@compago/schema-engine`.
   - Uses `ON CONFLICT (id) DO NOTHING` on `submissions` so interrupted 2G HTTP retries return cleanly without creating duplicates, writes initial `SubmissionRevision` (`revision: 1`, `changeType: 'initial'`), and inserts `Attachment` rows with `status: 'pending'`.

### Stage B — Resumable Chunked Upload (`tus` v1.0.0)

Once Stage A returns `accepted` (or idempotent `duplicate`), the client streams binary files in 256 KB–512 KB chunks directly to `/uploads/`:

1. **Create Upload (`POST /uploads/`):**
   - Required headers:
     - `Tus-Resumable: 1.0.0`
     - `Upload-Length: <byteSize>`
     - `Upload-Metadata: attachmentId <base64(uuid)>,filetype <base64(mimeType)>`
   - `tusd` invokes internal webhook `POST /api/v1/internal/tusd-hook` (`pre-create`). Unknown or already-verified `attachmentId` values are rejected before a single byte hits object storage.
2. **Resume / Chunk Transfer (`HEAD` & `PATCH /uploads/<tusId>`):**
   - On connection drop, query `HEAD /uploads/<id>` (`Tus-Resumable: 1.0.0`) to read acknowledged `Upload-Offset`.
   - Resume with `PATCH /uploads/<id>` (`Tus-Resumable: 1.0.0`, `Upload-Offset: <offset>`, `Content-Type: application/offset+octet-stream`).
3. **Verification (`post-finish` hook):**
   - `tusd` notifies `POST /api/v1/internal/tusd-hook` upon completion (`post-finish`), recording the S3 `objectKey`, `verifiedAt`, and transitioning `Attachment.status` from `uploading` -> `verified`.

---

## 6. Web Curation, Optimistic Locking & Conflict Resolution

All curation routes sit under `/api/v1/projects/:projectId/submissions`.

- **`GET /api/v1/projects/:projectId/submissions`**
  - Roles: `admin`, `form_designer`, `supervisor`, `analyst`.
  - Query parameters:
    - `formId?: uuid`
    - `status?: string` (single status or comma-separated / repeated param of `submitted`, `needs_review`, `approved`, `merged`, `rejected`)
    - `cursorSeq?: string` (monotonic `syncSeq` keyset cursor; avoids slow deep `OFFSET`)
    - `limit?: number` (default `50`, max `200`)
  - Returns `{ items, nextCursorSeq }`.
- **`GET /api/v1/projects/:projectId/submissions/:submissionId`**
  - Roles: `admin`, `form_designer`, `supervisor`, `analyst`.
  - Returns full record including immutable `rawPayload`, mutable `currentPayload`, `revision`, chronological `revisions[]`, and `attachments[]` enriched with presigned S3 `downloadUrl`s (when `status === 'verified'`).
- **`PATCH /api/v1/projects/:projectId/submissions/:submissionId`**
  - Roles: `admin`, `supervisor`.
  - Body: `{ expectedRevision: number, payload: Record<string, unknown>, status?: SubmissionStatus, reason?: string }`.
  - Validates `payload` against the submission's `FormVersion` (`400` if invalid).
  - Performs atomic compare-and-set (`revision = expectedRevision`). If stale, returns `409 Conflict`:
    ```json
    {
      "statusCode": 409,
      "code": "REVISION_CONFLICT",
      "message": "Submission has been updated by another reviewer.",
      "latestRevision": 2,
      "latestPayload": { "...": "..." },
      "latestStatus": "needs_review"
    }
    ```
  - Updates `currentPayload` only (`rawPayload` remains untouched) and appends `SubmissionRevision` (`changeType: 'web_edit'`).
- **`POST /api/v1/projects/:projectId/submissions/merge`**
  - Roles: `admin`, `supervisor`.
  - Body: `{ canonicalSubmissionId, mergedSubmissionIds (1..20), expectedCanonicalRevision, resolvedPayload, reason (3..500) }`.
  - Enforces optimistic lock on `canonicalSubmissionId` (`409 REVISION_CONFLICT` if stale), validates `resolvedPayload`, marks canonical `approved`, sets secondaries to `status: 'merged'` with `duplicateOfId = canonicalSubmissionId`, and logs `SubmissionRevision` (`changeType: 'duplicate_merge'`, `sourceSubmissionIds`).
- **`POST /api/v1/projects/:projectId/submissions/:submissionId/reconcile`**
  - Roles: `admin`, `supervisor`.
  - Body: `{ expectedRevision, targetFormVersionId, resolvedPayload, reason (3..500) }`.
  - Migrates a submission captured under an older `FormVersion` (e.g., v1) onto a newer `published` `FormVersion` (e.g., v2) of the same form, validates `resolvedPayload` against `targetFormVersionId`, enforces `expectedRevision`, and records `SubmissionRevision` (`changeType: 'schema_reconcile'`).

---

## 7. Asynchronous Exports

Large exports execute out-of-band in `apps/worker` via BullMQ so API requests return immediately even over slow connections.

- **`GET /api/v1/projects/:projectId/exports?formId=&cursor=&limit=50`** (`limit` `1..200`)
  - Roles: `admin`, `form_designer`, `supervisor`, `analyst`.
  - Cursor-paginated export job history with fresh presigned `downloadUrl`s on `ready` jobs.
- **`POST /api/v1/projects/:projectId/forms/:formId/exports`**
  - Roles: `admin`, `form_designer`, `supervisor`, `analyst`.
  - Body:
    ```json
    {
      "format": "xlsx",
      "filters": {
        "status": ["approved", "submitted"],
        "fromCapturedAt": "2026-12-01T00:00:00.000Z",
        "toCapturedAt": "2027-01-02T00:00:00.000Z",
        "formVersionId": "optional-version-uuid"
      },
      "options": {
        "locale": "fr",
        "useLabels": true,
        "includeMedia": true
      }
    }
    ```
  - Supported formats:
    - `xlsx`: multi-sheet streaming Excel (`Submissions` root sheet + 1 normalized child sheet per `repeat_group` linked by `_submission_id` and `_parent_index`), formula-injection escaped.
    - `zip`: streaming archive containing formula-sanitized `data.csv`, verified media binaries under `media/<submissionId>/...`, and `manifest.json`.
    - `csv`: RFC 4180 CSV with multi-version column union and formula escaping (`'`).
    - `json`: JSON array of scoped submission records and metadata.
    - `geojson`: RFC 7946 `FeatureCollection` derived from the form's `geopoint` fields.
- **`GET /api/v1/projects/:projectId/exports/:jobId`**
  - Poll job status (`queued` -> `processing` -> `ready` | `failed` | `expired`). Once `ready`, use `downloadUrl` (presigned S3 URL pointing at `S3_PUBLIC_ENDPOINT`).

---

## 8. Health & Internal Observability

- **`GET /health/live`** (`200`): Liveness check returning `{ status: 'ok' }`.
- **`GET /health/ready`** (`200` / `503`): Readiness check probing PostgreSQL, Redis, and S3 buckets (`{ status: 'ready', checks: { postgres: 'up', redis: 'up', storage: 'up' } }`).
- **`GET /metrics`** (`200`, internal only; `403` via Nginx): Prometheus text exposition including `compago_http_requests_total`, `compago_http_request_duration_ms`, and `compago_bullmq_exports_{waiting,active,failed}` plus Node.js process metrics.
