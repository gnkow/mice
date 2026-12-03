CREATE TABLE "upload_transfer_limits" (
	"id" text PRIMARY KEY NOT NULL,
	"ns_storage_quota_bytes" bigint,
	"repo_storage_quota_bytes" bigint,
	"ns_max_concurrent_uploads" integer NOT NULL,
	"repo_max_concurrent_uploads" integer NOT NULL,
	"ns_max_upload_bytes" bigint,
	"repo_max_upload_bytes" bigint,
	"updated_at" timestamp with time zone NOT NULL
);
