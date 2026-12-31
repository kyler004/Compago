-- CreateEnum
CREATE TYPE "Locale" AS ENUM ('en', 'fr');
CREATE TYPE "ProjectRole" AS ENUM ('admin', 'form_designer', 'supervisor', 'field_agent', 'analyst');
CREATE TYPE "DevicePlatform" AS ENUM ('android', 'ios');
CREATE TYPE "FormVersionStatus" AS ENUM ('draft', 'published', 'archived');
CREATE TYPE "SubmissionStatus" AS ENUM ('submitted', 'needs_review', 'approved', 'merged', 'rejected');
CREATE TYPE "RevisionChangeType" AS ENUM ('initial', 'web_edit', 'conflict_merge', 'duplicate_merge', 'schema_reconcile');
CREATE TYPE "AttachmentStatus" AS ENUM ('pending', 'uploading', 'verified', 'missing');
CREATE TYPE "ExportFormat" AS ENUM ('xlsx', 'zip', 'json', 'geojson', 'csv');
CREATE TYPE "ExportStatus" AS ENUM ('queued', 'processing', 'ready', 'failed', 'expired');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "full_name" TEXT NOT NULL,
    "preferred_locale" "Locale" NOT NULL DEFAULT 'en',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "devices" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "device_fingerprint" TEXT NOT NULL,
    "platform" "DevicePlatform" NOT NULL,
    "app_version" TEXT NOT NULL,
    "last_sync_seq" BIGINT NOT NULL DEFAULT 0,
    "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "devices_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "refresh_tokens" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "device_id" UUID,
    "token_hash" TEXT NOT NULL,
    "family_id" UUID NOT NULL,
    "rotated_at" TIMESTAMPTZ(6),
    "replaced_by_id" UUID,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "revoked_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "refresh_tokens_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "projects" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "projects_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "project_memberships" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role" "ProjectRole" NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "project_memberships_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "forms" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "slug" TEXT NOT NULL,
    "title" JSONB NOT NULL,
    "submission_count" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "archived_at" TIMESTAMPTZ(6),
    CONSTRAINT "forms_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "form_versions" (
    "id" UUID NOT NULL,
    "form_id" UUID NOT NULL,
    "version_number" INTEGER NOT NULL,
    "status" "FormVersionStatus" NOT NULL DEFAULT 'draft',
    "schema_hash" TEXT NOT NULL,
    "schema_json" JSONB NOT NULL,
    "published_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "form_versions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "lookup_tables" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "columns_json" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "lookup_tables_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "lookup_rows" (
    "id" UUID NOT NULL,
    "table_id" UUID NOT NULL,
    "row_key" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "sync_seq" BIGSERIAL NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),
    CONSTRAINT "lookup_rows_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "submissions" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "form_id" UUID NOT NULL,
    "form_version_id" UUID NOT NULL,
    "submitted_by" UUID NOT NULL,
    "device_id" UUID,
    "status" "SubmissionStatus" NOT NULL DEFAULT 'submitted',
    "raw_payload" JSONB NOT NULL,
    "current_payload" JSONB NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "sync_seq" BIGSERIAL NOT NULL,
    "duplicate_of_id" UUID,
    "captured_at" TIMESTAMPTZ(6) NOT NULL,
    "synced_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "submissions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "submission_revisions" (
    "id" UUID NOT NULL,
    "submission_id" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "parent_revision" INTEGER,
    "change_type" "RevisionChangeType" NOT NULL,
    "payload_snapshot" JSONB NOT NULL,
    "changed_fields" JSONB NOT NULL,
    "source_submission_ids" UUID[],
    "actor_id" UUID NOT NULL,
    "reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "submission_revisions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "attachments" (
    "id" UUID NOT NULL,
    "submission_id" UUID NOT NULL,
    "field_id" TEXT NOT NULL,
    "repeat_path" TEXT,
    "tus_upload_id" TEXT,
    "object_key" TEXT,
    "mime_type" TEXT NOT NULL,
    "byte_size" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "status" "AttachmentStatus" NOT NULL DEFAULT 'pending',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "verified_at" TIMESTAMPTZ(6),
    CONSTRAINT "attachments_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "export_jobs" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "form_id" UUID NOT NULL,
    "requested_by" UUID NOT NULL,
    "format" "ExportFormat" NOT NULL,
    "filters" JSONB NOT NULL,
    "options" JSONB NOT NULL,
    "status" "ExportStatus" NOT NULL DEFAULT 'queued',
    "row_count" INTEGER NOT NULL DEFAULT 0,
    "object_key" TEXT,
    "byte_size" BIGINT,
    "error_message" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),
    "expires_at" TIMESTAMPTZ(6),
    CONSTRAINT "export_jobs_pkey" PRIMARY KEY ("id")
);

-- Indexes & Constraints
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");
CREATE UNIQUE INDEX "devices_user_id_device_fingerprint_key" ON "devices"("user_id", "device_fingerprint");
CREATE UNIQUE INDEX "refresh_tokens_token_hash_key" ON "refresh_tokens"("token_hash");
CREATE INDEX "refresh_tokens_user_id_family_id_idx" ON "refresh_tokens"("user_id", "family_id");
CREATE INDEX "refresh_tokens_expires_at_idx" ON "refresh_tokens"("expires_at");
CREATE UNIQUE INDEX "projects_slug_key" ON "projects"("slug");
CREATE UNIQUE INDEX "project_memberships_project_id_user_id_key" ON "project_memberships"("project_id", "user_id");
CREATE INDEX "project_memberships_user_id_idx" ON "project_memberships"("user_id");
CREATE UNIQUE INDEX "forms_project_id_slug_key" ON "forms"("project_id", "slug");
CREATE INDEX "forms_project_id_archived_at_idx" ON "forms"("project_id", "archived_at");
CREATE UNIQUE INDEX "form_versions_form_id_version_number_key" ON "form_versions"("form_id", "version_number");
CREATE INDEX "form_versions_form_id_status_idx" ON "form_versions"("form_id", "status");
CREATE UNIQUE INDEX "lookup_tables_project_id_name_key" ON "lookup_tables"("project_id", "name");
CREATE UNIQUE INDEX "lookup_rows_table_id_row_key_key" ON "lookup_rows"("table_id", "row_key");
CREATE INDEX "lookup_rows_table_id_sync_seq_idx" ON "lookup_rows"("table_id", "sync_seq");
CREATE INDEX "submissions_form_id_sync_seq_idx" ON "submissions"("form_id", "sync_seq");
CREATE INDEX "submissions_project_id_status_captured_at_id_idx" ON "submissions"("project_id", "status", "captured_at", "id");
CREATE INDEX "submissions_submitted_by_synced_at_idx" ON "submissions"("submitted_by", "synced_at");
CREATE INDEX "submissions_current_payload_gin_idx" ON "submissions" USING GIN ("current_payload" jsonb_path_ops);
CREATE UNIQUE INDEX "submission_revisions_submission_id_revision_key" ON "submission_revisions"("submission_id", "revision");
CREATE UNIQUE INDEX "attachments_tus_upload_id_key" ON "attachments"("tus_upload_id");
CREATE INDEX "attachments_submission_id_status_idx" ON "attachments"("submission_id", "status");
CREATE INDEX "export_jobs_project_id_created_at_idx" ON "export_jobs"("project_id", "created_at");
CREATE INDEX "export_jobs_status_created_at_idx" ON "export_jobs"("status", "created_at");
CREATE INDEX "export_jobs_expires_at_idx" ON "export_jobs"("expires_at");

-- Foreign Keys
ALTER TABLE "devices" ADD CONSTRAINT "devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "project_memberships" ADD CONSTRAINT "project_memberships_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "project_memberships" ADD CONSTRAINT "project_memberships_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "forms" ADD CONSTRAINT "forms_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "form_versions" ADD CONSTRAINT "form_versions_form_id_fkey" FOREIGN KEY ("form_id") REFERENCES "forms"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "lookup_tables" ADD CONSTRAINT "lookup_tables_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "lookup_rows" ADD CONSTRAINT "lookup_rows_table_id_fkey" FOREIGN KEY ("table_id") REFERENCES "lookup_tables"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "submissions" ADD CONSTRAINT "submissions_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "submissions" ADD CONSTRAINT "submissions_form_id_fkey" FOREIGN KEY ("form_id") REFERENCES "forms"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "submissions" ADD CONSTRAINT "submissions_form_version_id_fkey" FOREIGN KEY ("form_version_id") REFERENCES "form_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "submissions" ADD CONSTRAINT "submissions_submitted_by_fkey" FOREIGN KEY ("submitted_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "submissions" ADD CONSTRAINT "submissions_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "submission_revisions" ADD CONSTRAINT "submission_revisions_submission_id_fkey" FOREIGN KEY ("submission_id") REFERENCES "submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "submission_revisions" ADD CONSTRAINT "submission_revisions_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_submission_id_fkey" FOREIGN KEY ("submission_id") REFERENCES "submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "export_jobs" ADD CONSTRAINT "export_jobs_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "export_jobs" ADD CONSTRAINT "export_jobs_form_id_fkey" FOREIGN KEY ("form_id") REFERENCES "forms"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "export_jobs" ADD CONSTRAINT "export_jobs_requested_by_fkey" FOREIGN KEY ("requested_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
